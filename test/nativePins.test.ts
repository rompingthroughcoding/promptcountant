import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  AGENT_SESSIONS_STATE_KEY,
  NativePinReader,
  listWorkspaceStateDbPaths,
  parsePinnedChatSessionIds
} from '../src/providers/copilot/nativePins';

const localResource = (sessionId: string): string =>
  'vscode-chat-session://local/' + Buffer.from(sessionId, 'utf8').toString('base64');

describe('parsePinnedChatSessionIds', () => {
  it('returns an empty set for missing, malformed, or non-array state', () => {
    expect(parsePinnedChatSessionIds(null)).toEqual(new Set());
    expect(parsePinnedChatSessionIds('{not json')).toEqual(new Set());
    expect(parsePinnedChatSessionIds('{"resource":"x"}')).toEqual(new Set());
  });

  it('ignores unpinned, unknown-provider, and undecodable resources', () => {
    const state = JSON.stringify([
      { resource: localResource('unpinned-id'), pinned: false, read: 1 },
      { resource: 'copilotcli:/0b7f3c9e-1111-2222-3333-444455556666', pinned: true },
      { resource: 'vscode-chat-session://local/', pinned: true },
      { resource: 'vscode-chat-session://local/' + Buffer.from('bad id!').toString('base64'), pinned: true },
      { resource: 'agent-host-copilotcli:/bad%20id', pinned: true },
      { resource: 'not a uri', pinned: true },
      { resource: 42, pinned: true },
      null
    ]);

    expect(parsePinnedChatSessionIds(state)).toEqual(new Set());
  });

  it('decodes base64 local chat ids and agent-host Copilot CLI session ids', () => {
    const state = JSON.stringify([
      { resource: localResource('b4b8c4b9-60a0-4197-bf05-c24ecb0a2f9b'), pinned: true, read: 1 },
      { resource: localResource('36370382-449b-445d-8178-e0087b1b3ec8'), pinned: true, archived: false },
      { resource: 'agent-host-copilotcli:/faa384e6-ec1c-44b2-9153-15308497e8d2', pinned: true }
    ]);

    expect(parsePinnedChatSessionIds(state)).toEqual(
      new Set([
        'b4b8c4b9-60a0-4197-bf05-c24ecb0a2f9b',
        '36370382-449b-445d-8178-e0087b1b3ec8',
        'faa384e6-ec1c-44b2-9153-15308497e8d2'
      ])
    );
  });
});

describe('listWorkspaceStateDbPaths', () => {
  it('lists a state.vscdb path for every workspace folder and skips missing roots', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-ws-root-'));
    try {
      fs.mkdirSync(path.join(root, 'hash-a'));
      fs.mkdirSync(path.join(root, 'hash-b'));
      fs.writeFileSync(path.join(root, 'not-a-folder.txt'), '');

      expect(listWorkspaceStateDbPaths([root, path.join(root, 'missing')]).sort()).toEqual([
        path.join(root, 'hash-a', 'state.vscdb'),
        path.join(root, 'hash-b', 'state.vscdb')
      ]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('NativePinReader', () => {
  let tmpDir: string;
  let firstStateDb: string;
  let secondStateDb: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-pins-test-'));
    firstStateDb = path.join(tmpDir, 'one.vscdb');
    secondStateDb = path.join(tmpDir, 'two.vscdb');
    fs.writeFileSync(firstStateDb, 'x');
    fs.writeFileSync(secondStateDb, 'x');
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('skips state databases that do not exist', () => {
    const readStateValue = jest.fn();
    const reader = new NativePinReader(readStateValue);

    expect(reader.getPinnedSessionIds([path.join(tmpDir, 'missing.vscdb')])).toEqual(new Set());
    expect(readStateValue).not.toHaveBeenCalled();
  });

  it('re-reads a state database only when its modification time changes', () => {
    let pinnedId = 'first-id';
    const readStateValue = jest.fn((_stateDbPath: string, key: string) => {
      expect(key).toBe(AGENT_SESSIONS_STATE_KEY);
      return JSON.stringify([{ resource: localResource(pinnedId), pinned: true }]);
    });
    const reader = new NativePinReader(readStateValue);

    expect(reader.getPinnedSessionIds([firstStateDb, firstStateDb])).toEqual(new Set(['first-id']));
    pinnedId = 'second-id';
    expect(reader.getPinnedSessionIds([firstStateDb])).toEqual(new Set(['first-id']));
    expect(readStateValue).toHaveBeenCalledTimes(1);

    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(firstStateDb, later, later);
    expect(reader.getPinnedSessionIds([firstStateDb])).toEqual(new Set(['second-id']));
    expect(readStateValue).toHaveBeenCalledTimes(2);
  });

  it('unions pins across workspaces and forgets deleted databases', () => {
    const reader = new NativePinReader(stateDbPath =>
      JSON.stringify([
        { resource: localResource(stateDbPath === firstStateDb ? 'first-id' : 'second-id'), pinned: true }
      ])
    );

    expect(reader.getPinnedSessionIds([firstStateDb, secondStateDb])).toEqual(
      new Set(['first-id', 'second-id'])
    );

    fs.rmSync(secondStateDb);
    expect(reader.getPinnedSessionIds([firstStateDb, secondStateDb])).toEqual(new Set(['first-id']));
  });

  it('reads every workspace state database under the workspaceStorage roots', () => {
    const workspaceDir = path.join(tmpDir, 'workspace-hash');
    fs.mkdirSync(workspaceDir);
    fs.writeFileSync(path.join(workspaceDir, 'state.vscdb'), 'x');
    const reader = new NativePinReader(
      () => JSON.stringify([{ resource: 'agent-host-copilotcli:/cli-session', pinned: true }]),
      [tmpDir]
    );

    expect(reader.getAllPinnedSessionIds()).toEqual(new Set(['cli-session']));
    expect(new NativePinReader(() => null).getAllPinnedSessionIds()).toEqual(new Set());
  });
});
