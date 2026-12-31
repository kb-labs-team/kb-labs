import { describe, expect, it } from 'vitest';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { AuthorHandlesStore } from '../author-handles-store.js';

describe('AuthorHandlesStore', () => {
  it('reserves a canonicalized handle with deterministic timestamp', async () => {
    const docs = createInMemoryDocumentDatabase();
    const fixedNow = 1_750_000_000_000;
    const store = new AuthorHandlesStore(docs, () => fixedNow);

    const record = await store.reserve({
      handle: '  Alice-Dev  ',
      userId: 'user-1',
      tenantId: 'tenant-a',
    });

    expect(record).toEqual({
      handle: 'alice-dev',
      userId: 'user-1',
      tenantId: 'tenant-a',
      reservedAt: fixedNow,
    });
  });

  it('finds reserved handles case-insensitively and returns null for blank or unknown handles', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new AuthorHandlesStore(docs);

    await store.reserve({
      handle: 'builder-1',
      userId: 'user-42',
      tenantId: 'hub',
    });

    expect(await store.findByHandle('BUILDER-1')).toMatchObject({
      handle: 'builder-1',
      userId: 'user-42',
      tenantId: 'hub',
    });
    expect(await store.findByHandle('   ')).toBeNull();
    expect(await store.findByHandle('missing-handle')).toBeNull();
  });

  it('rejects duplicate handle reservations globally across distinct tenants', async () => {
    const docs = createInMemoryDocumentDatabase();
    const store = new AuthorHandlesStore(docs);

    await store.reserve({
      handle: 'Shared-Name',
      userId: 'user-a',
      tenantId: 'tenant-alpha',
    });

    await expect(
      store.reserve({
        handle: 'shared-name',
        userId: 'user-b',
        tenantId: 'tenant-beta',
      }),
    ).rejects.toThrow();
  });
});
