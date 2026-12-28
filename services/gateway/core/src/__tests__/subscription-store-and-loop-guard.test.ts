import { describe, expect, it } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import {
  isReservedSystemEventType,
  matchesTopicPattern,
  RESERVED_SYSTEM_EVENT_PREFIXES,
  YamlTriggerSpecSchema,
  type PlatformEvent,
  type SubscriptionRecord,
  type YamlTriggerSpec,
} from '@kb-labs/gateway-contracts';
import {
  applyYamlTriggerImport,
  dryRunSubscription,
  evaluateSubscriptionMatch,
  EventInboxStore,
  planYamlTriggerImport,
  renderSubscriptionTemplates,
  SubscriptionConflictError,
  SubscriptionStore,
  TriggerLoopGuard,
} from '../index.js';

function makeEvent(overrides: Partial<PlatformEvent> = {}): PlatformEvent {
  return {
    id: overrides.id ?? 'evt-1',
    type: overrides.type ?? 'github.workflow_run.completed',
    source: overrides.source ?? 'conn:conn-gh-1',
    occurredAt: overrides.occurredAt ?? '2026-12-26T00:00:00.000Z',
    tenantId: overrides.tenantId ?? 'tenant-1',
    projectId: overrides.projectId ?? 'proj-1',
    subject: overrides.subject,
    correlationId: overrides.correlationId,
    causationId: overrides.causationId,
    causationDepth: overrides.causationDepth,
    data: overrides.data ?? {
      conclusion: 'failure',
      repository: { id: '42', fullName: 'kb-labs/core' },
      headSha: 'abc123',
      actor: { login: 'kb-bot[bot]' },
    },
  };
}

function makeSubInput(overrides: Partial<SubscriptionRecord> = {}) {
  return {
    subscriptionId: overrides.subscriptionId,
    tenantId: overrides.tenantId ?? 'tenant-1',
    projectId: overrides.projectId ?? 'proj-1',
    name: overrides.name ?? 'CI recovery',
    description: overrides.description ?? 'Recover failing GitHub CI runs',
    enabled: overrides.enabled ?? true,
    source: overrides.source ?? 'conn:conn-gh-1',
    event: overrides.event ?? 'github.workflow_run.*',
    match: overrides.match ?? { conclusion: 'failure' },
    workflowRef: overrides.workflowRef ?? 'workflows/ci-recover.yml@master',
    grantId: overrides.grantId ?? 'grant-1',
    inputs: overrides.inputs,
    idempotencyKeyTemplate: overrides.idempotencyKeyTemplate,
    concurrencyGroupTemplate: overrides.concurrencyGroupTemplate,
    concurrencyPolicy: overrides.concurrencyPolicy,
    cooldownMs: overrides.cooldownMs,
    maxRunsPerWindow: overrides.maxRunsPerWindow,
    windowMs: overrides.windowMs,
    maxCausationDepth: overrides.maxCausationDepth,
    maxAttempts: overrides.maxAttempts,
    ttlMs: overrides.ttlMs,
    trustedBranch: overrides.trustedBranch ?? 'master',
  };
}

