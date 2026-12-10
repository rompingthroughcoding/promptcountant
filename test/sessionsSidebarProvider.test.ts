import * as vm from 'vm';
import { SessionsSidebarProvider } from '../src/ui/SessionsSidebarProvider';
import { loadSessionFileInventory } from '../src/providers/copilot/sessionFiles';
import { openChatSession, openSessionFile } from '../src/ui/sessionFileActions';

jest.mock('../src/providers/copilot/sessionFiles', () => ({ loadSessionFileInventory: jest.fn() }));
jest.mock('../src/ui/sessionFileActions', () => ({ openSessionFile: jest.fn(), openChatSession: jest.fn() }));
jest.mock('worker_threads', () => ({
  Worker: jest.fn().mockImplementation(() => ({ on: jest.fn(), terminate: jest.fn(), postMessage: jest.fn() }))
}));

function createSidebar() {
  const provider = new SessionsSidebarProvider(
    {} as never, {} as never, {} as never, {} as never
  );
  const html = (provider as unknown as { getHtml(): string }).getHtml();
  const script = html.match(/<script>([\s\S]*?)<\/script>/)![1];
  const elements = new Map<string, any>();
  const listeners: Record<string, (event?: any) => void> = {};
  const elementListeners: Record<string, (event?: any) => void> = {};
  let ageElements: { dataset: { updatedAt: string }; textContent: string }[] = [];
  let treeWrites = 0;
  let treeHtml = '';
  for (const id of ['tree', 'scan-status', 'scan-status-text', 'ctx-menu', 'filter', 'filter-clear', 'unread-filter', 'unread-warning', 'message-filter', 'message-warning']) {
    elements.set(id, {
      addEventListener: (type: string, listener: (event?: any) => void) => {
        elementListeners[`${id}:${type}`] = listener;
      },
      removeAttribute: jest.fn(),
      setAttribute: jest.fn(),
      classList: { toggle: jest.fn(), add: jest.fn(), remove: jest.fn(), contains: jest.fn().mockReturnValue(false) },
      style: {},
      value: ''
    });
  }
  Object.defineProperty(elements.get('tree'), 'innerHTML', {
    get: () => treeHtml,
    set: (value: string) => {
      treeWrites++;
      treeHtml = value;
      ageElements = Array.from(value.matchAll(
        /class="modified-age" data-updated-at="([^"]+)" title="[^"]*">([^<]*)<\/span>/g
      ), match => ({ dataset: { updatedAt: match[1] }, textContent: match[2] }));
    }
  });
  const document = {
    hidden: false,
    getElementById: (id: string) => elements.get(id),
    querySelectorAll: () => ageElements,
    addEventListener: (type: string, listener: () => void) => { listeners[type] = listener; }
  };
  const postMessage = jest.fn();
  const loadSessions = (sessions: unknown[]) => listeners.message({ data: {
    type: 'data',
    workspaces: [{ hash: 'workspace', displayName: 'Workspace', sessions }]
  } });
  vm.runInNewContext(script, {
    acquireVsCodeApi: () => ({ getState: () => ({ expanded: ['workspace'] }), setState: jest.fn(), postMessage }),
    document,
    window: {
      addEventListener: (type: string, listener: () => void) => { listeners[type] = listener; }
    },
    Date,
    setInterval,
    setTimeout,
    clearTimeout
  });
  return {
    load: (timestamps: unknown[]) => loadSessions(timestamps.map((updatedAt, index) => ({
          sessionId: String(index), displayName: 'Chat', chatSessionsPath: '/chats',
          totalTurns: 1, updatedAt
        }))),
    loadSessions,
    search: (value: string) => {
      elements.get('filter').value = value;
      elementListeners['filter:input']();
    },
    unreadOnly: (value: boolean) => {
      elements.get('unread-filter').checked = value;
      elementListeners['unread-filter:change']();
    },
    messageRange: (value: string) => {
      elements.get('message-filter').value = value;
      elementListeners['message-filter:change']();
    },
    ages: () => ageElements.map(element => element.textContent),
    html: () => treeHtml,
    treeWrites: () => treeWrites,
    show: () => listeners.visibilitychange(),
    postMessage,
    click: (action: string, sessionId: string, fileIndex?: string) => {
      const dataset = { action, session: sessionId, fileIndex, chatPath: '/chats' };
      elementListeners['tree:click']({ target: { closest: (selector: string) =>
        selector === 'button[data-action="toggle-files"]'
          ? action === 'toggle-files' ? { dataset } : null
          : selector === '.row' ? { dataset } : null
      } });
    },
    openSessionMenu: (sessionId: string, chatPath: string, cliSession = '') => {
      const dataset = { action: 'open-session', session: sessionId, chatPath, cliSession };
      listeners.contextmenu({ preventDefault: jest.fn(), clientX: 10, clientY: 10,
        target: { closest: () => ({ dataset }) } });
      return elements.get('ctx-menu').innerHTML as string;
    },
    clickMenu: (command: string, sessionId: string) => {
      elementListeners['ctx-menu:click']({ target: { closest: () => ({
        dataset: { cmd: command, session: sessionId }, classList: { contains: () => false }
      }) } });
    },
    receive: (data: unknown) => listeners.message({ data })
  };
}

