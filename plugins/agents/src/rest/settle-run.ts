/**
 * Safe terminal artifact persistence and settlement helpers for agent runs.
 *
 * Ensures optional post-run persistence (`traceWriter.finalize`,
 * `sessionManager.storeTraceArtifacts`, `sessionManager.attachFileChangesToTurn`,
 * `sessionManager.attachRunOutcomeToTurn`) never leaves a run wedged in `'running'`
 * when `storage.stored_bytes` hits 100% (`KB_QUOTA_EXCEEDED`, S-503.15).
 */

import { isQuotaExceededError, type ErrorEnvelope } from '@kb-labs/sdk';
import type { FileChangeSummary, Turn } from '../contracts/index.js';
import type { RunState, RunStatus, SessionBroadcastPayload } from './run-manager.js';

export interface ArtifactLogger {
  warn(message: string): void;
  error(message: string): void;
}

export interface PersistOptionalRunArtifactsInput {
  runId: string;
  sessionId: string;
  detailedTrace: Array<Record<string, unknown>>;
  fileChanges?: FileChangeSummary[];
  projectRootChanges?: boolean;
  stopReasonCode?: string;
  errorEnvelope?: ErrorEnvelope;
  resumable?: boolean;
  traceWriter: { finalize?: () => Promise<void> | void };
  sessionManager: {
    storeTraceArtifacts(
      sessionId: string,
      runId: string,
      traceEntries: Array<Record<string, unknown>>,
    ): Promise<void>;
    attachFileChangesToTurn(
      sessionId: string,
      runId: string,
      fileChanges: FileChangeSummary[],
      projectRootChanges?: boolean,
    ): Promise<void>;
    attachRunOutcomeToTurn(
      sessionId: string,
      runId: string,
      outcome: {
        stopReasonCode?: string;
        errorEnvelope?: ErrorEnvelope;
        resumable?: boolean;
      },
    ): Promise<void>;
  };
  logger: ArtifactLogger;
}

export async function persistOptionalRunArtifacts(
  input: PersistOptionalRunArtifactsInput,
): Promise<{ tracePersisted: boolean }> {
  const { runId, sessionId, detailedTrace, fileChanges, stopReasonCode, errorEnvelope, resumable, traceWriter, sessionManager, logger } = input;
  let tracePersisted = true;

  try {
    await traceWriter.finalize?.();
    if (detailedTrace.length > 0) {
      await sessionManager.storeTraceArtifacts(sessionId, runId, detailedTrace);
    }
  } catch (err) {
    tracePersisted = false;
    if (isQuotaExceededError(err)) {
      logger.warn(
        `[run-handler] Storage quota exceeded while persisting trace artifacts for run ${runId}; settling run safely`,
      );
    } else {
      logger.warn(
        `[run-handler] Failed to persist trace artifacts for run ${runId}: ${String(err)}`,
      );
    }
  }

  if (fileChanges && fileChanges.length > 0) {
    try {
      await sessionManager.attachFileChangesToTurn(sessionId, runId, fileChanges, input.projectRootChanges);
    } catch (err) {
      tracePersisted = false;
      if (isQuotaExceededError(err)) {
        logger.warn(
          `[run-handler] Storage quota exceeded while attaching file changes for run ${runId}; settling run safely`,
        );
      } else {
        logger.warn(
          `[run-handler] Failed to attach file changes for run ${runId}: ${String(err)}`,
        );
      }
    }
  }

  if (stopReasonCode || errorEnvelope || resumable !== undefined) {
    try {
      await sessionManager.attachRunOutcomeToTurn(sessionId, runId, {
        ...(stopReasonCode !== undefined ? { stopReasonCode } : {}),
        ...(errorEnvelope !== undefined ? { errorEnvelope } : {}),
        ...(resumable !== undefined ? { resumable } : {}),
      });
    } catch (err) {
      if (isQuotaExceededError(err)) {
        tracePersisted = false;
        logger.warn(
          `[run-handler] Storage quota exceeded while recording turn outcome metadata for run ${runId}; settling run safely`,
        );
      } else {
        logger.warn(
          `[run-handler] Failed to record turn outcome metadata for run ${runId}: ${String(err)}`,
        );
      }
    }
  }

  return { tracePersisted };
}