describe('event-inbox helpers & reserved system event guards', () => {
  it('blocks reserved system event namespaces case-insensitively', () => {
    expect(RESERVED_SYSTEM_EVENT_PREFIXES).toEqual([
      'marketplace.',
      'workflow.',
      'metering.',
      'system.',
    ]);
    expect(isReservedSystemEventType('marketplace.package.published')).toBe(true);
    expect(isReservedSystemEventType('WORKFLOW.run.failed')).toBe(true);
    expect(isReservedSystemEventType('Metering.budget.threshold_reached')).toBe(true);
    expect(isReservedSystemEventType('system.health.degraded')).toBe(true);
    expect(isReservedSystemEventType('github.workflow_run.completed')).toBe(false);
    expect(isReservedSystemEventType('workflows.custom')).toBe(false);
    expect(isReservedSystemEventType('marketplace')).toBe(false);
  });

  it('matches exact, wildcard prefix, and global event topic patterns', () => {
    expect(matchesTopicPattern('github.workflow_run.completed', 'github.workflow_run.completed')).toBe(true);
    expect(matchesTopicPattern('github.workflow_run.completed', 'github.workflow_run.requested')).toBe(false);
    expect(matchesTopicPattern('github.*', 'github.workflow_run.completed')).toBe(true);
    expect(matchesTopicPattern('github.*', 'github.push')).toBe(true);
    expect(matchesTopicPattern('github.*', 'githubx.push')).toBe(false);
    expect(matchesTopicPattern('github.*', 'github.')).toBe(false);
    expect(matchesTopicPattern('*', 'argocd.sync.failed')).toBe(true);
    expect(matchesTopicPattern('*', '')).toBe(false);
  });
});

describe('SubscriptionStore matching, template rendering, and dry-run', () => {
  it('evaluates dot-path match filters, renders event/header templates, and performs side-effect-free dry-run', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new SubscriptionStore({ docs });

    const sub = await store.create(
      makeSubInput({
        subscriptionId: 'sub-dry-run',
        source: 'conn:conn-gh-1',
        event: 'github.*',
        match: {
          type: 'github.workflow_run.completed',
          source: 'conn:conn-gh-1',
          subject: 'repo/42',
          conclusion: 'failure',
          'repository.fullName': 'kb-labs/core',
        },
        inputs: {
          sha: '$event.data.headSha',
          delivery: '$headers.x-github-delivery',
          repo: '${event.data.repository.fullName}',
          summary: 'CI ${event.data.conclusion} on ${event.data.repository.fullName} (${headers.x-github-delivery})',
          rawRepo: '$event.data.repository',
        },
        idempotencyKeyTemplate: '${event.data.repository.id}:${event.data.headSha}:${headers.x-github-delivery}',
        concurrencyGroupTemplate: 'ci-${event.data.repository.id}',
      }),
    );

    const sampleEvent = makeEvent({ subject: 'repo/42' });
    const sampleHeaders = { 'X-GitHub-Delivery': 'deliv-99' };

    expect(evaluateSubscriptionMatch(sampleEvent, sub)).toEqual({ matched: true });
    expect(
      evaluateSubscriptionMatch(
        makeEvent({ subject: 'repo/42', data: { conclusion: 'success', repository: { fullName: 'kb-labs/core' } } }),
        sub,
      ),
    ).toMatchObject({ matched: false });

    const rendered = renderSubscriptionTemplates(sampleEvent, sampleHeaders, sub);
    expect(rendered.inputs).toEqual({
      sha: 'abc123',
      delivery: 'deliv-99',
      repo: 'kb-labs/core',
      summary: 'CI failure on kb-labs/core (deliv-99)',
      rawRepo: { id: '42', fullName: 'kb-labs/core' },
    });
    expect(rendered.idempotencyKey).toBe('42:abc123:deliv-99');
    expect(rendered.concurrencyGroup).toBe('ci-42');

    // Dry-run produces preview with zero inbox/delivery side effects
    const preview = dryRunSubscription(sub, sampleEvent, sampleHeaders);
    expect(preview).toEqual({
      matched: true,
      renderedInputs: rendered.inputs,
      idempotencyKey: '42:abc123:deliv-99',
      concurrencyGroup: 'ci-42',
    });
    expect(await docs.count('event_inbox', {})).toBe(0);
    expect(await docs.count('event_deliveries', {})).toBe(0);
  });
});