describe('sidebar session files subtree', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('opens a chat from the session right-click menu', () => {
    const sidebar = createSidebar();
    const menu = sidebar.openSessionMenu('host-123', '/home/me/.copilot/session-state/cli-123', 'cli-123');
    expect(menu).toContain('data-cmd="openChat"');
    expect(menu).toContain('Open in Chat');
    sidebar.clickMenu('openChat', 'host-123');
    expect(sidebar.postMessage).toHaveBeenLastCalledWith({ type: 'openChat', sessionId: 'host-123' });
  });

  it('starts collapsed and loads files only when expanded without opening details', () => {
    const sidebar = createSidebar();
    sidebar.load([Date.now()]);
    expect(sidebar.html()).toContain('<button type="button" class="file-toggle" data-action="toggle-files" data-session="0" aria-expanded="false"');
    expect(sidebar.html()).not.toContain('class="row level-3" data-action="toggle-files"');
    expect(sidebar.html()).not.toContain('Loading files...');
    expect(sidebar.postMessage.mock.calls).toEqual([[{ type: 'ready' }]]);
    sidebar.click('toggle-files', '0');
    expect(sidebar.html()).toContain('Loading files...');
    expect(sidebar.html()).toContain('aria-expanded="true"');
    expect(sidebar.postMessage).toHaveBeenLastCalledWith({ type: 'loadSessionFiles', sessionId: '0', requestId: '1' });
    expect(sidebar.postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'openSession' }));
  });

  it('renders escaped filenames, opens by index, and keeps other sessions collapsed', () => {
    const sidebar = createSidebar();
    sidebar.load([Date.now(), Date.now()]);
    sidebar.click('toggle-files', '0');
    sidebar.receive({ type: 'sessionFiles', sessionId: '0', requestId: '1', files: [{ path: 'C:/work/<report>.html', edited: true }] });
    expect(sidebar.html()).toContain('&lt;report&gt;.html');
    expect(sidebar.html()).toContain('title="C:/work/&lt;report&gt;.html"');
    expect(sidebar.html()).toContain('data-session="0" aria-expanded="true" aria-label="Hide session files (1)"');
    expect(sidebar.html()).toContain('<span class="file-count">1</span>');
    expect(sidebar.html()).toContain('data-session="1" aria-expanded="false" aria-label="Show session files"');
    sidebar.click('open-file', '0', '0');
    expect(sidebar.postMessage).toHaveBeenLastCalledWith({ type: 'openSessionFile', sessionId: '0', fileIndex: 0, requestId: '1' });
    sidebar.click('toggle-files', '0');
    expect(sidebar.html()).not.toContain('&lt;report&gt;.html');
    sidebar.click('toggle-files', '0');
    expect(sidebar.html()).toContain('&lt;report&gt;.html');
    expect(sidebar.postMessage.mock.calls.filter(([msg]) => msg.type === 'loadSessionFiles')).toHaveLength(1);
    sidebar.click('open-session', '0');
    expect(sidebar.postMessage).toHaveBeenLastCalledWith({ type: 'openSession', sessionId: '0', chatSessionsPath: '/chats' });
  });

  it('shows empty/error states, retries failures, and ignores old responses', () => {
    const sidebar = createSidebar();
    sidebar.load([Date.now()]);
    sidebar.click('toggle-files', '0');
    sidebar.receive({ type: 'sessionFiles', sessionId: '0', requestId: 'old', files: [] });
    expect(sidebar.html()).toContain('Loading files...');
    sidebar.receive({ type: 'sessionFiles', sessionId: '0', requestId: '1', error: 'Could not load files' });
    expect(sidebar.html()).toContain('Could not load files');
    sidebar.click('toggle-files', '0');
    sidebar.click('toggle-files', '0');
    sidebar.receive({ type: 'sessionFiles', sessionId: '0', requestId: '2', files: [] });
    expect(sidebar.html()).toContain('No file references recorded.');
    sidebar.receive({ type: 'collapseAll' });
    expect(sidebar.html()).not.toContain('No file references recorded.');
  });
});

