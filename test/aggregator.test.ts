import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import initSqlJs from 'sql.js';
import { runAggregation } from '../src/workers/aggregator';
import { PromptAnalyzerDb } from '../src/storage/database';
import { WorkerMessage } from '../src/types';

jest.mock('../src/pricing/PricingService', () => ({
  refreshPricingCache: jest.fn().mockResolvedValue(undefined),
  calculateTurnCost: jest.fn().mockReturnValue(1.5)
}));

describe('runAggregation with agent-host Copilot CLI sessions', () => {
  let tmpDir: string;
  let workspaceStorage: string;
  let dbPath: string;
  let cliSessionStateRoot: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-aggregator-test-'));
    const userDir = path.join(tmpDir, 'Code', 'User');
    workspaceStorage = path.join(userDir, 'workspaceStorage');
    fs.mkdirSync(workspaceStorage, { recursive: true });
    fs.mkdirSync(path.join(userDir, 'globalStorage'), { recursive: true });
    dbPath = path.join(tmpDir, 'promptcountant.db');

    const home = path.join(tmpDir, 'home');
    cliSessionStateRoot = path.join(home, '.copilot', 'session-state');
    const sdkDir = path.join(cliSessionStateRoot, 'sdk-1');
    fs.mkdirSync(sdkDir, { recursive: true });
    fs.writeFileSync(
      path.join(sdkDir, 'events.jsonl'),
      [
        JSON.stringify({ type: 'user.message', id: 'u1', timestamp: '2026-10-28T13:00:00.000Z', data: { content: 'hello' } }),
        JSON.stringify({
          type: 'session.usage_record',
          id: 'r1',
          timestamp: '2026-10-28T13:00:02.000Z',
          data: { usage: { model: 'claude-opus-5.5', inputTokens: 100, outputTokens: 10, cacheReadTokens: 60, duration: 5 } }
        })
      ].join('\n')
    );

    const SQL = await initSqlJs({
      locateFile: () => path.join(__dirname, '..', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm')
    });
    const agentHostDb = new SQL.Database();
    agentHostDb.run(`CREATE TABLE sessions_v2 (session_uri TEXT, provider TEXT, start_time INTEGER, is_chat_backing INTEGER, payload TEXT)`);
    agentHostDb.run(`CREATE TABLE chats_v2 (owner_session_uri TEXT, chat_order INTEGER, provider_data TEXT, tombstoned INTEGER)`);
    const folderUri = 'file:///' + path.join(tmpDir, 'Repo').replace(/\\/g, '/').replace(/^\//, '');
    agentHostDb.run(`INSERT INTO sessions_v2 VALUES (?, 'copilotcli', 1000, 0, ?)`, [
      'copilotcli:/host-1',
      JSON.stringify({ data: { summary: 'CLI pinned session', workingDirectories: [folderUri], modifiedTime: 2000 } })
    ]);
    agentHostDb.run(`INSERT INTO sessions_v2 VALUES ('copilotcli:/no-log', 'copilotcli', 1000, 0, NULL)`);
    agentHostDb.run(`INSERT INTO chats_v2 VALUES ('copilotcli:/host-1', 0, ?, 0)`, [JSON.stringify({ sdkSessionId: 'sdk-1' })]);
    agentHostDb.run(`INSERT INTO chats_v2 VALUES ('copilotcli:/no-log', 0, ?, 0)`, [JSON.stringify({ sdkSessionId: 'sdk-missing' })]);
    fs.writeFileSync(path.join(userDir, 'globalStorage', 'agent-host.db'), Buffer.from(agentHostDb.export()));
    agentHostDb.close();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('stores agent-host sessions with priced turns and skips them when unchanged', async () => {
    const firstRun: WorkerMessage[] = [];
    await runAggregation(dbPath, [workspaceStorage], msg => firstRun.push(msg), () => false, cliSessionStateRoot);

    expect(firstRun.filter(m => m.type === 'session_added')).toHaveLength(1);
    expect(firstRun[firstRun.length - 1]).toEqual({
      type: 'complete',
      payload: { workspacesFound: 0, sessionsFound: 2, sessionsProcessed: 2, turnsProcessed: 1 }
    });

    const db = await PromptAnalyzerDb.create(dbPath);
    try {
      const [workspace] = db.getWorkspaces();
      expect(workspace.display_name).toBe('Repo');
      const [session] = db.getSessions(workspace.hash);
      expect(session).toMatchObject({
        session_id: 'host-1',
        display_name: 'CLI pinned session',
        total_turns: 1,
        total_cost: 1.5,
        created_at: 1000,
        updated_at: Date.parse('2026-10-28T13:00:00.000Z'),
        telemetry_disabled: 0
      });
      expect(session.chat_sessions_path).toBe(path.join(cliSessionStateRoot, 'sdk-1'));
      expect(db.getTurns('host-1')).toEqual([
        expect.objectContaining({
          model_id: 'copilot/claude-opus-5.5',
          estimated_prompt_tokens: 100,
          cache_eligible_tokens: 60,
          completion_tokens: 10,
          message_text: 'hello',
          estimated_cost: 1.5
        })
      ]);
    } finally {
      db.close();
    }

    const secondRun: WorkerMessage[] = [];
    await runAggregation(dbPath, [workspaceStorage], msg => secondRun.push(msg), () => false, cliSessionStateRoot);
    expect(secondRun.filter(m => m.type === 'session_added')).toHaveLength(0);
  });
});
