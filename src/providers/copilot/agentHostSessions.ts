// Copilot session: bee2d674-07fe-44c8-aa64-50f0560ce9d4; title: Copilot Story Pinning
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DbWorkspace, TurnInfo, WorkspaceInfo } from '../../types';
import { leafName, resolveWorkspaceFolderUri } from '../../utils/pathUtils';

/**
 * Copilot CLI sessions run through VS Code's agent host ("Agents" sessions)
 * are catalogued in `<User>/globalStorage/agent-host.db` and their model
 * calls are logged by the Copilot CLI SDK in
 * `~/.copilot/session-state/<sdkSessionId>/events.jsonl`.
 */
export const AGENT_HOST_SESSION_URI_PREFIX = 'copilotcli:/';
export const AGENT_HOST_WORKSPACE_HASH_PREFIX = 'agent-host:';
export const CLI_EVENTS_FILE = 'events.jsonl';

const SESSION_START_GROUP = 'session-start';

export type ExternalDbQuery = <T>(dbPath: string, sql: string) => T[];

export interface AgentHostSession {
  /** Agent-host session id; matches VS Code's `agent-host-copilotcli:/<id>` pin resources. */
  sessionId: string;
  title: string | null;
  workingDirectory: string | null;
  startTime: number | null;
  modifiedTime: number | null;
  /** CLI SDK session ids of the session's chats, default chat first. */
  sdkSessionIds: string[];
}

interface AgentHostSessionRow {
  session_uri: string;
  start_time: number | null;
  payload: string | null;
  provider_data: string | null;
}

interface SessionPayload {
  data?: {
    summary?: unknown;
    workingDirectories?: unknown;
    modifiedTime?: unknown;
    isChatBacking?: unknown;
  };
}

export const AGENT_HOST_SESSIONS_SQL = `
  SELECT s.session_uri, s.start_time, s.payload, c.provider_data
  FROM sessions_v2 s
  LEFT JOIN chats_v2 c
    ON c.owner_session_uri = s.session_uri AND COALESCE(c.tombstoned, 0) = 0
  WHERE s.provider = 'copilotcli' AND COALESCE(s.is_chat_backing, 0) = 0
  ORDER BY s.session_uri, c.chat_order`;

export function agentHostDbPathForWorkspaceStorage(workspaceStoragePath: string): string {
  return path.join(path.dirname(workspaceStoragePath), 'globalStorage', 'agent-host.db');
}

export function defaultCliSessionStateRoot(): string {
  return path.join(os.homedir(), '.copilot', 'session-state');
}

/**
 * Agent-host sessions store their CLI session-state folder
 * (`.../session-state/<cliSessionId>`) as the chat path; returns that CLI
 * session id, or null for regular chat sessions.
 */
export function cliSessionIdFromChatPath(chatSessionsPath: string | null | undefined): string | null {
  if (!chatSessionsPath) return null;
  const folder = path.basename(chatSessionsPath);
  return path.basename(path.dirname(chatSessionsPath)) === 'session-state' && /^[\w-]+$/.test(folder)
    ? folder
    : null;
}

/** Lists the agent host's Copilot CLI sessions, skipping chat-backing sessions. */
export function discoverAgentHostSessions(
  agentHostDbPath: string,
  queryExternalDb: ExternalDbQuery
): AgentHostSession[] {
  if (!fs.existsSync(agentHostDbPath)) return [];

  const sessions = new Map<string, AgentHostSession>();
  for (const row of queryExternalDb<AgentHostSessionRow>(agentHostDbPath, AGENT_HOST_SESSIONS_SQL)) {
    if (!row.session_uri?.startsWith(AGENT_HOST_SESSION_URI_PREFIX)) continue;
    const sessionId = row.session_uri.slice(AGENT_HOST_SESSION_URI_PREFIX.length);

    let session = sessions.get(sessionId);
    if (!session) {
      const payload = parseJson<SessionPayload>(row.payload)?.data;
      if (payload?.isChatBacking === true) continue;
      const workingDirectories = Array.isArray(payload?.workingDirectories) ? payload.workingDirectories : [];
      session = {
        sessionId,
        title: typeof payload?.summary === 'string' && payload.summary.trim() ? payload.summary.trim() : null,
        workingDirectory: toFsPath(workingDirectories[0]),
        startTime: typeof row.start_time === 'number' ? row.start_time : null,
        modifiedTime: typeof payload?.modifiedTime === 'number' ? payload.modifiedTime : null,
        sdkSessionIds: []
      };
      sessions.set(sessionId, session);
    }

    const sdkSessionId = parseJson<{ sdkSessionId?: unknown }>(row.provider_data)?.sdkSessionId;
    if (typeof sdkSessionId === 'string' && /^[\w-]+$/.test(sdkSessionId) && !session.sdkSessionIds.includes(sdkSessionId)) {
      session.sdkSessionIds.push(sdkSessionId);
    }
  }
  return [...sessions.values()];
}

