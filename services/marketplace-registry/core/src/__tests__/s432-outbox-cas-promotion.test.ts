import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type { IStorage, ILogger } from '@kb-labs/core-platform';
import { InMemoryCache, InMemoryStorage } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import {
  diffTriggerTemplatePermissions,
  validateTriggerTemplate,
  validateTriggerTemplates,
  type MarketplaceOutboxRecord,
  type TriggerTemplate,
} from '@kb-labs/marketplace-registry-contracts';
import { MarketplaceOutboxStore, RegistryService } from '../index.js';
import { makeValidTarballForPublish } from './test-tarball-helper.js';

function tarForPkg(name: string, version: string, identity: string, seed: string): Buffer {
  return makeValidTarballForPublish(
    { primaryKind: 'plugin', meta: { name, version, identity } },
    [{ name: 'package/dist/seed.js', content: `export const seed = ${JSON.stringify(seed)};\n` }],
  );
}

const noopLogger: ILogger = new NoOpLogger();

function sha256Integrity(bytes: Buffer): string {
  return `sha256-${createHash('sha256').update(bytes).digest('base64')}`;
}

function makeService(storage: IStorage): RegistryService {
  return new RegistryService({
    storage,
    cache: new InMemoryCache(),
    logger: noopLogger,
    baseUrl: 'http://localhost:5071',
    siteUrl: 'https://kblabs.ru',
  });
}

function makeTriggerTemplate(overrides?: Partial<TriggerTemplate>): TriggerTemplate {
  return {
    id: 'ci-pr-review',
    name: 'CI PR Review',
    description: 'Runs review workflow on pull requests.',
    sourcePreset: 'github',
    event: 'pull_request.opened',
    filter: { action: 'opened' },
    workflowRef: './workflows/pr-review.yaml',
    inputMapping: { prNumber: '$.pull_request.number' },
    requiredPermissions: ['git.read', 'vault.secret.read'],
    ...overrides,
  };
}

