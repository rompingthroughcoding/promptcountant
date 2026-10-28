# Agent-Host Copilot CLI Sessions

VS Code can run chats through the Copilot CLI "agent host" instead of the classic chat engine. Those sessions do not write `workspaceStorage/<hash>/chatSessions/*.jsonl` files, so Promptcountant reads them from two other places. Parsing lives in [agentHostSessions.ts](../src/providers/copilot/agentHostSessions.ts); the scan step is in [aggregator.ts](../src/workers/aggregator.ts).

## Discovery: `agent-host.db`

`<User>/globalStorage/agent-host.db` (beside `workspaceStorage`) is VS Code's catalog of agent-host sessions:

| Table | Used for |
| --- | --- |
| `sessions_v2` (`provider = 'copilotcli'`) | Session id (`copilotcli:/<id>`), `start_time`, and `payload.data` → `summary` (title), `workingDirectories[0]`, `modifiedTime`, `isChatBacking` |
| `chats_v2` (not `tombstoned`, ordered by `chat_order`) | `provider_data.sdkSessionId` — the Copilot CLI session id for each chat in the session |

Chat-backing sessions are skipped. The agent-host id is stored as Promptcountant's `session_id`, which is the id VS Code uses for pins (`agent-host-copilotcli:/<id>`; see [ordering and pins](ordering-and-pinning.md)). The file is read into a throwaway in-memory sql.js database (`PromptAnalyzerDb.queryExternalDb`), never opened for writing.

`agentSessionData/<id>/session.db` also exists per session, but its `turn_usage` table holds only one model call per user turn, so it undercounts and is not used.

## Usage: Copilot CLI `events.jsonl`

Each chat's model calls are logged in `~/.copilot/session-state/<sdkSessionId>/events.jsonl`. Promptcountant reads two event types:

- `user.message` — starts a new prompt group (`data.content` becomes the turn's message text).
- `session.usage_record` — one per model call: `data.usage.model`, `inputTokens` (includes cache reads), `outputTokens`, `cacheReadTokens`, `duration`, `isAuto`.

Usage records are summed into **one turn per user prompt and model**. Auto-routed calls are stored as `copilot/auto` with the routed model in `resolved_model`, so the existing pricing (including the Auto discount) applies. `inputTokens` becomes prompt tokens and `cacheReadTokens` the cache-eligible share. Sessions without an events log on disk are skipped.

## Storage and refresh

- **Workspace:** the working folder is matched (case-insensitive on Windows) to an existing workspace's folder; otherwise a workspace keyed `agent-host:<folder>` is created.
- **Chat path:** `chat_sessions_path` is the CLI session-state folder, so *Reveal in Explorer* and *Open in Code* resolve to its `events.jsonl`. The folder name is the Copilot CLI session ID (`cliSessionIdFromChatPath`), which the sidebar tooltip, filter, **Copy CLI Session ID** menu item, and details header show next to the agent-host session ID.
- **Change detection:** `processed_files` is keyed `copilotcli:/<id>` with the newest of the events-log mtimes and the catalog `modifiedTime`; unchanged sessions are skipped on later scans.
- Like regular chats, agent-host sessions are scanned on startup and on **Clear Database & Re-scan All Sessions**.
