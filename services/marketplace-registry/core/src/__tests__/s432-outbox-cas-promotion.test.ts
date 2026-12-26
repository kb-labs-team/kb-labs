import { describe, it, expect } from 'vitest';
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

describe('ADR-0069: Marketplace Outbox, CAS promotion & TriggerTemplate', () => {
  // case: S-432.1, S-432.2
  it('persists candidate publish outbox events across restart and drains idempotently', async () => {
    const storage = new InMemoryStorage();
    const svcBeforeRestart = makeService(storage);
    const v1Bytes = Buffer.from('candidate-tarball-1.0.0');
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

  // case: S-432.1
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

  // case: S-432.1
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
    const rawDoomed = await storage.read(`marketplace-registry/outbox/${doomed.id}.json`);
    expect(JSON.parse(rawDoomed!.toString('utf8'))).toMatchObject({
      id: doomed.id,
      status: 'failed',
      attempts: 5,
      lastError: 'permanent-5',
    });
  });

  // case: S-432.4
  it('rejects stale CAS promotion and integrity mismatch without downgrading stable', async () => {
    const storage = new InMemoryStorage();
    const svc = makeService(storage);
    const v1Bytes = Buffer.from('tarball-v1');
    const v2Bytes = Buffer.from('tarball-v2');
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

  // case: S-439.4
  it('validates triggerTemplates on publish and rejects secrets, bindings, or enabled: true', async () => {
    const storage = new InMemoryStorage();
    const svc = makeService(storage);
    const validTpl = makeTriggerTemplate();

    await svc.publish(
      Buffer.from('tpl-pkg-v1'),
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
        Buffer.from(`bad-${label}`),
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

  // case: S-439.4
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
});
