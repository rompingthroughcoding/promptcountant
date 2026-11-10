import * as vscode from 'vscode';
import { promises as fs } from 'fs';
import { SessionDetailPanel } from '../src/ui/SessionDetailPanel';
import { loadSessionFileInventory } from '../src/providers/copilot/sessionFiles';
import { buildChatDeepLink, registerChatUriHandler } from '../src/ui/sessionFileActions';
import { PromptAnalyzerDb } from '../src/storage/database';

jest.mock('../src/providers/copilot/sessionFiles', () => ({ loadSessionFileInventory: jest.fn() }));
jest.mock('fs', () => ({ ...jest.requireActual('fs'), promises: { stat: jest.fn() } }));
jest.mock('vscode', () => ({ ...jest.requireActual('./__mocks__/vscode'), env: { openExternal: jest.fn(), uriScheme: 'vscode' } }));

describe('SessionDetailPanel file opening', () => {
  let receive: (message: unknown) => void;
  const external = vscode.env.openExternal as jest.Mock;
  const stat = fs.stat as jest.Mock;
  const scan = loadSessionFileInventory as jest.Mock;
  const uriFile = jest.fn((filePath: string) => ({ fsPath: filePath }));
  const uriParse = jest.fn((value: string) => ({ value }));
  const db = {
    getSessions: () => [{ session_id: 'session', display_name: 'Test', workspace_hash: 'workspace', cli_session_ids: null }],
    getTurns: () => [],
    getWorkspaces: () => [{ hash: 'workspace', workspace_path: 'C:/work' }]
  } as unknown as PromptAnalyzerDb;

  beforeEach(() => {
    jest.clearAllMocks();
    Object.assign(vscode.Uri, { file: uriFile, parse: uriParse });
    const panel = vscode.window.createWebviewPanel('', '', 1, {});
    (panel.webview.onDidReceiveMessage as jest.Mock).mockImplementation(callback => {
      receive = callback;
      return { dispose: jest.fn() };
    });
    stat.mockResolvedValue({ isFile: () => true });
    external.mockResolvedValue(true);
    scan.mockResolvedValue([{ path: 'C:/work/report.html', edited: true }]);
    SessionDetailPanel.show({} as vscode.Uri, db, 'session', 'C:/sessions');
  });

  afterEach(() => {
    (SessionDetailPanel as unknown as { _current: SessionDetailPanel })._current.dispose();
  });

  async function flush(): Promise<void> {
    await new Promise<void>(resolve => setImmediate(resolve));
  }

  it('opens a discovered file with the OS default application, not an editor command', async () => {
    receive({ type: 'loadSessionFiles', sessionId: 'session' });
    await flush();
    receive({ type: 'openSessionFile', sessionId: 'session', fileIndex: 0 });
    await flush();
    expect(external).toHaveBeenCalledWith({ fsPath: 'C:/work/report.html' });
    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  it('opens the current chat in the same VS Code window', async () => {
    receive({ type: 'openChatLink', sessionId: 'session' });
    await flush();
    expect(external).not.toHaveBeenCalled();
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('vscode.open', {
      value: 'vscode-chat-session://local/c2Vzc2lvbg'
    });
  });

  it('opens the current local chat through VS Code’s chat session URI', async () => {
    const registerUriHandler = jest.fn().mockReturnValue({ dispose: jest.fn() });
    Object.assign(vscode.window, { registerUriHandler });
    const disposable = registerChatUriHandler();
    const handler = registerUriHandler.mock.calls[0][0] as vscode.UriHandler;
    await handler.handleUri({
      scheme: 'vscode',
      authority: 'smaglio81.promptcountant',
      path: '/openChat',
      query: 'sessionId=session'
    } as vscode.Uri);
    expect(uriParse).toHaveBeenCalledWith('vscode-chat-session://local/c2Vzc2lvbg');
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('vscode.open', {
      value: 'vscode-chat-session://local/c2Vzc2lvbg'
    });
    disposable.dispose();
  });

  it('ignores deep links addressed to another extension', async () => {
    const registerUriHandler = jest.fn().mockReturnValue({ dispose: jest.fn() });
    Object.assign(vscode.window, { registerUriHandler });
    registerChatUriHandler();
    const handler = registerUriHandler.mock.calls[0][0] as vscode.UriHandler;
    await handler.handleUri({
      scheme: 'vscode',
      authority: 'other.extension',
      path: '/openChat',
      query: 'sessionId=session'
    } as vscode.Uri);
    expect(vscode.commands.executeCommand).not.toHaveBeenCalled();
  });

  it('builds a copyable VS Code deep link for a valid local chat ID', () => {
    expect(buildChatDeepLink('session')).toBe('vscode://smaglio81.promptcountant/openChat?sessionId=session');
    expect(buildChatDeepLink('bad/id')).toBeNull();
  });

  it('routes agent-host deep links to the agent-host session resource', async () => {
    const registerUriHandler = jest.fn().mockReturnValue({ dispose: jest.fn() });
    Object.assign(vscode.window, { registerUriHandler });
    registerChatUriHandler();
    const handler = registerUriHandler.mock.calls[0][0] as vscode.UriHandler;
    expect(buildChatDeepLink('host-123', true)).toBe('vscode://smaglio81.promptcountant/openChat?sessionId=host-123&kind=agent-host');
    await handler.handleUri({
      scheme: 'vscode', authority: 'smaglio81.promptcountant', path: '/openChat',
      query: 'sessionId=host-123&kind=agent-host'
    } as vscode.Uri);
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('vscode.open', { value: 'agent-host-copilotcli:/host-123' });
  });

  it('ignores forged paths, out-of-range indices, and clicks from another session', async () => {
    receive({ type: 'loadSessionFiles', sessionId: 'session' });
    await flush();
    receive({ type: 'openSessionFile', sessionId: 'other', fileIndex: 0 });
    receive({ type: 'openSessionFile', sessionId: 'session', fileIndex: 99 });
    receive({ type: 'openSessionFile', sessionId: 'session', path: 'C:/evil.exe' });
    await flush();
    expect(external).not.toHaveBeenCalled();
  });

  it('shows a useful error when a referenced file has been deleted', async () => {
    receive({ type: 'loadSessionFiles', sessionId: 'session' });
    await flush();
    stat.mockRejectedValue(new Error('File not found'));
    receive({ type: 'openSessionFile', sessionId: 'session', fileIndex: 0 });
    await flush();
    expect(external).not.toHaveBeenCalled();
    expect(vscode.window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('File not found'));
  });

  it('requires confirmation before launching a script with its default app', async () => {
    scan.mockResolvedValue([{ path: 'C:/work/script.cmd', edited: false }]);
    receive({ type: 'loadSessionFiles', sessionId: 'session' });
    await flush();
    receive({ type: 'openSessionFile', sessionId: 'session', fileIndex: 0 });
    await flush();
    expect(vscode.window.showWarningMessage).toHaveBeenCalled();
    expect(external).not.toHaveBeenCalled();
    (vscode.window.showWarningMessage as jest.Mock).mockResolvedValueOnce('Open');
    receive({ type: 'openSessionFile', sessionId: 'session', fileIndex: 0 });
    await flush();
    expect(external).toHaveBeenCalledWith({ fsPath: 'C:/work/script.cmd' });
  });

  it('discards an old scan after switching sessions', async () => {
    let finish!: (files: unknown[]) => void;
    scan.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    receive({ type: 'loadSessionFiles', sessionId: 'session' });
    SessionDetailPanel.show({} as vscode.Uri, db, 'other', 'C:/sessions');
    finish([{ path: 'C:/work/old.html', edited: true }]);
    await flush();
    receive({ type: 'openSessionFile', sessionId: 'other', fileIndex: 0 });
    await flush();
    expect(external).not.toHaveBeenCalled();
  });
});