describe('ADR-0071: Marketplace Outbox, CAS promotion & TriggerTemplate', () => {
  // case: S-441.1, S-441.2
  it('persists candidate publish outbox events across restart and drains idempotently', async () => {
    const storage = new InMemoryStorage();
    const svcBeforeRestart = makeService(storage);
    const v1Bytes = tarForPkg('review-bot', '1.0.0', '@acme/review-bot', 'candidate-tarball-1.0.0');
    const v1Integrity = sha256Integrity(v1Bytes);

    await svcBeforeRestart.publish(
      v1Bytes,
      {
        meta: {
          name: 'review-bot',
          version: '1.0.0',
          identity: '@acme/review-bot',
          description: 'Candidate review bot',
        },
        visibility: 'private',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );

    // Simulate process restart: brand-new RegistryService over the same durable IStorage.
    const svcAfterRestart = makeService(storage);
    const pending = await svcAfterRestart.listPendingOutbox();
    expect(pending).toHaveLength(1);

    const record = pending[0]!;
    expect(record.status).toBe('pending');
    expect(record.eventType).toBe('marketplace.package.published');
    expect(record.idempotencyKey).toBe('publish:acme/review-bot@1.0.0:candidate');
    expect(record.payload).toMatchObject({
      packageId: 'acme/review-bot',
      handle: 'acme',
      name: 'review-bot',
      version: '1.0.0',
      integrity: v1Integrity,
      channel: 'candidate',
      visibility: 'private',
      primaryKind: 'plugin',
      authorNamespaceId: 'ns-acme',
      channelRevision: 1,
    });

    const delivered: MarketplaceOutboxRecord[] = [];
    const firstDrain = await svcAfterRestart.drainOutbox(async (ev) => {
      delivered.push(ev);
    });
    expect(firstDrain).toEqual({ dispatched: 1, failed: 0, errors: [] });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.id).toBe(record.id);

    // Re-drain after dispatch is a no-op.
    expect(await svcAfterRestart.listPendingOutbox()).toEqual([]);
    const secondDrain = await svcAfterRestart.drainOutbox(async (ev) => {
      delivered.push(ev);
    });
    expect(secondDrain).toEqual({ dispatched: 0, failed: 0, errors: [] });
    expect(delivered).toHaveLength(1);
  });

  // case: S-441.1
  it('enforces idempotent enqueue and records dispatch failures in MarketplaceOutboxStore', async () => {
    const storage = new InMemoryStorage();
    const store = new MarketplaceOutboxStore({ storage, logger: noopLogger });

    const first = await store.enqueue({
      eventType: 'marketplace.package.published',
      idempotencyKey: 'publish:acme/pkg@1.0.0:candidate',
      payload: { packageId: 'acme/pkg', version: '1.0.0' },
    });
    const duplicate = await store.enqueue({
      eventType: 'marketplace.package.published',
      idempotencyKey: 'publish:acme/pkg@1.0.0:candidate',
      payload: { packageId: 'acme/pkg', version: '9.9.9' },
    });
    expect(duplicate.id).toBe(first.id);
    expect(duplicate.eventId).toBe(first.eventId);
    expect(duplicate.payload).toEqual({ packageId: 'acme/pkg', version: '1.0.0' });
    expect(await store.listPending()).toHaveLength(1);

    const t0 = 1_700_000_000_000;
    const drainResult = await store.drain(async () => {
      throw new Error('downstream unavailable');
    }, t0);
    expect(drainResult).toEqual({
      dispatched: 0,
      failed: 1,
      errors: [{ id: first.id, error: 'downstream unavailable' }],
    });
    // Not yet due right after failure.
    expect(await store.listPending(t0)).toEqual([]);
    // Still pending with exponential backoff nextRetryAt set in the future.
    const dueAfterBackoff = await store.listPending(t0 + 1_000);
    expect(dueAfterBackoff).toHaveLength(1);
    expect(dueAfterBackoff[0]).toMatchObject({
      id: first.id,
      status: 'pending',
      attempts: 1,
      lastError: 'downstream unavailable',
      nextRetryAt: new Date(t0 + 1_000).toISOString(),
    });
  });

  // case: S-441.1
  it('retries transient outbox failures with exponential backoff until recovery or terminal failure', async () => {
    const storage = new InMemoryStorage();
    const store = new MarketplaceOutboxStore({ storage, logger: noopLogger });
    const t0 = 1_700_000_000_000;

    // 1. Recoverable item fails twice (backoff 1s, then 2s) and succeeds on attempt 3.
    const recoverable = await store.enqueue({
      eventType: 'marketplace.package.published',
      idempotencyKey: 'publish:acme/recoverable@1.0.0:candidate',
      payload: { packageId: 'acme/recoverable', version: '1.0.0' },
    });

    let calls = 0;
    const flakeyDispatch = async () => {
      calls += 1;
      if (calls <= 2) {
        throw new Error(`transient-${calls}`);
      }
    };

    expect(await store.drain(flakeyDispatch, t0)).toMatchObject({ dispatched: 0, failed: 1 });
    // Before 1s backoff expires, nothing is dispatched.
    expect(await store.drain(flakeyDispatch, t0 + 999)).toEqual({ dispatched: 0, failed: 0, errors: [] });
    // At t0 + 1000, attempt 2 runs and fails with 2s backoff.
    expect(await store.drain(flakeyDispatch, t0 + 1_000)).toMatchObject({ dispatched: 0, failed: 1 });
    expect(await store.listPending(t0 + 2_999)).toEqual([]);
    // At t0 + 3000, attempt 3 runs and succeeds.
    expect(await store.drain(flakeyDispatch, t0 + 3_000)).toEqual({ dispatched: 1, failed: 0, errors: [] });
    expect(await store.listPending(t0 + 1_000_000)).toEqual([]);
    expect(calls).toBe(3);

    // Verify terminal transition after maxAttempts (5) consecutive failures.
    const doomed = await store.enqueue({
      eventType: 'marketplace.channel.promoted',
      idempotencyKey: 'promote:acme/doomed@1.0.0:stable:rev1',
      payload: { packageId: 'acme/doomed', version: '1.0.0' },
    });
    let cursor = t0;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const res = await store.drain(async () => {
        throw new Error(`permanent-${attempt}`);
      }, cursor);
      expect(res.failed).toBe(1);
      expect(res.errors[0]?.id).toBe(doomed.id);
      cursor += 60_000;
    }
    expect(await store.listPending(t0 + 10_000_000)).toEqual([]);
    expect(recoverable.id).not.toBe(doomed.id);
    const rawDoomed = await storage.read(`marketplace-registry/outbox/pending/${doomed.id}.json`);
    expect(JSON.parse(rawDoomed!.toString('utf8'))).toMatchObject({
      id: doomed.id,
      status: 'failed',
      attempts: 5,
      lastError: 'permanent-5',
    });
  });

  // case: S-441.4
  it('rejects stale CAS promotion and integrity mismatch without downgrading stable', async () => {
    const storage = new InMemoryStorage();
    const svc = makeService(storage);
    const v1Bytes = tarForPkg('cas-pkg', '1.0.0', '@acme/cas-pkg', 'tarball-v1');
    const v2Bytes = tarForPkg('cas-pkg', '2.0.0', '@acme/cas-pkg', 'tarball-v2');
    const v1Integrity = sha256Integrity(v1Bytes);
    const v2Integrity = sha256Integrity(v2Bytes);

    await svc.publish(
      v1Bytes,
      {
        meta: { name: 'cas-pkg', version: '1.0.0', identity: '@acme/cas-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await svc.publish(
      v2Bytes,
      {
        meta: { name: 'cas-pkg', version: '2.0.0', identity: '@acme/cas-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );

    expect(await svc.getChannel('acme', 'cas-pkg', 'candidate')).toMatchObject({
      version: '2.0.0',
      revision: 2,
    });

    // Promote 2.0.0 to stable (revision 0 -> 1) with matching expectedIntegrity.
    const promotedV2 = await svc.promoteChannel(
      'acme',
      'cas-pkg',
      'stable',
      { version: '2.0.0', expectedRevision: 0, expectedIntegrity: v2Integrity },
      'ns-reviewer',
    );
    expect(promotedV2).toMatchObject({
      version: '2.0.0',
      channel: 'stable',
      revision: 1,
    });

    // Stale 1.0.0 review tries to promote with expectedRevision: 0 -> rejected with 409.
    const staleErr = await svc.promoteChannel(
      'acme',
      'cas-pkg',
      'stable',
      { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
      'ns-stale-reviewer',
    ).catch((err: unknown) => err);
    expect(staleErr).toMatchObject({
      code: 'CHANNEL_REVISION_CONFLICT',
      statusCode: 409,
    });

    // Mismatched expectedIntegrity on current revision -> rejected with INTEGRITY_MISMATCH (409).
    const integrityErr = await svc.promoteChannel(
      'acme',
      'cas-pkg',
      'stable',
      { version: '1.0.0', expectedRevision: 1, expectedIntegrity: 'sha256-deadbeef' },
      'ns-reviewer',
    ).catch((err: unknown) => err);
    expect(integrityErr).toMatchObject({
      code: 'INTEGRITY_MISMATCH',
      statusCode: 409,
    });

    // Stable pointer must remain at 2.0.0 rev 1.
    expect(await svc.getChannel('acme', 'cas-pkg', 'stable')).toMatchObject({
      version: '2.0.0',
      revision: 1,
    });
    expect(await svc.resolveIdentity('@acme/cas-pkg')).toMatchObject({
      status: 'found',
      package: { version: '2.0.0', integrity: v2Integrity },
    });

    // Outbox contains only the two publishes and the single successful v2 promotion.
    const outbox = await svc.listPendingOutbox();
    expect(outbox.map(r => r.idempotencyKey)).toEqual([
      'publish:acme/cas-pkg@1.0.0:candidate',
      'publish:acme/cas-pkg@2.0.0:candidate',
      'promote:acme/cas-pkg@2.0.0:stable:rev1',
    ]);
    expect(outbox[2]).toMatchObject({
      eventType: 'marketplace.channel.promoted',
      payload: {
        packageId: 'acme/cas-pkg',
        handle: 'acme',
        name: 'cas-pkg',
        version: '2.0.0',
        integrity: v2Integrity,
        channel: 'stable',
        revision: 1,
        updatedBy: 'ns-reviewer',
      },
    });
  });

  // case: S-448.4
  it('validates triggerTemplates on publish and rejects secrets, bindings, or enabled: true', async () => {
    const storage = new InMemoryStorage();
    const svc = makeService(storage);
    const validTpl = makeTriggerTemplate();

    await svc.publish(
      tarForPkg('workflow-pack', '1.0.0', '@acme/workflow-pack', 'tpl-pkg-v1'),
      {
        meta: {
          name: 'workflow-pack',
          version: '1.0.0',
          identity: '@acme/workflow-pack',
          triggerTemplates: [validTpl],
        },
        visibility: 'public',
        primaryKind: 'plugin',
      },
      'acme',
      'ns-acme',
    );
    const entry = await svc.getEntry('acme', 'workflow-pack');
    expect(entry?.meta.triggerTemplates).toEqual([validTpl]);

    // Explicitly disabled template is accepted.
    expect(validateTriggerTemplate({ ...validTpl, enabled: false })).toEqual({ ok: true });

    const invalidCases: Array<{ label: string; tpl: unknown }> = [
      { label: 'non-object', tpl: 'not-an-object' },
      { label: 'invalid sourcePreset', tpl: { ...validTpl, sourcePreset: 'jenkins' } },
      { label: 'non-string-array permissions', tpl: { ...validTpl, requiredPermissions: ['ok', 42] } },
      { label: 'embedded connectionId', tpl: { ...validTpl, connectionId: 'conn-123' } },
      { label: 'embedded grantId', tpl: { ...validTpl, grantId: 'grant-123' } },
      { label: 'enabled true', tpl: { ...validTpl, enabled: true } },
      { label: 'webhookSecret key', tpl: { ...validTpl, filter: { webhookSecret: 'abc' } } },
      { label: 'token key', tpl: { ...validTpl, inputMapping: { apiToken: '$.x' } } },
      { label: 'Authorization key', tpl: { ...validTpl, filter: { headers: { Authorization: 'x' } } } },
      { label: 'kbl_ value', tpl: { ...validTpl, inputMapping: { auth: ['kbl', 'pat', '12345'].join('_') } } },
      { label: 'ghp_ value', tpl: { ...validTpl, description: 'uses ghp_abcdef' } },
      { label: 'glpat- value', tpl: { ...validTpl, inputMapping: { key: 'glpat-xyz' } } },
      { label: 'Bearer value', tpl: { ...validTpl, inputMapping: { header: 'Bearer eyJhbGciOi' } } },
    ];

    const storageCountBeforeRejects = storage.size;
    for (const { label, tpl } of invalidCases) {
      const validation = validateTriggerTemplate(tpl);
      expect(validation.ok, label).toBe(false);

      const err = await svc.publish(
        tarForPkg('bad-workflow-pack', '1.0.0', '@acme/bad-workflow-pack', `bad-${label}`),
        {
          meta: {
            name: 'bad-workflow-pack',
            version: '1.0.0',
            identity: '@acme/bad-workflow-pack',
            triggerTemplates: [tpl as TriggerTemplate],
          },
          visibility: 'public',
          primaryKind: 'plugin',
        },
        'acme',
        'ns-acme',
      ).catch((reason: unknown) => reason);
      expect(err, label).toMatchObject({ code: 'INVALID_METADATA' });
    }
    expect(storage.size).toBe(storageCountBeforeRejects);

    // Duplicate template IDs are rejected.
    expect(validateTriggerTemplates([validTpl, validTpl]).ok).toBe(false);
  });

  // case: S-448.4
  it('computes deterministic TriggerTemplate permission diffs for upgrades', () => {
    const base = makeTriggerTemplate({
      id: 'deploy-watch',
      requiredPermissions: ['git.read', 'marketplace.read'],
    });

    // Unchanged (different ordering + duplicate) -> no approval required.
    expect(
      diffTriggerTemplatePermissions(
        [base],
        [makeTriggerTemplate({ id: 'deploy-watch', requiredPermissions: ['marketplace.read', 'git.read', 'git.read'] })],
      ),
    ).toEqual({
      addedPermissions: [],
      removedPermissions: [],
      requiresOperatorApproval: false,
      changedTemplateIds: [],
    });

    // Narrowed permissions -> no approval required.
    expect(
      diffTriggerTemplatePermissions(
        [base],
        [makeTriggerTemplate({ id: 'deploy-watch', requiredPermissions: ['git.read'] })],
      ),
    ).toEqual({
      addedPermissions: [],
      removedPermissions: ['marketplace.read'],
      requiresOperatorApproval: false,
      changedTemplateIds: ['deploy-watch'],
    });

    // Expanded permissions (workflow.shell & git.push) -> approval required, deterministically sorted.
    expect(
      diffTriggerTemplatePermissions(
        [base],
        [makeTriggerTemplate({ id: 'deploy-watch', requiredPermissions: ['workflow.shell', 'git.read', 'git.push', 'marketplace.read'] })],
      ),
    ).toEqual({
      addedPermissions: ['git.push', 'workflow.shell'],
      removedPermissions: [],
      requiresOperatorApproval: true,
      changedTemplateIds: ['deploy-watch'],
    });
  });

  // case: S-441.1
  it('claims pending records exclusively across concurrent outbox store instances', async () => {
    const storage = new InMemoryStorage();
    const cache = new InMemoryCache();
    const workerA = new MarketplaceOutboxStore({ storage, cache, logger: noopLogger });
    const workerB = new MarketplaceOutboxStore({ storage, cache, logger: noopLogger });
    const t0 = 1_700_000_000_000;

    const ids: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const rec = await workerA.enqueue({
        eventType: 'marketplace.package.published',
        idempotencyKey: `publish:acme/pkg-${i}@1.0.0:candidate`,
        createdAt: new Date(t0 + i).toISOString(),
        payload: { packageId: `acme/pkg-${i}`, version: '1.0.0' },
      });
      ids.push(rec.id);
    }

    const [claimedByA, claimedByB] = await Promise.all([
      workerA.claimPending(10, 'worker-a', 30_000, t0 + 100),
      workerB.claimPending(10, 'worker-b', 30_000, t0 + 100),
    ]);

    const aIds = claimedByA.map(r => r.id);
    const bIds = claimedByB.map(r => r.id);
    const overlap = aIds.filter(id => bIds.includes(id));
    expect(overlap).toEqual([]);
    expect([...aIds, ...bIds].sort()).toEqual([...ids].sort());

    for (const rec of claimedByA) {
      expect(rec.status).toBe('processing');
      expect(rec.claimedBy).toBe('worker-a');
      expect(rec.claimedUntilMs).toBe(t0 + 100 + 30_000);
    }
    for (const rec of claimedByB) {
      expect(rec.status).toBe('processing');
      expect(rec.claimedBy).toBe('worker-b');
      expect(rec.claimedUntilMs).toBe(t0 + 100 + 30_000);
    }

    // Immediate re-claim by a third worker while leases are active yields nothing.
    const workerC = new MarketplaceOutboxStore({ storage, cache, logger: noopLogger });
    expect(await workerC.claimPending(10, 'worker-c', 30_000, t0 + 15_000)).toEqual([]);

    // Same mutual exclusion holds when no shared cache is passed (process-local storage lock).
    const storageNoCache = new InMemoryStorage();
    const localA = new MarketplaceOutboxStore({ storage: storageNoCache, logger: noopLogger });
    const localB = new MarketplaceOutboxStore({ storage: storageNoCache, logger: noopLogger });
    const localIds: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const rec = await localA.enqueue({
        eventType: 'marketplace.package.published',
        idempotencyKey: `publish:acme/local-${i}@1.0.0:candidate`,
        createdAt: new Date(t0 + i).toISOString(),
        payload: { packageId: `acme/local-${i}`, version: '1.0.0' },
      });
      localIds.push(rec.id);
    }
    const [localClaimA, localClaimB] = await Promise.all([
      localA.claimPending(10, 'local-a', 30_000, t0 + 100),
      localB.claimPending(10, 'local-b', 30_000, t0 + 100),
    ]);
    const localOverlap = localClaimA.map(r => r.id).filter(id => localClaimB.some(b => b.id === id));
    expect(localOverlap).toEqual([]);
    expect([...localClaimA.map(r => r.id), ...localClaimB.map(r => r.id)].sort()).toEqual([...localIds].sort());
  });

  // case: S-441.1
  it('enforces lease-owner fencing on markDispatched and markRetryableFailure after reclaim', async () => {
    const storage = new InMemoryStorage();
    const cache = new InMemoryCache();
    const workerA = new MarketplaceOutboxStore({ storage, cache, logger: noopLogger });
    const workerB = new MarketplaceOutboxStore({ storage, cache, logger: noopLogger });
    const t0 = 1_700_000_000_000;

    const enqueued = await workerA.enqueue({
      eventType: 'marketplace.package.published',
      idempotencyKey: 'publish:acme/fenced@1.0.0:candidate',
      createdAt: new Date(t0).toISOString(),
      payload: { packageId: 'acme/fenced', version: '1.0.0' },
    });

    // Pending (unclaimed) record cannot be completed with a workerId.
    await expect(workerA.markDispatched(enqueued.id, 'worker-a')).rejects.toMatchObject({
      code: 'OUTBOX_LEASE_LOST',
      statusCode: 409,
    });

    // Worker A claims with a 10s lease.
    const claimedA = await workerA.claimPending(1, 'worker-a', 10_000, t0);
    expect(claimedA).toHaveLength(1);

    // Worker B cannot mark worker A's lease dispatched or failed.
    await expect(workerB.markDispatched(enqueued.id, 'worker-b')).rejects.toMatchObject({
      code: 'OUTBOX_LEASE_LOST',
      statusCode: 409,
    });
    await expect(
      workerB.markRetryableFailure(enqueued.id, new Error('wrong owner'), 'worker-b', t0 + 1_000),
    ).rejects.toMatchObject({
      code: 'OUTBOX_LEASE_LOST',
      statusCode: 409,
    });

    // After lease expiry, worker B reclaims the record.
    const claimedB = await workerB.claimPending(1, 'worker-b', 10_000, t0 + 10_000);
    expect(claimedB).toHaveLength(1);
    expect(claimedB[0]).toMatchObject({
      id: enqueued.id,
      status: 'processing',
      claimedBy: 'worker-b',
      claimedUntilMs: t0 + 20_000,
    });

    // Stale worker A is fenced out on both markDispatched and markRetryableFailure.
    await expect(workerA.markDispatched(enqueued.id, 'worker-a')).rejects.toMatchObject({
      code: 'OUTBOX_LEASE_LOST',
      statusCode: 409,
    });
    await expect(
      workerA.markRetryableFailure(enqueued.id, new Error('stale failure'), 'worker-a', t0 + 10_500),
    ).rejects.toMatchObject({
      code: 'OUTBOX_LEASE_LOST',
      statusCode: 409,
    });

    // Worker B records a retryable failure -> lease cleared, backoff scheduled.
    const retried = await workerB.markRetryableFailure(
      enqueued.id,
      new Error('gateway 503'),
      'worker-b',
      t0 + 11_000,
    );
    expect(retried).toMatchObject({
      id: enqueued.id,
      status: 'pending',
      attempts: 1,
      lastError: 'gateway 503',
      nextRetryAt: new Date(t0 + 12_000).toISOString(),
    });
    expect(retried.claimedBy).toBeUndefined();
    expect(retried.claimedUntilMs).toBeUndefined();

    // Once backoff expires, worker A can reclaim and complete cleanly.
    const reclaimedA = await workerA.claimPending(1, 'worker-a', 10_000, t0 + 12_000);
    expect(reclaimedA).toHaveLength(1);
    const dispatched = await workerA.markDispatched(
      enqueued.id,
      'worker-a',
      new Date(t0 + 12_100).toISOString(),
    );
    expect(dispatched).toMatchObject({
      id: enqueued.id,
      status: 'dispatched',
      attempts: 2,
      dispatchedAt: new Date(t0 + 12_100).toISOString(),
    });
    expect(dispatched.claimedBy).toBeUndefined();
    expect(dispatched.claimedUntilMs).toBeUndefined();
  });

  // case: S-441.1
  it('recovers staged publish and promote outbox intents after a crash between saveEntry and activateStaged', async () => {
    class CrashOnActivateStorage extends InMemoryStorage {
      crashNextActivation = false;

      override async writeIfNotExists(path: string, data: Buffer | string): Promise<boolean> {
        if (this.crashNextActivation && path.includes('/outbox/pending/') && path.endsWith('.json')) {
          const parsed = JSON.parse(data.toString('utf8')) as { status?: string };
          if (parsed.status === 'pending') {
            this.crashNextActivation = false;
            throw new Error('simulated crash before activateStaged');
          }
        }
        return super.writeIfNotExists(path, data);
      }

      override async write(path: string, data: Buffer): Promise<void> {
        if (this.crashNextActivation && path.includes('/outbox/') && path.endsWith('.json')) {
          const parsed = JSON.parse(data.toString('utf8')) as { status?: string };
          if (parsed.status === 'pending') {
            this.crashNextActivation = false;
            throw new Error('simulated crash before activateStaged');
          }
        }
        await super.write(path, data);
      }
    }

    const storage = new CrashOnActivateStorage();
    const svc = makeService(storage);
    const rawOutbox = new MarketplaceOutboxStore({ storage, logger: noopLogger });
    const v1Bytes = tarForPkg('durable-pkg', '1.0.0', '@acme/durable-pkg', 'crash-safe-tarball-1.0.0');
    const v1Integrity = sha256Integrity(v1Bytes);

    // 1. Simulate crash after saveEntry() succeeds during publish() before activateStaged().
    storage.crashNextActivation = true;
    await expect(
      svc.publish(
        v1Bytes,
        {
          meta: {
            name: 'durable-pkg',
            version: '1.0.0',
            identity: '@acme/durable-pkg',
          },
          visibility: 'public',
          primaryKind: 'plugin',
          channel: 'candidate',
        },
        'acme',
        'ns-acme',
      ),
    ).rejects.toThrow('simulated crash before activateStaged');

    // Entry IS persisted, raw outbox record IS durably staged (not yet pending).
    expect(await svc.getEntry('acme', 'durable-pkg')).not.toBeNull();
    expect(await rawOutbox.listPending()).toEqual([]);
    const stagedAfterPublish = await rawOutbox.listStaged();
    expect(stagedAfterPublish).toHaveLength(1);
    expect(stagedAfterPublish[0]?.idempotencyKey).toBe('publish:acme/durable-pkg@1.0.0:candidate');

    // Restart: new RegistryService reconciles staged intent against persisted entry and delivers it.
    const svcRestart1 = makeService(storage);
    const deliveredPublish: MarketplaceOutboxRecord[] = [];
    const drain1 = await svcRestart1.drainOutbox(async (ev) => {
      deliveredPublish.push(ev);
    });
    expect(drain1).toEqual({ dispatched: 1, failed: 0, errors: [] });
    expect(deliveredPublish).toHaveLength(1);
    expect(deliveredPublish[0]).toMatchObject({
      eventType: 'marketplace.package.published',
      idempotencyKey: 'publish:acme/durable-pkg@1.0.0:candidate',
      payload: {
        packageId: 'acme/durable-pkg',
        version: '1.0.0',
        integrity: v1Integrity,
        channel: 'candidate',
      },
    });
    expect(await rawOutbox.listStaged()).toEqual([]);

    // 2. Simulate crash after saveEntry() succeeds during promoteChannel() before activateStaged().
    storage.crashNextActivation = true;
    await expect(
      svcRestart1.promoteChannel(
        'acme',
        'durable-pkg',
        'stable',
        { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
        'ns-reviewer',
      ),
    ).rejects.toThrow('simulated crash before activateStaged');

    expect(await svcRestart1.getChannel('acme', 'durable-pkg', 'stable')).toMatchObject({
      version: '1.0.0',
      revision: 1,
    });
    expect(await rawOutbox.listPending()).toEqual([]);
    const stagedAfterPromote = await rawOutbox.listStaged();
    expect(stagedAfterPromote).toHaveLength(1);
    expect(stagedAfterPromote[0]?.idempotencyKey).toBe('promote:acme/durable-pkg@1.0.0:stable:rev1');

    // Restart: new RegistryService reconciles staged promotion intent and delivers it.
    const svcRestart2 = makeService(storage);
    const deliveredPromote: MarketplaceOutboxRecord[] = [];
    const drain2 = await svcRestart2.drainOutbox(async (ev) => {
      deliveredPromote.push(ev);
    });
    expect(drain2).toEqual({ dispatched: 1, failed: 0, errors: [] });
    expect(deliveredPromote).toHaveLength(1);
    expect(deliveredPromote[0]).toMatchObject({
      eventType: 'marketplace.channel.promoted',
      idempotencyKey: 'promote:acme/durable-pkg@1.0.0:stable:rev1',
      payload: {
        packageId: 'acme/durable-pkg',
        version: '1.0.0',
        integrity: v1Integrity,
        channel: 'stable',
        revision: 1,
      },
    });
    expect(await rawOutbox.listStaged()).toEqual([]);
  });

  // case: S-441.1
  it('does not emit orphaned staged intents when saveEntry fails and expires them after grace TTL', async () => {
    class FailEntryWriteStorage extends InMemoryStorage {
      failMetaWrite = false;

      override async write(path: string, data: Buffer): Promise<void> {
        if (this.failMetaWrite && path.endsWith('/meta.json')) {
          throw new Error('simulated storage outage on saveEntry');
        }
        await super.write(path, data);
      }
    }

    const storage = new FailEntryWriteStorage();
    storage.failMetaWrite = true;
    const svc = makeService(storage);
    const rawOutbox = new MarketplaceOutboxStore({ storage, logger: noopLogger });

    await expect(
      svc.publish(
        tarForPkg('orphan-pkg', '1.0.0', '@acme/orphan-pkg', 'never-committed'),
        {
          meta: {
            name: 'orphan-pkg',
            version: '1.0.0',
            identity: '@acme/orphan-pkg',
          },
          visibility: 'public',
          primaryKind: 'plugin',
          channel: 'candidate',
        },
        'acme',
        'ns-acme',
      ),
    ).rejects.toThrow('simulated storage outage on saveEntry');

    const staged = await rawOutbox.listStaged();
    expect(staged).toHaveLength(1);
    const createdAtMs = Date.parse(staged[0]!.createdAt);

    // Within the grace window: not emitted and not deleted.
    const earlyReconcile = await svc.reconcileStagedOutbox(createdAtMs + 60_000);
    expect(earlyReconcile).toEqual({ activated: 0, expired: 0, pending: 1 });
    expect(await rawOutbox.listPending(createdAtMs + 60_000)).toEqual([]);
    expect(await rawOutbox.listStaged()).toHaveLength(1);

    // Past the 5-minute orphan TTL: pruned without ever emitting an event.
    const lateReconcile = await svc.reconcileStagedOutbox(createdAtMs + 5 * 60_000 + 1);
    expect(lateReconcile).toEqual({ activated: 0, expired: 1, pending: 0 });
    expect(await rawOutbox.listPending(createdAtMs + 5 * 60_000 + 1)).toEqual([]);
    expect(await rawOutbox.listStaged()).toEqual([]);
  });

  // probe: S-441.1 (V3-05)
  it('never activates a phantom staged promotion event when a later revision commits for another version', async () => {
    class FaultInjectableStorage extends InMemoryStorage {
      failMetaWrite = false;
      crashNextActivation = false;

      override async writeIfNotExists(path: string, data: Buffer | string): Promise<boolean> {
        // Atomic promotion marker is now the commit point written before meta.json;
        // fail it too when simulating an uncommitted saveEntry() failure.
        if (this.failMetaWrite && path.includes('/promotions/')) {
          throw new Error('simulated saveEntry failure');
        }
        if (this.crashNextActivation && path.includes('/outbox/pending/') && path.endsWith('.json')) {
          const parsed = JSON.parse(data.toString('utf8')) as { status?: string };
          if (parsed.status === 'pending') {
            this.crashNextActivation = false;
            throw new Error('simulated crash before activateStaged');
          }
        }
        return super.writeIfNotExists(path, data);
      }

      override async write(path: string, data: Buffer): Promise<void> {
        if (this.failMetaWrite && path.endsWith('/meta.json')) {
          throw new Error('simulated saveEntry failure');
        }
        if (this.crashNextActivation && path.includes('/outbox/') && path.endsWith('.json')) {
          const parsed = JSON.parse(data.toString('utf8')) as { status?: string };
          if (parsed.status === 'pending') {
            this.crashNextActivation = false;
            throw new Error('simulated crash before activateStaged');
          }
        }
        await super.write(path, data);
      }
    }

    const storage = new FaultInjectableStorage();
    const svc = makeService(storage);
    const rawOutbox = new MarketplaceOutboxStore({ storage, logger: noopLogger });
    const vXBytes = tarForPkg('phantom-pkg', '1.0.0', '@acme/phantom-pkg', 'version-x-1.0.0');
    const vYBytes = tarForPkg('phantom-pkg', '2.0.0', '@acme/phantom-pkg', 'version-y-2.0.0');
    const vXIntegrity = sha256Integrity(vXBytes);
    const vYIntegrity = sha256Integrity(vYBytes);

    await svc.publish(
      vXBytes,
      {
        meta: { name: 'phantom-pkg', version: '1.0.0', identity: '@acme/phantom-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await svc.publish(
      vYBytes,
      {
        meta: { name: 'phantom-pkg', version: '2.0.0', identity: '@acme/phantom-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );

    // Advance stable channel to revision 7.
    for (let rev = 0; rev < 7; rev += 1) {
      await svc.promoteChannel(
        'acme',
        'phantom-pkg',
        'stable',
        {
          version: rev % 2 === 0 ? '1.0.0' : '2.0.0',
          expectedRevision: rev,
          expectedIntegrity: rev % 2 === 0 ? vXIntegrity : vYIntegrity,
        },
        'ns-reviewer',
      );
    }
    await svc.drainOutbox(async () => undefined);

    // Stage promotion of version X (1.0.0) at rev 8, but fail saveEntry().
    storage.failMetaWrite = true;
    await expect(
      svc.promoteChannel(
        'acme',
        'phantom-pkg',
        'stable',
        { version: '1.0.0', expectedRevision: 7, expectedIntegrity: vXIntegrity },
        'ns-reviewer',
      ),
    ).rejects.toThrow('simulated saveEntry failure');
    storage.failMetaWrite = false;

    const phantomKey = 'promote:acme/phantom-pkg@1.0.0:stable:rev8';
    const stagedBefore = await rawOutbox.listStaged();
    expect(stagedBefore.map(r => r.idempotencyKey)).toEqual([phantomKey]);
    const phantomCreatedAtMs = Date.parse(stagedBefore[0]!.createdAt);

    // Now another promotion commits version Y (2.0.0) at rev 8 and advances to rev 9.
    await svc.promoteChannel(
      'acme',
      'phantom-pkg',
      'stable',
      { version: '2.0.0', expectedRevision: 7, expectedIntegrity: vYIntegrity },
      'ns-reviewer',
    );
    await svc.promoteChannel(
      'acme',
      'phantom-pkg',
      'stable',
      { version: '2.0.0', expectedRevision: 8, expectedIntegrity: vYIntegrity },
      'ns-reviewer',
    );

    const emitted: MarketplaceOutboxRecord[] = [];
    const drainResult = await svc.drainOutbox(async (ev) => {
      emitted.push(ev);
    }, phantomCreatedAtMs + 10_000);
    expect(drainResult).toEqual({ dispatched: 2, failed: 0, errors: [] });
    expect(emitted.map(e => e.idempotencyKey)).toEqual([
      'promote:acme/phantom-pkg@2.0.0:stable:rev8',
      'promote:acme/phantom-pkg@2.0.0:stable:rev9',
    ]);
    expect(emitted.some(e => e.idempotencyKey === phantomKey)).toBe(false);

    // Phantom staged record remains unactivated within grace TTL, then expires without emitting.
    expect((await rawOutbox.listStaged()).map(r => r.idempotencyKey)).toEqual([phantomKey]);
    const lateReconcile = await svc.reconcileStagedOutbox(phantomCreatedAtMs + 5 * 60_000 + 1);
    expect(lateReconcile).toEqual({ activated: 0, expired: 1, pending: 0 });
    expect(await rawOutbox.listPending(phantomCreatedAtMs + 5 * 60_000 + 1)).toEqual([]);

    // Conversely, a truly committed promotion (rev 10, version X) whose activateStaged crashed
    // IS still recovered via committedPromotions even after rev 11 commits for version Y.
    storage.crashNextActivation = true;
    await expect(
      svc.promoteChannel(
        'acme',
        'phantom-pkg',
        'stable',
        { version: '1.0.0', expectedRevision: 9, expectedIntegrity: vXIntegrity },
        'ns-reviewer',
      ),
    ).rejects.toThrow('simulated crash before activateStaged');
    await svc.promoteChannel(
      'acme',
      'phantom-pkg',
      'stable',
      { version: '2.0.0', expectedRevision: 10, expectedIntegrity: vYIntegrity },
      'ns-reviewer',
    );

    const recovered: MarketplaceOutboxRecord[] = [];
    const recoverDrain = await svc.drainOutbox(async (ev) => {
      recovered.push(ev);
    });
    expect(recoverDrain).toEqual({ dispatched: 2, failed: 0, errors: [] });
    expect(recovered.map(e => e.idempotencyKey).sort()).toEqual([
      'promote:acme/phantom-pkg@1.0.0:stable:rev10',
      'promote:acme/phantom-pkg@2.0.0:stable:rev11',
    ]);
  });

  // probe: S-441.4 (P1-2)
  it('serializes concurrent promoteChannel CAS across separate RegistryService replicas sharing storage and cache', async () => {
    const storage = new InMemoryStorage();
    const cache = new InMemoryCache();
    const replicaA = new RegistryService({
      storage,
      cache,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });
    const replicaB = new RegistryService({
      storage,
      cache,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });

    const v1Bytes = tarForPkg('shared-cas-pkg', '1.0.0', '@acme/shared-cas-pkg', 'replica-cas-v1');
    const v2Bytes = tarForPkg('shared-cas-pkg', '2.0.0', '@acme/shared-cas-pkg', 'replica-cas-v2');
    const v1Integrity = sha256Integrity(v1Bytes);
    const v2Integrity = sha256Integrity(v2Bytes);

    await replicaA.publish(
      v1Bytes,
      {
        meta: { name: 'shared-cas-pkg', version: '1.0.0', identity: '@acme/shared-cas-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await replicaA.publish(
      v2Bytes,
      {
        meta: { name: 'shared-cas-pkg', version: '2.0.0', identity: '@acme/shared-cas-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );

    const results = await Promise.allSettled([
      replicaA.promoteChannel(
        'acme',
        'shared-cas-pkg',
        'stable',
        { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
        'ns-replica-a',
      ),
      replicaB.promoteChannel(
        'acme',
        'shared-cas-pkg',
        'stable',
        { version: '2.0.0', expectedRevision: 0, expectedIntegrity: v2Integrity },
        'ns-replica-b',
      ),
    ]);

    const fulfilled = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<RegistryService['promoteChannel']>>> => r.status === 'fulfilled');
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toMatchObject({
      code: 'CHANNEL_REVISION_CONFLICT',
      statusCode: 409,
    });

    const winner = fulfilled[0]!.value;
    expect(winner.revision).toBe(1);
    expect(await replicaA.getChannel('acme', 'shared-cas-pkg', 'stable')).toMatchObject({
      version: winner.version,
      revision: 1,
    });
    expect(await replicaB.getChannel('acme', 'shared-cas-pkg', 'stable')).toMatchObject({
      version: winner.version,
      revision: 1,
    });

    const outbox = await replicaA.listPendingOutbox();
    const promoteEvents = outbox.filter(r => r.eventType === 'marketplace.channel.promoted');
    expect(promoteEvents).toHaveLength(1);
    expect(promoteEvents[0]!.payload).toMatchObject({
      version: winner.version,
      revision: 1,
    });
  });

  // probe: S-441.1 (lease release hardening)
  it('never calls cache.delete on outbox lease release and isolates retries via attempt-keyed leases', async () => {
    const storage = new InMemoryStorage();
    const cache = new InMemoryCache();
    const deleteSpy = vi.spyOn(cache, 'delete');
    const store = new MarketplaceOutboxStore({ storage, cache, logger: noopLogger });
    const t0 = 1_700_000_000_000;

    const rec = await store.enqueue({
      eventType: 'marketplace.package.published',
      idempotencyKey: 'publish:acme/lease-hardening@1.0.0:candidate',
      createdAt: new Date(t0).toISOString(),
      payload: { packageId: 'acme/lease-hardening', version: '1.0.0' },
    });

    const claimed = await store.claimPending(1, 'worker-a', 10_000, t0);
    expect(claimed).toHaveLength(1);
    const leaseKey = `marketplace-registry/outbox:lease:${rec.id}:attempt-0`;
    expect(await cache.get(leaseKey)).toMatchObject({ owner: 'worker-a' });

    // Simulate cache lease replaced by another owner/token before release finishes.
    const replacementLease = { owner: 'worker-a', token: 'other-token', expiresAtMs: t0 + 30_000 };
    await cache.set(leaseKey, replacementLease, 30_000);
    await store.markDispatched(rec.id, 'worker-a', new Date(t0 + 1_000).toISOString());
    // cache.delete is never called and the replacement lease remains untouched.
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(await cache.get(leaseKey)).toEqual(replacementLease);

    // Retryable failure increments `attempts` so the next claim uses a brand-new key
    // (`attempt-1`) and succeeds immediately even while `attempt-0` stays cached until TTL.
    const retryRec = await store.enqueue({
      eventType: 'marketplace.package.published',
      idempotencyKey: 'publish:acme/lease-retry@1.0.0:candidate',
      createdAt: new Date(t0 + 1).toISOString(),
      payload: { packageId: 'acme/lease-retry', version: '1.0.0' },
    });
    const retryLease0 = `marketplace-registry/outbox:lease:${retryRec.id}:attempt-0`;
    const retryLease1 = `marketplace-registry/outbox:lease:${retryRec.id}:attempt-1`;
    await store.claimPending(1, 'worker-a', 10_000, t0);
    const origRetryLease0 = await cache.get(retryLease0);
    await store.markRetryableFailure(retryRec.id, new Error('transient'), 'worker-a', t0 + 500);
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(await cache.get(retryLease0)).toEqual(origRetryLease0);

    const reclaimed = await store.claimPending(1, 'worker-b', 10_000, t0 + 1_500);
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]).toMatchObject({ id: retryRec.id, attempts: 1, claimedBy: 'worker-b' });
    expect(await cache.get(retryLease1)).toMatchObject({ owner: 'worker-b' });
    await store.markDispatched(retryRec.id, 'worker-b', new Date(t0 + 2_000).toISOString());
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  // probe: S-441.4 (P1-2: lease-expiry & storage CAS write fencing)
  it('fences a stalled writer whose write lock expired while another replica committed rev 1 without clobbering meta.json or activating a conflicting outbox event', async () => {
    const backingStorage = new InMemoryStorage();
    const sharedCache = new InMemoryCache();

    // Separate IStorage facades over the same backing storage simulate two independent
    // processes/replicas so Replica B is not serialized by process-local WeakMap locks.
    const makeReplicaStorage = (hooks?: {
      onWrite?: (path: string, data: Buffer) => Promise<void>;
      onWriteIfNotExists?: (path: string, data: Buffer | string) => Promise<void>;
    }): IStorage => ({
      read: (path) => backingStorage.read(path),
      write: async (path, data) => {
        if (hooks?.onWrite) {
          await hooks.onWrite(path, data);
        }
        await backingStorage.write(path, data);
      },
      writeIfNotExists: async (path, data) => {
        if (hooks?.onWriteIfNotExists) {
          await hooks.onWriteIfNotExists(path, data);
        }
        return backingStorage.writeIfNotExists(path, data);
      },
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    });

    let notifyStalled: () => void = () => undefined;
    const replicaAStalled = new Promise<void>((resolve) => {
      notifyStalled = resolve;
    });
    let resumeReplicaA: () => void = () => undefined;
    const allowReplicaAResume = new Promise<void>((resolve) => {
      resumeReplicaA = resolve;
    });

    let replicaAWroteMetaDuringPromote = false;
    let stallingActive = false;

    const storageA = makeReplicaStorage({
      onWrite: async (path) => {
        if (stallingActive && path.endsWith('/meta.json')) {
          replicaAWroteMetaDuringPromote = true;
        }
      },
      onWriteIfNotExists: async (path, data) => {
        if (stallingActive && path.includes('/outbox/staged/') && path.endsWith('.json')) {
          const parsed = JSON.parse(data.toString('utf8')) as { status?: string; idempotencyKey?: string };
          if (parsed.status === 'staged' && parsed.idempotencyKey === 'promote:acme/stalled-cas@1.0.0:stable:rev1') {
            notifyStalled();
            await allowReplicaAResume;
          }
        }
      },
    });
    const storageB = makeReplicaStorage();

    const replicaA = new RegistryService({
      storage: storageA,
      cache: sharedCache,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });
    const replicaB = new RegistryService({
      storage: storageB,
      cache: sharedCache,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });

    const v1Bytes = tarForPkg('stalled-cas', '1.0.0', '@acme/stalled-cas', 'stalled-cas-v1');
    const v2Bytes = tarForPkg('stalled-cas', '2.0.0', '@acme/stalled-cas', 'stalled-cas-v2');
    const v1Integrity = sha256Integrity(v1Bytes);
    const v2Integrity = sha256Integrity(v2Bytes);

    await replicaA.publish(
      v1Bytes,
      {
        meta: { name: 'stalled-cas', version: '1.0.0', identity: '@acme/stalled-cas' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await replicaA.publish(
      v2Bytes,
      {
        meta: { name: 'stalled-cas', version: '2.0.0', identity: '@acme/stalled-cas' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await replicaA.drainOutbox(async () => undefined);

    // 1. Replica A starts promoting 1.0.0 (rev 0 -> 1) and stalls after staging outbox.
    stallingActive = true;
    const replicaAPromote = replicaA.promoteChannel(
      'acme',
      'stalled-cas',
      'stable',
      { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
      'ns-replica-a',
    );
    await replicaAStalled;

    // 2. Replica A's 30s cache write lock expires while stalled.
    const lockKey = 'registry:write-lock:acme/stalled-cas';
    await sharedCache.delete(lockKey);

    // 3. Replica B acquires the lock and commits 2.0.0 at rev 1.
    const replicaBResult = await replicaB.promoteChannel(
      'acme',
      'stalled-cas',
      'stable',
      { version: '2.0.0', expectedRevision: 0, expectedIntegrity: v2Integrity },
      'ns-replica-b',
    );
    expect(replicaBResult).toMatchObject({
      version: '2.0.0',
      channel: 'stable',
      revision: 1,
    });
    expect(
      await backingStorage.exists('marketplace-registry/packages/acme/stalled-cas/promotions/stable/rev-1.json'),
    ).toBe(true);

    // 4. Resume stalled Replica A -> must fail closed with 409 and NOT clobber meta.json or outbox.
    resumeReplicaA();
    const replicaAErr = await replicaAPromote.catch((err: unknown) => err);
    expect(replicaAErr).toMatchObject({
      code: 'REGISTRY_WRITE_LOCK_LOST',
      statusCode: 409,
    });
    expect(replicaAWroteMetaDuringPromote).toBe(false);

    // Replica B's committed meta.json must remain intact at 2.0.0 rev 1.
    expect(await replicaB.getChannel('acme', 'stalled-cas', 'stable')).toMatchObject({
      version: '2.0.0',
      revision: 1,
    });

    // Only Replica B's promotion outbox event is activated; Replica A's staged event never fires.
    const pending = await replicaB.listPendingOutbox();
    expect(pending.map(r => r.idempotencyKey)).toEqual([
      'promote:acme/stalled-cas@2.0.0:stable:rev1',
    ]);
  });

  // probe: S-441.4 (P1-2: storage-level CAS & near-expiry lock safety margin)
  it('fences writes via storage-level CAS when caches diverge and rejects writes when lock is within safety margin', async () => {
    const backingStorage = new InMemoryStorage();
    const cacheA = new InMemoryCache();
    const cacheB = new InMemoryCache();

    let notifyStalled: () => void = () => undefined;
    const replicaAStalled = new Promise<void>((resolve) => {
      notifyStalled = resolve;
    });
    let resumeReplicaA: () => void = () => undefined;
    const allowReplicaAResume = new Promise<void>((resolve) => {
      resumeReplicaA = resolve;
    });

    let stallingActive = false;
    let replicaAWroteMetaDuringPromote = false;

    const storageA: IStorage = {
      read: (path) => backingStorage.read(path),
      write: async (path, data) => {
        if (stallingActive && path.endsWith('/meta.json')) {
          replicaAWroteMetaDuringPromote = true;
        }
        await backingStorage.write(path, data);
      },
      writeIfNotExists: async (path, data) => {
        if (stallingActive && path.includes('/outbox/staged/') && path.endsWith('.json')) {
          const parsed = JSON.parse(data.toString('utf8')) as { status?: string; idempotencyKey?: string };
          if (parsed.status === 'staged' && parsed.idempotencyKey === 'promote:acme/split-cache@1.0.0:stable:rev1') {
            notifyStalled();
            await allowReplicaAResume;
          }
        }
        return backingStorage.writeIfNotExists(path, data);
      },
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };
    const storageB: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: (path, data) => backingStorage.writeIfNotExists(path, data),
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };

    const replicaA = new RegistryService({
      storage: storageA,
      cache: cacheA,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });
    const replicaB = new RegistryService({
      storage: storageB,
      cache: cacheB,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });

    const v1Bytes = tarForPkg('split-cache', '1.0.0', '@acme/split-cache', 'split-cache-v1');
    const v2Bytes = tarForPkg('split-cache', '2.0.0', '@acme/split-cache', 'split-cache-v2');
    const v1Integrity = sha256Integrity(v1Bytes);
    const v2Integrity = sha256Integrity(v2Bytes);

    await replicaA.publish(
      v1Bytes,
      {
        meta: { name: 'split-cache', version: '1.0.0', identity: '@acme/split-cache' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await replicaA.publish(
      v2Bytes,
      {
        meta: { name: 'split-cache', version: '2.0.0', identity: '@acme/split-cache' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );

    // Even when Replica A's own cache still believes it holds the lock (split-cache),
    // storage-level re-read + commit marker rejects the stale write with 409.
    stallingActive = true;
    const stalePromote = replicaA.promoteChannel(
      'acme',
      'split-cache',
      'stable',
      { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
      'ns-replica-a',
    );
    await replicaAStalled;

    await replicaB.promoteChannel(
      'acme',
      'split-cache',
      'stable',
      { version: '2.0.0', expectedRevision: 0, expectedIntegrity: v2Integrity },
      'ns-replica-b',
    );

    resumeReplicaA();
    await expect(stalePromote).rejects.toMatchObject({
      code: 'CHANNEL_REVISION_CONFLICT',
      statusCode: 409,
    });
    expect(replicaAWroteMetaDuringPromote).toBe(false);
    expect(await replicaB.getChannel('acme', 'split-cache', 'stable')).toMatchObject({
      version: '2.0.0',
      revision: 1,
    });

    // Near-expiry lock (remaining <= 2_000ms) must also fail closed with REGISTRY_WRITE_LOCK_LOST
    // and must NOT call cache.delete on lock release.
    const nearExpiryCache = new InMemoryCache();
    const deleteSpy = vi.spyOn(nearExpiryCache, 'delete');
    const lockKey = 'registry:write-lock:acme/near-expiry';
    const nearExpiryStorage = new InMemoryStorage();
    let shrinkLockOnStaged = false;
    const wrappedNearExpiryStorage: IStorage = {
      read: (path) => nearExpiryStorage.read(path),
      write: async (path, data) => {
        if (shrinkLockOnStaged && path.includes('/outbox/') && path.endsWith('.json')) {
          const current = await nearExpiryCache.get<{ owner: string; expiresAtMs: number }>(lockKey);
          if (current) {
            await nearExpiryCache.set(lockKey, { owner: current.owner, expiresAtMs: Date.now() + 1_000 }, 30_000);
          }
          shrinkLockOnStaged = false;
        }
        await nearExpiryStorage.write(path, data);
      },
      writeIfNotExists: async (path, data) => {
        if (shrinkLockOnStaged && path.includes('/outbox/staged/') && path.endsWith('.json')) {
          const current = await nearExpiryCache.get<{ owner: string; expiresAtMs: number }>(lockKey);
          if (current) {
            await nearExpiryCache.set(lockKey, { owner: current.owner, expiresAtMs: Date.now() + 1_000 }, 30_000);
          }
          shrinkLockOnStaged = false;
        }
        return nearExpiryStorage.writeIfNotExists(path, data);
      },
      delete: (path) => nearExpiryStorage.delete(path),
      list: (prefix) => nearExpiryStorage.list(prefix),
      exists: (path) => nearExpiryStorage.exists(path),
    };
    const nearExpirySvc = new RegistryService({
      storage: wrappedNearExpiryStorage,
      cache: nearExpiryCache,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });

    const nearExpiryBytes = tarForPkg('near-expiry', '1.0.0', '@acme/near-expiry', 'near-expiry-v1');
    const nearExpiryIntegrity = sha256Integrity(nearExpiryBytes);
    await nearExpirySvc.publish(
      nearExpiryBytes,
      {
        meta: { name: 'near-expiry', version: '1.0.0', identity: '@acme/near-expiry' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    deleteSpy.mockClear();
    shrinkLockOnStaged = true;

    await expect(
      nearExpirySvc.promoteChannel(
        'acme',
        'near-expiry',
        'stable',
        { version: '1.0.0', expectedRevision: 0, expectedIntegrity: nearExpiryIntegrity },
        'ns-reviewer',
      ),
    ).rejects.toMatchObject({
      code: 'REGISTRY_WRITE_LOCK_LOST',
      statusCode: 409,
    });
    expect(deleteSpy).not.toHaveBeenCalledWith(lockKey);
    expect(await nearExpirySvc.getChannel('acme', 'near-expiry', 'stable')).toBeNull();
  });

  // probe: S-441.1 (Astra v5 P1-1: never call cache.delete on outbox leases)
  it('never calls cache.delete even for healthy leases or reclaim locks and never deletes a replacement lease', async () => {
    const storage = new InMemoryStorage();
    const cache = new InMemoryCache();
    const deleteSpy = vi.spyOn(cache, 'delete');
    const store = new MarketplaceOutboxStore({ storage, cache, logger: noopLogger });
    const t0 = 1_700_000_000_000;

    // 1. Lease within 1s safety margin (500ms remaining) -> must NOT call cache.delete.
    const nearExpiry = await store.enqueue({
      eventType: 'marketplace.package.published',
      idempotencyKey: 'publish:acme/near-expiry-lease@1.0.0:candidate',
      createdAt: new Date(t0).toISOString(),
      payload: { packageId: 'acme/near-expiry-lease', version: '1.0.0' },
    });
    await store.claimPending(1, 'worker-a', 10_000, t0);
    const nearExpiryKey = `marketplace-registry/outbox:lease:${nearExpiry.id}:attempt-0`;
    const originalNearExpiryLease = await cache.get(nearExpiryKey);
    deleteSpy.mockClear();

    await store.markDispatched(nearExpiry.id, 'worker-a', new Date(t0 + 9_500).toISOString());
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(await cache.get(nearExpiryKey)).toEqual(originalNearExpiryLease);

    // 2. Lease exactly at 1_000ms boundary on markRetryableFailure -> must NOT call cache.delete.
    const boundary = await store.enqueue({
      eventType: 'marketplace.package.published',
      idempotencyKey: 'publish:acme/boundary-lease@1.0.0:candidate',
      createdAt: new Date(t0 + 1).toISOString(),
      payload: { packageId: 'acme/boundary-lease', version: '1.0.0' },
    });
    await store.claimPending(1, 'worker-a', 10_000, t0);
    const boundaryKey = `marketplace-registry/outbox:lease:${boundary.id}:attempt-0`;
    const originalBoundaryLease = await cache.get(boundaryKey);
    deleteSpy.mockClear();

    await store.markRetryableFailure(boundary.id, new Error('transient'), 'worker-a', t0 + 9_000);
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(await cache.get(boundaryKey)).toEqual(originalBoundaryLease);

    // 3. Delayed release after worker-b acquired a replacement lease (even on same key) -> untouched.
    const expired = await store.enqueue({
      eventType: 'marketplace.package.published',
      idempotencyKey: 'publish:acme/expired-lease@1.0.0:candidate',
      createdAt: new Date(t0 + 2).toISOString(),
      payload: { packageId: 'acme/expired-lease', version: '1.0.0' },
    });
    await store.claimPending(1, 'worker-a', 10_000, t0);
    const expiredKey = `marketplace-registry/outbox:lease:${expired.id}:attempt-0`;
    const replacementLease = { owner: 'worker-b', token: 'replacement-token', expiresAtMs: t0 + 25_000 };
    await cache.set(expiredKey, replacementLease, 25_000);
    deleteSpy.mockClear();

    await store.markDispatched(expired.id, 'worker-a', new Date(t0 + 10_500).toISOString());
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(await cache.get(expiredKey)).toEqual(replacementLease);

    // 4. Healthy lease with > 1s remaining -> STILL must NOT call cache.delete (no non-atomic
    //    get -> check -> delete window can ever exist).
    const healthy = await store.enqueue({
      eventType: 'marketplace.package.published',
      idempotencyKey: 'publish:acme/healthy-lease@1.0.0:candidate',
      createdAt: new Date(t0 + 3).toISOString(),
      payload: { packageId: 'acme/healthy-lease', version: '1.0.0' },
    });
    await store.claimPending(1, 'worker-a', 10_000, t0);
    const healthyKey = `marketplace-registry/outbox:lease:${healthy.id}:attempt-0`;
    const origHealthyLease = await cache.get(healthyKey);
    deleteSpy.mockClear();

    await store.markDispatched(healthy.id, 'worker-a', new Date(t0 + 1_000).toISOString());
    expect(deleteSpy).not.toHaveBeenCalled();
    expect(await cache.get(healthyKey)).toEqual(origHealthyLease);

    // 5. Reclaim after expiry uses token-scoped reclaim lock and never calls cache.delete.
    const reclaimable = await store.enqueue({
      eventType: 'marketplace.package.published',
      idempotencyKey: 'publish:acme/reclaim-no-delete@1.0.0:candidate',
      createdAt: new Date(t0 + 4).toISOString(),
      payload: { packageId: 'acme/reclaim-no-delete', version: '1.0.0' },
    });
    const firstClaim = await store.claimPending(1, 'worker-a', 10_000, t0);
    expect(firstClaim).toHaveLength(1);
    deleteSpy.mockClear();

    const secondClaim = await store.claimPending(1, 'worker-b', 10_000, t0 + 10_000);
    expect(secondClaim).toHaveLength(1);
    expect(secondClaim[0]?.claimedBy).toBe('worker-b');
    expect(deleteSpy).not.toHaveBeenCalled();

    // Third reclaim after worker-b also expires uses worker-b's new claimToken key cleanly.
    const thirdClaim = await store.claimPending(1, 'worker-c', 10_000, t0 + 20_000);
    expect(thirdClaim).toHaveLength(1);
    expect(thirdClaim[0]?.claimedBy).toBe('worker-c');
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  // probe: S-441.4 (Astra v5 P1-2: stale meta.json overwrite reconciled from immutable marker)
  it('reconciles authoritative promotions from immutable markers when a stale meta.json lands late', async () => {
    const backingStorage = new InMemoryStorage();
    const sharedCache = new InMemoryCache();
    const replicaA = new RegistryService({
      storage: backingStorage,
      cache: sharedCache,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });
    const replicaB = new RegistryService({
      storage: backingStorage,
      cache: sharedCache,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });

    const v1Bytes = tarForPkg('late-meta-pkg', '1.0.0', '@acme/late-meta-pkg', 'late-meta-v1');
    const v2Bytes = tarForPkg('late-meta-pkg', '2.0.0', '@acme/late-meta-pkg', 'late-meta-v2');
    const v3Bytes = tarForPkg('late-meta-pkg', '3.0.0', '@acme/late-meta-pkg', 'late-meta-v3');
    const v1Integrity = sha256Integrity(v1Bytes);
    const v2Integrity = sha256Integrity(v2Bytes);
    const v3Integrity = sha256Integrity(v3Bytes);

    for (const [bytes, version] of [
      [v1Bytes, '1.0.0'],
      [v2Bytes, '2.0.0'],
      [v3Bytes, '3.0.0'],
    ] as const) {
      await replicaA.publish(
        bytes,
        {
          meta: { name: 'late-meta-pkg', version, identity: '@acme/late-meta-pkg' },
          visibility: 'public',
          primaryKind: 'plugin',
          channel: 'candidate',
        },
        'acme',
        'ns-acme',
      );
    }
    await replicaA.drainOutbox(async () => undefined);

    // Capture pre-promotion meta.json snapshot, then Writer B commits 2.0.0 + immutable marker.
    const metaPath = 'marketplace-registry/packages/acme/late-meta-pkg/meta.json';
    const rawBefore = JSON.parse((await backingStorage.read(metaPath))!.toString('utf8')) as Record<string, unknown>;
    const committedB = await replicaB.promoteChannel(
      'acme',
      'late-meta-pkg',
      'stable',
      { version: '2.0.0', expectedRevision: 0, expectedIntegrity: v2Integrity },
      'ns-replica-b',
    );
    expect(committedB).toMatchObject({ version: '2.0.0', channel: 'stable', revision: 1 });

    // Simulate a stale meta.json overwrite with 1.0.0 and a stale committedPromotions entry.
    const staleMeta = {
      ...rawBefore,
      channels: {
        ...((rawBefore.channels as Record<string, unknown>) ?? {}),
        stable: {
          channel: 'stable',
          version: '1.0.0',
          revision: 1,
          updatedAt: new Date(0).toISOString(),
          updatedBy: 'ns-replica-a',
        },
      },
      committedPromotions: [
        {
          channel: 'stable',
          revision: 1,
          version: '1.0.0',
          integrity: v1Integrity,
          updatedBy: 'ns-replica-a',
          updatedAt: new Date(0).toISOString(),
        },
      ],
    };
    await backingStorage.write(metaPath, Buffer.from(JSON.stringify(staleMeta, null, 2), 'utf8'));

    const markerPath = 'marketplace-registry/packages/acme/late-meta-pkg/promotions/stable/rev-1.json';
    const rawMarkerAfter = JSON.parse((await backingStorage.read(markerPath))!.toString('utf8')) as {
      version: string;
      revision: number;
    };
    expect(rawMarkerAfter).toMatchObject({ version: '2.0.0', revision: 1 });

    // Every read path must reconcile against the immutable marker and return 2.0.0, NEVER 1.0.0.
    await sharedCache.clear();
    expect((await replicaA.getEntry('acme', 'late-meta-pkg'))?.channels?.stable).toMatchObject({
      version: '2.0.0',
      revision: 1,
    });
    expect(await replicaA.getChannel('acme', 'late-meta-pkg', 'stable')).toMatchObject({
      version: '2.0.0',
      revision: 1,
    });
    expect((await replicaA.getChannels('acme', 'late-meta-pkg')).stable).toMatchObject({
      version: '2.0.0',
      revision: 1,
    });
    expect(await replicaA.resolveIdentity('@acme/late-meta-pkg')).toMatchObject({
      status: 'found',
      package: { version: '2.0.0', integrity: v2Integrity },
    });
    const catalog = await replicaA.listPublicPackages();
    expect(catalog.find(p => p.name === 'late-meta-pkg')?.version).toBe('2.0.0');
    const byAuthor = await replicaA.listByAuthor('ns-acme');
    expect(byAuthor.find(p => p.name === 'late-meta-pkg')?.channels?.stable?.version).toBe('2.0.0');

    // Only Writer B's promotion event is in the pending outbox.
    const pending = await replicaB.listPendingOutbox();
    expect(pending.map(r => r.idempotencyKey)).toEqual([
      'promote:acme/late-meta-pkg@2.0.0:stable:rev1',
    ]);

    // Next promotion sees previousVersion === '2.0.0' (reconciled).
    const nextPromote = await replicaB.promoteChannel(
      'acme',
      'late-meta-pkg',
      'stable',
      { version: '3.0.0', expectedRevision: 1, expectedIntegrity: v3Integrity },
      'ns-replica-b',
    );
    expect(nextPromote).toMatchObject({
      version: '3.0.0',
      previousVersion: '2.0.0',
      revision: 2,
    });
  });

  // probe: S-441.4 (Astra v5 P1-2: split-cache writer stalled before atomic marker write)
  it('refuses to overwrite an immutable promotion marker committed by another writer under split cache', async () => {
    const backingStorage = new InMemoryStorage();
    const cacheA = new InMemoryCache();
    const cacheB = new InMemoryCache();

    let notifyStalled: () => void = () => undefined;
    const stalled = new Promise<void>((resolve) => {
      notifyStalled = resolve;
    });
    let resumeWrite: () => void = () => undefined;
    const allowWrite = new Promise<void>((resolve) => {
      resumeWrite = resolve;
    });

    const markerPath = 'marketplace-registry/packages/acme/split-late-pkg/promotions/stable/rev-1.json';
    let stallNextMarkerInsert = false;
    const storageA: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: async (path, data) => {
        if (stallNextMarkerInsert && path === markerPath) {
          stallNextMarkerInsert = false;
          notifyStalled();
          await allowWrite;
        }
        return backingStorage.writeIfNotExists(path, data);
      },
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };
    const storageB: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: (path, data) => backingStorage.writeIfNotExists(path, data),
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };

    const replicaA = new RegistryService({
      storage: storageA,
      cache: cacheA,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });
    const replicaB = new RegistryService({
      storage: storageB,
      cache: cacheB,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });

    const v1Bytes = tarForPkg('split-late-pkg', '1.0.0', '@acme/split-late-pkg', 'split-late-v1');
    const v2Bytes = tarForPkg('split-late-pkg', '2.0.0', '@acme/split-late-pkg', 'split-late-v2');
    const v1Integrity = sha256Integrity(v1Bytes);
    const v2Integrity = sha256Integrity(v2Bytes);

    await replicaA.publish(
      v1Bytes,
      {
        meta: { name: 'split-late-pkg', version: '1.0.0', identity: '@acme/split-late-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await replicaA.publish(
      v2Bytes,
      {
        meta: { name: 'split-late-pkg', version: '2.0.0', identity: '@acme/split-late-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );

    stallNextMarkerInsert = true;
    const stalePromote = replicaA.promoteChannel(
      'acme',
      'split-late-pkg',
      'stable',
      { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
      'ns-replica-a',
    );
    await stalled;

    await replicaB.promoteChannel(
      'acme',
      'split-late-pkg',
      'stable',
      { version: '2.0.0', expectedRevision: 0, expectedIntegrity: v2Integrity },
      'ns-replica-b',
    );

    resumeWrite();
    await expect(stalePromote).rejects.toMatchObject({
      code: 'CHANNEL_REVISION_CONFLICT',
      statusCode: 409,
    });

    // Immutable marker remains 2.0.0 and cold reads resolve to 2.0.0.
    const marker = JSON.parse((await backingStorage.read(markerPath))!.toString('utf8')) as { version: string };
    expect(marker.version).toBe('2.0.0');

    await cacheA.clear();
    expect(await replicaA.getChannel('acme', 'split-late-pkg', 'stable')).toMatchObject({
      version: '2.0.0',
      revision: 1,
    });
  });

  // probe: S-441.4 (Astra v6 P1-2: atomic insert-only promotion marker creation)
  it('enforces atomic insert-only semantics in InMemoryStorage.writeIfNotExists', async () => {
    const storage = new InMemoryStorage();
    const target = 'marketplace-registry/packages/acme/atomic-pkg/promotions/stable/rev-1.json';
    const firstPayload = Buffer.from(JSON.stringify({ version: '1.0.0', writerOwner: 'owner-a' }), 'utf8');
    const secondPayload = JSON.stringify({ version: '2.0.0', writerOwner: 'owner-b' });

    const results = await Promise.all([
      storage.writeIfNotExists(target, firstPayload),
      storage.writeIfNotExists(target, secondPayload),
    ]);

    expect(results).toEqual([true, false]);
    const stored = await storage.read(target);
    expect(stored?.toString('utf8')).toBe(firstPayload.toString('utf8'));
  });

  // probe: S-441.4 (Astra v6 P1-2: split-cache race on rev-1 promotion marker with writeIfNotExists)
  it('elects a single atomic winner for rev-1 promotion marker under split cache', async () => {
    const backingStorage = new InMemoryStorage();
    const cacheA = new InMemoryCache();
    const cacheB = new InMemoryCache();

    let notifyStalled: () => void = () => undefined;
    const stalled = new Promise<void>((resolve) => {
      notifyStalled = resolve;
    });
    let resumeA: () => void = () => undefined;
    const allowA = new Promise<void>((resolve) => {
      resumeA = resolve;
    });

    const markerPath = 'marketplace-registry/packages/acme/atomic-split-pkg/promotions/stable/rev-1.json';
    let stallNextMarkerWrite = false;
    let markerWriteCalls = 0;

    const storageA: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: async (path, data) => {
        if (stallNextMarkerWrite && path === markerPath) {
          stallNextMarkerWrite = false;
          markerWriteCalls += 1;
          notifyStalled();
          await allowA;
        }
        return backingStorage.writeIfNotExists(path, data);
      },
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };
    const storageB: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: (path, data) => backingStorage.writeIfNotExists(path, data),
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };

    const replicaA = new RegistryService({
      storage: storageA,
      cache: cacheA,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });
    const replicaB = new RegistryService({
      storage: storageB,
      cache: cacheB,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });

    const v1Bytes = tarForPkg('atomic-split-pkg', '1.0.0', '@acme/atomic-split-pkg', 'atomic-split-v1');
    const v2Bytes = tarForPkg('atomic-split-pkg', '2.0.0', '@acme/atomic-split-pkg', 'atomic-split-v2');
    const v1Integrity = sha256Integrity(v1Bytes);
    const v2Integrity = sha256Integrity(v2Bytes);

    await replicaA.publish(
      v1Bytes,
      {
        meta: { name: 'atomic-split-pkg', version: '1.0.0', identity: '@acme/atomic-split-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await replicaA.publish(
      v2Bytes,
      {
        meta: { name: 'atomic-split-pkg', version: '2.0.0', identity: '@acme/atomic-split-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await replicaA.drainOutbox(async () => undefined);

    // Writer A stalls inside writeIfNotExists right before inserting rev-1.json;
    // Writer B wins the atomic marker insert and commits meta.json for 2.0.0.
    stallNextMarkerWrite = true;
    const promoteA = replicaA.promoteChannel(
      'acme',
      'atomic-split-pkg',
      'stable',
      { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
      'ns-replica-a',
    );
    await stalled;

    const committedB = await replicaB.promoteChannel(
      'acme',
      'atomic-split-pkg',
      'stable',
      { version: '2.0.0', expectedRevision: 0, expectedIntegrity: v2Integrity },
      'ns-replica-b',
    );
    expect(committedB).toMatchObject({ version: '2.0.0', channel: 'stable', revision: 1 });

    // Resuming Writer A must fail with 409 CHANNEL_REVISION_CONFLICT without
    // overwriting rev-1.json, meta.json, or activating Writer A's outbox event.
    resumeA();
    await expect(promoteA).rejects.toMatchObject({
      code: 'CHANNEL_REVISION_CONFLICT',
      statusCode: 409,
    });
    expect(markerWriteCalls).toBe(1);

    const rawMarker = JSON.parse((await backingStorage.read(markerPath))!.toString('utf8')) as {
      version: string;
      revision: number;
    };
    expect(rawMarker).toMatchObject({ version: '2.0.0', revision: 1 });

    const rawMeta = JSON.parse(
      (await backingStorage.read('marketplace-registry/packages/acme/atomic-split-pkg/meta.json'))!.toString('utf8'),
    ) as { channels?: { stable?: { version: string; revision: number } } };
    expect(rawMeta.channels?.stable).toMatchObject({ version: '2.0.0', revision: 1 });

    // All 4 read paths agree on the single winner (2.0.0).
    await cacheA.clear();
    await cacheB.clear();
    expect((await replicaA.getEntry('acme', 'atomic-split-pkg'))?.channels?.stable).toMatchObject({
      version: '2.0.0',
      revision: 1,
    });
    expect(await replicaA.getChannel('acme', 'atomic-split-pkg', 'stable')).toMatchObject({
      version: '2.0.0',
      revision: 1,
    });
    expect((await replicaA.getChannels('acme', 'atomic-split-pkg')).stable).toMatchObject({
      version: '2.0.0',
      revision: 1,
    });
    expect(await replicaA.resolveIdentity('@acme/atomic-split-pkg')).toMatchObject({
      status: 'found',
      package: { version: '2.0.0', integrity: v2Integrity },
    });

    // Only Writer B's promotion event enters the outbox.
    const pending = await replicaB.listPendingOutbox();
    expect(pending.map(r => r.idempotencyKey)).toEqual([
      'promote:acme/atomic-split-pkg@2.0.0:stable:rev1',
    ]);
  });

  // probe: S-441.4 (Astra v6 P1-2: direct concurrent marker-write race after stalling A right before meta.json)
  it('prevents a stalled marker winner from losing rev-1.json or admitting a second promotion under split cache', async () => {
    const backingStorage = new InMemoryStorage();
    const cacheA = new InMemoryCache();
    const cacheB = new InMemoryCache();

    let notifyStalledBeforeMeta: () => void = () => undefined;
    const stalledBeforeMeta = new Promise<void>((resolve) => {
      notifyStalledBeforeMeta = resolve;
    });
    let resumeMeta: () => void = () => undefined;
    const allowMeta = new Promise<void>((resolve) => {
      resumeMeta = resolve;
    });

    let stallNextMetaWrite = false;
    const storageA: IStorage = {
      read: (path) => backingStorage.read(path),
      write: async (path, data) => {
        if (stallNextMetaWrite && path.endsWith('/meta.json')) {
          stallNextMetaWrite = false;
          notifyStalledBeforeMeta();
          await allowMeta;
        }
        await backingStorage.write(path, data);
      },
      writeIfNotExists: (path, data) => backingStorage.writeIfNotExists(path, data),
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };
    const storageB: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: (path, data) => backingStorage.writeIfNotExists(path, data),
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };

    const replicaA = new RegistryService({
      storage: storageA,
      cache: cacheA,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });
    const replicaB = new RegistryService({
      storage: storageB,
      cache: cacheB,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });

    const v1Bytes = tarForPkg('winner-before-meta-pkg', '1.0.0', '@acme/winner-before-meta-pkg', 'winner-before-meta-v1');
    const v2Bytes = tarForPkg('winner-before-meta-pkg', '2.0.0', '@acme/winner-before-meta-pkg', 'winner-before-meta-v2');
    const v1Integrity = sha256Integrity(v1Bytes);
    const v2Integrity = sha256Integrity(v2Bytes);

    await replicaA.publish(
      v1Bytes,
      {
        meta: { name: 'winner-before-meta-pkg', version: '1.0.0', identity: '@acme/winner-before-meta-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await replicaA.publish(
      v2Bytes,
      {
        meta: { name: 'winner-before-meta-pkg', version: '2.0.0', identity: '@acme/winner-before-meta-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await replicaA.drainOutbox(async () => undefined);

    // Writer A atomically wins rev-1.json (1.0.0) and stalls right before meta.json.
    stallNextMetaWrite = true;
    const promoteA = replicaA.promoteChannel(
      'acme',
      'winner-before-meta-pkg',
      'stable',
      { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
      'ns-replica-a',
    );
    await stalledBeforeMeta;

    // Writer B attempts rev-1 (2.0.0) and is rejected immediately by the atomic marker.
    await expect(
      replicaB.promoteChannel(
        'acme',
        'winner-before-meta-pkg',
        'stable',
        { version: '2.0.0', expectedRevision: 0, expectedIntegrity: v2Integrity },
        'ns-replica-b',
      ),
    ).rejects.toMatchObject({
      code: 'CHANNEL_REVISION_CONFLICT',
      statusCode: 409,
    });

    // Even direct writeIfNotExists by another writer cannot overwrite rev-1.json.
    const markerPath = 'marketplace-registry/packages/acme/winner-before-meta-pkg/promotions/stable/rev-1.json';
    expect(await backingStorage.writeIfNotExists(markerPath, JSON.stringify({ version: '2.0.0' }))).toBe(false);

    // Writer A resumes and completes cleanly.
    resumeMeta();
    expect(await promoteA).toMatchObject({ version: '1.0.0', channel: 'stable', revision: 1 });

    const rawMarker = JSON.parse((await backingStorage.read(markerPath))!.toString('utf8')) as { version: string };
    expect(rawMarker.version).toBe('1.0.0');
    const rawMeta = JSON.parse(
      (await backingStorage.read('marketplace-registry/packages/acme/winner-before-meta-pkg/meta.json'))!.toString('utf8'),
    ) as { channels?: { stable?: { version: string; revision: number } } };
    expect(rawMeta.channels?.stable).toMatchObject({ version: '1.0.0', revision: 1 });

    await cacheA.clear();
    await cacheB.clear();
    expect((await replicaA.getEntry('acme', 'winner-before-meta-pkg'))?.channels?.stable).toMatchObject({
      version: '1.0.0',
      revision: 1,
    });
    expect(await replicaA.getChannel('acme', 'winner-before-meta-pkg', 'stable')).toMatchObject({
      version: '1.0.0',
      revision: 1,
    });
    expect((await replicaA.getChannels('acme', 'winner-before-meta-pkg')).stable).toMatchObject({
      version: '1.0.0',
      revision: 1,
    });
    expect(await replicaA.resolveIdentity('@acme/winner-before-meta-pkg')).toMatchObject({
      status: 'found',
      package: { version: '1.0.0', integrity: v1Integrity },
    });

    const pending = await replicaA.listPendingOutbox();
    expect(pending.map(r => r.idempotencyKey)).toEqual([
      'promote:acme/winner-before-meta-pkg@1.0.0:stable:rev1',
    ]);
  });

  // probe: S-441.4 (Astra v7 P1-3: fail closed when storage lacks writeIfNotExists)
  it('fails closed with CHANNEL_CAS_UNSUPPORTED when storage lacks atomic writeIfNotExists without writing markers, meta, or events', async () => {
    const backingStorage = new InMemoryStorage();
    const storageWithoutCas: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };
    const backingSvc = makeService(backingStorage);
    const svc = makeService(storageWithoutCas);
    const v1Bytes = tarForPkg('no-cas-pkg', '1.0.0', '@acme/no-cas-pkg', 'no-cas-v1');
    const v1Integrity = sha256Integrity(v1Bytes);

    await backingSvc.publish(
      v1Bytes,
      {
        meta: { name: 'no-cas-pkg', version: '1.0.0', identity: '@acme/no-cas-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await backingSvc.drainOutbox(async () => undefined);

    const metaPath = 'marketplace-registry/packages/acme/no-cas-pkg/meta.json';
    const metaBefore = (await backingStorage.read(metaPath))!.toString('utf8');
    const markerPath = 'marketplace-registry/packages/acme/no-cas-pkg/promotions/stable/rev-1.json';
    const outboxBefore = await backingStorage.list('marketplace-registry/outbox/');

    await expect(
      svc.promoteChannel(
        'acme',
        'no-cas-pkg',
        'stable',
        { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
        'ns-reviewer',
      ),
    ).rejects.toMatchObject({
      code: 'CHANNEL_CAS_UNSUPPORTED',
      statusCode: 501,
    });

    expect(await backingStorage.exists(markerPath)).toBe(false);
    expect((await backingStorage.read(metaPath))!.toString('utf8')).toBe(metaBefore);
    expect(await backingStorage.list('marketplace-registry/outbox/')).toEqual(outboxBefore);
    expect(await svc.listPendingOutbox()).toEqual([]);
  });

  // probe: S-441.4 (Astra v7 P1-2: same-version, different-actor split-cache race)
  it('binds activated promotion event strictly to winning actor when same-version contenders race under split cache', async () => {
    const backingStorage = new InMemoryStorage();
    const cacheA = new InMemoryCache();
    const cacheB = new InMemoryCache();

    let notifyStalled: () => void = () => undefined;
    const stalled = new Promise<void>((resolve) => {
      notifyStalled = resolve;
    });
    let resumeA: () => void = () => undefined;
    const allowA = new Promise<void>((resolve) => {
      resumeA = resolve;
    });

    const markerPath = 'marketplace-registry/packages/acme/same-ver-race/promotions/stable/rev-1.json';
    let stallNextMarkerInsert = false;

    const storageA: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: async (path, data) => {
        if (stallNextMarkerInsert && path === markerPath) {
          stallNextMarkerInsert = false;
          notifyStalled();
          await allowA;
        }
        return backingStorage.writeIfNotExists(path, data);
      },
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };
    const storageB: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: (path, data) => backingStorage.writeIfNotExists(path, data),
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };

    const replicaA = new RegistryService({
      storage: storageA,
      cache: cacheA,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });
    const replicaB = new RegistryService({
      storage: storageB,
      cache: cacheB,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });

    const v1Bytes = tarForPkg('same-ver-race', '1.0.0', '@acme/same-ver-race', 'same-ver-race-v1');
    const v1Integrity = sha256Integrity(v1Bytes);

    await replicaA.publish(
      v1Bytes,
      {
        meta: { name: 'same-ver-race', version: '1.0.0', identity: '@acme/same-ver-race' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await replicaA.drainOutbox(async () => undefined);

    // 1. Actor A stages promotion of 1.0.0 and stalls right before marker insertion.
    stallNextMarkerInsert = true;
    const promoteA = replicaA.promoteChannel(
      'acme',
      'same-ver-race',
      'stable',
      { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
      'actor-A',
    );
    await stalled;

    // 2. Actor B promotes the exact same version & revision and wins atomic marker insertion.
    const wonB = await replicaB.promoteChannel(
      'acme',
      'same-ver-race',
      'stable',
      { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
      'actor-B',
    );
    expect(wonB).toMatchObject({ version: '1.0.0', channel: 'stable', revision: 1 });

    // 3. Actor A resumes and receives 409 CHANNEL_REVISION_CONFLICT.
    resumeA();
    await expect(promoteA).rejects.toMatchObject({
      code: 'CHANNEL_REVISION_CONFLICT',
      statusCode: 409,
    });

    // 4. Marker and the single pending event both attribute the promotion to winning actor-B.
    const rawMarker = JSON.parse((await backingStorage.read(markerPath))!.toString('utf8')) as {
      version: string;
      revision: number;
      updatedBy: string;
      updatedAt: string;
    };
    expect(rawMarker).toMatchObject({ version: '1.0.0', revision: 1, updatedBy: 'actor-B' });

    const pending = await replicaB.listPendingOutbox();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      eventType: 'marketplace.channel.promoted',
      idempotencyKey: 'promote:acme/same-ver-race@1.0.0:stable:rev1',
      createdAt: rawMarker.updatedAt,
      payload: {
        packageId: 'acme/same-ver-race',
        version: '1.0.0',
        integrity: v1Integrity,
        channel: 'stable',
        revision: 1,
        updatedBy: 'actor-B',
      },
    });
  });

  // probe: S-441.4 (Astra v7 P1-2: same-version different-actor crash before activateStaged)
  it('reconciles winning actor from committed marker when same-version winner crashes before activateStaged', async () => {
    const backingStorage = new InMemoryStorage();
    const cacheA = new InMemoryCache();
    const cacheB = new InMemoryCache();

    let notifyStalled: () => void = () => undefined;
    const stalled = new Promise<void>((resolve) => {
      notifyStalled = resolve;
    });
    let resumeA: () => void = () => undefined;
    const allowA = new Promise<void>((resolve) => {
      resumeA = resolve;
    });

    const markerPath = 'marketplace-registry/packages/acme/same-ver-crash/promotions/stable/rev-1.json';
    let stallNextMarkerInsert = false;
    let crashNextActivation = false;

    const storageA: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: async (path, data) => {
        if (stallNextMarkerInsert && path === markerPath) {
          stallNextMarkerInsert = false;
          notifyStalled();
          await allowA;
        }
        return backingStorage.writeIfNotExists(path, data);
      },
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };
    const storageB: IStorage = {
      read: (path) => backingStorage.read(path),
      write: async (path, data) => {
        if (crashNextActivation && path.includes('/outbox/') && path.endsWith('.json')) {
          const parsed = JSON.parse(data.toString('utf8')) as { status?: string };
          if (parsed.status === 'pending') {
            crashNextActivation = false;
            throw new Error('simulated crash before activateStaged');
          }
        }
        await backingStorage.write(path, data);
      },
      writeIfNotExists: async (path, data) => {
        if (crashNextActivation && path.includes('/outbox/pending/') && path.endsWith('.json')) {
          const parsed = JSON.parse(data.toString('utf8')) as { status?: string };
          if (parsed.status === 'pending') {
            crashNextActivation = false;
            throw new Error('simulated crash before activateStaged');
          }
        }
        return backingStorage.writeIfNotExists(path, data);
      },
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };

    const replicaA = new RegistryService({
      storage: storageA,
      cache: cacheA,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });
    const replicaB = new RegistryService({
      storage: storageB,
      cache: cacheB,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });

    const v1Bytes = tarForPkg('same-ver-crash', '1.0.0', '@acme/same-ver-crash', 'same-ver-crash-v1');
    const v1Integrity = sha256Integrity(v1Bytes);

    await replicaA.publish(
      v1Bytes,
      {
        meta: { name: 'same-ver-crash', version: '1.0.0', identity: '@acme/same-ver-crash' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await replicaA.drainOutbox(async () => undefined);

    stallNextMarkerInsert = true;
    const promoteA = replicaA.promoteChannel(
      'acme',
      'same-ver-crash',
      'stable',
      { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
      'actor-A',
    );
    await stalled;

    // Winner B commits marker + meta.json, then crashes before activateStaged().
    crashNextActivation = true;
    await expect(
      replicaB.promoteChannel(
        'acme',
        'same-ver-crash',
        'stable',
        { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
        'actor-B',
      ),
    ).rejects.toThrow('simulated crash before activateStaged');

    resumeA();
    await expect(promoteA).rejects.toMatchObject({
      code: 'CHANNEL_REVISION_CONFLICT',
      statusCode: 409,
    });

    const rawMarker = JSON.parse((await backingStorage.read(markerPath))!.toString('utf8')) as {
      updatedBy: string;
      updatedAt: string;
    };
    expect(rawMarker.updatedBy).toBe('actor-B');

    // Outbox reconciliation must rewrite the staged record to actor-B (never actor-A).
    const pending = await replicaB.listPendingOutbox();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      eventType: 'marketplace.channel.promoted',
      idempotencyKey: 'promote:acme/same-ver-crash@1.0.0:stable:rev1',
      createdAt: rawMarker.updatedAt,
      payload: {
        packageId: 'acme/same-ver-crash',
        version: '1.0.0',
        integrity: v1Integrity,
        channel: 'stable',
        revision: 1,
        updatedBy: 'actor-B',
      },
    });
  });

  // probe: S-441.4 (Astra v8 P1-3: promotion retry after orphan TTL expiry)
  it('reconstructs pending promotion event on retry even after reconcileStaged expires the prior staged intent', async () => {
    const backingStorage = new InMemoryStorage();
    const cacheA = new InMemoryCache();
    const cacheB = new InMemoryCache();

    const markerPath = 'marketplace-registry/packages/acme/orphan-retry-pkg/promotions/stable/rev-1.json';
    let failANextMarker = false;
    let notifyBBeforeMarker: () => void = () => undefined;
    const bBeforeMarker = new Promise<void>((resolve) => {
      notifyBBeforeMarker = resolve;
    });
    let resumeB: () => void = () => undefined;
    const allowB = new Promise<void>((resolve) => {
      resumeB = resolve;
    });
    let pauseBNextMarker = false;

    const storageA: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: async (path, data) => {
        if (failANextMarker && path === markerPath) {
          failANextMarker = false;
          throw new Error('simulated failure before marker insert');
        }
        return backingStorage.writeIfNotExists(path, data);
      },
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };
    const storageB: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: async (path, data) => {
        if (pauseBNextMarker && path === markerPath) {
          pauseBNextMarker = false;
          notifyBBeforeMarker();
          await allowB;
        }
        return backingStorage.writeIfNotExists(path, data);
      },
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };

    const replicaA = new RegistryService({
      storage: storageA,
      cache: cacheA,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });
    const replicaB = new RegistryService({
      storage: storageB,
      cache: cacheB,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });
    const rawOutbox = new MarketplaceOutboxStore({ storage: backingStorage, logger: noopLogger });

    const v1Bytes = tarForPkg('orphan-retry-pkg', '1.0.0', '@acme/orphan-retry-pkg', 'orphan-retry-v1');
    const v1Integrity = sha256Integrity(v1Bytes);

    await replicaA.publish(
      v1Bytes,
      {
        meta: { name: 'orphan-retry-pkg', version: '1.0.0', identity: '@acme/orphan-retry-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await replicaA.drainOutbox(async () => undefined);

    // 1. Promotion A stages intent and fails immediately before marker insertion.
    failANextMarker = true;
    await expect(
      replicaA.promoteChannel(
        'acme',
        'orphan-retry-pkg',
        'stable',
        { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
        'actor-A',
      ),
    ).rejects.toThrow('simulated failure before marker insert');

    const stagedBefore = await rawOutbox.listStaged();
    expect(stagedBefore).toHaveLength(1);
    const stagedCreatedAtMs = Date.parse(stagedBefore[0]!.createdAt);
    const expectedEventId = `evt_${createHash('sha256')
      .update('promote:acme/orphan-retry-pkg@1.0.0:stable:rev1', 'utf8')
      .digest('hex')
      .slice(0, 32)}`;

    // 2. Retry same promotion as actor-B and pause right before marker insertion.
    pauseBNextMarker = true;
    const retryB = replicaB.promoteChannel(
      'acme',
      'orphan-retry-pkg',
      'stable',
      { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
      'actor-B',
    );
    await bBeforeMarker;

    // 3. Reconcile with orphan TTL elapsed — staged intent is pruned.
    const reconcileResult = await replicaA.reconcileStagedOutbox(stagedCreatedAtMs + 5 * 60_000 + 1);
    expect(reconcileResult).toEqual({ activated: 0, expired: 1, pending: 0 });
    expect(await rawOutbox.listStaged()).toEqual([]);

    // 4. Resume B — commits marker & metadata and reconstructs pending event cleanly.
    resumeB();
    const promoted = await retryB;
    expect(promoted).toMatchObject({ version: '1.0.0', channel: 'stable', revision: 1 });

    // Fresh replica confirms committed channel and 1 pending event attributed to actor-B.
    const fresh = makeService(backingStorage);
    expect(await fresh.getChannel('acme', 'orphan-retry-pkg', 'stable')).toMatchObject({
      version: '1.0.0',
      revision: 1,
      updatedBy: 'actor-B',
    });

    const pending = await fresh.listPendingOutbox();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      eventType: 'marketplace.channel.promoted',
      eventId: expectedEventId,
      idempotencyKey: 'promote:acme/orphan-retry-pkg@1.0.0:stable:rev1',
      payload: {
        packageId: 'acme/orphan-retry-pkg',
        version: '1.0.0',
        integrity: v1Integrity,
        channel: 'stable',
        revision: 1,
        updatedBy: 'actor-B',
      },
    });
  });

  // probe: S-441.4 (Astra v8 P1-4: delayed initial staged write cannot overwrite dispatched event)
  it('prevents a delayed initial staged write from regressing a dispatched event or emitting duplicate dispatches', async () => {
    const backingStorage = new InMemoryStorage();
    const cacheA = new InMemoryCache();
    const cacheB = new InMemoryCache();

    let notifyABeforeStage: () => void = () => undefined;
    const aBeforeStage = new Promise<void>((resolve) => {
      notifyABeforeStage = resolve;
    });
    let resumeA: () => void = () => undefined;
    const allowA = new Promise<void>((resolve) => {
      resumeA = resolve;
    });
    let pauseANextStage = false;

    const storageA: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: async (path, data) => {
        if (pauseANextStage && path.includes('/outbox/staged/') && path.endsWith('.json')) {
          pauseANextStage = false;
          notifyABeforeStage();
          await allowA;
        }
        return backingStorage.writeIfNotExists(path, data);
      },
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };
    const storageB: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: (path, data) => backingStorage.writeIfNotExists(path, data),
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };

    const replicaA = new RegistryService({
      storage: storageA,
      cache: cacheA,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });
    const replicaB = new RegistryService({
      storage: storageB,
      cache: cacheB,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });
    const rawOutbox = new MarketplaceOutboxStore({ storage: backingStorage, logger: noopLogger });

    const v1Bytes = tarForPkg('delayed-stage-pkg', '1.0.0', '@acme/delayed-stage-pkg', 'delayed-stage-v1');
    const v1Integrity = sha256Integrity(v1Bytes);

    await replicaA.publish(
      v1Bytes,
      {
        meta: { name: 'delayed-stage-pkg', version: '1.0.0', identity: '@acme/delayed-stage-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    await replicaA.drainOutbox(async () => undefined);

    const idempotencyKey = 'promote:acme/delayed-stage-pkg@1.0.0:stable:rev1';
    const expectedEventId = `evt_${createHash('sha256')
      .update(idempotencyKey, 'utf8')
      .digest('hex')
      .slice(0, 32)}`;

    // 1. Replica A observes no existing outbox record and pauses right before writing staged/.
    pauseANextStage = true;
    const promoteA = replicaA.promoteChannel(
      'acme',
      'delayed-stage-pkg',
      'stable',
      { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
      'actor-A',
    );
    await aBeforeStage;

    // 2. Replica B stages the same promotion, wins marker insertion, and dispatches its event.
    const wonB = await replicaB.promoteChannel(
      'acme',
      'delayed-stage-pkg',
      'stable',
      { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
      'actor-B',
    );
    expect(wonB).toMatchObject({ version: '1.0.0', channel: 'stable', revision: 1 });

    const dispatched: MarketplaceOutboxRecord[] = [];
    const firstDrain = await replicaB.drainOutbox(async (ev) => {
      dispatched.push(ev);
    });
    expect(firstDrain).toEqual({ dispatched: 1, failed: 0, errors: [] });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]).toMatchObject({
      eventId: expectedEventId,
      idempotencyKey,
      payload: { updatedBy: 'actor-B' },
    });

    // 3. Replica A resumes its delayed initial staged write and loses marker election with 409.
    resumeA();
    await expect(promoteA).rejects.toMatchObject({
      code: 'CHANNEL_REVISION_CONFLICT',
      statusCode: 409,
    });

    // 4. Fresh replica reconciles and drains -> zero regression to staged, zero second dispatch.
    const fresh = makeService(backingStorage);
    const reconcile = await fresh.reconcileStagedOutbox();
    expect(reconcile).toEqual({ activated: 0, expired: 0, pending: 0 });
    expect(await rawOutbox.listStaged()).toEqual([]);
    expect(await fresh.listPendingOutbox()).toEqual([]);

    const secondDrain = await fresh.drainOutbox(async (ev) => {
      dispatched.push(ev);
    });
    expect(secondDrain).toEqual({ dispatched: 0, failed: 0, errors: [] });
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]!.eventId).toBe(expectedEventId);
    expect((await rawOutbox.enqueueStaged({
      eventType: 'marketplace.channel.promoted',
      idempotencyKey,
      payload: { updatedBy: 'actor-A' },
    })).eventId).toBe(expectedEventId);
    expect(await rawOutbox.listStaged()).toEqual([]);
  });

  // probe: S-441.4 (Astra v9 P1-3: committed marker recovery after orphan cleanup + activation failure)
  it('recovers committed promotion event from marker after orphan cleanup and pending write failure', async () => {
    const backingStorage = new InMemoryStorage();
    const cacheA = new InMemoryCache();
    const cacheB = new InMemoryCache();

    const markerPath = 'marketplace-registry/packages/acme/marker-recovery-pkg/promotions/stable/rev-1.json';
    let failANextMarker = false;
    let pauseBNextMarker = false;
    let failBNextPending = false;
    let notifyBBeforeMarker: () => void = () => undefined;
    const bBeforeMarker = new Promise<void>((resolve) => {
      notifyBBeforeMarker = resolve;
    });
    let resumeB: () => void = () => undefined;
    const allowB = new Promise<void>((resolve) => {
      resumeB = resolve;
    });

    const storageA: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: async (path, data) => {
        if (failANextMarker && path === markerPath) {
          failANextMarker = false;
          throw new Error('simulated A failure before marker insert');
        }
        return backingStorage.writeIfNotExists(path, data);
      },
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };
    const storageB: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: async (path, data) => {
        if (pauseBNextMarker && path === markerPath) {
          pauseBNextMarker = false;
          notifyBBeforeMarker();
          await allowB;
        }
        if (failBNextPending && path.includes('/outbox/pending/') && path.endsWith('.json')) {
          failBNextPending = false;
          throw new Error('B pending write unavailable');
        }
        return backingStorage.writeIfNotExists(path, data);
      },
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };

    const replicaA = new RegistryService({
      storage: storageA,
      cache: cacheA,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });
    const replicaB = new RegistryService({
      storage: storageB,
      cache: cacheB,
      logger: noopLogger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });
    const rawOutbox = new MarketplaceOutboxStore({ storage: backingStorage, logger: noopLogger });

    const v1Bytes = tarForPkg('marker-recovery-pkg', '1.0.0', '@acme/marker-recovery-pkg', 'marker-recovery-v1');
    const v1Integrity = sha256Integrity(v1Bytes);

    // 1. Publish candidate and drain its publish event.
    await replicaA.publish(
      v1Bytes,
      {
        meta: { name: 'marker-recovery-pkg', version: '1.0.0', identity: '@acme/marker-recovery-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );
    expect(await replicaA.drainOutbox(async () => undefined)).toEqual({
      dispatched: 1,
      failed: 0,
      errors: [],
    });

    // 2. Fail promotion A before marker insertion.
    failANextMarker = true;
    await expect(
      replicaA.promoteChannel(
        'acme',
        'marker-recovery-pkg',
        'stable',
        { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
        'actor-A',
      ),
    ).rejects.toThrow('simulated A failure before marker insert');

    const stagedBefore = await rawOutbox.listStaged();
    expect(stagedBefore).toHaveLength(1);
    const stagedCreatedAtMs = Date.parse(stagedBefore[0]!.createdAt);
    const idempotencyKey = 'promote:acme/marker-recovery-pkg@1.0.0:stable:rev1';
    const expectedEventId = `evt_${createHash('sha256')
      .update(idempotencyKey, 'utf8')
      .digest('hex')
      .slice(0, 32)}`;

    // 3. Retry promotion as B; expire A's staged intent right before B commits marker.
    pauseBNextMarker = true;
    failBNextPending = true;
    const retryB = replicaB.promoteChannel(
      'acme',
      'marker-recovery-pkg',
      'stable',
      { version: '1.0.0', expectedRevision: 0, expectedIntegrity: v1Integrity },
      'actor-B',
    );
    await bBeforeMarker;

    const orphanCleanup = await replicaA.reconcileStagedOutbox(stagedCreatedAtMs + 5 * 60_000 + 1);
    expect(orphanCleanup).toEqual({ activated: 0, expired: 1, pending: 0 });
    expect(await rawOutbox.listStaged()).toEqual([]);

    // 4. B commits marker & metadata; fail pending/ insertion.
    resumeB();
    await expect(retryB).rejects.toThrow('B pending write unavailable');

    expect(await rawOutbox.listStaged()).toEqual([]);
    expect(await rawOutbox.listPending()).toEqual([]);
    expect(await backingStorage.exists(markerPath)).toBe(true);

    // 5. Restore healthy storage and create a fresh RegistryService instance.
    const fresh = makeService(backingStorage);
    expect(await fresh.getChannel('acme', 'marker-recovery-pkg', 'stable')).toMatchObject({
      version: '1.0.0',
      revision: 1,
      updatedBy: 'actor-B',
    });

    // 6. Reconcile, list pending, drain -> 1 reconstructed event with actor-B and deterministic eventId.
    const freshReconcile = await fresh.reconcileStagedOutbox();
    expect(freshReconcile).toEqual({ activated: 1, expired: 0, pending: 0 });

    const pending = await fresh.listPendingOutbox();
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({
      eventType: 'marketplace.channel.promoted',
      eventId: expectedEventId,
      idempotencyKey,
      payload: {
        packageId: 'acme/marker-recovery-pkg',
        handle: 'acme',
        name: 'marker-recovery-pkg',
        version: '1.0.0',
        integrity: v1Integrity,
        channel: 'stable',
        revision: 1,
        updatedBy: 'actor-B',
      },
    });

    const delivered: MarketplaceOutboxRecord[] = [];
    const firstDrain = await fresh.drainOutbox(async (ev) => {
      delivered.push(ev);
    });
    expect(firstDrain).toEqual({ dispatched: 1, failed: 0, errors: [] });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      eventId: expectedEventId,
      idempotencyKey,
      payload: { updatedBy: 'actor-B' },
    });

    // Reconcile & drain a second time -> 0 additional events.
    expect(await fresh.reconcileStagedOutbox()).toEqual({ activated: 0, expired: 0, pending: 0 });
    expect(await fresh.listPendingOutbox()).toEqual([]);
    const secondDrain = await fresh.drainOutbox(async (ev) => {
      delivered.push(ev);
    });
    expect(secondDrain).toEqual({ dispatched: 0, failed: 0, errors: [] });
    expect(delivered).toHaveLength(1);
  });

  // probe: S-441.1 (Astra v9 P2: direct enqueue preserves staged isolation)
  it('preserves staged isolation when direct enqueue reuses an existing staged idempotency key', async () => {
    const storage = new InMemoryStorage();
    const store = new MarketplaceOutboxStore({ storage, logger: noopLogger });
    const idempotencyKey = 'promote:acme/staged-isolation@1.0.0:stable:rev1';

    const staged = await store.enqueueStaged({
      eventType: 'marketplace.channel.promoted',
      idempotencyKey,
      payload: { actor: 'payloadA' },
    });
    expect(staged.status).toBe('staged');

    const direct = await store.enqueue({
      eventType: 'marketplace.channel.promoted',
      idempotencyKey,
      payload: { actor: 'payloadB' },
    });
    expect(direct.id).toBe(staged.id);
    expect(direct.eventId).toBe(staged.eventId);
    expect(direct.status).toBe('staged');
    expect(direct.payload).toEqual({ actor: 'payloadA' });

    expect(await store.listPending()).toEqual([]);
    const remainingStaged = await store.listStaged();
    expect(remainingStaged).toHaveLength(1);
    expect(remainingStaged[0]).toMatchObject({
      id: staged.id,
      status: 'staged',
      payload: { actor: 'payloadA' },
    });
  });

  // probe: S-441.1 (Astra v10 P1 conditional: isolate malformed historical promotion markers)
  it('logs a warning and skips malformed historical promotion markers without blocking unrelated outbox dispatch', async () => {
    const storage = new InMemoryStorage();
    const logger: ILogger = new NoOpLogger();
    const warn = vi.spyOn(logger, 'warn');
    const svc = new RegistryService({
      storage,
      cache: new InMemoryCache(),
      logger,
      baseUrl: 'http://localhost:5071',
      siteUrl: 'https://kblabs.ru',
    });

    // Publish a valid package creating a valid pending outbox event.
    await svc.publish(
      tarForPkg('healthy-pkg', '1.0.0', '@acme/healthy-pkg', 'valid-pkg-bytes'),
      {
        meta: { name: 'healthy-pkg', version: '1.0.0', identity: '@acme/healthy-pkg' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );

    // Insert a malformed JSON historical marker under an unrelated package.
    const badMarkerPath = 'marketplace-registry/packages/other/corrupt-pkg/promotions/stable/rev-1.json';
    await storage.write(badMarkerPath, Buffer.from('{not valid json', 'utf8'));

    // Also verify a damaged predecessor marker (rev-1) does not block reconstructing rev-2.
    const damagedPrevPath = 'marketplace-registry/packages/other/partial-pkg/promotions/stable/rev-1.json';
    const validRev2Path = 'marketplace-registry/packages/other/partial-pkg/promotions/stable/rev-2.json';
    await storage.write(damagedPrevPath, Buffer.from('corrupt-prev-marker', 'utf8'));
    await storage.write(
      validRev2Path,
      Buffer.from(
        JSON.stringify({
          channel: 'stable',
          revision: 2,
          version: '2.0.0',
          integrity: sha256Integrity(Buffer.from('v2')),
          updatedAt: '2026-12-26T00:00:00.000Z',
          updatedBy: 'ns-reviewer',
        }),
        'utf8',
      ),
    );

    const delivered: MarketplaceOutboxRecord[] = [];
    const drainResult = await svc.drainOutbox(async (ev) => {
      delivered.push(ev);
    });

    expect(drainResult).toEqual({ dispatched: 2, failed: 0, errors: [] });
    expect(delivered.map((r) => r.idempotencyKey).sort()).toEqual([
      'promote:other/partial-pkg@2.0.0:stable:rev2',
      'publish:acme/healthy-pkg@1.0.0:candidate',
    ]);
    const rev2Event = delivered.find((r) => r.idempotencyKey === 'promote:other/partial-pkg@2.0.0:stable:rev2');
    expect(rev2Event?.payload.previousVersion).toBeUndefined();

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('promotion marker'),
      expect.objectContaining({ markerPath: badMarkerPath }),
    );
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('previous promotion marker'),
      expect.objectContaining({ markerPath: validRev2Path, prevMarkerPath: damagedPrevPath }),
    );
  });

  // probe: S-441.1 (Astra v10 P2: concurrent staged/direct enqueue isolation across separate storage clients)
  it('preserves staged isolation when concurrent direct enqueue races with enqueueStaged across separate storage clients', async () => {
    const backingStorage = new InMemoryStorage();
    const idempotencyKey = 'promote:acme/concurrent-staged-isolation@1.0.0:stable:rev1';

    let notifyDirectAfterStagedRead: () => void = () => undefined;
    const directAfterStagedRead = new Promise<void>((resolve) => {
      notifyDirectAfterStagedRead = resolve;
    });
    let resumeDirect: () => void = () => undefined;
    const allowDirect = new Promise<void>((resolve) => {
      resumeDirect = resolve;
    });
    let pausedOnce = false;

    const directStorage: IStorage = {
      read: async (path) => {
        const result = await backingStorage.read(path);
        if (!pausedOnce && path.includes('/outbox/staged/') && path.endsWith('.json')) {
          pausedOnce = true;
          notifyDirectAfterStagedRead();
          await allowDirect;
        }
        return result;
      },
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: (path, data) => backingStorage.writeIfNotExists(path, data),
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };
    const stagedStorage: IStorage = {
      read: (path) => backingStorage.read(path),
      write: (path, data) => backingStorage.write(path, data),
      writeIfNotExists: (path, data) => backingStorage.writeIfNotExists(path, data),
      delete: (path) => backingStorage.delete(path),
      list: (prefix) => backingStorage.list(prefix),
      exists: (path) => backingStorage.exists(path),
    };

    const directClient = new MarketplaceOutboxStore({ storage: directStorage, logger: noopLogger });
    const stagedClient = new MarketplaceOutboxStore({ storage: stagedStorage, logger: noopLogger });

    // Start direct enqueue(K, B) and pause right after its initial staged/ read.
    const directPromise = directClient.enqueue({
      eventType: 'marketplace.channel.promoted',
      idempotencyKey,
      payload: { actor: 'payloadB' },
    });
    await directAfterStagedRead;

    // Complete enqueueStaged(K, A) on the second independent storage client.
    const staged = await stagedClient.enqueueStaged({
      eventType: 'marketplace.channel.promoted',
      idempotencyKey,
      payload: { actor: 'payloadA' },
    });
    expect(staged.status).toBe('staged');

    // Resume direct enqueue(K, B) -> staged A must win, pending/ stays empty, staged/ preserved.
    resumeDirect();
    const directResult = await directPromise;
    expect(directResult.id).toBe(staged.id);
    expect(directResult.eventId).toBe(staged.eventId);
    expect(directResult.status).toBe('staged');
    expect(directResult.payload).toEqual({ actor: 'payloadA' });

    const observer = new MarketplaceOutboxStore({ storage: backingStorage, logger: noopLogger });
    expect(await observer.listPending()).toEqual([]);
    const remainingStaged = await observer.listStaged();
    expect(remainingStaged).toHaveLength(1);
    expect(remainingStaged[0]).toMatchObject({
      id: staged.id,
      status: 'staged',
      payload: { actor: 'payloadA' },
    });
  });

  // probe: S-441.1 (Astra v11 P1-1: recover staged claim after interrupted materialization)
  it('materializes missing staged record on retry after interrupted claim creation and delivers committed publish event', async () => {
    class FaultStorage extends InMemoryStorage {
      failStagedWriteCount = 0;
      failPendingWriteOnce = false;

      override async writeIfNotExists(path: string, data: Buffer | string): Promise<boolean> {
        if (this.failStagedWriteCount > 0 && path.includes('/outbox/staged/') && path.endsWith('.json')) {
          this.failStagedWriteCount -= 1;
          throw new Error('simulated failure writing staged record');
        }
        if (this.failPendingWriteOnce && path.includes('/outbox/pending/') && path.endsWith('.json')) {
          this.failPendingWriteOnce = false;
          throw new Error('simulated failure activating pending record');
        }
        return super.writeIfNotExists(path, data);
      }
    }

    const storage = new FaultStorage();
    const rawOutbox = new MarketplaceOutboxStore({ storage, logger: noopLogger });
    const bytes = tarForPkg('staged-claim-recovery', '1.0.0', '@acme/staged-claim-recovery', 'p1-1-candidate-tarball');
    const integrity = sha256Integrity(bytes);
    const publishReq = {
      meta: {
        name: 'staged-claim-recovery',
        version: '1.0.0',
        identity: '@acme/staged-claim-recovery',
      },
      visibility: 'public' as const,
      primaryKind: 'plugin' as const,
      channel: 'candidate' as const,
    };

    // Attempt 1: allow claims/ write, fail staged/ write.
    // Also fail on attempt 2's staged/ write to prove primary metadata is NEVER mutated without durable intent.
    storage.failStagedWriteCount = 2;
    const svc1 = makeService(storage);
    await expect(svc1.publish(bytes, publishReq, 'acme', 'ns-acme')).rejects.toThrow(
      'simulated failure writing staged record',
    );
    expect(await rawOutbox.listStaged()).toEqual([]);
    const claimPaths = await storage.list('marketplace-registry/outbox/claims/');
    expect(claimPaths).toHaveLength(1);
    expect(await svc1.getEntry('acme', 'staged-claim-recovery')).toBeNull();

    // Attempt 2: staged/ materialization still fails -> must throw before writing meta.json.
    const svc2 = makeService(storage);
    await expect(svc2.publish(bytes, publishReq, 'acme', 'ns-acme')).rejects.toThrow(
      'simulated failure writing staged record',
    );
    expect(await svc2.getEntry('acme', 'staged-claim-recovery')).toBeNull();
    expect(await rawOutbox.listStaged()).toEqual([]);

    // Attempt 3: allow staged/ materialization and meta.json commit, fail pending/ activation.
    storage.failPendingWriteOnce = true;
    const svc3 = makeService(storage);
    await expect(svc3.publish(bytes, publishReq, 'acme', 'ns-acme')).rejects.toThrow(
      'simulated failure activating pending record',
    );
    expect(await svc3.getEntry('acme', 'staged-claim-recovery')).not.toBeNull();
    expect(await rawOutbox.listPending()).toEqual([]);
    expect(await rawOutbox.listStaged()).toHaveLength(1);

    // Restore healthy storage and drain through a fresh RegistryService.
    const svc4 = makeService(storage);
    const delivered: MarketplaceOutboxRecord[] = [];
    const drainResult = await svc4.drainOutbox(async (ev) => {
      delivered.push(ev);
    });
    expect(drainResult).toEqual({ dispatched: 1, failed: 0, errors: [] });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toMatchObject({
      eventType: 'marketplace.package.published',
      idempotencyKey: 'publish:acme/staged-claim-recovery@1.0.0:candidate',
      payload: {
        packageId: 'acme/staged-claim-recovery',
        version: '1.0.0',
        integrity,
        channel: 'candidate',
      },
    });
    expect(await rawOutbox.listStaged()).toEqual([]);
  });

  // probe: S-441.1 (Astra v11 P1-5: isolate malformed promotion markers during staged confirmation)
  it('isolates malformed promotion markers during staged confirmation, preserves uncertain staged record, and dispatches healthy pending events', async () => {
    class FailSecondActivationStorage extends InMemoryStorage {
      failNextPendingWrite = false;

      override async writeIfNotExists(path: string, data: Buffer | string): Promise<boolean> {
        if (this.failNextPendingWrite && path.includes('/outbox/pending/') && path.endsWith('.json')) {
          this.failNextPendingWrite = false;
          throw new Error('simulated crash before activating second package');
        }
        return super.writeIfNotExists(path, data);
      }
    }

    const storage = new FailSecondActivationStorage();
    const logger: ILogger = new NoOpLogger();
    const warn = vi.spyOn(logger, 'warn');
    const makeSpyService = (): RegistryService =>
      new RegistryService({
        storage,
        cache: new InMemoryCache(),
        logger,
        baseUrl: 'http://localhost:5071',
        siteUrl: 'https://kblabs.ru',
      });

    const svc = makeSpyService();
    const rawOutbox = new MarketplaceOutboxStore({ storage, logger: noopLogger });

    // 1. Healthy pending publication.
    await svc.publish(
      tarForPkg('healthy-one', '1.0.0', '@acme/healthy-one', 'healthy-pkg-bytes'),
      {
        meta: { name: 'healthy-one', version: '1.0.0', identity: '@acme/healthy-one' },
        visibility: 'public',
        primaryKind: 'plugin',
        channel: 'candidate',
      },
      'acme',
      'ns-acme',
    );

    // 2. Interrupted second publication before pending/ activation.
    storage.failNextPendingWrite = true;
    await expect(
      svc.publish(
        tarForPkg('corrupt-marker-pkg', '1.0.0', '@acme/corrupt-marker-pkg', 'interrupted-pkg-bytes'),
        {
          meta: { name: 'corrupt-marker-pkg', version: '1.0.0', identity: '@acme/corrupt-marker-pkg' },
          visibility: 'public',
          primaryKind: 'plugin',
          channel: 'candidate',
        },
        'acme',
        'ns-acme',
      ),
    ).rejects.toThrow('simulated crash before activating second package');

    const stagedBefore = await rawOutbox.listStaged();
    expect(stagedBefore).toHaveLength(1);
    const stagedCreatedAtMs = Date.parse(stagedBefore[0]!.createdAt);

    // 3. Insert malformed JSON promotion marker for the second package.
    await storage.write(
      'marketplace-registry/packages/acme/corrupt-marker-pkg/promotions/stable/rev-1.json',
      Buffer.from('{not valid json', 'utf8'),
    );

    // 4. Drain through fresh RegistryService even past orphan TTL: must NOT throw,
    //    must preserve uncertain staged record, must log warning, and must deliver healthy event.
    const fresh = makeSpyService();
    const delivered: MarketplaceOutboxRecord[] = [];
    const drainResult = await fresh.drainOutbox(
      async (ev) => {
        delivered.push(ev);
      },
      { nowMs: stagedCreatedAtMs + 10 * 60_000 },
    );

    expect(drainResult).toEqual({ dispatched: 1, failed: 0, errors: [] });
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.idempotencyKey).toBe('publish:acme/healthy-one@1.0.0:candidate');

    const stagedAfter = await rawOutbox.listStaged();
    expect(stagedAfter).toHaveLength(1);
    expect(stagedAfter[0]?.idempotencyKey).toBe('publish:acme/corrupt-marker-pkg@1.0.0:candidate');

    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('malformed'),
      expect.objectContaining({
        idempotencyKey: 'publish:acme/corrupt-marker-pkg@1.0.0:candidate',
        handle: 'acme',
        name: 'corrupt-marker-pkg',
      }),
    );
  });
});
