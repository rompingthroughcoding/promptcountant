// Copilot session: bee2d674-07fe-44c8-aa64-50f0560ce9d4; title: Copilot Story Pinning
import * as fs from 'fs';
import * as path from 'path';

/**
 * VS Code's Agent Sessions view persists pin/archive/read state per workspace
 * in `<workspaceStorage>/<hash>/state.vscdb` → ItemTable key below, as a JSON
 * array of `{ resource, pinned, archived, read }`.
 */
export const AGENT_SESSIONS_STATE_KEY = 'agentSessions.state.cache';

const LOCAL_CHAT_SESSION_SCHEME = 'vscode-chat-session:';
const AGENT_HOST_CLI_SESSION_SCHEME = 'agent-host-copilotcli:';

export type StateValueReader = (stateDbPath: string, key: string) => string | null;

interface AgentSessionStateEntry {
  resource?: unknown;
  pinned?: unknown;
}

/**
 * Extracts the session ids pinned in VS Code from an
 * `agentSessions.state.cache` value. Local chat sessions use resources like
 * `vscode-chat-session://local/<base64(sessionId)>`; agent-host Copilot CLI
 * sessions use `agent-host-copilotcli:/<sessionId>`. Other providers are ignored.
 */
export function parsePinnedChatSessionIds(stateCacheJson: string | null): Set<string> {
  const pinned = new Set<string>();
  if (!stateCacheJson) return pinned;

  let entries: unknown;
  try {
    entries = JSON.parse(stateCacheJson);
  } catch {
    return pinned;
  }
  if (!Array.isArray(entries)) return pinned;

  for (const entry of entries as AgentSessionStateEntry[]) {
    if (entry?.pinned !== true || typeof entry.resource !== 'string') continue;
    const sessionId = decodePinnedSessionId(entry.resource);
    if (sessionId) pinned.add(sessionId);
  }
  return pinned;
}

export function decodePinnedSessionId(resource: string): string | null {
  let url: URL;
  try {
    url = new URL(resource);
  } catch {
    return null;
  }

  let pathId: string;
  try {
    pathId = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  } catch {
    return null;
  }
  if (!pathId) return null;
  let sessionId: string;
  if (url.protocol === LOCAL_CHAT_SESSION_SCHEME) {
    sessionId = Buffer.from(pathId, 'base64').toString('utf8');
  } else if (url.protocol === AGENT_HOST_CLI_SESSION_SCHEME) {
    sessionId = pathId;
  } else {
    return null;
  }
  return /^[\w-]+$/.test(sessionId) ? sessionId : null;
}

/** Every workspace's `state.vscdb` under the given workspaceStorage roots. */
export function listWorkspaceStateDbPaths(workspaceStoragePaths: string[]): string[] {
  return workspaceStoragePaths.flatMap(root => {
    try {
      return fs
        .readdirSync(root, { withFileTypes: true })
        .filter(entry => entry.isDirectory())
        .map(entry => path.join(root, entry.name, 'state.vscdb'));
    } catch {
      return [];
    }
  });
}

/**
 * Reads VS Code's native session pins across workspace state databases,
 * re-reading a database only when its modification time changes.
 */
export class NativePinReader {
  private readonly cache = new Map<string, { mtimeMs: number; pinnedIds: Set<string> }>();

  constructor(
    private readonly readStateValue: StateValueReader,
    private readonly workspaceStoragePaths: string[] = []
  ) {}

  /** Pins across every workspace under the configured workspaceStorage roots. */
  getAllPinnedSessionIds(): Set<string> {
    return this.getPinnedSessionIds(listWorkspaceStateDbPaths(this.workspaceStoragePaths));
  }

  getPinnedSessionIds(stateDbPaths: Iterable<string>): Set<string> {
    const pinnedIds = new Set<string>();
    for (const stateDbPath of new Set(stateDbPaths)) {
      let mtimeMs: number;
      try {
        mtimeMs = fs.statSync(stateDbPath).mtimeMs;
      } catch {
        this.cache.delete(stateDbPath);
        continue;
      }

      let cached = this.cache.get(stateDbPath);
      if (!cached || cached.mtimeMs !== mtimeMs) {
        cached = {
          mtimeMs,
          pinnedIds: parsePinnedChatSessionIds(this.readStateValue(stateDbPath, AGENT_SESSIONS_STATE_KEY))
        };
        this.cache.set(stateDbPath, cached);
      }
      cached.pinnedIds.forEach(id => pinnedIds.add(id));
    }
    return pinnedIds;
  }
}