describe('sidebar session ID filter', () => {
  afterEach(() => jest.useRealTimers());

  it('finds an agent-host session by a secondary Copilot CLI session ID', () => {
    jest.useFakeTimers();
    const sidebar = createSidebar();
    sidebar.loadSessions([{
      sessionId: 'host-456',
      displayName: 'Agent-host session',
      chatSessionsPath: '/home/user/.copilot/session-state/sdk-default',
      cliSessionId: 'sdk-default',
      additionalCliSessionIds: ['sdk-peer'],
      totalTurns: 2,
      updatedAt: Date.UTC(2026, 9, 29, 16)
    }]);

    sidebar.search('SDK-PEER');
    jest.advanceTimersByTime(120);

    expect(sidebar.html()).toContain('data-session="host-456"');
    expect(sidebar.html()).toContain('Copilot CLI session ID: sdk-peer');
  });
});

describe('sidebar unread filter', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('combines unread and text filters, and updates when read state changes', () => {
    const sidebar = createSidebar();
    const sessions = [
      { sessionId: 'unread', displayName: 'Alpha', chatSessionsPath: '/chats', totalTurns: 1, isUnread: true },
      { sessionId: 'read', displayName: 'Beta', chatSessionsPath: '/chats', totalTurns: 1, isUnread: false }
    ];
    sidebar.loadSessions(sessions);
    expect(sidebar.html()).toContain('aria-label="Unread chat"');
    sidebar.unreadOnly(true);
    expect(sidebar.html()).toContain('data-session="unread"');
    expect(sidebar.html()).not.toContain('data-session="read"');
    sidebar.search('Beta');
    jest.advanceTimersByTime(120);
    expect(sidebar.html()).not.toContain('data-session="unread"');
    sidebar.loadSessions([{ ...sessions[0], isUnread: false }, { ...sessions[1], isUnread: true }]);
    expect(sidebar.html()).toContain('data-session="read"');
    sidebar.unreadOnly(false);
    sidebar.search('');
    jest.advanceTimersByTime(120);
    expect(sidebar.html()).toContain('data-session="unread"');
    expect(sidebar.html()).toContain('data-session="read"');
  });
});

