import * as fs from 'fs';
import * as path from 'path';
import { PromptAnalyzerDb } from '../storage/database';
import { discoverWorkspaces } from '../providers/copilot/workspaceResolver';
import { listSessionFiles, parseChatSessionFile } from '../providers/copilot/chatSessionsParser';
import {
  AGENT_HOST_SESSION_URI_PREFIX,
  AgentHostSession,
  CLI_EVENTS_FILE,
  agentHostDbPathForWorkspaceStorage,
  defaultCliSessionStateRoot,
  discoverAgentHostSessions,
  parseCliEventsFile,
  resolveAgentHostWorkspace
} from '../providers/copilot/agentHostSessions';
import { refreshPricingCache, calculateTurnCost } from '../pricing/PricingService';
import { WorkerMessage, AggregationProgress, TurnInfo } from '../types';

const TARGET_CPU_FRACTION = 0.15;
const INITIAL_BATCH_SIZE = 50;
const MIN_BATCH_SIZE = 10;
const MAX_BATCH_SIZE = 500;

export type MessageSender = (msg: WorkerMessage) => void;

/**
 * Core aggregation logic — runs the full discovery + parse + store cycle.
 * Designed to be called from a worker thread; `sendMessage` posts messages
 * back to the main thread.
 *
 * Accepts an optional `isPaused` function so the caller can implement a
 * cooperative pause mechanism.
 */
