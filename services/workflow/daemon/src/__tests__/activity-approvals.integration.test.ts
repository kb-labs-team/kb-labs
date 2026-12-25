import { mkdtemp, readFile, mkdir, rm, unlink, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ActivityService,
  type ActivityContext,
  type BaseDocument,
  type IDocumentDatabase,
  type IStorage,
} from '@kb-labs/core-platform';
import { PERMISSIONS, type InitiatingPrincipalRef } from '@kb-labs/core-contracts';
import { InMemoryCache, InMemoryEventBus } from '@kb-labs/core-platform/inmemory';
import { forwardedIdentityHeaders, type AuthContext } from '@kb-labs/gateway-contracts';
import { mockLogger } from '@kb-labs/shared-testing';
import { EnvSecretProvider, WorkflowEngine } from '@kb-labs/workflow-engine';
import { HttpObservabilityCollector } from '@kb-labs/shared-http';
import { registerApprovalsAPI } from '../api/approvals-api.js';
import { WorkflowHostService } from '../host/workflow-host-service.js';
import type { JobBroker } from '../job-broker.js';
import { createWorkflowDaemonRbacDeps } from '../rbac-deps.js';

const PROJECT_ID = 'prj_0000000000000355';
const TENANT_ID = 'local';
const INTERNAL_SECRET = 's355-integration-secret';

const ALL_PERMISSIONS = [
  'activity.read',
  'activity.publish',
  'activity.update',
  'activity.control',
  'activity.answer',
  'activity.subscribe',
  'activity.admin',
];

const ownerContext: ActivityContext = {
  tenantId: TENANT_ID,
  projectId: PROJECT_ID,
  actorId: `workflow:${PROJECT_ID}`,
  actorType: 'machine',
  permissions: ['*'],
};

const humanApprover: ActivityContext = {
  tenantId: TENANT_ID,
  projectId: PROJECT_ID,
  actorId: 'user:approver',
  actorType: 'human',
  permissions: ALL_PERMISSIONS,
};

const cliApprover: ActivityContext = {
  tenantId: TENANT_ID,
  projectId: PROJECT_ID,
  actorId: 'cli:operator',
  actorType: 'human',
  permissions: ALL_PERMISSIONS,
};

const readOnlyHuman: ActivityContext = {
  tenantId: TENANT_ID,
  projectId: PROJECT_ID,
  actorId: 'user:viewer',
  actorType: 'human',
  permissions: ['activity.read'],
};

class TmpFsStorage implements IStorage {
  constructor(private readonly baseDir: string) {}
  private resolve(path: string): string {
    return join(this.baseDir, path.replace(/^\/+/, ''));
  }
  async read(path: string): Promise<Buffer | null> {
    try {
      return await readFile(this.resolve(path));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') { return null; }
      throw err;
    }
  }
  async write(path: string, data: Buffer): Promise<void> {
    const full = this.resolve(path);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, data);
  }
  async delete(path: string): Promise<void> {
    try {
      await unlink(this.resolve(path));
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') { throw err; }
    }
  }
  async list(prefix: string): Promise<string[]> {
    const target = this.resolve(prefix);
    const out: string[] = [];
    async function walk(dir: string, rel: string): Promise<void> {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') { return; }
        throw err;
      }
      for (const entry of entries) {
        const nextRel = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { await walk(join(dir, entry.name), nextRel); }
        else { out.push(`${prefix.replace(/\/+$/, '')}/${nextRel}`); }
      }
    }
    await walk(target, '');
    return out;
  }
  async exists(path: string): Promise<boolean> {
    return (await this.read(path)) !== null;
  }
}

interface SqliteAdapterCtor {
  new (config: { filename: string; ttlSweepIntervalMs: number }): IDocumentDatabase;
}

async function openSqliteDatabase(filename: string): Promise<IDocumentDatabase> {
  const moduleUrl = new URL('../../../../../adapters/sqlite/src/document-database.ts', import.meta.url).href;
  const mod = (await import(moduleUrl)) as { SqliteDocumentDatabase: SqliteAdapterCtor };
  return new mod.SqliteDocumentDatabase({ filename, ttlSweepIntervalMs: 0 });
}