describe('SubscriptionStore lifecycle', () => {
  // case: S-446.1
  it('tracks pausedAt/resumedAt, suppresses missed events while paused, and resumes without backlog flood', async () => {
    let now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const store = new SubscriptionStore({ docs, now: () => now });
    const inbox = new EventInboxStore({ docs, now: () => now });

    const created = await store.create(
      makeSubInput({ subscriptionId: 'sub-pause-test', event: 'github.workflow_run.*' }),
    );
    expect(created.enabled).toBe(true);
    expect(created.revision).toBe(1);

    // Pause subscription
    now += 1_000;
    const paused = await store.setEnabled('sub-pause-test', false);
    expect(paused.enabled).toBe(false);
    expect(paused.pausedAt).toBe(now);
    expect(paused.revision).toBe(2);

    // Active lookup excludes paused subscription
    expect(await store.listActiveByEvent('tenant-1', 'github.workflow_run.completed')).toHaveLength(0);

    // Deliver 3 matching events while paused -> all record as suppressed (reason: 'paused')
    const pausedEventIds: string[] = [];
    for (let i = 1; i <= 3; i++) {
      now += 1_000;
      const ingested = await inbox.ingestEvent({
        event: makeEvent({ id: `evt-paused-${i}` }),
        dedupKey: `dedup-paused-${i}`,
      });
      expect(ingested.status).toBe('accepted');
      if (ingested.status === 'replay_rejected' || ingested.status === 'conflict') {
        throw new Error('Expected accepted event');
      }
      pausedEventIds.push(ingested.eventId);
      const fanout = await inbox.fanoutEvent(ingested.eventId, [paused], { now });
      expect(fanout.created).toHaveLength(1);
      expect(fanout.created[0]!.status).toBe('suppressed');
      expect(fanout.created[0]!.reason).toBe('paused');
    }

    // Re-enable subscription -> sets resumedAt and restores active index
    now += 5_000;
    const resumed = await store.setEnabled('sub-pause-test', true);
    expect(resumed.enabled).toBe(true);
    expect(resumed.resumedAt).toBe(now);
    expect(resumed.pausedAt).toBe(paused.pausedAt);
    expect(resumed.revision).toBe(3);

    const activeAfterResume = await store.listActiveByEvent('tenant-1', 'github.workflow_run.completed');
    expect(activeAfterResume).toHaveLength(1);
    expect(activeAfterResume[0]!.subscriptionId).toBe('sub-pause-test');

    // Missed events remain suppressed (no backlog replay)
    for (const eventId of pausedEventIds) {
      const deliveries = await inbox.listDeliveries({ eventId });
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]!.status).toBe('suppressed');
      expect(deliveries[0]!.reason).toBe('paused');
    }

    // 1 new event after re-enable creates a pending delivery ready to admit
    now += 1_000;
    const freshIngest = await inbox.ingestEvent({
      event: makeEvent({ id: 'evt-after-resume' }),
      dedupKey: 'dedup-after-resume',
    });
    expect(freshIngest.status).not.toBe('replay_rejected');
    if (freshIngest.status === 'replay_rejected' || freshIngest.status === 'conflict') {
      throw new Error('Expected accepted event');
    }
    const freshFanout = await inbox.fanoutEvent(freshIngest.eventId, activeAfterResume, { now });
    expect(freshFanout.created).toHaveLength(1);
    expect(freshFanout.created[0]!.status).toBe('pending');

    const admitted = await inbox.markAdmitted(freshFanout.created[0]!.deliveryId, 'run-fresh-1', now);
    expect(admitted.status).toBe('admitted');

    // Also verify FinOps admission pause / operator resume semantics
    now += 1_000;
    const finopsPaused = await store.setAdmissionPaused('sub-pause-test', 'finops');
    expect(finopsPaused.admissionPausedBy).toBe('finops');
    expect(finopsPaused.revision).toBe(4);
    const cleared = await store.setAdmissionPaused('sub-pause-test', null);
    expect(cleared.admissionPausedBy).toBeNull();
    expect(cleared.revision).toBe(5);
  });

  // case: S-446.2
  it('soft-deletes a subscription, excludes it from active lookups and fan-out, and preserves admitted deliveries', async () => {
    let now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const store = new SubscriptionStore({ docs, now: () => now });
    const inbox = new EventInboxStore({ docs, now: () => now });

    const sub = await store.create(makeSubInput({ subscriptionId: 'sub-del-test' }));
    const ingest = await inbox.ingestEvent({
      event: makeEvent({ id: 'evt-before-del' }),
      dedupKey: 'dedup-before-del',
    });
    expect(ingest.status).not.toBe('replay_rejected');
    if (ingest.status === 'replay_rejected' || ingest.status === 'conflict') {
      throw new Error('Expected accepted event');
    }
    const fanout = await inbox.fanoutEvent(ingest.eventId, [sub], { now });
    const admitted = await inbox.markAdmitted(fanout.created[0]!.deliveryId, 'run-inflight-1', now);
    expect(admitted.status).toBe('admitted');

    // Soft-delete subscription
    now += 2_000;
    expect(await store.delete('sub-del-test')).toBe(true);
    expect(await store.delete('sub-del-test')).toBe(false);

    // Hidden from standard queries
    expect(await store.getById('sub-del-test')).toBeNull();
    expect(await store.listByProject('tenant-1', 'proj-1')).toHaveLength(0);
    expect(await store.listActiveByEvent('tenant-1', 'github.workflow_run.completed')).toHaveLength(0);

    // Persisted record retains deletedAt and enabled: false for audit/recovery
    const raw = await store.getById('sub-del-test', { includeDeleted: true });
    expect(raw?.enabled).toBe(false);
    expect(raw?.deletedAt).toBe(now);

    // Subsequent fan-out skips soft-deleted subscription cleanly
    const postDeleteIngest = await inbox.ingestEvent({
      event: makeEvent({ id: 'evt-after-del' }),
      dedupKey: 'dedup-after-del',
    });
    expect(postDeleteIngest.status).not.toBe('replay_rejected');
    if (postDeleteIngest.status === 'replay_rejected' || postDeleteIngest.status === 'conflict') {
      throw new Error('Expected accepted event');
    }
    const postDeleteFanout = await inbox.fanoutEvent(postDeleteIngest.eventId, [raw!], { now });
    expect(postDeleteFanout.created).toHaveLength(0);

    // Already-admitted delivery remains untouched
    const deliveries = await inbox.listDeliveries({ subscriptionId: 'sub-del-test' });
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.status).toBe('admitted');
    expect(deliveries[0]!.runId).toBe('run-inflight-1');
  });

  // case: S-446.3
  it('plans YAML trigger import without silently re-enabling paused triggers or widening grants, and enforces CAS revisions', async () => {
    let now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const store = new SubscriptionStore({ docs, now: () => now });

    const pausedSub = await store.create(
      makeSubInput({
        subscriptionId: 'sub-paused',
        enabled: false,
        event: 'github.workflow_run.completed',
        workflowRef: 'workflows/old.yml@master',
      }),
    );
    const grantSub = await store.create(
      makeSubInput({
        subscriptionId: 'sub-grant',
        enabled: true,
        grantId: 'grant-narrow',
      }),
    );
    const unchangedSub = await store.create(
      makeSubInput({
        subscriptionId: 'sub-same',
        enabled: true,
        source: 'conn:conn-gh-1',
        event: 'github.push',
        match: { ref: 'refs/heads/master' },
        workflowRef: 'workflows/same.yml@master',
        grantId: 'grant-1',
      }),
    );

    const yamlSpecs: YamlTriggerSpec[] = [
      YamlTriggerSpecSchema.parse({
        subscriptionId: 'sub-paused',
        name: 'CI recovery',
        description: 'Recover failing GitHub CI runs',
        enabled: true,
        source: 'conn:conn-gh-1',
        event: 'github.workflow_run.completed',
        match: { conclusion: 'failure' },
        workflowRef: 'workflows/new.yml@master',
        grantId: 'grant-1',
        trustedBranch: 'master',
      }),
      YamlTriggerSpecSchema.parse({
        subscriptionId: 'sub-grant',
        name: 'CI recovery',
        description: 'Recover failing GitHub CI runs',
        enabled: true,
        source: 'conn:conn-gh-1',
        event: 'github.workflow_run.*',
        match: { conclusion: 'failure' },
        workflowRef: 'workflows/ci-recover.yml@master',
        grantId: 'grant-wide',
        grantCapabilities: ['shell:sandbox', 'repo:write'],
        trustedBranch: 'master',
      }),
      YamlTriggerSpecSchema.parse({
        subscriptionId: 'sub-same',
        name: 'CI recovery',
        description: 'Recover failing GitHub CI runs',
        enabled: true,
        source: 'conn:conn-gh-1',
        event: 'github.push',
        match: { ref: 'refs/heads/master' },
        workflowRef: 'workflows/same.yml@master',
        grantId: 'grant-1',
        trustedBranch: 'master',
      }),
      YamlTriggerSpecSchema.parse({
        subscriptionId: 'sub-new',
        name: 'New trigger',
        enabled: true,
        source: 'conn:conn-gh-1',
        event: 'argocd.sync.failed',
        workflowRef: 'workflows/ops.yml@master',
        grantId: 'grant-ops',
      }),
      YamlTriggerSpecSchema.parse({
        subscriptionId: 'sub-untrusted',
        source: 'conn:conn-gh-1',
        event: 'github.push',
        workflowRef: 'workflows/pr.yml@feature-branch',
        grantId: 'grant-1',
        trustedBranch: 'feature-branch',
      }),
    ];

    const plan = planYamlTriggerImport([pausedSub, grantSub, unchangedSub], yamlSpecs, 'master');
    const byId = new Map(plan.entries.map((e) => [e.subscriptionId, e]));

    expect(byId.get('sub-paused')?.action).toBe('paused_preserved');
    expect(byId.get('sub-paused')?.expectedRevision).toBe(1);
    expect(byId.get('sub-grant')?.action).toBe('grant_expansion_blocked');
    expect(byId.get('sub-grant')?.expectedRevision).toBe(1);
    expect(byId.get('sub-same')?.action).toBe('unchanged');
    expect(byId.get('sub-new')?.action).toBe('create');
    expect(byId.get('sub-untrusted')?.action).toBe('conflict');

    // Direct store CAS check rejects stale revision with SUBSCRIPTION_CONFLICT
    now += 1_000;
    await store.update('sub-paused', { description: 'concurrent studio edit' }, { expectedRevision: 1 });
    try {
      await store.update('sub-paused', { description: 'stale write' }, { expectedRevision: 1 });
      expect.unreachable('Expected SubscriptionConflictError');
    } catch (err) {
      expect(err).toBeInstanceOf(SubscriptionConflictError);
      expect((err as SubscriptionConflictError).code).toBe('SUBSCRIPTION_CONFLICT');
    }

    // Stale CAS revision in applyYamlTriggerImport fails closed with SUBSCRIPTION_CONFLICT
    await expect(
      applyYamlTriggerImport(plan, {
        store,
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        expectedRevisions: { 'sub-paused': 1 },
      }),
    ).rejects.toMatchObject({ code: 'SUBSCRIPTION_CONFLICT' });

    // Apply without confirmation flags: creates sub-new, preserves paused state on sub-paused, blocks grant widening on sub-grant
    const freshPlan = planYamlTriggerImport(
      await store.listByProject('tenant-1', 'proj-1'),
      yamlSpecs,
      'master',
    );
    const firstApply = await applyYamlTriggerImport(freshPlan, {
      store,
      tenantId: 'tenant-1',
      projectId: 'proj-1',
    });

    expect(firstApply.created.map((s) => s.subscriptionId)).toEqual(['sub-new']);
    expect((await store.getById('sub-paused'))?.enabled).toBe(false);
    expect((await store.getById('sub-paused'))?.workflowRef).toBe('workflows/new.yml@master');
    expect((await store.getById('sub-grant'))?.grantId).toBe('grant-narrow');
    expect(firstApply.skipped.some((s) => s.subscriptionId === 'sub-grant')).toBe(true);
    expect(firstApply.skipped.some((s) => s.subscriptionId === 'sub-untrusted')).toBe(true);

    // Operator explicitly confirms paused re-enable and grant expansion using current revisions
    const confirmPlan = planYamlTriggerImport(
      await store.listByProject('tenant-1', 'proj-1'),
      yamlSpecs,
      'master',
    );
    const confirmed = await applyYamlTriggerImport(confirmPlan, {
      store,
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      confirmPausedReenable: true,
      confirmGrantChanges: true,
    });

    expect(confirmed.updated.map((s) => s.subscriptionId).sort()).toEqual([
      'sub-grant',
      'sub-paused',
    ]);
    expect((await store.getById('sub-paused'))?.enabled).toBe(true);
    expect((await store.getById('sub-grant'))?.grantId).toBe('grant-wide');
  });
});