/**
 * Maps a session's working directory onto an existing Promptcountant
 * workspace (same folder, case-insensitive on Windows); otherwise returns a
 * synthetic workspace keyed by the folder path.
 */
export function resolveAgentHostWorkspace(
  workingDirectory: string | null,
  knownWorkspaces: Pick<DbWorkspace, 'hash' | 'display_name' | 'workspace_path'>[]
): { workspace: WorkspaceInfo; isNew: boolean } {
  if (workingDirectory) {
    const target = comparablePath(workingDirectory);
    const match = knownWorkspaces.find(w => w.workspace_path && comparablePath(w.workspace_path) === target);
    if (match) {
      return {
        workspace: { hash: match.hash, displayName: match.display_name, workspacePath: match.workspace_path },
        isNew: false
      };
    }
    return {
      workspace: {
        hash: AGENT_HOST_WORKSPACE_HASH_PREFIX + target,
        displayName: leafName(workingDirectory),
        workspacePath: workingDirectory
      },
      isNew: true
    };
  }
  return {
    workspace: { hash: AGENT_HOST_WORKSPACE_HASH_PREFIX + '(no folder)', displayName: 'Copilot CLI (no folder)', workspacePath: null },
    isNew: true
  };
}

/**
 * Converts a CLI events log into Promptcountant turns: one turn per user
 * prompt and model, summing that prompt's `session.usage_record` model calls.
 * `inputTokens` already includes cache reads, so cache reads become the
 * cache-eligible share of the prompt tokens.
 */
export function parseCliEventsFile(
  eventsPath: string,
  sessionId: string,
  sdkSessionId: string
): TurnInfo[] {
  let content: string;
  try {
    content = fs.readFileSync(eventsPath, 'utf8');
  } catch {
    return [];
  }

  const turns = new Map<string, TurnInfo>();
  let currentPrompt = { id: SESSION_START_GROUP, text: '', timestamp: 0 };

  for (const line of content.split('\n')) {
    const header = line.slice(0, 64);
    const isUserMessage = header.includes('"type":"user.message"');
    const isUsageRecord = header.includes('"type":"session.usage_record"');
    if (!isUserMessage && !isUsageRecord) continue;

    const event = parseJson<CliEvent>(line);
    if (!event) continue;
    const timestamp = Date.parse(event.timestamp ?? '') || 0;

    if (isUserMessage) {
      const promptText = event.data?.content;
      currentPrompt = {
        id: event.id ?? `${SESSION_START_GROUP}-${turns.size}`,
        text: typeof promptText === 'string' ? promptText : '',
        timestamp
      };
      continue;
    }

    const usage = event.data?.usage;
    if (!usage || typeof usage.model !== 'string' || !usage.model) continue;
    const isAuto = usage.isAuto === true;
    const requestId = `${sdkSessionId}:${currentPrompt.id}:${usage.model}${isAuto ? ':auto' : ''}`;

    let turn = turns.get(requestId);
    if (!turn) {
      turn = {
        requestId,
        sessionId,
        timestamp: currentPrompt.timestamp || timestamp,
        modelId: isAuto ? 'copilot/auto' : `copilot/${usage.model}`,
        resolvedModel: isAuto ? usage.model : null,
        completionTokens: 0,
        estimatedPromptTokens: 0,
        cacheEligibleTokens: 0,
        elapsedMs: 0,
        messageText: currentPrompt.text,
        isCompleted: true,
        estimatedCost: null
      };
      turns.set(requestId, turn);
    }
    turn.completionTokens = (turn.completionTokens ?? 0) + toCount(usage.outputTokens);
    turn.estimatedPromptTokens = (turn.estimatedPromptTokens ?? 0) + toCount(usage.inputTokens);
    turn.cacheEligibleTokens += toCount(usage.cacheReadTokens);
    turn.elapsedMs = (turn.elapsedMs ?? 0) + toCount(usage.duration);
  }
  return [...turns.values()];
}

interface CliEvent {
  id?: string;
  timestamp?: string;
  data?: {
    content?: unknown;
    usage?: {
      model?: unknown;
      isAuto?: unknown;
      inputTokens?: unknown;
      outputTokens?: unknown;
      cacheReadTokens?: unknown;
      duration?: unknown;
    };
  };
}

export function cliMessageTimestamps(raw: string): number[] {
  const timestamps: number[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const event = parseJson<CliEvent & { type?: string }>(line);
    if (event?.type !== 'user.message' || !event.timestamp) continue;
    const timestamp = Date.parse(event.timestamp);
    if (Number.isFinite(timestamp)) timestamps.push(timestamp);
  }
  return timestamps;
}

function toCount(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function toFsPath(uri: unknown): string | null {
  if (typeof uri !== 'string' || !uri) return null;
  try {
    return uri.startsWith('file:') ? resolveWorkspaceFolderUri(uri) : path.normalize(uri);
  } catch {
    return null;
  }
}

function comparablePath(fsPath: string): string {
  const normalized = path.normalize(fsPath).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function parseJson<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
