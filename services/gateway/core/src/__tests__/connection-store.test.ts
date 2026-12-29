/**
 * Unit tests for ConnectionStore soft-delete & recreate lifecycle (`S-446.5`).
 * Uses real `createInMemoryDocumentDatabase` (no mocks, no hand-rolled doubles).
 */

import { describe, expect, it, vi } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import {
  ConnectionConflictError,
  ConnectionStore,
} from '../connection-store.js';

describe('ConnectionStore soft-delete & recreate (S-446.5)', () => {
  const hmacAuth = {
    type: 'hmac' as const,
    header: 'x-hub-signature-256',
    prefix: 'sha256=',
  };

  // case: S-446.5
  it('revives a soft-deleted connection in the same tenant without leaking old secrets or omitted optional fields', async () => {
    let nowMs = 1_700_000_000_000;
    const docs = createInMemoryDocumentDatabase();
    const store = new ConnectionStore({ docs, now: () => nowMs });

    const original = await store.create({
      connectionId: 'github',
      tenantId: 'tenant-a',
      provider: 'github',
      auth: hmacAuth,
      currentSecret: 'whsec_old_1',
      idempotencySource: { kind: 'header', path: 'x-github-delivery' },
      replayWindowSec: 300,
      requireBodyHashCheck: true,
      sourceBindings: { installationId: '111', repositoryIds: ['999'] },
      maxBodyBytes: 65_536,
      rateLimit: { maxRequests: 10, windowMs: 60_000 },
    });

    nowMs += 1_000;
    await store.rotateSecret('github', 'whsec_old_2', 60_000);
    nowMs += 1_000;
    expect(await store.delete('github')).toBe(true);
    expect(await store.getById('github')).toBeNull();

    nowMs += 1_000;
    const recreated = await store.create({
      connectionId: 'github',
      tenantId: 'tenant-a',
      provider: 'github',
      auth: hmacAuth,
      currentSecret: 'whsec_new_1',
    });

    expect(recreated.connectionId).toBe(original.connectionId);
    expect(recreated.tenantId).toBe('tenant-a');
    expect(recreated.enabled).toBe(true);
    expect(recreated.deletedAt).toBeUndefined();
    expect(recreated.previousSecret).toBeUndefined();
    expect(recreated.previousExpiresAt).toBeUndefined();
    expect(recreated.idempotencySource).toBeUndefined();
    expect(recreated.replayWindowSec).toBeUndefined();
    expect(recreated.requireBodyHashCheck).toBeUndefined();
    expect(recreated.sourceBindings).toBeUndefined();
    expect(recreated.maxBodyBytes).toBeUndefined();
    expect(recreated.rateLimit).toBeUndefined();
    expect(recreated.createdAt).toBe(nowMs);
    expect(recreated.updatedAt).toBe(nowMs);

    expect((await store.verifySecret('github', 'whsec_old_1', nowMs)).valid).toBe(false);
    expect((await store.verifySecret('github', 'whsec_old_2', nowMs)).valid).toBe(false);
    expect((await store.verifySecret('github', 'whsec_new_1', nowMs)).valid).toBe(true);
  });

  // case: S-446.5
  it('throws ConnectionConflictError when creating a duplicate active connectionId or reusing across tenants', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new ConnectionStore({ docs });

    await store.create({
      connectionId: 'shared-id',
      tenantId: 'tenant-a',
      provider: 'github',
      auth: hmacAuth,
      currentSecret: 'whsec_a1',
    });

    await expect(
      store.create({
        connectionId: 'shared-id',
        tenantId: 'tenant-a',
        provider: 'github',
        auth: hmacAuth,
        currentSecret: 'whsec_a2',
      }),
    ).rejects.toMatchObject({
      name: 'ConnectionConflictError',
      code: 'KB_RUNTIME_WORKFLOW_CONFLICT',
    });

    expect(await store.delete('shared-id')).toBe(true);

    await expect(
      store.create({
        connectionId: 'shared-id',
        tenantId: 'tenant-b',
        provider: 'github',
        auth: hmacAuth,
        currentSecret: 'whsec_b1',
      }),
    ).rejects.toBeInstanceOf(ConnectionConflictError);

    const stored = await store.getById('shared-id', { includeDeleted: true });
    expect(stored?.tenantId).toBe('tenant-a');
    expect(stored?.deletedAt).toBeDefined();
  });

  // case: S-446.5
  it('normalizes concurrent SQLITE_CONSTRAINT_UNIQUE errors on insertOne into ConnectionConflictError', async () => {
    const baseDocs = createInMemoryDocumentDatabase();
    vi.spyOn(baseDocs, 'insertOne').mockImplementationOnce(async () => {
      throw Object.assign(new Error('UNIQUE constraint failed: webhook_connections.connectionId'), {
        code: 'SQLITE_CONSTRAINT_UNIQUE',
      });
    });
    const store = new ConnectionStore({ docs: baseDocs });

    await expect(
      store.create({
        connectionId: 'race-id',
        tenantId: 'tenant-a',
        provider: 'github',
        auth: hmacAuth,
        currentSecret: 'whsec_race',
      }),
    ).rejects.toMatchObject({
      name: 'ConnectionConflictError',
      code: 'KB_RUNTIME_WORKFLOW_CONFLICT',
    });
  });
});