describe('TriggerLoopGuard', () => {
  // case: S-440.7
  it('stops recursive bot-triggered runs deterministically via cooldownMs and maxRunsPerWindow under controlled clock', async () => {
    let now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const guard = new TriggerLoopGuard({ docs, now: () => now });

    const base = {
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      subscriptionId: 'sub-ci-bot',
      cooldownMs: 30_000,
      maxRunsPerWindow: 2,
      windowMs: 120_000,
    };

    // Run 1 at t=0 allowed
    expect(await guard.checkAndRecord({ ...base, event: makeEvent({ id: 'evt-1' }) })).toEqual({
      allowed: true,
    });

    // Retry at t=10s blocked by cooldown (20s remaining)
    now += 10_000;
    expect(await guard.checkAndRecord({ ...base, event: makeEvent({ id: 'evt-2' }) })).toEqual({
      allowed: false,
      reason: 'cooldown_active',
      retryAfterMs: 20_000,
    });

    // Run 2 at t=30s allowed
    now += 20_000;
    expect(await guard.checkAndRecord({ ...base, event: makeEvent({ id: 'evt-3' }) })).toEqual({
      allowed: true,
    });

    // Run 3 at t=60s passes cooldown but hits maxRunsPerWindow (2 runs in 120s window)
    now += 30_000;
    const rateLimited = await guard.checkAndRecord({ ...base, event: makeEvent({ id: 'evt-4' }) });
    expect(rateLimited.allowed).toBe(false);
    if (!rateLimited.allowed) {
      expect(rateLimited.reason).toBe('rate_limit_exceeded');
      expect(rateLimited.retryAfterMs).toBe(60_000);
    }

    // Durable across fresh TriggerLoopGuard instance pointing at same DB
    const restartedGuard = new TriggerLoopGuard({ docs, now: () => now });
    expect(
      await restartedGuard.checkAndRecord({ ...base, event: makeEvent({ id: 'evt-5' }) }),
    ).toMatchObject({ allowed: false, reason: 'rate_limit_exceeded' });

    // Window rolls over at t=120s -> run allowed again
    now += 60_000;
    expect(
      await restartedGuard.checkAndRecord({ ...base, event: makeEvent({ id: 'evt-6' }) }),
    ).toEqual({ allowed: true });
  });

  // case: S-443.2
  it('suppresses direct A -> A self-loops and indirect A -> B -> A causationDepth loops with explicit reasons', async () => {
    const now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const guard = new TriggerLoopGuard({ docs, now: () => now });

    // Direct self-loop via __originSubscriptionId
    expect(
      await guard.checkAndRecord({
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        subscriptionId: 'sub-watchdog',
        event: makeEvent({
          type: 'workflow.run.failed',
          data: { __originSubscriptionId: 'sub-watchdog' },
        }),
      }),
    ).toEqual({ allowed: false, reason: 'self_loop' });

    // Direct self-loop via source prefix
    expect(
      await guard.checkAndRecord({
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        subscriptionId: 'sub-watchdog',
        event: makeEvent({
          type: 'workflow.run.failed',
          source: 'subscription:sub-watchdog',
        }),
      }),
    ).toEqual({ allowed: false, reason: 'self_loop' });

    // Direct self-loop via causationId prefix
    expect(
      await guard.checkAndRecord({
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        subscriptionId: 'sub-watchdog',
        event: makeEvent({
          type: 'workflow.run.failed',
          causationId: 'sub:sub-watchdog',
        }),
      }),
    ).toEqual({ allowed: false, reason: 'self_loop' });

    // Explicit allowSelfLoop bypasses only self-loop check
    expect(
      await guard.checkAndRecord({
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        subscriptionId: 'sub-watchdog',
        allowSelfLoop: true,
        event: makeEvent({
          type: 'workflow.run.failed',
          source: 'subscription:sub-watchdog',
        }),
      }),
    ).toEqual({ allowed: true });

    // Indirect loop A -> B -> A hits default maxCausationDepth (3)
    expect(
      await guard.checkAndRecord({
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        subscriptionId: 'sub-a',
        event: makeEvent({ causationDepth: 2 }),
      }),
    ).toEqual({ allowed: true });

    expect(
      await guard.checkAndRecord({
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        subscriptionId: 'sub-a',
        event: makeEvent({ causationDepth: 3 }),
      }),
    ).toEqual({ allowed: false, reason: 'causation_depth_exceeded' });

    // Custom maxCausationDepth respected
    expect(
      await guard.checkAndRecord({
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        subscriptionId: 'sub-b',
        maxCausationDepth: 2,
        event: makeEvent({ causationDepth: 2 }),
      }),
    ).toEqual({ allowed: false, reason: 'causation_depth_exceeded' });
  });

  // case: S-440.7
  it('V3-01: enforces replica-safe optimistic CAS when two separate TriggerLoopGuard instances race on maxRunsPerWindow: 1', async () => {
    let now = 1_700_000_000_000;
    const baseDocs = createInMemoryDocumentDatabase({ now: () => now });

    // Force both guards to complete find() before either attempts insertOne()/updateOne().
    let findBarrierCount = 0;
    let releaseBarrier!: () => void;
    let barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    const resetBarrier = () => {
      findBarrierCount = 0;
      barrier = new Promise<void>((resolve) => {
        releaseBarrier = resolve;
      });
    };

    let barrierActive = true;
    const synchronizedDocs = new Proxy(baseDocs, {
      get(target, prop, receiver) {
        if (prop === 'find') {
          return async (...args: Parameters<typeof target.find>) => {
            const result = await target.find(...args);
            if (barrierActive && args[0] === 'trigger_loop_guard_state') {
              findBarrierCount += 1;
              if (findBarrierCount >= 2) {
                barrierActive = false;
                releaseBarrier();
              } else {
                await barrier;
              }
            }
            return result;
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    const guardA = new TriggerLoopGuard({ docs: synchronizedDocs, now: () => now });
    const guardB = new TriggerLoopGuard({ docs: synchronizedDocs, now: () => now });

    // Phase 1: insert race (no existing doc)
    const [resInsertA, resInsertB] = await Promise.all([
      guardA.checkAndRecord({
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        subscriptionId: 'sub-race',
        deliveryId: 'dlv-1',
        maxRunsPerWindow: 1,
        windowMs: 60_000,
        event: makeEvent({ id: 'evt-race-1' }),
      }),
      guardB.checkAndRecord({
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        subscriptionId: 'sub-race',
        deliveryId: 'dlv-2',
        maxRunsPerWindow: 1,
        windowMs: 60_000,
        event: makeEvent({ id: 'evt-race-2' }),
      }),
    ]);
    const insertResults = [resInsertA, resInsertB];
    expect(insertResults.filter((r) => r.allowed)).toHaveLength(1);
    expect(insertResults.filter((r) => !r.allowed)).toMatchObject([
      { allowed: false, reason: 'rate_limit_exceeded' },
    ]);

    // Phase 2: update race (existing doc at revision 1, window rolled over, maxRunsPerWindow: 1)
    now += 120_000;
    resetBarrier();
    barrierActive = true;
    const [resUpdateA, resUpdateB] = await Promise.all([
      guardA.checkAndRecord({
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        subscriptionId: 'sub-race',
        deliveryId: 'dlv-3',
        maxRunsPerWindow: 1,
        windowMs: 60_000,
        event: makeEvent({ id: 'evt-race-3' }),
      }),
      guardB.checkAndRecord({
        tenantId: 'tenant-1',
        projectId: 'proj-1',
        subscriptionId: 'sub-race',
        deliveryId: 'dlv-4',
        maxRunsPerWindow: 1,
        windowMs: 60_000,
        event: makeEvent({ id: 'evt-race-4' }),
      }),
    ]);
    const updateResults = [resUpdateA, resUpdateB];
    expect(updateResults.filter((r) => r.allowed)).toHaveLength(1);
    expect(updateResults.filter((r) => !r.allowed)).toMatchObject([
      { allowed: false, reason: 'rate_limit_exceeded' },
    ]);
  });

  // case: S-440.7
  it('V3-02: allows retries with the same deliveryId without self-suppressing or double-counting', async () => {
    let now = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase({ now: () => now });
    const guard = new TriggerLoopGuard({ docs, now: () => now, maxRecentDeliveryIds: 3 });

    const base = {
      tenantId: 'tenant-1',
      projectId: 'proj-1',
      subscriptionId: 'sub-retry',
      cooldownMs: 30_000,
      maxRunsPerWindow: 1,
      windowMs: 120_000,
    };

    // First attempt of dlv-A allowed and recorded
    expect(
      await guard.checkAndRecord({
        ...base,
        deliveryId: 'dlv-A',
        event: makeEvent({ id: 'evt-A' }),
      }),
    ).toEqual({ allowed: true });

    // Retry of dlv-A within cooldown & at maxRunsPerWindow: 1 still allowed
    now += 2_000;
    expect(
      await guard.checkAndRecord({
        ...base,
        deliveryId: 'dlv-A',
        event: makeEvent({ id: 'evt-A' }),
      }),
    ).toEqual({ allowed: true });

    // Different delivery dlv-B is still blocked by cooldown
    expect(
      await guard.checkAndRecord({
        ...base,
        deliveryId: 'dlv-B',
        event: makeEvent({ id: 'evt-B' }),
      }),
    ).toMatchObject({ allowed: false, reason: 'cooldown_active' });

    // After cooldown expires, dlv-B is still blocked by maxRunsPerWindow (dlv-A retry did not double-count)
    now += 30_000;
    expect(
      await guard.checkAndRecord({
        ...base,
        deliveryId: 'dlv-B',
        event: makeEvent({ id: 'evt-B' }),
      }),
    ).toMatchObject({ allowed: false, reason: 'rate_limit_exceeded' });

    // Verify bounded recentDeliveryIds retention (maxRecentDeliveryIds: 3)
    for (const id of ['dlv-C', 'dlv-D', 'dlv-E']) {
      now += 150_000;
      expect(
        await guard.checkAndRecord({
          ...base,
          deliveryId: id,
          event: makeEvent({ id: `evt-${id}` }),
        }),
      ).toEqual({ allowed: true });
    }
    const [doc] = await docs.find<{ id: string; createdAt: number; updatedAt: number; recentDeliveryIds?: string[] }>(
      'trigger_loop_guard_state',
      {},
      { limit: 1 },
    );
    expect(doc?.recentDeliveryIds).toEqual(['dlv-C', 'dlv-D', 'dlv-E']);
  });
});
