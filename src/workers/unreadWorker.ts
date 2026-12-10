// Copilot session: bdd1e477-f80e-415a-92a3-e57bb2718d53; title: Filter unread chats
import * as fs from 'fs';
import * as path from 'path';
import { parentPort, workerData } from 'worker_threads';
import { agentHostDbPathForWorkspaceStorage } from '../providers/copilot/agentHostSessions';
import { cliMessageTimestamps, cliSessionIdFromChatPath } from '../providers/copilot/agentHostSessions';
import { chatMessageTimestamps, resolveSessionFilePath } from '../providers/copilot/chatSessionsParser';
import { listWorkspaceStateDbPaths } from '../providers/copilot/nativePins';
import { HostChatRow, isVisibleHostChat, unreadHostSessions, unreadLocalSessions } from '../providers/copilot/nativeUnread';

interface SqliteDb {
  prepare(sql: string): { all(): Record<string, unknown>[] };
  close(): void;
}
interface SqliteModule {
  DatabaseSync: new (filename: string, options: { readOnly: boolean }) => SqliteDb;
}
interface WorkerInput { workspaceStoragePaths: string[] }

const port = parentPort!;
const roots = (workerData as WorkerInput).workspaceStoragePaths;
const cache = new Map<string, { fingerprint: string; ids: string[] }>();
const hostChats = new Map<string, HostChatRow[]>();
const messageCache = new Map<string, { fingerprint: string; timestamps: number[] }>();
let messageSessions: { sessionId: string; chatSessionsPath: string }[] = [];
let messageFilterEnabled = false;
let DatabaseSync: SqliteModule['DatabaseSync'];
try {
  DatabaseSync = (require('node:sqlite') as SqliteModule).DatabaseSync;
} catch (error) {
  port.postMessage({ error: `Unread filtering requires a VS Code runtime with node:sqlite: ${String(error)}` });
  port.close();
}

