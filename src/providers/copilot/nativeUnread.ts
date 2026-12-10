// Copilot session: bdd1e477-f80e-415a-92a3-e57bb2718d53; title: Filter unread chats
import { decodePinnedSessionId } from './nativePins';

interface CachedState {
  resource?: string;
  read?: number;
  archived?: boolean;
}

interface CachedSession {
  resource?: string;
  providerType?: string;
  archived?: boolean;
  timing?: { created?: number; lastRequestEnded?: number };
  children?: CachedSession[];
}

export interface HostChatRow {
  session_uri: string;
  chat_uri: string;
  parent_chat: string | null;
  origin: string | null;
  is_read: number | null;
  archived: number | null;
  provider_data?: string | null;
}

export function isVisibleHostChat(row: HostChatRow, byChat: ReadonlyMap<string, HostChatRow>): boolean {
  let current: HostChatRow | undefined = row;
  const seen = new Set<string>();
  while (current) {
    if (seen.has(current.chat_uri)) throw new Error('Circular agent-host chat ancestry');
    seen.add(current.chat_uri);
    if (current.origin) {
      const origin: unknown = JSON.parse(current.origin);
      if (typeof origin !== 'object' || origin === null) throw new Error('Invalid agent-host chat origin');
      if ('kind' in origin && origin.kind === 'tool') return false;
    }
    if (current.parent_chat && !byChat.has(current.parent_chat)) return false;
    current = current.parent_chat ? byChat.get(current.parent_chat) : undefined;
  }
  return true;
}

/** Reconstructs local chat state from VS Code's persisted session cache. */
export function unreadLocalSessions(modelJson: string, stateJson: string | null, baselineValue: string | null): Set<string> {
  const sessions: CachedSession[] = JSON.parse(modelJson);
  const states: CachedState[] = stateJson ? JSON.parse(stateJson) : [];
  if (!Array.isArray(sessions) || !Array.isArray(states)) throw new Error('Invalid VS Code session cache');
  const byResource = new Map(states.map(state => [state.resource, state]));
  const baseline = baselineValue === null ? null : Number(baselineValue);
  if (baseline !== null && !Number.isFinite(baseline)) throw new Error('Invalid VS Code read baseline');
  const unread = new Set<string>();

  function isUnread(session: CachedSession): boolean {
    const stored = session.resource ? byResource.get(session.resource) : undefined;
    if (stored?.archived ?? session.archived) return false;
    if (stored?.read === -1) return true;
    const activity = session.timing?.lastRequestEnded ?? session.timing?.created;
    if (typeof activity !== 'number' || (baseline === null && typeof stored?.read !== 'number')) return false;
    return Math.max(stored?.read ?? 0, baseline ?? 0) < activity - 2000;
  }

  for (const session of sessions) {
    if (session.providerType !== 'local' || typeof session.resource !== 'string') continue;
    const id = decodePinnedSessionId(session.resource);
    if (!id) continue;
    const hasUnread = (item: CachedSession): boolean =>
      isUnread(item) || (item.children ?? []).some(hasUnread);
    if (hasUnread(session)) unread.add(id);
  }
  return unread;
}

/** Uses visible chats, not tool-created subagents or their descendants. */
export function unreadHostSessions(rows: HostChatRow[]): Set<string> {
  const byChat = new Map(rows.map(row => [row.chat_uri, row]));
  const unread = new Set<string>();
  for (const row of rows) {
    if (row.is_read !== 0 || row.archived === 1 || !row.session_uri.startsWith('copilotcli:/')) continue;
    if (isVisibleHostChat(row, byChat)) unread.add(row.session_uri.slice('copilotcli:/'.length));
  }
  return unread;
}
