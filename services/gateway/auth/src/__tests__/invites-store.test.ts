/**
 * Tests for the invites store (ADR-0020, Phase 1.4).
 *
 * Invites are admin-issued, one-shot, time-bounded credentials that let
 * a fresh user prove "yes, I'm the email the admin sent the link to" by
 * possessing the activation token.
 *
 * Invariants:
 * - Token is opaque, ≥32 bytes, base64url. Generated server-side.
 * - **Only the SHA-256 hash of the token is stored** — leaking the
 *   database does not leak working invite links.
 * - `findByToken(plain)` hashes input and looks up by hash.
 * - **Explicit `expiresAt > now` check (CD-9)** — TTL sweep is
 *   best-effort, the read path must not return expired rows.
 * - One *active* invite per `(email, tenantId)`. Used/revoked/expired
 *   invites don't block a fresh one. Email canonicalised (CD-4).
 * - `consume` marks status `used`; subsequent `findByToken` → null.
 * - `revoke` marks status `revoked`; subsequent `findByToken` → null.
 */

import { describe, expect, it, beforeEach } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import type { BaseDocument, IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import { InvitesStore } from '../invites-store.js';

const t1 = 'tenant-a';
const t2 = 'tenant-b';
const HOUR = 60 * 60 * 1000;

let docs: IDocumentDatabase;
let invites: InvitesStore;

beforeEach(() => {
  docs = createInMemoryDocumentDatabase();
  invites = new InvitesStore(docs);
});

describe('createInvite', () => {
  it('returns an opaque base64url token of at least 32 bytes', async () => {
    const { activationToken } = await invites.createInvite({
      email: 'alice@example.com',
      tenantId: t1,
      groupId: 'tenant-member',
      authMode: 'password',
      createdBy: 'admin-1',
      ttlMs: HOUR,
    });
    // base64url alphabet only.
    expect(activationToken).toMatch(/^[A-Za-z0-9_-]+$/);
    // 32 bytes → at least 43 chars base64url-encoded.
    expect(activationToken.length).toBeGreaterThanOrEqual(43);
  });

  it('canonicalises email on input (CD-4)', async () => {
    const { inviteId } = await invites.createInvite({
      email: '  ALICE@EXAMPLE.COM  ',
      tenantId: t1,
      groupId: 'tenant-member',
      authMode: 'password',
      createdBy: 'admin-1',
      ttlMs: HOUR,
    });
    // The store should expose enough to verify normalisation on read.
    const found = await invites.findById(inviteId);
    expect(found?.email).toBe('alice@example.com');
  });

  it('does NOT store the plaintext token (only SHA-256 hash)', async () => {
    const { activationToken, inviteId } = await invites.createInvite({
      email: 'alice@example.com',
      tenantId: t1,
      groupId: 'tenant-member',
      authMode: 'password',
      createdBy: 'admin-1',
      ttlMs: HOUR,
    });
    // Direct collection peek — token plaintext must not appear anywhere.
    interface RawInviteRow extends BaseDocument {
      inviteId: string;
      tokenHash: string;
    }
    const rows = await docs.find<RawInviteRow>(
      'invites',
      { inviteId: { $eq: inviteId } },
    );
    expect(rows).toHaveLength(1);
    const raw = JSON.stringify(rows[0]);
    expect(raw).not.toContain(activationToken);
    // tokenHash is present and is 64 hex chars (SHA-256).
    expect(rows[0]?.tokenHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('rejects a second active invite for the same (email, tenantId)', async () => {
    await invites.createInvite({
      email: 'alice@example.com',
      tenantId: t1,
      groupId: 'tenant-member',
      authMode: 'password',
      createdBy: 'admin-1',
      ttlMs: HOUR,
    });
    await expect(
      invites.createInvite({
        email: 'ALICE@example.com',
        tenantId: t1,
        groupId: 'tenant-member',
        authMode: 'password',
        createdBy: 'admin-1',
        ttlMs: HOUR,
      }),
    ).rejects.toMatchObject({
      code: 'KB_UPDATE_CONFLICT',
      httpStatus: 409,
    });
  });

  it('allows a new invite for the same email in a different tenant', async () => {
    await invites.createInvite({
      email: 'alice@example.com', tenantId: t1, groupId: 'tenant-member', authMode: 'password', createdBy: 'a', ttlMs: HOUR,
    });
    await expect(
      invites.createInvite({
        email: 'alice@example.com', tenantId: t2, groupId: 'tenant-member', authMode: 'password', createdBy: 'a', ttlMs: HOUR,
      }),
    ).resolves.not.toThrow();
  });

  it('allows a new invite after the previous one was consumed', async () => {
    const first = await invites.createInvite({
      email: 'alice@example.com', tenantId: t1, groupId: 'tenant-member', authMode: 'password', createdBy: 'a', ttlMs: HOUR,
    });
    await invites.consume(first.inviteId);
    await expect(
      invites.createInvite({
        email: 'alice@example.com', tenantId: t1, groupId: 'tenant-member', authMode: 'password', createdBy: 'a', ttlMs: HOUR,
      }),
    ).resolves.not.toThrow();
  });

  it('allows a new invite after the previous one was revoked', async () => {
    const first = await invites.createInvite({
      email: 'alice@example.com', tenantId: t1, groupId: 'tenant-member', authMode: 'password', createdBy: 'a', ttlMs: HOUR,
    });
    await invites.revoke(first.inviteId);
    await expect(
      invites.createInvite({
        email: 'alice@example.com', tenantId: t1, groupId: 'tenant-member', authMode: 'password', createdBy: 'a', ttlMs: HOUR,
      }),
    ).resolves.not.toThrow();
  });
});

describe('findByToken', () => {
  it('hashes input and finds the invite', async () => {
    const { activationToken, inviteId } = await invites.createInvite({
      email: 'alice@example.com', tenantId: t1, groupId: 'tenant-member', authMode: 'password', createdBy: 'a', ttlMs: HOUR,
    });
    const found = await invites.findByToken(activationToken);
    expect(found.kind).toBe('ok');
    if (found.kind !== 'ok') { return; }
    expect(found.invite.inviteId).toBe(inviteId);
    expect(found.invite.email).toBe('alice@example.com');
    expect(found.invite.tenantId).toBe(t1);
    expect(found.invite.groupId).toBe('tenant-member');
    expect(found.invite.status).toBe('active');
  });

  it('returns not_found for an unknown token', async () => {
    const fake = 'A'.repeat(43);
    expect((await invites.findByToken(fake)).kind).toBe('not_found');
  });

  it('returns invalid after consume (one-shot)', async () => {
    const { activationToken, inviteId } = await invites.createInvite({
      email: 'a@b.c', tenantId: t1, groupId: 'tenant-member', authMode: 'password', createdBy: 'a', ttlMs: HOUR,
    });
    await invites.consume(inviteId);
    expect((await invites.findByToken(activationToken)).kind).toBe('invalid');
  });

  it('returns invalid after revoke', async () => {
    const { activationToken, inviteId } = await invites.createInvite({
      email: 'a@b.c', tenantId: t1, groupId: 'tenant-member', authMode: 'password', createdBy: 'a', ttlMs: HOUR,
    });
    await invites.revoke(inviteId);
    expect((await invites.findByToken(activationToken)).kind).toBe('invalid');
  });

  it('returns invalid for an expired invite even if TTL sweep has not run (CD-9)', async () => {
    const { activationToken } = await invites.createInvite({
      email: 'a@b.c', tenantId: t1, groupId: 'tenant-member', authMode: 'password', createdBy: 'a', ttlMs: 1,
    });
    await new Promise<void>(r => { setTimeout(r, 10); });
    expect((await invites.findByToken(activationToken)).kind).toBe('invalid');
  });
});

describe('consume / revoke idempotency', () => {
  it('consume on unknown id is a no-op', async () => {
    await expect(invites.consume('nope')).resolves.not.toThrow();
  });

  it('revoke on unknown id is a no-op', async () => {
    await expect(invites.revoke('nope')).resolves.not.toThrow();
  });

  it('consuming an already-used invite is a no-op', async () => {
    const { inviteId } = await invites.createInvite({
      email: 'a@b.c', tenantId: t1, groupId: 'tenant-member', authMode: 'password', createdBy: 'a', ttlMs: HOUR,
    });
    await invites.consume(inviteId);
    await expect(invites.consume(inviteId)).resolves.not.toThrow();
  });
});

describe('consume atomicity (TOCTOU guard)', () => {
  it('returns true for the first consume, false for a repeat', async () => {
    const { inviteId } = await invites.createInvite({
      email: 'a@b.c', tenantId: t1, groupId: 'tenant-member', authMode: 'password', createdBy: 'a', ttlMs: HOUR,
    });
    expect(await invites.consume(inviteId)).toBe(true);
    expect(await invites.consume(inviteId)).toBe(false);
  });

  it('returns false for an unknown id', async () => {
    expect(await invites.consume('does-not-exist')).toBe(false);
  });

  it('returns false for an already-revoked invite', async () => {
    const { inviteId } = await invites.createInvite({
      email: 'a@b.c', tenantId: t1, groupId: 'tenant-member', authMode: 'password', createdBy: 'a', ttlMs: HOUR,
    });
    await invites.revoke(inviteId);
    expect(await invites.consume(inviteId)).toBe(false);
  });

  it('exactly one of N parallel consumes wins (compare-and-set)', async () => {
    const { inviteId } = await invites.createInvite({
      email: 'a@b.c', tenantId: t1, groupId: 'tenant-member', authMode: 'password', createdBy: 'a', ttlMs: HOUR,
    });
    const results = await Promise.all(
      Array.from({ length: 8 }, () => invites.consume(inviteId)),
    );
    expect(results.filter(Boolean)).toHaveLength(1);
  });
});

describe('R2-C2 / R2-M1: authMode validation, normalizeInviteRoles, and snapshot completeness', () => {
  it('exports INVITE_AUTH_MODES, validates authMode at runtime, and rejects unknown authMode in createInvite', async () => {
    const mod = await import('../invites-store.js');
    expect(mod.INVITE_AUTH_MODES).toEqual(['any', 'sso-only', 'password']);
    expect(mod.isValidInviteAuthMode('any')).toBe(true);
    expect(mod.isValidInviteAuthMode('sso-only')).toBe(true);
    expect(mod.isValidInviteAuthMode('password')).toBe(true);
    expect(mod.isValidInviteAuthMode('magic-link')).toBe(false);
    expect(mod.isValidInviteAuthMode('')).toBe(false);
    expect(mod.isValidInviteAuthMode(123)).toBe(false);

    await expect(
      invites.createInvite({
        email: 'badmode@example.com',
        tenantId: t1,
        authMode: 'magic-link' as unknown as 'any',
        createdBy: 'admin-1',
        ttlMs: HOUR,
      }),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID', httpStatus: 400 });

    await expect(
      invites.createInvite({
        email: 'missingmode@example.com',
        tenantId: t1,
        createdBy: 'admin-1',
        ttlMs: HOUR,
      } as Parameters<InvitesStore['createInvite']>[0]),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID', httpStatus: 400 });
  });

  it('normalizes implicit org roles, deduplicates roleIds, merges duplicate projectIds, and preserves empty exclusions', async () => {
    const { normalizeInviteRoles, assertInviteSnapshotValid } = await import('../invites-store.js');

    expect(
      normalizeInviteRoles({
        projectPolicies: [
          { projectId: ' p1 ', roleIds: ['developer', ' developer ', 'viewer'] },
          { projectId: 'p1', roleIds: ['viewer', 'project-admin'] },
          { projectId: 'p2', roleIds: [] },
        ],
      }),
    ).toEqual({
      orgRoleIds: ['org-member'],
      projectPolicies: [
        { projectId: 'p1', roleIds: ['developer', 'viewer', 'project-admin'] },
        { projectId: 'p2', roleIds: [] },
      ],
    });

    expect(
      normalizeInviteRoles({
        groupId: 'tenant-admin',
        orgRoleIds: [],
        projectPolicies: [{ projectId: 'p1', roleIds: ['viewer'] }],
      }),
    ).toEqual({
      orgRoleIds: ['org-admin'],
      projectPolicies: [{ projectId: 'p1', roleIds: ['viewer'] }],
    });

    // Project-only invite missing implicit `org:org-member` snapshot fails closed
    expect(() =>
      assertInviteSnapshotValid({
        groupId: 'tenant-member',
        projectPolicies: [{ projectId: 'p1', roleIds: ['developer'] }],
        approvedPermissionsSnapshot: {
          'project:p1:developer': ['projects:read'],
        },
      }),
    ).toThrow(/org:org-member/);

    // Complete snapshot including implicit `org:org-member` passes
    expect(() =>
      assertInviteSnapshotValid({
        groupId: 'tenant-member',
        projectPolicies: [{ projectId: 'p1', roleIds: ['developer'] }],
        approvedPermissionsSnapshot: {
          'org:org-member': ['projects:read'],
          'project:p1:developer': ['projects:read'],
        },
      }),
    ).not.toThrow();
  });
});
