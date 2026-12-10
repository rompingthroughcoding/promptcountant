import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  AGENT_HOST_SESSIONS_SQL,
  AGENT_HOST_WORKSPACE_HASH_PREFIX,
  agentHostDbPathForWorkspaceStorage,
  cliSessionIdFromChatPath,
  cliMessageTimestamps,
  defaultCliSessionStateRoot,
  discoverAgentHostSessions,
  parseCliEventsFile,
  resolveAgentHostWorkspace
} from '../src/providers/copilot/agentHostSessions';

const event = (type: string, data: unknown, id: string, timestamp: string): string =>
  JSON.stringify({ type, data, id, timestamp });

const usage = (model: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  usage: { model, inputTokens: 1000, outputTokens: 50, cacheReadTokens: 800, duration: 200, ...extra }
});

describe('agentHostSessions', () => {
  it('finds sent messages even before usage exists, and ignores assistant events', () => {
    const raw = [
      event('user.message', { content: 'first' }, 'a', '2026-10-28T13:00:00Z'),
      event('assistant.message', {}, 'b', '2026-10-28T14:00:00Z'),
      event('user.message', { content: 'still running' }, 'c', '2026-10-28T15:00:00Z')
    ].join('\n');
    expect(cliMessageTimestamps(raw)).toEqual([Date.parse('2026-10-28T13:00:00Z'), Date.parse('2026-10-28T15:00:00Z')]);
  });
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-agent-host-test-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('paths', () => {
    it('derives agent-host.db beside workspaceStorage and the CLI session-state root', () => {
      const workspaceStorage = path.join('root', 'Code', 'User', 'workspaceStorage');
      expect(agentHostDbPathForWorkspaceStorage(workspaceStorage)).toBe(
        path.join('root', 'Code', 'User', 'globalStorage', 'agent-host.db')
      );
      expect(defaultCliSessionStateRoot()).toBe(path.join(os.homedir(), '.copilot', 'session-state'));
    });

    it('reads the CLI session id only from a session-state chat path', () => {
      expect(cliSessionIdFromChatPath(path.join('home', '.copilot', 'session-state', 'cli-123'))).toBe('cli-123');
      expect(cliSessionIdFromChatPath(path.join('ws', 'abc', 'chatSessions'))).toBeNull();
      expect(cliSessionIdFromChatPath(path.join('session-state', 'bad id'))).toBeNull();
      expect(cliSessionIdFromChatPath(null)).toBeNull();
    });
  });

  describe('discoverAgentHostSessions', () => {
    it('returns nothing when agent-host.db does not exist', () => {
      const query = jest.fn();
      expect(discoverAgentHostSessions(path.join(tmpDir, 'missing.db'), query)).toEqual([]);
      expect(query).not.toHaveBeenCalled();
    });

    it('groups chats by session, keeps valid sdk ids in chat order, and skips chat-backing sessions', () => {
      const dbPath = path.join(tmpDir, 'agent-host.db');
      fs.writeFileSync(dbPath, '');
      const payload = (data: Record<string, unknown>) => JSON.stringify({ data });
      const rows = [
        {
          session_uri: 'copilotcli:/session-a',
          start_time: 100,
          payload: payload({ summary: ' Story pinning ', workingDirectories: ['file:///tmp/repo'], modifiedTime: 500 }),
          provider_data: JSON.stringify({ sdkSessionId: 'sdk-default' })
        },
        {
          session_uri: 'copilotcli:/session-a',
          start_time: 100,
          payload: null,
          provider_data: JSON.stringify({ sdkSessionId: 'sdk-peer' })
        },
        { session_uri: 'copilotcli:/session-a', start_time: 100, payload: null, provider_data: JSON.stringify({ sdkSessionId: 'sdk-default' }) },
        { session_uri: 'copilotcli:/session-a', start_time: 100, payload: null, provider_data: JSON.stringify({ sdkSessionId: '../escape' }) },
        { session_uri: 'copilotcli:/session-b', start_time: null, payload: 'not json', provider_data: null },
        { session_uri: 'copilotcli:/backing', start_time: 1, payload: payload({ isChatBacking: true }), provider_data: null },
        { session_uri: 'other:/ignored', start_time: 1, payload: null, provider_data: null }
      ];
      const query = jest.fn().mockReturnValue(rows);

      const sessions = discoverAgentHostSessions(dbPath, query);

      expect(query).toHaveBeenCalledWith(dbPath, AGENT_HOST_SESSIONS_SQL);
      expect(sessions).toEqual([
        {
          sessionId: 'session-a',
          title: 'Story pinning',
          workingDirectory: path.normalize(process.platform === 'win32' ? 'tmp/repo' : '/tmp/repo'),
          startTime: 100,
          modifiedTime: 500,
          sdkSessionIds: ['sdk-default', 'sdk-peer']
        },
        {
          sessionId: 'session-b',
          title: null,
          workingDirectory: null,
          startTime: null,
          modifiedTime: null,
          sdkSessionIds: []
        }
      ]);
    });
  });

  describe('resolveAgentHostWorkspace', () => {
    const repoPath = path.join(os.tmpdir(), 'Repo');
    const known = [
      { hash: 'abc', display_name: 'Repo', workspace_path: repoPath },
      { hash: 'nopath', display_name: 'No path', workspace_path: null }
    ];

    it('reuses an existing workspace for the same folder', () => {
      const candidate = process.platform === 'win32' ? repoPath.toUpperCase() + '\\' : repoPath + '/';
      expect(resolveAgentHostWorkspace(candidate, known)).toEqual({
        workspace: { hash: 'abc', displayName: 'Repo', workspacePath: repoPath },
        isNew: false
      });
    });

    it('creates a synthetic workspace for an unknown folder', () => {
      const folder = path.join(os.tmpdir(), 'Other');
      const { workspace, isNew } = resolveAgentHostWorkspace(folder, known);
      expect(isNew).toBe(true);
      expect(workspace.hash.startsWith(AGENT_HOST_WORKSPACE_HASH_PREFIX)).toBe(true);
      expect(workspace.displayName).toBe('Other');
      expect(workspace.workspacePath).toBe(folder);
    });

    it('groups sessions without a working folder together', () => {
      expect(resolveAgentHostWorkspace(null, known)).toEqual({
        workspace: { hash: 'agent-host:(no folder)', displayName: 'Copilot CLI (no folder)', workspacePath: null },
        isNew: true
      });
    });
  });

  describe('parseCliEventsFile', () => {
    it('returns no turns when the events log cannot be read', () => {
      expect(parseCliEventsFile(path.join(tmpDir, 'missing.jsonl'), 'session', 'sdk')).toEqual([]);
    });

    it('sums usage records per user prompt and model, marking auto-routed calls', () => {
      const eventsPath = path.join(tmpDir, 'events.jsonl');
      fs.writeFileSync(
        eventsPath,
        [
          event('session.start', { sessionId: 'sdk' }, 'e0', '2026-10-28T13:00:00.000Z'),
          event('session.usage_record', usage('gpt-5.4-nano', { isAuto: false }), 'e1', '2026-10-28T13:00:01.000Z'),
          event('user.message', { content: 'first prompt' }, 'u1', '2026-10-28T13:00:05.000Z'),
          event('session.usage_record', usage('gpt-6-luna', { isAuto: true }), 'e2', '2026-10-28T13:00:06.000Z'),
          event('session.usage_record', usage('gpt-6-luna', { isAuto: true, inputTokens: 2000 }), 'e3', '2026-10-28T13:00:07.000Z'),
          event('tool.execution_start', { toolName: 'grep' }, 'e4', '2026-10-28T13:00:08.000Z'),
          event('user.message', { content: 42 }, 'u2', '2026-10-28T13:01:00.000Z'),
          event('session.usage_record', usage('claude-opus-5.5', { outputTokens: -1, duration: 'x' }), 'e5', '2026-10-28T13:01:01.000Z'),
          event('session.usage_record', { usage: { inputTokens: 5 } }, 'e6', '2026-10-28T13:01:02.000Z'),
          '{"type":"session.usage_record", broken',
          ''
        ].join('\n')
      );

      const turns = parseCliEventsFile(eventsPath, 'agent-host-id', 'sdk');

      expect(turns).toEqual([
        {
          requestId: 'sdk:session-start:gpt-5.4-nano',
          sessionId: 'agent-host-id',
          timestamp: Date.parse('2026-10-28T13:00:01.000Z'),
          modelId: 'copilot/gpt-5.4-nano',
          resolvedModel: null,
          completionTokens: 50,
          estimatedPromptTokens: 1000,
          cacheEligibleTokens: 800,
          elapsedMs: 200,
          messageText: '',
          isCompleted: true,
          estimatedCost: null
        },
        {
          requestId: 'sdk:u1:gpt-6-luna:auto',
          sessionId: 'agent-host-id',
          timestamp: Date.parse('2026-10-28T13:00:05.000Z'),
          modelId: 'copilot/auto',
          resolvedModel: 'gpt-6-luna',
          completionTokens: 100,
          estimatedPromptTokens: 3000,
          cacheEligibleTokens: 1600,
          elapsedMs: 400,
          messageText: 'first prompt',
          isCompleted: true,
          estimatedCost: null
        },
        {
          requestId: 'sdk:u2:claude-opus-5.5',
          sessionId: 'agent-host-id',
          timestamp: Date.parse('2026-10-28T13:01:00.000Z'),
          modelId: 'copilot/claude-opus-5.5',
          resolvedModel: null,
          completionTokens: 0,
          estimatedPromptTokens: 1000,
          cacheEligibleTokens: 800,
          elapsedMs: 0,
          messageText: '',
          isCompleted: true,
          estimatedCost: null
        }
      ]);
    });
  });
});