export interface SettleRunTerminalInput extends PersistOptionalRunArtifactsInput {
  cwd: string;
  success: boolean;
  stopped: boolean;
  summary: string;
  error?: string;
  durationMs: number;
  includeTurn?: boolean;
  activityPublisher: {
    pause(info: { reasonCode: string; message?: string; resumable?: boolean }): Promise<void>;
    finish(success: boolean): Promise<void>;
  };
  runManager: {
    updateStatus(runId: string, status: RunStatus, extra?: Partial<RunState>): Promise<void>;
  };
  sessionControls: {
    finishRun(cwd: string, sessionId: string, runId: string, status: 'completed' | 'failed' | 'stopped'): Promise<void>;
  };
  publishCompleted(payload: Extract<SessionBroadcastPayload, { kind: 'run:completed' }>): Promise<void>;
  getTurns?: () => Promise<Turn[]>;
  getCurrentSessionSeq: () => Promise<number>;
}

export async function settleRunTerminal(
  input: SettleRunTerminalInput,
): Promise<{ terminalStatus: 'completed' | 'failed' | 'stopped'; tracePersisted: boolean }> {
  const {
    runId,
    sessionId,
    cwd,
    success,
    stopped,
    summary,
    error,
    durationMs,
    stopReasonCode,
    errorEnvelope,
    resumable,
    includeTurn,
    activityPublisher,
    runManager,
    sessionControls,
    publishCompleted,
    getTurns,
    getCurrentSessionSeq,
    logger,
  } = input;

  try {
    if (stopReasonCode === 'quota_exceeded') {
      await activityPublisher.pause({
        reasonCode: 'quota_exceeded',
        message: errorEnvelope?.message ?? summary,
        resumable: true,
      });
    } else {
      await activityPublisher.finish(success);
    }
  } catch (activityErr) {
    logger.warn(
      `[run-handler] Failed to update activity publisher state for run ${runId}: ${String(activityErr)}`,
    );
  }

  const { tracePersisted } = await persistOptionalRunArtifacts(input);
  const terminalStatus: 'completed' | 'failed' | 'stopped' = stopped
    ? 'stopped'
    : success
      ? 'completed'
      : 'failed';

  try {
    await runManager.updateStatus(runId, terminalStatus, {
      completedAt: new Date().toISOString(),
      durationMs,
      summary,
      ...(error !== undefined ? { error } : {}),
      ...(stopReasonCode !== undefined ? { stopReasonCode } : {}),
      ...(errorEnvelope !== undefined ? { errorEnvelope } : {}),
      ...(resumable !== undefined ? { resumable } : {}),
      tracePersisted,
    });
  } catch (statusErr) {
    logger.error(
      `[run-handler] Failed to update terminal status for run ${runId} to ${terminalStatus}: ${String(statusErr)}`,
    );
  }

  let finalTurn: Turn | undefined;
  if (includeTurn && getTurns) {
    try {
      const turns = await getTurns();
      finalTurn = turns.find((t) => t.type === 'assistant' && t.metadata.runId === runId);
    } catch {
      // Non-fatal: run completion signal still fires.
    }
  }
  const seq = await getCurrentSessionSeq();
  await publishCompleted({
    kind: 'run:completed',
    runId,
    success,
    stopped,
    summary,
    durationMs,
    seq,
    ...(finalTurn ? { turn: finalTurn } : {}),
    projectRoot: cwd,
    ...(stopReasonCode !== undefined ? { stopReasonCode } : {}),
    ...(errorEnvelope !== undefined ? { errorEnvelope } : {}),
    ...(resumable !== undefined ? { resumable } : {}),
    tracePersisted,
  });

  try {
    await sessionControls.finishRun(cwd, sessionId, runId, terminalStatus);
  } catch (finishErr) {
    logger.error(`[run-handler] Could not settle run marker: ${String(finishErr)}`);
  }

  return { terminalStatus, tracePersisted };
}
