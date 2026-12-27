import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createInMemoryDocumentDatabase,
  InMemoryCache,
  InMemoryEventBus,
  InMemoryStorage,
} from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { WorkflowSpec } from '@kb-labs/workflow-contracts';
import { PinDataStore, type PinDataActor } from '../authoring/pin-data-store.js';
import { WorkflowEngine } from '../engine.js';
import { EnvSecretProvider } from '../secrets.js';

const PROJECT_ID = 'prj_0000000000000001';
const TENANT_ID = 'default';

const ACTOR: PinDataActor = {
  tenantId: TENANT_ID,
  projectId: PROJECT_ID,
  ownerId: 'operator-1',
};

describe('P0 runtime regressions (workflow-engine)', () => {
  let cache: InMemoryCache;
  let storage: InMemoryStorage;
  let events: InMemoryEventBus;
  let logger: NoOpLogger;
  let engine: WorkflowEngine;

  beforeEach(() => {
    cache = new InMemoryCache();
    storage = new InMemoryStorage();
    events = new InMemoryEventBus();
    logger = new NoOpLogger();
    engine = new WorkflowEngine({
      projectId: PROJECT_ID,
      secretProvider: new EnvSecretProvider(),
      cache,
      events,
      logger,
      storage,
      maxWorkflowDepth: 2,
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await engine.dispose();
  });

  describe('P0.2 childResultEnvelope', () => {
    it('does not silently overwrite colliding step IDs across jobs and exposes per-job outputs', async () => {
      const childSpec: WorkflowSpec = {
        name: 'multi-job-child',
        version: '1.0.0',
        on: { manual: true },
        jobs: {
          jobA: {
            runsOn: 'local',
            steps: [
              { id: 'shared', name: 'shared', uses: 'builtin:shell', with: { command: 'true' } },
              { id: 'onlyA', name: 'onlyA', uses: 'builtin:shell', with: { command: 'true' } },
            ],
          },
          jobB: {
            runsOn: 'local',
            steps: [
              { id: 'shared', name: 'shared', uses: 'builtin:shell', with: { command: 'true' } },
              { id: 'onlyB', name: 'onlyB', uses: 'builtin:shell', with: { command: 'true' } },
            ],
          },
        },
      };
      const parentSpec: WorkflowSpec = {
        name: 'parent',
        version: '1.0.0',
        on: { manual: true },
        jobs: {
          main: {
            runsOn: 'local',
            steps: [{ id: 'invoke', name: 'invoke', uses: 'builtin:shell', with: { command: 'true' } }],
          },
        },
      };

      const child = await engine.createRun({ spec: childSpec, trigger: { type: 'manual' } });
      const jobA = child.jobs.find((j) => j.jobName === 'jobA')!;
      const jobB = child.jobs.find((j) => j.jobName === 'jobB')!;

      await engine.markJobStarted(child.id, jobA.id);
      await engine.markStepStarted(child.id, jobA.id, jobA.steps[0]!.id);
      await engine.markStepCompleted(child.id, jobA.id, jobA.steps[0]!.id, { winner: 'a' });
      await engine.markStepStarted(child.id, jobA.id, jobA.steps[1]!.id);
      await engine.markStepCompleted(child.id, jobA.id, jobA.steps[1]!.id, { value: 'from-a' });
      await engine.getStateStore().updateJob(child.id, jobA.id, (draft) => {
        draft.outputs = { source: 'jobA' };
      });
      await engine.markJobCompleted(child.id, jobA.id);

      await engine.markJobStarted(child.id, jobB.id);
      await engine.markStepStarted(child.id, jobB.id, jobB.steps[0]!.id);
      await engine.markStepCompleted(child.id, jobB.id, jobB.steps[0]!.id, { winner: 'b' });
      await engine.markStepStarted(child.id, jobB.id, jobB.steps[1]!.id);
      await engine.markStepCompleted(child.id, jobB.id, jobB.steps[1]!.id, { value: 'from-b' });
      await engine.getStateStore().updateJob(child.id, jobB.id, (draft) => {
        draft.outputs = { source: 'jobB' };
      });
      await engine.markJobCompleted(child.id, jobB.id);

      const parent = await engine.createRun({ spec: parentSpec, trigger: { type: 'manual' } });
      const parentJob = parent.jobs[0]!;
      const parentStep = parentJob.steps[0]!;
      await engine.markJobStarted(parent.id, parentJob.id);
      await engine.markStepWaitingChild(parent.id, parentJob.id, parentStep.id, child.id);

      const reconciled = await engine.reconcileChildInvocations();
      expect(reconciled).toBe(1);

      const updatedParent = await engine.getRun(parent.id);
      const envelope = updatedParent?.jobs[0]?.steps[0]?.outputs;
      expect(envelope).toBeDefined();
      const outputs = envelope?.['outputs'] as Record<string, unknown>;
      expect(outputs).not.toHaveProperty('shared');
      expect(outputs['onlyA']).toEqual({ value: 'from-a' });
      expect(outputs['onlyB']).toEqual({ value: 'from-b' });
      expect(envelope?.['jobs']).toEqual({
        jobA: { outputs: { source: 'jobA' } },
        jobB: { outputs: { source: 'jobB' } },
      });
    });

    it('prefers declared child.result.outputs while still exposing jobs on the envelope', async () => {
      const childSpec: WorkflowSpec = {
        name: 'declared-child',
        version: '1.0.0',
        on: { manual: true },
        outputs: {
          summary: { source: '${{ jobs.jobA.outputs.source }}' },
          reason: { source: '${{ context.reason }}' },
        },
        jobs: {
          jobA: {
            runsOn: 'local',
            steps: [{ id: 's1', name: 's1', uses: 'builtin:shell', with: { command: 'true' } }],
          },
        },
      };
      const parentSpec: WorkflowSpec = {
        name: 'parent-declared',
        version: '1.0.0',
        on: { manual: true },
        jobs: {
          main: {
            runsOn: 'local',
            steps: [{ id: 'invoke', name: 'invoke', uses: 'builtin:shell', with: { command: 'true' } }],
          },
        },
      };

      const child = await engine.createRun({
        spec: childSpec,
        trigger: { type: 'manual' },
        metadata: { context: { reason: 'quality-fail' } },
      });
      const jobA = child.jobs[0]!;
      await engine.markJobStarted(child.id, jobA.id);
      await engine.markStepStarted(child.id, jobA.id, jobA.steps[0]!.id);
      await engine.markStepCompleted(child.id, jobA.id, jobA.steps[0]!.id, { raw: 'ignored' });
      await engine.getStateStore().updateJob(child.id, jobA.id, (draft) => {
        draft.outputs = { source: 'declared-job-output' };
      });
      await engine.markJobCompleted(child.id, jobA.id);

      const parent = await engine.createRun({ spec: parentSpec, trigger: { type: 'manual' } });
      const parentJob = parent.jobs[0]!;
      await engine.markJobStarted(parent.id, parentJob.id);
      await engine.markStepWaitingChild(parent.id, parentJob.id, parentJob.steps[0]!.id, child.id);

      await engine.reconcileChildInvocations();
      const updatedParent = await engine.getRun(parent.id);
      const envelope = updatedParent?.jobs[0]?.steps[0]?.outputs;
      expect(envelope?.['outputs']).toEqual({
        summary: 'declared-job-output',
        reason: 'quality-fail',
      });
      expect(envelope?.['jobs']).toEqual({
        jobA: { outputs: { source: 'declared-job-output' } },
      });
    });
  });

  describe('P0.2 buildExpressionContext', () => {
    it('omits colliding step IDs across jobs, keeps jobs.* authoritative, and evaluates context.*', async () => {
      const spec: WorkflowSpec = {
        name: 'expr-context-regression',
        version: '1.0.0',
        on: { manual: true },
        outputs: {
          sharedOwner: { source: '${{ steps.shared.outputs.owner }}' },
          onlyAOk: { source: '${{ steps.onlyA.outputs.ok }}' },
          jobATag: { source: '${{ jobs.jobA.outputs.tag }}' },
          jobBTag: { source: '${{ jobs.jobB.outputs.tag }}' },
          contextReason: { source: '${{ context.reason }}' },
        },
        jobs: {
          jobA: {
            runsOn: 'local',
            steps: [
              { id: 'shared', name: 'shared', uses: 'builtin:shell', with: { command: 'true' } },
              { id: 'onlyA', name: 'onlyA', uses: 'builtin:shell', with: { command: 'true' } },
            ],
          },
          jobB: {
            runsOn: 'local',
            needs: ['jobA'],
            steps: [{ id: 'shared', name: 'shared', uses: 'builtin:shell', with: { command: 'true' } }],
          },
          jobCheckAmbiguousOmitted: {
            runsOn: 'local',
            needs: ['jobA', 'jobB'],
            if: "${{ steps.shared.outputs.owner != 'a' && steps.shared.outputs.owner != 'b' && jobs.jobA.outputs.tag == 'alpha' && jobs.jobB.outputs.tag == 'beta' && steps.onlyA.outputs.ok == 'yes' }}",
            steps: [{ id: 'verify', name: 'verify', uses: 'builtin:shell', with: { command: 'true' } }],
          },
          jobCheckContextTrue: {
            runsOn: 'local',
            needs: ['jobA', 'jobB'],
            if: "${{ context.reason == 'quality-fail' }}",
            steps: [{ id: 'ctxTrue', name: 'ctxTrue', uses: 'builtin:shell', with: { command: 'true' } }],
          },
          jobCheckContextFalse: {
            runsOn: 'local',
            needs: ['jobA', 'jobB'],
            if: "${{ context.reason == 'unrelated' }}",
            steps: [{ id: 'ctxFalse', name: 'ctxFalse', uses: 'builtin:shell', with: { command: 'true' } }],
          },
        },
      };

      const run = await engine.createRun({
        spec,
        trigger: { type: 'manual' },
        metadata: { context: { reason: 'quality-fail' } },
      });
      const jobA = run.jobs.find((j) => j.jobName === 'jobA')!;
      const jobB = run.jobs.find((j) => j.jobName === 'jobB')!;

      await engine.markJobStarted(run.id, jobA.id);
      await engine.markStepStarted(run.id, jobA.id, jobA.steps[0]!.id);
      await engine.markStepCompleted(run.id, jobA.id, jobA.steps[0]!.id, { owner: 'a' });
      await engine.markStepStarted(run.id, jobA.id, jobA.steps[1]!.id);
      await engine.markStepCompleted(run.id, jobA.id, jobA.steps[1]!.id, { ok: 'yes' });
      await engine.getStateStore().updateJob(run.id, jobA.id, (draft) => {
        draft.outputs = { tag: 'alpha' };
      });
      await engine.markJobCompleted(run.id, jobA.id);

      await engine.markJobStarted(run.id, jobB.id);
      await engine.markStepStarted(run.id, jobB.id, jobB.steps[0]!.id);
      await engine.markStepCompleted(run.id, jobB.id, jobB.steps[0]!.id, { owner: 'b' });
      await engine.getStateStore().updateJob(run.id, jobB.id, (draft) => {
        draft.outputs = { tag: 'beta' };
      });
      await engine.markJobCompleted(run.id, jobB.id);

      const updated = await engine.getRun(run.id);
      const ambiguousCheck = updated?.jobs.find((j) => j.jobName === 'jobCheckAmbiguousOmitted');
      const contextTrue = updated?.jobs.find((j) => j.jobName === 'jobCheckContextTrue');
      const contextFalse = updated?.jobs.find((j) => j.jobName === 'jobCheckContextFalse');

      // True conditions remain queued for execution (not skipped)
      expect(ambiguousCheck?.status).toBe('queued');
      expect(ambiguousCheck?.finishedAt).toBeUndefined();
      expect(contextTrue?.status).toBe('queued');
      expect(contextTrue?.finishedAt).toBeUndefined();

      // False condition is skipped (completed immediately with finishedAt set)
      expect(contextFalse?.status).toBe('success');
      expect(contextFalse?.finishedAt).toBeDefined();

      // Complete the remaining queued jobs to verify resolveDeclaredOutputs
      await engine.markJobStarted(run.id, ambiguousCheck!.id);
      await engine.markJobCompleted(run.id, ambiguousCheck!.id);
      await engine.markJobStarted(run.id, contextTrue!.id);
      await engine.markJobCompleted(run.id, contextTrue!.id);

      const completed = await engine.getRun(run.id);
      expect(completed?.status).toBe('success');
      expect(completed?.result?.outputs).toEqual({
        sharedOwner: '',
        onlyAOk: 'yes',
        jobATag: 'alpha',
        jobBTag: 'beta',
        contextReason: 'quality-fail',
      });
    });
  });

  describe('PinDataStore missing SQLite table handling', () => {
    it('returns empty/null/no-op on no such table and rethrows unrelated DB errors', async () => {
      const docs = createInMemoryDocumentDatabase();
      const store = new PinDataStore({
        documentDatabase: docs,
        encryptionKey: Buffer.alloc(32, 7),
      });

      const missingTableError = new Error('no such table: doc_workflow_pin_data');
      const findSpy = vi.spyOn(docs, 'find').mockRejectedValue(missingTableError);

      await expect(store.listPins('wf-1', ACTOR)).resolves.toEqual([]);
      await expect(store.getPin('wf-1', 'step-1', ACTOR)).resolves.toBeNull();
      await expect(store.deletePin('wf-1', 'step-1', ACTOR)).resolves.toEqual({ deleted: false });
      expect(findSpy).toHaveBeenCalledTimes(3);

      const busyError = new Error('SQLITE_BUSY: database is locked');
      findSpy.mockRejectedValue(busyError);

      await expect(store.listPins('wf-1', ACTOR)).rejects.toThrow('SQLITE_BUSY: database is locked');
      await expect(store.getPin('wf-1', 'step-1', ACTOR)).rejects.toThrow('SQLITE_BUSY: database is locked');
      await expect(store.deletePin('wf-1', 'step-1', ACTOR)).rejects.toThrow('SQLITE_BUSY: database is locked');
    });

    it('ignores no such table on expired pin deleteMany but rethrows unrelated errors', async () => {
      const docs = createInMemoryDocumentDatabase();
      const baseNow = Date.UTC(2026, 11, 26, 0, 0, 0);
      const store = new PinDataStore({
        documentDatabase: docs,
        encryptionKey: Buffer.alloc(32, 9),
        sessionTtlMs: 1_000,
        clock: () => baseNow,
      });

      await store.putPin({
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        workflowId: 'wf-exp',
        nodeKey: 'step-1',
        ownerId: ACTOR.ownerId,
        payload: { ok: true },
        nowMs: baseNow,
      });

      const deleteSpy = vi
        .spyOn(docs, 'deleteMany')
        .mockRejectedValueOnce(new Error('no such table: doc_workflow_pin_data'));

      await expect(store.listPins('wf-exp', ACTOR, { nowMs: baseNow + 2_000 })).resolves.toEqual([]);
      expect(deleteSpy).toHaveBeenCalledTimes(1);

      deleteSpy.mockRejectedValueOnce(new Error('SQLITE_BUSY: database is locked'));
      await expect(store.listPins('wf-exp', ACTOR, { nowMs: baseNow + 2_000 })).rejects.toThrow(
        'SQLITE_BUSY: database is locked',
      );
    });
  });
});
