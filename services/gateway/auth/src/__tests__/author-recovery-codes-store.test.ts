import { describe, expect, it } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import {
  AUTHOR_RECOVERY_CODE_COUNT,
  AuthorHandlesStore,
  AuthorRecoveryCodesStore,
  DEFAULT_RECOVERY_CODE_TTL_MS,
  RecoveryTokensStore,
  hashAuthorRecoveryCode,
  hashRecoveryCode,
} from '../index.js';

describe('AuthorRecoveryCodesStore', () => {
  it('issues 8 distinct single-use codes with domain-separated SHA-256 digests', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new AuthorRecoveryCodesStore(docs);

    const { codes, records } = await store.issueSetForUser({
      userId: 'author-1',
      tenantId: 'hub',
    });

    expect(codes).toHaveLength(AUTHOR_RECOVERY_CODE_COUNT);
    expect(new Set(codes).size).toBe(AUTHOR_RECOVERY_CODE_COUNT);
    expect(records).toHaveLength(AUTHOR_RECOVERY_CODE_COUNT);
    for (const code of codes) {
      expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    }

    const stored = await store.listByUser('author-1');
    expect(stored).toHaveLength(AUTHOR_RECOVERY_CODE_COUNT);
    expect(JSON.stringify(stored)).not.toContain('codeHash');
    expect(JSON.stringify(stored)).not.toContain(codes[0]!);

    // Domain separation: author code hash must never match owner recovery hash
    expect(hashAuthorRecoveryCode(codes[0]!)).not.toBe(hashRecoveryCode(codes[0]!));
    // Formatting/case normalization: lowercase without dashes matches
    expect(hashAuthorRecoveryCode(codes[0]!.toLowerCase().replaceAll('-', ''))).toBe(
      hashAuthorRecoveryCode(codes[0]!),
    );
  });

  it('allows only one winner under concurrent double-redemption and rejects wrong user/tenant', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new AuthorRecoveryCodesStore(docs);

    const { codes } = await store.issueSetForUser({
      userId: 'author-1',
      tenantId: 'hub',
    });
    const targetCode = codes[0]!;

    // Wrong user / wrong tenant cannot consume
    expect(
      await store.consumeCodeForUser({
        userId: 'author-2',
        tenantId: 'hub',
        rawCode: targetCode,
      }),
    ).toBeNull();
    expect(
      await store.consumeCodeForUser({
        userId: 'author-1',
        tenantId: 'other-tenant',
        rawCode: targetCode,
      }),
    ).toBeNull();

    // Concurrent race for the same code
    const [r1, r2, r3] = await Promise.all([
      store.consumeCodeForUser({ userId: 'author-1', tenantId: 'hub', rawCode: targetCode }),
      store.consumeCodeForUser({ userId: 'author-1', tenantId: 'hub', rawCode: targetCode }),
      store.consumeCodeForUser({
        userId: 'author-1',
        tenantId: 'hub',
        rawCode: targetCode.toLowerCase().replaceAll('-', ''),
      }),
    ]);

    const winners = [r1, r2, r3].filter((r) => r !== null);
    expect(winners).toHaveLength(1);
    expect(winners[0]?.consumedAt).toBeTypeOf('number');
  });

  it('revokes all remaining unconsumed codes for a user without touching other users', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new AuthorRecoveryCodesStore(docs);

    const a = await store.issueSetForUser({ userId: 'author-a', tenantId: 'hub' });
    const b = await store.issueSetForUser({ userId: 'author-b', tenantId: 'hub' });

    const first = await store.consumeCodeForUser({
      userId: 'author-a',
      tenantId: 'hub',
      rawCode: a.codes[0]!,
    });
    expect(first).not.toBeNull();

    const revokedCount = await store.revokeAllForUser('author-a');
    expect(revokedCount).toBe(AUTHOR_RECOVERY_CODE_COUNT - 1);

    // Remaining author-a codes are now invalid
    expect(
      await store.consumeCodeForUser({
        userId: 'author-a',
        tenantId: 'hub',
        rawCode: a.codes[1]!,
      }),
    ).toBeNull();

    // author-b remains unaffected
    expect(
      await store.consumeCodeForUser({
        userId: 'author-b',
        tenantId: 'hub',
        rawCode: b.codes[0]!,
      }),
    ).not.toBeNull();
  });

  it('is strictly isolated from platform Owner RecoveryTokensStore', async () => {
    const docs = createInMemoryDocumentDatabase();
    const ownerStore = new RecoveryTokensStore(docs);
    const authorStore = new AuthorRecoveryCodesStore(docs);

    const ownerCode = 'owner-break-glass-code-xyz-123';
    await ownerStore.insertDigest({
      recoveryId: 'rec-owner-1',
      installationId: 'inst-1',
      tenantId: 'hub',
      ownerUserId: 'owner-1',
      tokenHash: hashRecoveryCode(ownerCode),
      expiresAt: Date.now() + DEFAULT_RECOVERY_CODE_TTL_MS,
    });

    // Owner code cannot be consumed via author store
    expect(
      await authorStore.consumeCodeForUser({
        userId: 'owner-1',
        tenantId: 'hub',
        rawCode: ownerCode,
      }),
    ).toBeNull();

    // Author code cannot be consumed via owner store
    const { codes } = await authorStore.issueSetForUser({
      userId: 'owner-1',
      tenantId: 'hub',
    });
    expect(await ownerStore.consumeByCode(codes[0]!, { tenantId: 'hub' })).toBeNull();
  });
});

describe('AuthorHandlesStore (global uniqueness across tenants)', () => {
  it('enforces case-insensitive global handle uniqueness across distinct tenants', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new AuthorHandlesStore(docs);

    const reserved = await store.reserve({
      handle: 'AliceDev',
      userId: 'user-a',
      tenantId: 'tenant-a',
    });
    expect(reserved.handle).toBe('alicedev');
    expect(reserved.tenantId).toBe('tenant-a');

    await expect(
      store.reserve({
        handle: 'alicedev',
        userId: 'user-b',
        tenantId: 'tenant-b',
      }),
    ).rejects.toThrow();

    const found = await store.findByHandle('ALICEDEV');
    expect(found).toMatchObject({ handle: 'alicedev', userId: 'user-a', tenantId: 'tenant-a' });
  });
});