describe('sidebar sent-message date filter', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(2026, 11, 1, 13));
  });
  afterEach(() => jest.useRealTimers());

  it('uses local calendar boundaries, includes nested chat messages, and combines filters', () => {
    const sidebar = createSidebar();
    const session = (id: string, timestamps: number[], isUnread = true) => ({
      sessionId: id, displayName: id, chatSessionsPath: '/chats', totalTurns: 1,
      messageTimestamps: timestamps, isUnread
    });
    sidebar.loadSessions([
      session('today', [new Date(2026, 11, 1).getTime()]),
      session('third-day', [new Date(2026, 10, 29).getTime()], false),
      session('too-old', [new Date(2026, 10, 28, 23, 59, 59).getTime()]),
      session('future', [new Date(2026, 11, 2).getTime()]),
      session('none', [])
    ]);
    sidebar.messageRange('today');
    expect(sidebar.html()).toContain('data-session="today"');
    expect(sidebar.html()).not.toContain('data-session="third-day"');
    expect(sidebar.html()).not.toContain('data-session="future"');
    sidebar.messageRange('three-days');
    expect(sidebar.html()).toContain('data-session="third-day"');
    expect(sidebar.html()).not.toContain('data-session="too-old"');
    expect(sidebar.html()).not.toContain('data-session="none"');
    sidebar.unreadOnly(true);
    expect(sidebar.html()).not.toContain('data-session="third-day"');
    sidebar.messageRange('all');
    expect(sidebar.html()).toContain('data-session="too-old"');
  });

  it('moves the boundary across midnight without another data message', () => {
    const sidebar = createSidebar();
    sidebar.loadSessions([{ sessionId: 'old', displayName: 'Old', chatSessionsPath: '/chats', totalTurns: 1,
      messageTimestamps: [new Date(2026, 11, 1, 23, 59).getTime()] }]);
    sidebar.messageRange('today');
    expect(sidebar.html()).toContain('data-session="old"');
    jest.setSystemTime(new Date(2026, 11, 2, 0, 0));
    jest.advanceTimersByTime(60000);
    expect(sidebar.html()).not.toContain('data-session="old"');
  });
});

describe('sidebar last-modified age', () => {
  const now = Date.UTC(2026, 9, 29, 16);
  const minute = 60000;
  const day = 24 * 60 * minute;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(now);
  });

  afterEach(() => jest.useRealTimers());

  it('renders relative ages and exact modification times on hover', () => {
    const sidebar = createSidebar();
    sidebar.load([
      now, now - 30000, now - minute, now - 2 * minute, now - 59 * minute, now - 60 * minute,
      now - 120 * minute, now - day, now - 2 * day,
      now - 7 * day, now - 14 * day, now - 30 * day, now - 60 * day,
      now - 365 * day, now - 730 * day
    ]);

    expect(sidebar.ages()).toEqual([
      'now', '30 secs ago', '1 min ago', '2 mins ago', '59 mins ago', '1 hr ago', '2 hrs ago',
      '1 day ago', '2 days ago', '1 wk ago', '2 wks ago', '1 mo ago', '2 mos ago', '1 yr ago', '2 yrs ago'
    ]);
    expect(sidebar.html()).toContain('title="Last modified: ' + new Date(now).toLocaleString() + '"');
  });

  it('updates with elapsed time without rebuilding the tree or requesting data', () => {
    const sidebar = createSidebar();
    sidebar.load([now - 40000]);
    expect(sidebar.ages()).toEqual(['40 secs ago']);
    const writes = sidebar.treeWrites();

    jest.advanceTimersByTime(30000);

    expect(sidebar.ages()).toEqual(['1 min ago']);
    expect(sidebar.treeWrites()).toBe(writes);
    expect(sidebar.postMessage.mock.calls).toEqual([[{ type: 'ready' }]]);
  });

  it('refreshes after the webview becomes visible again', () => {
    const sidebar = createSidebar();
    sidebar.load([now]);
    jest.setSystemTime(now + 2 * day);
    sidebar.show();
    expect(sidebar.ages()).toEqual(['2 days ago']);
  });

  it('rounds elapsed time like the VS Code relative-time formatter', () => {
    const sidebar = createSidebar();
    sidebar.load([now - 90000, now - 90 * minute, now - 1.5 * day, now - 10.5 * day]);
    expect(sidebar.ages()).toEqual(['2 mins ago', '2 hrs ago', '2 days ago', '2 wks ago']);
  });

  it('omits missing or invalid timestamps and clamps future timestamps to now', () => {
    const sidebar = createSidebar();
    sidebar.load([null, undefined, NaN, Infinity, 8640000000000001, now + day, 0]);
    expect(sidebar.ages()).toEqual(['now', '57 yrs ago']);
  });
});