interface Harness {
  dir: string;
  dbFile: string;
  storageDir: string;
  db: IDocumentDatabase;
  activity: ActivityService;
  engine: WorkflowEngine;
  app: ReturnType<typeof Fastify>;
  reopen: (options?: { now?: () => number; ownerAvailable?: (owner: string, ctx: ActivityContext) => boolean }) => Promise<void>;
  close: () => Promise<void>;
}

async function createHarness(options?: {
  now?: () => number;
  ownerAvailable?: (owner: string, ctx: ActivityContext) => boolean;
}): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-s355-'));
  const dbFile = join(dir, 'activity.sqlite');
  const storageDir = join(dir, 'storage');
  await mkdir(storageDir, { recursive: true });
  const logger = mockLogger();
  const storage = new TmpFsStorage(storageDir);
  const observability = new HttpObservabilityCollector({
    serviceId: 'workflow-test',
    serviceType: 'workflow-daemon',
    version: '1.0.0',
    logsSource: 'workflow',
  });
  const envSecretProvider = new EnvSecretProvider();

  let db = await openSqliteDatabase(dbFile);
  let activity = new ActivityService(db, {
    ...(options?.now ? { now: options.now } : {}),
    ...(options?.ownerAvailable ? { ownerAvailable: options.ownerAvailable } : {}),
  });
  let engine = new WorkflowEngine({
    projectId: PROJECT_ID,
    activityService: activity,
    activityTenantId: TENANT_ID,
    documentDatabase: db,
    secretProvider: envSecretProvider,
    cache: new InMemoryCache(),
    storage,
    events: new InMemoryEventBus(),
    logger,
  });

  const buildApp = () => {
    const app = Fastify({ logger: false });
    const jobBroker = { engine } as unknown as JobBroker;
    const hostService = new WorkflowHostService({ engine, jobBroker, logger });
    const rbac = createWorkflowDaemonRbacDeps(db, undefined, { defaultTenantId: TENANT_ID });
    registerApprovalsAPI({
      server: app,
      hostService,
      engine,
      logger,
      observability,
      projectId: PROJECT_ID,
      rbac,
    });
    return app;
  };
  let app = buildApp();

  const harness: Harness = {
    dir,
    dbFile,
    storageDir,
    get db() { return db; },
    get activity() { return activity; },
    get engine() { return engine; },
    get app() { return app; },
    async reopen(nextOptions) {
      await app.close();
      await db.close();
      db = await openSqliteDatabase(dbFile);
      activity = new ActivityService(db, {
        ...(nextOptions?.now ? { now: nextOptions.now } : {}),
        ...(nextOptions?.ownerAvailable ? { ownerAvailable: nextOptions.ownerAvailable } : {}),
      });
      engine = new WorkflowEngine({
        projectId: PROJECT_ID,
        activityService: activity,
        activityTenantId: TENANT_ID,
        documentDatabase: db,
        secretProvider: envSecretProvider,
        cache: new InMemoryCache(),
        storage,
        events: new InMemoryEventBus(),
        logger,
      });
      app = buildApp();
    },
    async close() {
      await app.close();
      await db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
  return harness;
}

async function startWaitingApproval(engine: WorkflowEngine, extraWith?: Record<string, unknown>) {
  const run = await engine.createRun({
    metadata: { workflowId: 'approval-flow' },
    spec: {
      name: 'approval-flow',
      version: '1.0.0',
      on: { manual: true },
      jobs: {
        main: {
          runsOn: 'local',
          steps: [
            {
              id: 'approve',
              name: 'Approve deploy',
              uses: 'builtin:approval',
              with: { message: 'Approve release candidate?', ...extraWith },
            },
          ],
        },
      },
    },
    trigger: { type: 'manual' },
  });
  const job = run.jobs[0]!;
  const step = job.steps[0]!;
  await engine.markJobStarted(run.id, job.id);
  await engine.markStepStarted(run.id, job.id, step.id);
  await engine.markStepWaitingApproval(run.id, job.id, step.id);
  const loaded = await engine.getRun(run.id);
  const waitingStep = loaded!.jobs[0]!.steps[0]!;
  return {
    runId: run.id,
    jobId: job.id,
    stepId: step.id,
    activityId: waitingStep.activityId!,
    interactionId: waitingStep.approvalInteractionId!,
  };
}

const activeHarnesses: Harness[] = [];
const previousSecret = process.env.GATEWAY_INTERNAL_SECRET;

afterEach(async () => {
  if (previousSecret === undefined) { delete process.env.GATEWAY_INTERNAL_SECRET; }
  else { process.env.GATEWAY_INTERNAL_SECRET = previousSecret; }
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
});

describe('Activity single-decision approvals across workflow REST and Activity service (S-355)', () => {
  // case: S-355.1
  it('exposes the same pending approval request ID, owning work, and choices across workflow REST and Activity inbox', async () => {
    const harness = await createHarness();
    activeHarnesses.push(harness);
    const { runId, jobId, stepId, activityId, interactionId } = await startWaitingApproval(harness.engine);
    const invocations = 0;

    const restRes = await harness.app.inject({ method: 'GET', url: `/api/v1/runs/${runId}/approvals` });
    expect(restRes.statusCode).toBe(200);
    const pending = restRes.json().data.pending;
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      jobId,
      stepId,
      stepName: 'Approve deploy',
      approvalInteractionId: interactionId,
    });

    const inbox = await harness.activity.execute(cliApprover, 'activity.snapshot', { view: 'inbox' });
    expect(inbox.records).toHaveLength(1);
    expect(inbox.records[0]).toMatchObject({
      id: interactionId,
      activityId,
      status: 'open',
      prompt: 'Approve release candidate?',
      inputSchema: {
        type: 'object',
        required: ['action'],
        properties: { action: { type: 'string', enum: ['approve', 'reject'] } },
      },
    });

    const read = await harness.activity.execute(humanApprover, 'activity.read', { id: interactionId });
    expect(read.record).toMatchObject({ id: interactionId, activityId, status: 'open' });
    expect(read.interactionAction).toEqual({ enabled: true });
    expect(invocations).toBe(0);
  });

  // case: S-355.2
  it('accepts exactly one competing decision, returns original receipt on retry, and conflicts cleanly across surfaces', async () => {
    const harness = await createHarness();
    activeHarnesses.push(harness);
    const { runId, jobId, stepId, interactionId } = await startWaitingApproval(harness.engine);

    const approveInput = {
      id: interactionId,
      expectedVersion: 1,
      answer: { action: 'approve', comment: 'looks good' },
      requestKey: 'studio-approve-1',
    };
    const rejectInput = {
      id: interactionId,
      expectedVersion: 1,
      answer: { action: 'reject', comment: 'stop' },
      requestKey: 'cli-reject-1',
    };

    const [first, second] = await Promise.allSettled([
      harness.activity.execute(humanApprover, 'activity.interaction.answer', approveInput),
      harness.activity.execute(cliApprover, 'activity.interaction.answer', rejectInput),
    ]);
    const fulfilled = [first, second].filter(r => r.status === 'fulfilled');
    const rejected = [first, second].filter(r => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'CONFLICT' });

    const winningInput = first.status === 'fulfilled' ? approveInput : rejectInput;
    const winningReceipt = (fulfilled[0] as PromiseFulfilledResult<{ id: string; status: string }>).value;
    // Retry with original key returns the exact same acceptance receipt.
    const retried = await harness.activity.execute(
      first.status === 'fulfilled' ? humanApprover : cliApprover,
      'activity.interaction.answer',
      winningInput,
    );
    expect(retried).toEqual(winningReceipt);

    // Acceptance alone never marks the owning workflow step completed prior to delivery.
    const beforeDelivery = await harness.engine.getRun(runId);
    expect(beforeDelivery?.jobs[0]?.steps[0]?.status).toBe('waiting_approval');

    // A competing decision through Workflow REST before delivery returns 409 CONFLICT (never 500).
    const restConflict = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/approvals/resolve`,
      payload: { jobId, stepId, action: first.status === 'fulfilled' ? 'reject' : 'approve' },
    });
    expect(restConflict.statusCode).toBe(409);
    expect(restConflict.json()).toMatchObject({ ok: false, error: { code: 'KB_ACTIVITY_CONFLICT' } });

    // Deliver the single accepted decision and confirm the step transitions once.
    await harness.engine.deliverActivityApprovals(runId);
    const afterDelivery = await harness.engine.getRun(runId);
    const expectedAction = winningInput.answer.action;
    expect(afterDelivery?.jobs[0]?.steps[0]?.status).toBe(expectedAction === 'approve' ? 'success' : 'failed');
    expect(afterDelivery?.jobs[0]?.steps[0]?.outputs?.approved).toBe(expectedAction === 'approve');

    // Subsequent REST resolve after completion also conflicts cleanly with 409.
    const afterDone = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/approvals/resolve`,
      payload: { jobId, stepId, action: 'approve' },
    });
    expect(afterDone.statusCode).toBe(409);
    expect(afterDone.json()).toMatchObject({ ok: false, error: { code: 'KB_RUNTIME_APPROVAL_NOT_PENDING' } });
  });

  // case: S-355.3
  it('leaves required text requests open on empty input and delivers a valid answer once', async () => {
    const harness = await createHarness();
    activeHarnesses.push(harness);
    const activity = await harness.activity.execute(ownerContext, 'activity.create', {
      source: 'test-publisher',
      title: 'Collect release note',
      requestKey: 'text-root',
    });
    const req = await harness.activity.execute(ownerContext, 'activity.interaction.open', {
      activityId: activity.id,
      kind: 'text',
      prompt: 'Provide release summary',
      inputSchema: { type: 'string', minLength: 1 },
      requestKey: 'text-open',
    });

    await expect(
      harness.activity.execute(humanApprover, 'activity.interaction.answer', {
        id: req.id,
        expectedVersion: 1,
        answer: '   ',
        requestKey: 'empty-attempt',
      }),
    ).rejects.toMatchObject({
      code: 'INVALID_INPUT',
      hint: expect.stringContaining('Correct'),
    });

    // Request remains open in inbox.
    const stillOpen = await harness.activity.execute(cliApprover, 'activity.snapshot', { view: 'inbox' });
    expect(stillOpen.records.map(r => r.id)).toContain(req.id);

    const receipt = await harness.activity.execute(humanApprover, 'activity.interaction.answer', {
      id: req.id,
      expectedVersion: 1,
      answer: 'Shipped verified build',
      requestKey: 'valid-attempt',
    });
    expect(receipt.status).toBe('pending');

    const afterInbox = await harness.activity.execute(cliApprover, 'activity.snapshot', { view: 'inbox' });
    expect(afterInbox.records.map(r => r.id)).not.toContain(req.id);

    const pulled = await harness.activity.execute(ownerContext, 'activity.interaction.pull', { id: req.id });
    expect(pulled.records).toHaveLength(1);
    expect(pulled.records[0]?.answer).toBe('Shipped verified build');
    await harness.activity.execute(ownerContext, 'activity.interaction.acknowledge', {
      id: req.id,
      outcome: 'acknowledged',
      requestKey: 'text-ack',
    });
    await harness.activity.execute(ownerContext, 'activity.update', {
      id: activity.id,
      expectedVersion: 1,
      patch: { status: 'completed', summary: 'Release note recorded' },
      requestKey: 'text-done',
    });
    const inspected = await harness.activity.execute(cliApprover, 'activity.read', { id: activity.id });
    expect(inspected.record).toMatchObject({ status: 'completed', summary: 'Release note recorded' });
  });

  // case: S-355.4
  it('rejects expired requests and unavailable owners without side effects', async () => {
    let now = Date.parse('2026-12-20T12:00:00.000Z');
    let available = true;
    const harness = await createHarness({
      now: () => now,
      ownerAvailable: () => available,
    });
    activeHarnesses.push(harness);

    const activity = await harness.activity.execute(ownerContext, 'activity.create', {
      source: 'test-publisher',
      title: 'Expiring approvals',
      requestKey: 'exp-root',
    });
    const expiring = await harness.activity.execute(ownerContext, 'activity.interaction.open', {
      activityId: activity.id,
      kind: 'acknowledgement',
      prompt: 'Approve before deadline',
      inputSchema: { type: 'boolean' },
      expiresAt: new Date(now + 60_000).toISOString(),
      requestKey: 'exp-open',
    });
    const offline = await harness.activity.execute(ownerContext, 'activity.interaction.open', {
      activityId: activity.id,
      kind: 'acknowledgement',
      prompt: 'Approve while owner offline',
      inputSchema: { type: 'boolean' },
      requestKey: 'off-open',
    });

    now += 120_000;
    await expect(
      harness.activity.execute(humanApprover, 'activity.interaction.answer', {
        id: expiring.id,
        expectedVersion: 1,
        answer: true,
        requestKey: 'late-answer',
      }),
    ).rejects.toMatchObject({ code: 'EXPIRED' });
    expect((await harness.activity.execute(humanApprover, 'activity.read', { id: expiring.id })).record).toMatchObject({
      status: 'expired',
    });

    available = false;
    const offlineView = await harness.activity.execute(humanApprover, 'activity.read', { id: offline.id });
    expect(offlineView.interactionAction).toMatchObject({
      enabled: false,
      reason: expect.stringMatching(/unavailable/i),
    });
    await expect(
      harness.activity.execute(humanApprover, 'activity.interaction.answer', {
        id: offline.id,
        expectedVersion: 1,
        answer: true,
        requestKey: 'offline-answer',
      }),
    ).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect((await harness.activity.execute(ownerContext, 'activity.interaction.pull', {})).records).toHaveLength(0);
  });

  // case: S-355.5
  it('denies read-only identities on both Activity and workflow REST without leaking answer contents', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
    const harness = await createHarness();
    activeHarnesses.push(harness);
    const { runId, jobId, stepId, interactionId } = await startWaitingApproval(harness.engine, { humanOnly: true });

    const view = await harness.activity.execute(readOnlyHuman, 'activity.read', { id: interactionId });
    expect(view.interactionAction).toMatchObject({ enabled: false });

    const secretComment = 'do-not-leak-restricted-answer-xyz';
    await expect(
      harness.activity.execute(readOnlyHuman, 'activity.interaction.answer', {
        id: interactionId,
        expectedVersion: 1,
        answer: { action: 'approve', comment: secretComment },
        requestKey: 'ro-attempt',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const rbacForSeed = createWorkflowDaemonRbacDeps(harness.db, undefined, { defaultTenantId: TENANT_ID });
    await rbacForSeed.roles.ensureBuiltInRoles(TENANT_ID);
    await rbacForSeed.users.create({
      userId: 'user:viewer',
      tenantId: TENANT_ID,
      email: 'viewer@example.com',
      status: 'active',
      isOwner: true,
    });
    const viewerInitiating: InitiatingPrincipalRef & { authorityValidUntil: number } = {
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      principalKind: 'human',
      principalId: 'user:viewer',
      credentialId: 'user:user:viewer',
      initiatorUserId: 'user:viewer',
      submittedExecutionCeiling: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      authorityValidUntil: Date.now() + 60 * 60 * 1000,
    };
    await harness.engine.updateRun(runId, (draft) => {
      draft.metadata = {
        ...(draft.metadata ?? {}),
        initiatingPrincipal: viewerInitiating,
      };
    });
    const readOnlyAuth: AuthContext = {
      type: 'user',
      userId: 'user:viewer',
      tokenId: 'tok-viewer',
      namespaceId: TENANT_ID,
      tier: 'free',
      permissions: ['activity.read'],
    };
    const restDenied = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/approvals/resolve`,
      headers: {
        ...forwardedIdentityHeaders(readOnlyAuth, INTERNAL_SECRET),
        'x-kb-project-id': PROJECT_ID,
      },
      payload: { jobId, stepId, action: 'approve', comment: secretComment },
    });
    expect(restDenied.statusCode).toBe(403);
    expect(restDenied.json()).toMatchObject({ ok: false, error: { code: 'KB_ACTIVITY_FORBIDDEN' } });

    // Machine identity cannot answer a human-only approval either.
    await expect(
      harness.activity.execute(ownerContext, 'activity.interaction.answer', {
        id: interactionId,
        expectedVersion: 1,
        answer: { action: 'approve', comment: secretComment },
        requestKey: 'machine-attempt',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Request remains open and stored audit rows never contain answer text.
    expect((await harness.activity.execute(readOnlyHuman, 'activity.read', { id: interactionId })).record).toMatchObject({
      status: 'open',
    });
    const auditRows = await harness.db.find<BaseDocument & { category: string }>('platform_activity_v1', { category: 'audit' });
    expect(JSON.stringify(auditRows)).not.toContain(secretComment);
  });

  // case: S-355.6
  it('survives restart between action execution and receipt acknowledgement without duplicating the action', async () => {
    const harness = await createHarness();
    activeHarnesses.push(harness);
    const { runId, interactionId } = await startWaitingApproval(harness.engine);

    const receipt = await harness.activity.execute(humanApprover, 'activity.interaction.answer', {
      id: interactionId,
      expectedVersion: 1,
      answer: { action: 'approve' },
      requestKey: 'durable-approve',
    });

    // Simulate interruption right after the owner persists activityReceiptId and runs the
    // approval transition, before the acknowledgement reaches Activity.
    const originalExecute = harness.activity.execute.bind(harness.activity);
    let ackDropped = false;
    harness.activity.execute = (async (ctx, op, input) => {
      if (op === 'activity.interaction.acknowledge' && !ackDropped) {
        ackDropped = true;
        throw new Error('Simulated crash before receipt acknowledgement');
      }
      return originalExecute(ctx, op, input);
    }) as typeof harness.activity.execute;

    let resolveCalls = 0;
    const originalResolve = harness.engine.resolveApproval.bind(harness.engine);
    harness.engine.resolveApproval = (async (...args) => {
      resolveCalls += 1;
      return originalResolve(...args);
    }) as typeof harness.engine.resolveApproval;

    await harness.engine.deliverActivityApprovals(runId);
    expect(ackDropped).toBe(true);
    expect(resolveCalls).toBe(1);

    // Full SQLite reopen & engine restart — receipt survives with uncertain delivery status.
    await harness.reopen();
    await harness.engine.recoverActivityApprovals();

    const repeatPull = await harness.activity.execute(ownerContext, 'activity.interaction.pull', { id: interactionId });
    expect(repeatPull.records).toHaveLength(1);
    expect(repeatPull.records[0]).toMatchObject({ id: receipt.id, status: 'uncertain' });

    let postRestartResolves = 0;
    const postRestartOriginalResolve = harness.engine.resolveApproval.bind(harness.engine);
    harness.engine.resolveApproval = (async (...args) => {
      postRestartResolves += 1;
      return postRestartOriginalResolve(...args);
    }) as typeof harness.engine.resolveApproval;

    // Reconciliation confirms the already-recorded execution receipt without re-running the action.
    await harness.engine.deliverActivityApprovals(runId);
    expect(postRestartResolves).toBe(0);
    expect(resolveCalls + postRestartResolves).toBe(1);
    const reconciled = await harness.engine.getRun(runId);
    expect(reconciled?.jobs[0]?.steps[0]).toMatchObject({
      status: 'success',
      outputs: { approved: true },
      activityReceiptId: receipt.id,
    });

    // Receipt is acknowledged/closed so no further pulls return it.
    const finalPull = await harness.activity.execute(ownerContext, 'activity.interaction.pull', { id: interactionId });
    expect(finalPull.records).toHaveLength(0);
  });

  it('allows a secured-mode browser-session admin with wildcard permission to resolve an approval via REST', async () => {
    process.env.GATEWAY_INTERNAL_SECRET = INTERNAL_SECRET;
    const harness = await createHarness();
    activeHarnesses.push(harness);
    const { runId, jobId, stepId } = await startWaitingApproval(harness.engine);

    const rbacForAdmin = createWorkflowDaemonRbacDeps(harness.db, undefined, { defaultTenantId: TENANT_ID });
    await rbacForAdmin.roles.ensureBuiltInRoles(TENANT_ID);
    await rbacForAdmin.users.create({
      userId: 'admin-user',
      tenantId: TENANT_ID,
      email: 'admin@example.com',
      status: 'active',
      isOwner: true,
    });
    const adminInitiating: InitiatingPrincipalRef & { authorityValidUntil: number } = {
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      principalKind: 'human',
      principalId: 'admin-user',
      credentialId: 'user:admin-user',
      initiatorUserId: 'admin-user',
      submittedExecutionCeiling: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      authorityValidUntil: Date.now() + 60 * 60 * 1000,
    };
    await harness.engine.updateRun(runId, (draft) => {
      draft.metadata = {
        ...(draft.metadata ?? {}),
        initiatingPrincipal: adminInitiating,
      };
    });
    const adminAuth: AuthContext = {
      type: 'user',
      userId: 'admin-user',
      namespaceId: TENANT_ID,
      tier: 'enterprise',
      source: 'browser-session',
      permissions: ['*'],
    };

    const res = await harness.app.inject({
      method: 'POST',
      url: `/api/v1/runs/${runId}/approvals/resolve`,
      headers: forwardedIdentityHeaders(adminAuth, INTERNAL_SECRET),
      payload: { jobId, stepId, action: 'approve', comment: 'admin approved' },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, data: { runId, jobId, stepId, action: 'approve', resolved: true } });
    const updated = await harness.engine.getRun(runId);
    expect(updated?.jobs[0]?.steps[0]?.status).toBe('success');
  });
});
