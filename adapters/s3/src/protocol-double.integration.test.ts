import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  resolveLiveContractTarget,
  startTestServicesPool,
  type InstanceInfo,
  type TestServicesPool,
} from '@kb-labs/sdk/testing';
import { createAdapter, type S3StorageAdapter } from './index.js';

const liveTarget = resolveLiveContractTarget('s3', [
  'KB_LIVE_S3_BUCKET',
  'KB_LIVE_S3_ACCESS_KEY_ID',
  'KB_LIVE_S3_SECRET_ACCESS_KEY',
] as const);
const isLive = liveTarget.mode === 'live';

describe.skipIf(liveTarget.mode === 'skip')('S3StorageAdapter protocol-double integration', () => {
  let pool: TestServicesPool | undefined;
  let instance: InstanceInfo | undefined;
  let bucket: string;
  let prefix: string;
  let storage: S3StorageAdapter;
  let badStorage: S3StorageAdapter;
  let badSecretClient: S3Client;
  const writtenKeys = new Set<string>();

  const trackKey = (rel: string): string => {
    const full = `${prefix}${rel}`;
    writtenKeys.add(full);
    return full;
  };

  beforeAll(async () => {
    if (liveTarget.mode === 'live') {
      const endpoint = process.env.KB_LIVE_S3_ENDPOINT?.trim() || undefined;
      const region = process.env.KB_LIVE_S3_REGION?.trim() || 'us-east-1';
      const forcePathStyleRaw = process.env.KB_LIVE_S3_FORCE_PATH_STYLE?.trim().toLowerCase();
      const forcePathStyle = forcePathStyleRaw
        ? forcePathStyleRaw === '1' || forcePathStyleRaw === 'true'
        : Boolean(endpoint);

      bucket = liveTarget.env.KB_LIVE_S3_BUCKET;
      prefix = `kb-live-contract/${Date.now()}-${Math.random().toString(36).slice(2, 8)}/`;

      storage = createAdapter({
        endpoint,
        bucket,
        region,
        accessKeyId: liveTarget.env.KB_LIVE_S3_ACCESS_KEY_ID,
        secretAccessKey: liveTarget.env.KB_LIVE_S3_SECRET_ACCESS_KEY,
        forcePathStyle,
      });

      badStorage = createAdapter({
        endpoint,
        bucket,
        region,
        accessKeyId: 'wrong-access-key-id',
        secretAccessKey: liveTarget.env.KB_LIVE_S3_SECRET_ACCESS_KEY,
        forcePathStyle,
      });

      badSecretClient = new S3Client({
        endpoint,
        region,
        credentials: {
          accessKeyId: liveTarget.env.KB_LIVE_S3_ACCESS_KEY_ID,
          secretAccessKey: 'wrong-secret-access-key',
        },
        forcePathStyle,
      });
      return;
    }

    pool = await startTestServicesPool();
    instance = await pool.client.acquire({ kind: 's3', name: 's3-adapter-test' });
    bucket = instance.env.S3_BUCKET!;
    prefix = '';

    storage = createAdapter({
      endpoint: instance.env.S3_ENDPOINT,
      bucket,
      region: instance.env.AWS_REGION,
      accessKeyId: instance.env.AWS_ACCESS_KEY_ID!,
      secretAccessKey: instance.env.AWS_SECRET_ACCESS_KEY!,
      forcePathStyle: true,
    });

    badStorage = createAdapter({
      endpoint: instance.env.S3_ENDPOINT,
      bucket,
      region: instance.env.AWS_REGION,
      accessKeyId: 'wrong-access-key-id',
      secretAccessKey: instance.env.AWS_SECRET_ACCESS_KEY!,
      forcePathStyle: true,
    });

    badSecretClient = new S3Client({
      endpoint: instance.env.S3_ENDPOINT,
      region: instance.env.AWS_REGION,
      credentials: {
        accessKeyId: instance.env.AWS_ACCESS_KEY_ID!,
        secretAccessKey: 'wrong-secret-access-key',
      },
      forcePathStyle: true,
    });
  }, 60_000);

  afterAll(async () => {
    let cleanupErr: Error | undefined;
    try {
      if (isLive && storage && writtenKeys.size > 0) {
        const results = await Promise.allSettled([...writtenKeys].map((key) => storage.delete(key)));
        const failedCount = results.filter((r) => r.status === 'rejected').length;
        if (failedCount > 0) {
          cleanupErr = new Error(
            `Failed to delete ${failedCount} live contract S3 object(s) under prefix "${prefix}"`,
          );
        }
      }
    } finally {
      storage?.close();
      badStorage?.close();
      badSecretClient?.destroy();
      if (pool && instance) {
        await pool.client.release(instance.id).catch(() => undefined);
        await pool.stop();
      }
    }
    if (cleanupErr) {
      throw cleanupErr;
    }
  });

  it('auto-creates bucket and supports write, read, exists, and stat with etag', async () => {
    const key = trackKey('docs/hello.txt');
    const missingKey = `${prefix}docs/missing.txt`;
    const content = Buffer.from('hello from kb-testservices s3', 'utf8');

    await storage.write(key, content);

    await expect(storage.exists(key)).resolves.toBe(true);
    await expect(storage.exists(missingKey)).resolves.toBe(false);

    const readBack = await storage.read(key);
    expect(readBack?.toString('utf8')).toBe('hello from kb-testservices s3');

    const meta = await storage.stat(key);
    expect(meta).not.toBeNull();
    expect(meta?.path).toBe(key);
    expect(meta?.size).toBe(content.byteLength);
    expect(meta?.etag).toBeTruthy();

    if (!isLive) {
      const events = await pool!.client.events(instance!.id);
      const hasHeadBucket = events.some(
        (ev) => ev.method === 'HEAD' && ev.path.replace(/\/+$/, '') === `/${bucket}` && ev.status === 404,
      );
      const hasCreateBucket = events.some(
        (ev) => ev.method === 'PUT' && ev.path.replace(/\/+$/, '') === `/${bucket}` && ev.status === 200,
      );
      expect(hasHeadBucket).toBe(true);
      expect(hasCreateBucket).toBe(true);
    }
  });

  it('enforces writeIfNotExists via real 412 PreconditionFailed without overwriting', async () => {
    const key = trackKey('promotions/stable/rev-1.json');
    const original = JSON.stringify({ revision: 1 });
    const overwrite = JSON.stringify({ revision: 2 });

    await expect(storage.writeIfNotExists(key, original)).resolves.toBe(true);
    await expect(storage.writeIfNotExists(key, overwrite)).resolves.toBe(false);

    const persisted = await storage.read(key);
    expect(persisted?.toString('utf8')).toBe(original);
  });

  it('lists objects and metadata by prefix and deletes objects', async () => {
    const keyA = trackKey('items/a.txt');
    const keyB = trackKey('items/b.txt');
    const keyC = trackKey('other/c.txt');

    await storage.write(keyA, Buffer.from('alpha'));
    await storage.write(keyB, Buffer.from('bravo'));
    await storage.write(keyC, Buffer.from('charlie'));

    const keys = await storage.list(`${prefix}items/`);
    expect(keys.sort()).toEqual([keyA, keyB]);

    const entries = await storage.listWithMetadata(`${prefix}items/`);
    expect(entries.map((e) => e.path).sort()).toEqual([keyA, keyB]);
    for (const entry of entries) {
      expect(entry.size).toBe(5);
      expect(entry.etag).toBeTruthy();
    }

    await storage.delete(keyA);
    await expect(storage.exists(keyA)).resolves.toBe(false);
    await expect(storage.list(`${prefix}items/`)).resolves.toEqual([keyB]);
  });

  it('rejects requests with wrong accessKeyId as AccessDenied / 403', async () => {
    const err = (await badStorage.exists(`${prefix}docs/hello.txt`).catch((e: unknown) => e)) as Error & {
      name?: string;
      Code?: string;
      $metadata?: { httpStatusCode?: number };
    };
    expect(err).toBeInstanceOf(Error);
    expect(
      err.$metadata?.httpStatusCode === 403
      || err.name === 'AccessDenied'
      || err.Code === 'AccessDenied'
      || /403|AccessDenied/i.test(err.message),
    ).toBe(true);
  });

  it('rejects requests with valid accessKeyId and wrong secretAccessKey as 403 SignatureDoesNotMatch', async () => {
    const err = (await badSecretClient
      .send(new GetObjectCommand({ Bucket: bucket, Key: `${prefix}docs/hello.txt` }))
      .catch((e: unknown) => e)) as Error & {
      name?: string;
      Code?: string;
      $metadata?: { httpStatusCode?: number };
    };
    expect(err).toBeInstanceOf(Error);
    expect(err.$metadata?.httpStatusCode).toBe(403);
    expect(
      err.name === 'SignatureDoesNotMatch'
      || err.Code === 'SignatureDoesNotMatch'
      || /SignatureDoesNotMatch/i.test(err.message),
    ).toBe(true);
  });
});