describe('sidebar file request handling', () => {
  const scan = loadSessionFileInventory as jest.Mock;
  const openFile = openSessionFile as jest.Mock;
  let receive: (message: unknown) => void;
  let postMessage: jest.Mock;
  let dispose: () => void;
  let session: { session_id: string; workspace_hash: string; chat_sessions_path: string; cli_session_ids: string | null; updated_at: number };

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    session = { session_id: 'session', workspace_hash: 'workspace', chat_sessions_path: 'C:/sessions', cli_session_ids: null, updated_at: 1 };
    scan.mockResolvedValue([{ path: 'C:/work/report.html', edited: true }]);
    postMessage = jest.fn();
    const provider = new SessionsSidebarProvider({} as never, {
      getSessions: () => [session],
      getWorkspaces: () => [{ hash: 'workspace', workspace_path: 'C:/work' }]
    } as never, {} as never, {} as never);
    provider.resolveWebviewView({
      webview: { postMessage, onDidReceiveMessage: (listener: typeof receive) => { receive = listener; } },
      onDidDispose: (listener: () => void) => { dispose = listener; },
      visible: false
    } as never);
  });

  afterEach(() => {
    dispose();
    jest.useRealTimers();
  });

  it('scans only on expansion and opens only a known file for the matching request', async () => {
    expect(scan).not.toHaveBeenCalled();
    receive({ type: 'loadSessionFiles', sessionId: 'session', requestId: '1' });
    await Promise.resolve();
    expect(scan).toHaveBeenCalledWith('session', 'C:/sessions', 'C:/work', null);
    expect(postMessage).toHaveBeenCalledWith({ type: 'sessionFiles', sessionId: 'session', requestId: '1', files: [{ path: 'C:/work/report.html', edited: true }] });
    receive({ type: 'openSessionFile', sessionId: 'session', requestId: 'stale', fileIndex: 0 });
    receive({ type: 'openSessionFile', sessionId: 'session', requestId: '1', fileIndex: 99 });
    receive({ type: 'openSessionFile', sessionId: 'session', requestId: '1', path: 'C:/evil.exe' });
    expect(openFile).not.toHaveBeenCalled();
    receive({ type: 'openSessionFile', sessionId: 'session', requestId: '1', fileIndex: 0 });
    expect(openFile).toHaveBeenCalledWith({ path: 'C:/work/report.html', edited: true });
    openFile.mockClear();
    session.updated_at++;
    receive({ type: 'openSessionFile', sessionId: 'session', requestId: '1', fileIndex: 0 });
    expect(openFile).not.toHaveBeenCalled();
  });

  it('rejects unknown sessions and returns a scan error for the requested branch', async () => {
    receive({ type: 'loadSessionFiles', sessionId: 'unknown', requestId: '1' });
    expect(scan).not.toHaveBeenCalled();
    scan.mockRejectedValueOnce(new Error('Missing session log'));
    receive({ type: 'loadSessionFiles', sessionId: 'session', requestId: '2' });
    await Promise.resolve();
    expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({
      type: 'sessionFiles', sessionId: 'session', requestId: '2', error: 'Could not load files: Missing session log'
    }));
  });

  it('opens only known chats and selects the resource kind from stored session data', () => {
    receive({ type: 'openChat', sessionId: 'unknown' });
    expect(openChatSession).not.toHaveBeenCalled();
    receive({ type: 'openChat', sessionId: 'session' });
    expect(openChatSession).toHaveBeenLastCalledWith('session', false);
    session.chat_sessions_path = '/home/me/.copilot/session-state/cli-123';
    receive({ type: 'openChat', sessionId: 'session' });
    expect(openChatSession).toHaveBeenLastCalledWith('session', true);
  });

  it('discards superseded scans and results after the sidebar is disposed', async () => {
    let finish!: (files: unknown[]) => void;
    scan.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    receive({ type: 'loadSessionFiles', sessionId: 'session', requestId: '1' });
    receive({ type: 'loadSessionFiles', sessionId: 'session', requestId: '2' });
    await Promise.resolve();
    finish([{ path: 'C:/old.html', edited: false }]);
    await Promise.resolve();
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ requestId: '1' }));
    scan.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    receive({ type: 'loadSessionFiles', sessionId: 'session', requestId: '3' });
    dispose();
    finish([]);
    await Promise.resolve();
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({ requestId: '3' }));
  });
});