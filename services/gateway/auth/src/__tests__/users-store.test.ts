/**
 * Tests for the document-backed users store (ADR-0020, Phase 1.1).
 *
 * Critical behaviours covered:
 * - Email canonicalisation on every write/read path (CD-4) — lowercase +
 *   trim on the way in, stored as lowercase, lookups normalise too.
 * - Unique compound `(tenantId, email)` — duplicates within one tenant
 *   throw; the same email in different tenants is allowed.
 * - No `setPasswordHash` method exists; credentials live in their own
 *   collection (CD-6).
 */

import { describe, expect, it, beforeEach } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import type { IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import { UsersStore, disableUserAtomically, deleteUserAtomically } from '../users-store.js';
import { ApiTokensStore } from '../api-tokens-store.js';
import { PolicyRevisionsStore } from '../policy-revisions-store.js';
import { SessionsStore } from '../sessions-store.js';

const t1 = 'tenant-a';
const t2 = 'tenant-b';

let docs: IDocumentDatabase;
let users: UsersStore;

beforeEach(() => {
  docs = createInMemoryDocumentDatabase();
  users = new UsersStore(docs);
});

describe('UsersStore.create + getById', () => {
  it('round-trips a user', async () => {
    await users.create({
      userId: 'u1',
      tenantId: t1,
      email: 'alice@example.com',
      status: 'pending',
    });
    const got = await users.getById('u1');
    expect(got).toMatchObject({
      userId: 'u1',
      tenantId: t1,
      email: 'alice@example.com',
      status: 'pending',
    });
  });

  it('returns null for unknown userId', async () => {
    expect(await users.getById('nope')).toBeNull();
  });

  // case: S-399.6
  it('rejects empty or whitespace userId with KB_RUNTIME_INPUT_INVALID (H4)', async () => {
    await expect(
      users.create({ userId: '', tenantId: t1, email: 'empty@example.com', status: 'active' }),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID' });
    await expect(
      users.create({ userId: '   ', tenantId: t1, email: 'space@example.com', status: 'active' }),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID' });
  });
});

describe('atomic user disable / delete with sessions, PATs, and policyRevision (H4)', () => {
  // case: S-399.6
  // case: S-399.15
  it('rolls back status/deletion, sessions, PATs, and policyRevision when a mid-transaction failure occurs', async () => {
    const sessions = new SessionsStore(docs, { refreshTtlMs: 60_000, graceWindowMs: 5_000 });
    const apiTokens = new ApiTokensStore(docs);
    const policyRevisions = new PolicyRevisionsStore(docs);

    await users.create({ userId: 'u-atom', tenantId: t1, email: 'atom@example.com', status: 'active' });
    const sess = await sessions.createSession({ userId: 'u-atom', tenantId: t1, deviceCtx: {} });
    const pat = await apiTokens.create({ userId: 'u-atom', tenantId: t1, name: 'ci' });
    const initialRev = await policyRevisions.ensureRevision(t1);

    // Mid-tx failure during disableUserAtomically -> ZERO partial commits
    await expect(
      disableUserAtomically({
        docs,
        users,
        sessions,
        apiTokens,
        policyRevisions,
        tenantId: t1,
        userId: 'u-atom',
        onBeforeCommitTx: async () => {
          throw new Error('simulated mid-transaction failure');
        },
      }),
    ).rejects.toThrow('simulated mid-transaction failure');

    expect((await users.getById('u-atom'))?.status).toBe('active');
    expect(await sessions.hasActiveFamily(sess.familyId, 'u-atom')).toBe(true);
    expect(await apiTokens.findActive(pat.token)).not.toBeNull();
    expect(await policyRevisions.getRevision(t1)).toBe(initialRev);

    // Mid-tx failure during deleteUserAtomically -> ZERO partial commits
    await expect(
      deleteUserAtomically({
        docs,
        users,
        sessions,
        apiTokens,
        policyRevisions,
        tenantId: t1,
        userId: 'u-atom',
        onBeforeCommitTx: async () => {
          throw new Error('simulated delete failure');
        },
      }),
    ).rejects.toThrow('simulated delete failure');

    expect((await users.getById('u-atom'))?.status).toBe('active');
    expect(await sessions.hasActiveFamily(sess.familyId, 'u-atom')).toBe(true);
    expect(await apiTokens.findActive(pat.token)).not.toBeNull();
    expect(await policyRevisions.getRevision(t1)).toBe(initialRev);

    // Happy path disableUserAtomically commits everything together
    const disabled = await disableUserAtomically({
      docs,
      users,
      sessions,
      apiTokens,
      policyRevisions,
      tenantId: t1,
      userId: 'u-atom',
    });
    expect(disabled.revokedPatCount).toBe(1);
    expect(disabled.policyRevision).toBe(initialRev + 1);
    expect((await users.getById('u-atom'))?.status).toBe('disabled');
    expect(await sessions.hasActiveFamily(sess.familyId, 'u-atom')).toBe(false);
    expect(await apiTokens.findActive(pat.token)).toBeNull();
    expect(await policyRevisions.getRevision(t1)).toBe(initialRev + 1);

    // Happy path deleteUserAtomically removes user and bumps revision
    const deleted = await deleteUserAtomically({
      docs,
      users,
      sessions,
      apiTokens,
      policyRevisions,
      tenantId: t1,
      userId: 'u-atom',
    });
    expect(deleted.policyRevision).toBe(initialRev + 2);
    expect(await users.getById('u-atom')).toBeNull();
    expect(await policyRevisions.getRevision(t1)).toBe(initialRev + 2);
  });
});

describe('Email canonicalisation (CD-4)', () => {
  it('stores email lowercased and trimmed on create', async () => {
    await users.create({
      userId: 'u1',
      tenantId: t1,
      email: '  ALICE@EXAMPLE.COM  ',
      status: 'pending',
    });
    const got = await users.getById('u1');
    expect(got?.email).toBe('alice@example.com');
  });

  it('finds users by email regardless of case or surrounding whitespace', async () => {
    await users.create({
      userId: 'u1',
      tenantId: t1,
      email: 'alice@example.com',
      status: 'active',
    });
    expect(await users.findByEmailTenant('Alice@Example.COM', t1)).toMatchObject({ userId: 'u1' });
    expect(await users.findByEmailTenant('  alice@example.com  ', t1)).toMatchObject({ userId: 'u1' });
    expect(await users.findByEmailTenant('bob@example.com', t1)).toBeNull();
  });
});

describe('Uniqueness within a tenant', () => {
  it('rejects a duplicate email in the same tenant', async () => {
    await users.create({ userId: 'u1', tenantId: t1, email: 'alice@example.com', status: 'pending' });
    await expect(
      users.create({ userId: 'u2', tenantId: t1, email: 'ALICE@example.com', status: 'pending' }),
    ).rejects.toThrow();
  });

  it('allows the same email in different tenants', async () => {
    await users.create({ userId: 'u1', tenantId: t1, email: 'alice@example.com', status: 'pending' });
    await expect(
      users.create({ userId: 'u2', tenantId: t2, email: 'alice@example.com', status: 'pending' }),
    ).resolves.not.toThrow();
    expect(await users.findByEmailTenant('alice@example.com', t1)).toMatchObject({ userId: 'u1' });
    expect(await users.findByEmailTenant('alice@example.com', t2)).toMatchObject({ userId: 'u2' });
  });
});

describe('setStatus', () => {
  it('updates status', async () => {
    await users.create({ userId: 'u1', tenantId: t1, email: 'a@b.c', status: 'pending' });
    await users.setStatus('u1', 'active');
    expect((await users.getById('u1'))?.status).toBe('active');
    await users.setStatus('u1', 'disabled');
    expect((await users.getById('u1'))?.status).toBe('disabled');
  });

  it('throws or is a no-op for unknown user (we choose throw for safety)', async () => {
    await expect(users.setStatus('nope', 'active')).rejects.toThrow();
  });
});

describe('bootstrap credential claim ownership', () => {
  // case: S-222.8
  it('does not claim or revise a pending user that bootstrap does not own', async () => {
    await users.create({ userId: 'unowned', tenantId: t1, email: 'unowned@example.com', status: 'pending' });

    expect(await users.beginBootstrapCredentialWrite('unowned')).toBeNull();
    expect(await users.getById('unowned')).toMatchObject({ status: 'pending', bootstrapRevision: undefined });
  });
});

describe('delete', () => {
  it('removes the user', async () => {
    await users.create({ userId: 'u1', tenantId: t1, email: 'a@b.c', status: 'active' });
    await users.delete('u1');
    expect(await users.getById('u1')).toBeNull();
  });

  it('is idempotent', async () => {
    await expect(users.delete('nope')).resolves.not.toThrow();
  });
});

describe('CD-6 — no password hash on User', () => {
  it('UsersStore does not expose setPasswordHash', () => {
    // Compile-time + runtime check — credentials live in CredentialsStore.
    // @ts-expect-error — method must not exist.
    const fn = users.setPasswordHash;
    expect(fn).toBeUndefined();
  });
});
