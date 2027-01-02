import { beforeEach, describe, expect, it } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import type { IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import { ApiTokensStore } from '../api-tokens-store.js';

describe('ApiTokensStore', () => {
  let docs: IDocumentDatabase;
  let store: ApiTokensStore;
  let now: number;

  beforeEach(() => {
    docs = createInMemoryDocumentDatabase();
    now = 1_000;
    store = new ApiTokensStore(docs, () => now);
  });

  it('stores a hash, returns the secret once, lists only metadata, and expires tokens', async () => {
    const created = await store.create({ userId: 'u1', tenantId: 't1', name: 'CI', ttlMs: 5_000 });
    expect(created.token).toMatch(/^kbl_pat_/);
    expect(created.record).toMatchObject({ userId: 'u1', tenantId: 't1', name: 'CI', issuedAt: 1_000, expiresAt: 6_000 });
    expect(await store.findActive(created.token)).toMatchObject(created.record);
    expect(await store.listByUser('u1')).toMatchObject([created.record]);
    now = 6_000;
    expect(await store.findActive(created.token)).toBeNull();
  });

  it('scopes revocation to the owner and immediately invalidates the token', async () => {
    const created = await store.create({ userId: 'u1', tenantId: 't1', name: 'CI', ttlMs: 5_000 });
    expect(await store.revokeByUser(created.record.tokenId, 'u2')).toBe(false);
    expect(await store.findActive(created.token)).not.toBeNull();
    expect(await store.revokeByUser(created.record.tokenId, 'u1')).toBe(true);
    expect(await store.findActive(created.token)).toBeNull();
  });

  it('keeps a token active without expiry until the owner revokes it', async () => {
    const created = await store.create({ userId: 'u1', tenantId: 't1', name: 'agent' });
    expect(created.record).not.toHaveProperty('expiresAt');
    now = Number.MAX_SAFE_INTEGER;
    expect(await store.findActive(created.token)).toMatchObject(created.record);
    expect(await store.revokeByUser(created.record.tokenId, 'u1')).toBe(true);
    expect(await store.findActive(created.token)).toBeNull();
  });

  it('hides runner-lease records from listByUser by default and restricts revokeRunnerLease strictly to runner leases', async () => {
    const userPat = await store.create({
      userId: 'u1',
      tenantId: 't1',
      realm: 'secured',
      name: 'long-lived-agent-pat',
      purpose: 'agent',
    });
    const lease = await store.create({
      userId: 'u1',
      tenantId: 't1',
      realm: 'secured',
      name: 'ephemeral-runner:agy:run-1',
      ttlMs: 60_000,
      allowedProjectIds: ['prj_1'],
      purpose: 'agent',
      credentialKind: 'runner-lease',
      leaseMeta: { runId: 'run-1', projectId: 'prj_1', backendId: 'agy' },
    });

    const visible = await store.listByUser('u1', { tenantId: 't1', realm: 'secured' });
    expect(visible.map((r) => r.tokenId)).toEqual([userPat.record.tokenId]);

    const all = await store.listByUser('u1', { tenantId: 't1', realm: 'secured', includeRunnerLeases: true });
    expect(all.map((r) => r.tokenId)).toEqual([userPat.record.tokenId, lease.record.tokenId]);

    // Must refuse to revoke ordinary user PAT (even with purpose: 'agent').
    expect(
      await store.revokeRunnerLease(userPat.record.tokenId, { tenantId: 't1', userId: 'u1', projectId: 'prj_1', realm: 'secured' }),
    ).toEqual({ status: 'not_found' });
    expect(await store.findActive(userPat.token, { realm: 'secured' })).not.toBeNull();

    // Ordinary PAT revocation (`revokeByUser`) must refuse to revoke runner leases.
    expect(await store.revokeByUser(lease.record.tokenId, 'u1')).toBe(false);
    expect(await store.revokeByUser(lease.record.tokenId, 'u1', { tenantId: 't1', realm: 'secured' })).toBe(false);
    expect(await store.findActive(lease.token, { realm: 'secured' })).not.toBeNull();

    // Must reject mismatched owner, projectId, or runId.
    expect(
      await store.revokeRunnerLease(lease.record.tokenId, { tenantId: 't1', userId: 'u2', projectId: 'prj_1', realm: 'secured' }),
    ).toEqual({ status: 'not_found' });
    expect(
      await store.revokeRunnerLease(lease.record.tokenId, { tenantId: 't1', userId: 'u1', projectId: 'prj_other', realm: 'secured' }),
    ).toEqual({ status: 'not_found' });
    expect(
      await store.revokeRunnerLease(lease.record.tokenId, { tenantId: 't1', userId: 'u1', projectId: 'prj_1', runId: 'run-other', realm: 'secured' }),
    ).toEqual({ status: 'not_found' });
    expect(await store.findActive(lease.token, { realm: 'secured' })).not.toBeNull();

    // Must revoke genuine runner lease idempotently within exact scope and return leaseMeta.
    expect(
      await store.revokeRunnerLease(lease.record.tokenId, { tenantId: 't1', userId: 'u1', projectId: 'prj_1', runId: 'run-1', realm: 'secured' }),
    ).toEqual({
      status: 'revoked',
      leaseMeta: { runId: 'run-1', projectId: 'prj_1', backendId: 'agy' },
    });
    expect(
      await store.revokeRunnerLease(lease.record.tokenId, { tenantId: 't1', userId: 'u1', projectId: 'prj_1', runId: 'run-1', realm: 'secured' }),
    ).toEqual({
      status: 'already_revoked',
      leaseMeta: { runId: 'run-1', projectId: 'prj_1', backendId: 'agy' },
    });
    expect(await store.findActive(lease.token, { realm: 'secured' })).toBeNull();
  });
});
