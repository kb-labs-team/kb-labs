import { describe, expect, it, vi } from 'vitest';
import {
  ErrorEnvelopeError,
  createQuotaExceededEnvelope,
  type QuotaExceededDetails,
} from '@kb-labs/sdk';
import { persistOptionalRunArtifacts, settleRunTerminal } from '../settle-run.js';

function makeDetails(overrides: Partial<QuotaExceededDetails> = {}): QuotaExceededDetails {
  return {
    scopeType: 'project',
    scopeId: 'proj-1',
    resource: 'storage',
    metric: 'storage.stored_bytes',
    window: 'gauge',
    effectiveLimit: '1000',
    settled: '1000',
    held: '0',
    available: '0',
    resetsAt: 'never',
    parentHealth: 'healthy',
    retryable: false,
    recoveryActions: ['manage_files'],
    ...overrides,
  };
}

describe('settle-run', () => {
  it('persistOptionalRunArtifacts returns tracePersisted: true when all writes succeed', async () => {
    const finalize = vi.fn(async () => {});
    const storeTraceArtifacts = vi.fn(async () => {});
    const attachFileChangesToTurn = vi.fn(async () => {});
    const attachRunOutcomeToTurn = vi.fn(async () => {});
    const warn = vi.fn();
    const error = vi.fn();

    const result = await persistOptionalRunArtifacts({
      runId: 'run-ok',
      sessionId: 'sess-1',
      detailedTrace: [{ step: 1 }],
      fileChanges: [
        {
          changeId: 'c1',
          filePath: 'a.ts',
          operation: 'write',
          timestamp: '2027-01-01T00:00:00.000Z',
          isNew: true,
          sizeAfter: 10,
        },
      ],
      stopReasonCode: 'completed',
      traceWriter: { finalize },
      sessionManager: {
        storeTraceArtifacts,
        attachFileChangesToTurn,
        attachRunOutcomeToTurn,
      },
      logger: { warn, error },
    });

    expect(result).toEqual({ tracePersisted: true });
    expect(finalize).toHaveBeenCalledTimes(1);
    expect(storeTraceArtifacts).toHaveBeenCalledTimes(1);
    expect(attachFileChangesToTurn).toHaveBeenCalledTimes(1);
    expect(attachRunOutcomeToTurn).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });

  it('persistOptionalRunArtifacts swallows quota errors and marks tracePersisted: false', async () => {
    const storageError = new ErrorEnvelopeError(
      createQuotaExceededEnvelope(makeDetails(), { message: 'Storage full' }),
    );
    const warn = vi.fn();
    const error = vi.fn();

    const result = await persistOptionalRunArtifacts({
      runId: 'run-full',
      sessionId: 'sess-1',
      detailedTrace: [{ step: 1 }],
      stopReasonCode: 'quota_exceeded',
      resumable: true,
      traceWriter: {
        async finalize() {
          throw storageError;
        },
      },
      sessionManager: {
        async storeTraceArtifacts() {},
        async attachFileChangesToTurn() {},
        async attachRunOutcomeToTurn() {
          throw storageError;
        },
      },
      logger: { warn, error },
    });

    expect(result).toEqual({ tracePersisted: false });
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it('settleRunTerminal pauses activity for quota_exceeded and completes terminal cleanup', async () => {
    const envelope = createQuotaExceededEnvelope(makeDetails(), { message: 'Quota hit' });
    const pause = vi.fn(async () => {});
    const finish = vi.fn(async () => {});
    const updateStatus = vi.fn(async () => {});
    const publishCompleted = vi.fn(async () => {});
    const finishRun = vi.fn(async () => {});
    const warn = vi.fn();
    const error = vi.fn();

    const settled = await settleRunTerminal({
      runId: 'run-q',
      sessionId: 'sess-q',
      cwd: '/tmp/proj',
      success: false,
      stopped: false,
      summary: 'Quota hit',
      durationMs: 25,
      detailedTrace: [],
      stopReasonCode: 'quota_exceeded',
      errorEnvelope: envelope,
      resumable: true,
      traceWriter: {},
      sessionManager: {
        async storeTraceArtifacts() {},
        async attachFileChangesToTurn() {},
        async attachRunOutcomeToTurn() {},
      },
      activityPublisher: { pause, finish },
      runManager: { updateStatus },
      sessionControls: { finishRun },
      publishCompleted,
      getCurrentSessionSeq: async () => 4,
      logger: { warn, error },
    });

    expect(settled).toEqual({ terminalStatus: 'failed', tracePersisted: true });
    expect(pause).toHaveBeenCalledWith({
      reasonCode: 'quota_exceeded',
      message: 'Quota hit',
      resumable: true,
    });
    expect(finish).not.toHaveBeenCalled();
    expect(updateStatus).toHaveBeenCalledWith(
      'run-q',
      'failed',
      expect.objectContaining({
        stopReasonCode: 'quota_exceeded',
        errorEnvelope: envelope,
        resumable: true,
        tracePersisted: true,
      }),
    );
    expect(publishCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'run:completed', runId: 'run-q', seq: 4 }),
    );
    expect(finishRun).toHaveBeenCalledWith('/tmp/proj', 'sess-q', 'run-q', 'failed');
  });

  it('settleRunTerminal finishes activity and marks stopped runs cleanly even when status write fails', async () => {
    const pause = vi.fn(async () => {});
    const finish = vi.fn(async () => {});
    const publishCompleted = vi.fn(async () => {});
    const finishRun = vi.fn(async () => {});
    const warn = vi.fn();
    const error = vi.fn();

    const settled = await settleRunTerminal({
      runId: 'run-stop',
      sessionId: 'sess-stop',
      cwd: '/tmp/proj',
      success: false,
      stopped: true,
      summary: 'Stopped by user',
      durationMs: 10,
      detailedTrace: [],
      traceWriter: {},
      sessionManager: {
        async storeTraceArtifacts() {},
        async attachFileChangesToTurn() {},
        async attachRunOutcomeToTurn() {},
      },
      activityPublisher: { pause, finish },
      runManager: {
        async updateStatus() {
          throw new Error('store unavailable');
        },
      },
      sessionControls: { finishRun },
      publishCompleted,
      getCurrentSessionSeq: async () => 11,
      logger: { warn, error },
    });

    expect(settled).toEqual({ terminalStatus: 'stopped', tracePersisted: true });
    expect(finish).toHaveBeenCalledWith(false);
    expect(error).toHaveBeenCalledTimes(1);
    expect(publishCompleted).toHaveBeenCalledTimes(1);
    expect(finishRun).toHaveBeenCalledWith('/tmp/proj', 'sess-stop', 'run-stop', 'stopped');
  });
});