export async function runAggregation(
  dbPath: string,
  workspaceStoragePaths: string | string[],
  sendMessage: MessageSender,
  isPaused: () => boolean = () => false,
  cliSessionStateRoot: string = defaultCliSessionStateRoot()
): Promise<void> {
  const db = await PromptAnalyzerDb.create(dbPath);
  let finalProgress: AggregationProgress | null = null;

  try {
    // ── 1. Refresh pricing cache ──────────────────────────────────────────────
    await refreshPricingCache(db);

    // ── 2. Discover workspaces (across all VS Code variant paths) ────────────
    const paths = Array.isArray(workspaceStoragePaths) ? workspaceStoragePaths : [workspaceStoragePaths];
    const workspaces = paths.flatMap(p => discoverWorkspaces(p));

    const progress: AggregationProgress = {
      workspacesFound: workspaces.length,
      sessionsFound: 0,
      sessionsProcessed: 0,
      turnsProcessed: 0
    };

    sendMessage({ type: 'progress', payload: progress });

    // ── 3. Process each workspace ────────────────────────────────────────────
    const batching = { batchSize: INITIAL_BATCH_SIZE };
    let lastSkipProgressSent = 0;

    for (const { workspaceInfo, chatSessionsPath } of workspaces) {
      await waitIfPaused(isPaused);

      db.upsertWorkspace(workspaceInfo);

      const sessionFiles = listSessionFiles(chatSessionsPath);
      progress.sessionsFound += sessionFiles.length;
      sendMessage({ type: 'progress', payload: { ...progress } });

      for (const { sessionId, filePath } of sessionFiles) {
        await waitIfPaused(isPaused);

        // ── Skip unchanged files ────────────────────────────────────────────
        let fileMtime: number;
        try {
          fileMtime = fs.statSync(filePath).mtimeMs;
        } catch {
          progress.sessionsProcessed++;
          if (Date.now() - lastSkipProgressSent > 500) {
            sendMessage({ type: 'progress', payload: { ...progress } });
            lastSkipProgressSent = Date.now();
          }
          continue; // file disappeared
        }

        const processed = db.getProcessedFile(filePath);
        if (processed && processed.last_modified >= fileMtime) {
          progress.sessionsProcessed++;
          if (Date.now() - lastSkipProgressSent > 500) {
            sendMessage({ type: 'progress', payload: { ...progress } });
            lastSkipProgressSent = Date.now();
          }
          continue; // already up-to-date
        }

        // ── Parse and store ─────────────────────────────────────────────────
        const parsed = parseChatSessionFile(filePath, sessionId, workspaceInfo.hash);
        if (!parsed) {
          progress.sessionsProcessed++;
          if (Date.now() - lastSkipProgressSent > 500) {
            sendMessage({ type: 'progress', payload: { ...progress } });
            lastSkipProgressSent = Date.now();
          }
          continue;
        }

        // Upsert session
        const latestTurnTimestamp =
          parsed.turns.length > 0
            ? Math.max(...parsed.turns.map(t => t.timestamp))
            : null;

        db.upsertSession({
          ...parsed.sessionInfo,
          updatedAt: latestTurnTimestamp ?? undefined
        });

        await storePricedTurns(db, parsed.turns, progress, batching, isPaused, sendMessage);

        db.setProcessedFile(filePath, fileMtime);
        progress.sessionsProcessed++;

        sendMessage({ type: 'session_added' });
        sendMessage({ type: 'progress', payload: { ...progress } });
      }
    }

    // ── 4. Copilot CLI sessions run through VS Code's agent host ─────────────
    const agentHostDbPaths = [...new Set(paths.map(agentHostDbPathForWorkspaceStorage))];
    for (const agentHostDbPath of agentHostDbPaths) {
      const agentHostSessions = discoverAgentHostSessions(agentHostDbPath, (dbPath, sql) =>
        db.queryExternalDb(dbPath, sql)
      );
      progress.sessionsFound += agentHostSessions.length;
      sendMessage({ type: 'progress', payload: { ...progress } });

      for (const session of agentHostSessions) {
        await waitIfPaused(isPaused);
        if (await storeAgentHostSession(db, session, cliSessionStateRoot, progress, batching, isPaused, sendMessage)) {
          sendMessage({ type: 'session_added' });
        }
        progress.sessionsProcessed++;
        sendMessage({ type: 'progress', payload: { ...progress } });
      }
    }

    finalProgress = { ...progress };
  } finally {
    // Close (and flush) the DB before sending 'complete' so that when the
    // main thread receives 'complete' and calls db.reload(), the file is
    // guaranteed to be fully written.
    try {
      db.close();
    } catch {
      // Ignore close/flush errors — the session data was already written
      // incrementally; losing the final flush is acceptable, and we must
      // still send 'complete' so the main thread is never left waiting.
    }
    if (finalProgress) {
      sendMessage({ type: 'complete', payload: finalProgress });
    }
  }
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

/** Prices and stores turns in adaptive batches, yielding CPU between batches. */
async function storePricedTurns(
  db: PromptAnalyzerDb,
  turns: TurnInfo[],
  progress: AggregationProgress,
  batching: { batchSize: number },
  isPaused: () => boolean,
  sendMessage: MessageSender
): Promise<void> {
  let lastProgressSent = Date.now();
  for (let i = 0; i < turns.length; i += batching.batchSize) {
    await waitIfPaused(isPaused);

    const batchStart = Date.now();
    const pricedBatch: TurnInfo[] = turns.slice(i, i + batching.batchSize).map(t => ({
      ...t,
      estimatedCost: calculateTurnCost(t, db)
    }));

    db.upsertTurns(pricedBatch);
    progress.turnsProcessed += pricedBatch.length;

    const batchMs = Date.now() - batchStart;
    batching.batchSize = adaptBatchSize(batching.batchSize, batchMs);

    // Heartbeat progress every ~1s so huge sessions don't look frozen.
    if (Date.now() - lastProgressSent > 1000) {
      sendMessage({ type: 'progress', payload: { ...progress } });
      lastProgressSent = Date.now();
    }

    await yieldCpu(batchMs);
  }
}

/**
 * Stores one agent-host Copilot CLI session. Skips it when it has no CLI
 * events log or nothing changed since the last scan. Returns true when the
 * session was (re)written.
 */
async function storeAgentHostSession(
  db: PromptAnalyzerDb,
  session: AgentHostSession,
  cliSessionStateRoot: string,
  progress: AggregationProgress,
  batching: { batchSize: number },
  isPaused: () => boolean,
  sendMessage: MessageSender
): Promise<boolean> {
  const eventLogs = session.sdkSessionIds
    .map(sdkSessionId => {
      const eventsPath = path.join(cliSessionStateRoot, sdkSessionId, CLI_EVENTS_FILE);
      try {
        return { sdkSessionId, eventsPath, mtimeMs: fs.statSync(eventsPath).mtimeMs };
      } catch {
        return null;
      }
    })
    .filter((log): log is NonNullable<typeof log> => log !== null);
  if (eventLogs.length === 0) return false;

  const processedKey = AGENT_HOST_SESSION_URI_PREFIX + session.sessionId;
  const lastModified = Math.max(session.modifiedTime ?? 0, ...eventLogs.map(log => log.mtimeMs));
  const processed = db.getProcessedFile(processedKey);
  if (processed && processed.last_modified >= lastModified) return false;

  const { workspace, isNew } = resolveAgentHostWorkspace(session.workingDirectory, db.getWorkspaces());
  if (isNew) db.upsertWorkspace(workspace);

  const turns = eventLogs.flatMap(log => parseCliEventsFile(log.eventsPath, session.sessionId, log.sdkSessionId));
  const latestTurnTimestamp = turns.length > 0 ? Math.max(...turns.map(t => t.timestamp)) : null;
  db.upsertSession({
    sessionId: session.sessionId,
    workspaceHash: workspace.hash,
    displayName: session.title ?? 'Copilot CLI session',
    chatSessionsPath: path.dirname(eventLogs[0].eventsPath),
    createdAt: session.startTime,
    telemetryDisabled: false,
    updatedAt: latestTurnTimestamp ?? session.modifiedTime ?? undefined
  });

  await storePricedTurns(db, turns, progress, batching, isPaused, sendMessage);
  db.setProcessedFile(processedKey, lastModified);
  return true;
}

async function waitIfPaused(isPaused: () => boolean): Promise<void> {
  while (isPaused()) {
    await sleep(100);
  }
}

function adaptBatchSize(current: number, batchMs: number): number {
  if (batchMs < 5 && current < MAX_BATCH_SIZE) {
    return Math.min(MAX_BATCH_SIZE, current * 2);
  }
  if (batchMs > 200 && current > MIN_BATCH_SIZE) {
    return Math.max(MIN_BATCH_SIZE, Math.floor(current / 2));
  }
  return current;
}

async function yieldCpu(batchMs: number): Promise<void> {
  const sleepMs = Math.round(batchMs * ((1 / TARGET_CPU_FRACTION) - 1));
  if (sleepMs > 0) {
    await sleep(sleepMs);
  } else {
    // At minimum yield so the event loop can process worker messages
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