function fingerprint(filename: string): string | null {
  try {
    const stat = fs.statSync(filename);
    let wal = '';
    try {
      const journal = fs.statSync(filename + '-wal');
      wal = `${journal.mtimeMs}:${journal.size}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    return `${stat.mtimeMs}:${stat.size}:${wal}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

function load(filename: string, host: boolean): string[] {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    if (host) {
      const rows = db.prepare(`SELECT s.session_uri, c.chat_uri, c.parent_chat, c.origin,
          c.provider_data, CASE WHEN c.parent_chat IS NULL AND c.origin IS NULL
            THEN COALESCE(c.is_read, json_extract(s.payload, '$.data.isRead'))
            ELSE c.is_read END AS is_read, c.archived
        FROM sessions_v2 s JOIN chats_v2 c ON c.owner_session_uri = s.session_uri
        WHERE s.provider = 'copilotcli' AND COALESCE(s.is_chat_backing, 0) = 0
          AND COALESCE(c.tombstoned, 0) = 0`).all().map(row => {
        if (typeof row.session_uri !== 'string' || typeof row.chat_uri !== 'string' ||
          (row.parent_chat !== null && typeof row.parent_chat !== 'string') ||
          (row.origin !== null && typeof row.origin !== 'string') ||
          (row.provider_data !== null && typeof row.provider_data !== 'string') ||
          (row.is_read !== null && typeof row.is_read !== 'number') ||
          (row.archived !== null && typeof row.archived !== 'number')) {
          throw new Error('Invalid agent-host chat state');
        }
        return {
          session_uri: row.session_uri, chat_uri: row.chat_uri, parent_chat: row.parent_chat,
          origin: row.origin, is_read: row.is_read, archived: row.archived, provider_data: row.provider_data
        } satisfies HostChatRow;
      });
      hostChats.set(filename, rows);
      return [...unreadHostSessions(rows)];
    }
    const rows = db.prepare(`SELECT key, value FROM ItemTable WHERE key IN
      ('agentSessions.model.cache', 'agentSessions.state.cache', 'agentSessions.readDateBaseline2')`).all();
    const values = new Map(rows.map(row => [row.key, row.value]));
    const model = values.get('agentSessions.model.cache');
    if (typeof model !== 'string') return [];
    const state = values.get('agentSessions.state.cache');
    const baseline = values.get('agentSessions.readDateBaseline2');
    return [...unreadLocalSessions(model, typeof state === 'string' ? state : null,
      typeof baseline === 'string' ? baseline : null)];
  } finally {
    db.close();
  }
}

function getMessageTimestamps(filename: string, cli: boolean): number[] {
  const version = fingerprint(filename);
  if (version === null) {
    messageCache.delete(filename);
    throw new Error('Session log not found');
  }
  let cached = messageCache.get(filename);
  if (!cached || cached.fingerprint !== version) {
    const raw = fs.readFileSync(filename, 'utf8');
    cached = { fingerprint: version, timestamps: cli ? cliMessageTimestamps(raw) : chatMessageTimestamps(raw, filename.endsWith('.json')) };
    messageCache.set(filename, cached);
  }
  return cached.timestamps;
}

function refresh(): void {
  const unread = new Set<string>();
  const errors: string[] = [];
  const hosts = new Set(roots.map(agentHostDbPathForWorkspaceStorage));
  const files = new Set([...listWorkspaceStateDbPaths(roots), ...hosts]);
  for (const filename of files) {
    try {
      const version = fingerprint(filename);
      if (version === null) {
        cache.delete(filename);
        hostChats.delete(filename);
        continue;
      }
      let entry = cache.get(filename);
      if (!entry || entry.fingerprint !== version) {
        entry = { fingerprint: version, ids: load(filename, hosts.has(filename)) };
        cache.set(filename, entry);
      }
      entry.ids.forEach(id => unread.add(id));
    } catch (error) {
      cache.delete(filename);
      hostChats.delete(filename);
      errors.push(`${path.basename(filename)}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const messages: Record<string, number[]> = {};
  const messageErrors: string[] = [];
  if (messageFilterEnabled) {
    messageErrors.push(...errors);
    const hostSessionChats = new Map<string, Set<string>>();
    for (const rows of hostChats.values()) {
      try {
        const byChat = new Map(rows.map(row => [row.chat_uri, row]));
        for (const row of rows) {
          if (!row.session_uri.startsWith('copilotcli:/') || !row.provider_data || !isVisibleHostChat(row, byChat)) continue;
          const data = JSON.parse(row.provider_data) as { sdkSessionId?: unknown };
          if (typeof data.sdkSessionId !== 'string' || !/^[\w-]+$/.test(data.sdkSessionId)) continue;
          const id = row.session_uri.slice('copilotcli:/'.length);
          const chats = hostSessionChats.get(id) ?? new Set<string>();
          chats.add(data.sdkSessionId);
          hostSessionChats.set(id, chats);
        }
      } catch (error) {
        messageErrors.push(`Agent-host chat metadata: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    for (const session of messageSessions) {
      try {
        const cliId = cliSessionIdFromChatPath(session.chatSessionsPath);
        let filenames: string[];
        if (cliId) {
          const ids = new Set<string>([cliId]);
          for (const id of hostSessionChats.get(session.sessionId) ?? []) ids.add(id);
          filenames = [...ids].map(id => path.join(path.dirname(session.chatSessionsPath), id, 'events.jsonl'));
        } else {
          filenames = [resolveSessionFilePath(session.chatSessionsPath, session.sessionId)];
        }
        const timestamps: number[] = [];
        for (const filename of filenames) {
          try {
            timestamps.push(...getMessageTimestamps(filename, !!cliId));
          } catch (error) {
            messageErrors.push(`${session.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        messages[session.sessionId] = timestamps;
      } catch (error) {
        messageErrors.push(`${session.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  port.postMessage({
    ids: [...unread], error: errors.length ? errors.join('; ') : null,
    messages, messageError: messageErrors.length ? messageErrors.join('; ') : null
  });
}

if (DatabaseSync!) {
  port.on('message', (message: { enabled: boolean; sessions: typeof messageSessions }) => {
    messageFilterEnabled = message.enabled;
    messageSessions = message.sessions;
    refresh();
  });
  refresh();
  setInterval(refresh, 5000);
}
