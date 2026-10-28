# Session Ordering and Pins

The Promptcountant sidebar orders workspace groups by the most recently modified Copilot chat file. Within a workspace, sessions pinned in VS Code appear first (marked 📌); remaining sessions are ordered by their chat-file modification time, newest first. If a chat file has not been processed yet, its session timestamps provide the fallback ordering. A workspace group containing a pinned session is shown before groups without pins.

## Where the pins come from

Pins are VS Code's own: right-click a session in VS Code's Chat sessions view and choose **Pin** or **Unpin**. Promptcountant only reads that state and never writes it.

VS Code stores Agent Sessions view state per workspace in `<workspaceStorage>/<hash>/state.vscdb`, in the `ItemTable` row whose key is `agentSessions.state.cache`. The value is a JSON array of `{ resource, pinned, archived, read }` entries. Two resource forms map to Promptcountant sessions:

| Resource | Session |
| --- | --- |
| `vscode-chat-session://local/<base64 session id>` | Regular chat; the decoded id matches its `chatSessions/<id>.jsonl` file |
| `agent-host-copilotcli:/<session id>` | Copilot CLI agent-host session; see [agent-host sessions](agent-host-sessions.md) |

Other providers are ignored. [nativePins.ts](../src/providers/copilot/nativePins.ts) parses the value; every workspace's `state.vscdb` under the scanned workspaceStorage roots is loaded into a throwaway in-memory sql.js database by `PromptAnalyzerDb.readVsCodeStateValue`, so VS Code's file is never opened for writing. Pins are unioned across all workspaces.

## Refresh timing

VS Code keeps the state in memory and flushes workspace storage lazily (on idle and at shutdown), so a new pin can take up to about a minute to reach disk. While the sidebar is visible it checks every 5 seconds, re-reading a `state.vscdb` only when its modification time changes, and re-renders only when the pinned set changes.

This depends on an undocumented VS Code storage key; if VS Code renames it, Promptcountant falls back to recency-only ordering.
