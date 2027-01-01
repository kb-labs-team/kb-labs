/**
 * @module @kb-labs/adapters-s3
 * S3-compatible storage adapter implementing IStorage interface.
 * Supports AWS S3 and self-hosted MinIO (via endpoint + forcePathStyle).
 *
 * @example
 * ```typescript
 * import { createAdapter } from '@kb-labs/adapters-s3';
 *
 * const storage = createAdapter({
 *   endpoint: 'http://localhost:9000',
 *   bucket: 'my-bucket',
 *   accessKeyId: 'minioadmin',
 *   secretAccessKey: 'minioadmin',
 *   forcePathStyle: true,
 * });
 *
 * await storage.write('docs/readme.md', Buffer.from('# Hello'));
 * const content = await storage.read('docs/readme.md');
 * const files = await storage.list('docs/');
 * await storage.delete('docs/readme.md');
 * ```
 */

import {
  S3Client,
  GetObjectCommand,
  PutObjectCommand,
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  CreateBucketCommand,
  HeadBucketCommand,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import type { IStorage, StorageMetadata } from "@kb-labs/sdk/adapters";
import type { QuotaStorageIntentPhase } from "@kb-labs/sdk/adapters";

export { manifest } from "./manifest.js";

export interface S3HeadWithVersionResult {
  size: number;
  etag?: string;
  versionId?: string;
}

export interface S3MoveIntent {
  intentId: string;
  srcPhysical: string;
  dstPhysical: string;
  srcETag: string;
  srcVersionId?: string;
  srcSize: string;
  dstETag?: string;
  dstVersionId?: string;
  phase: QuotaStorageIntentPhase;
}

export interface S3MoveIncident {
  kind: "partial_storage_recovery";
  intentId: string;
  srcPhysical: string;
  dstPhysical: string;
  reason: string;
  srcVersionId?: string;
  srcSize: string;
  liveSize?: string;
}

export interface S3MoveWithIntentHooks {
  intentId?: string;
  /** Verify intermediate headroom (`availableBytes >= srcSize`) before copying destination. */
  assertHeadroom?: (srcSize: bigint) => Promise<void> | void;
  /** Persist/update durable intent record (`quota_storage_intents`). */
  onIntentChange: (intent: S3MoveIntent) => Promise<void> | void;
  /** Apply gauge delta in bytes after destination commit or source deletion/reconciliation. */
  onGaugeDelta?: (
    deltaBytes: bigint,
    reason: "dst_committed" | "src_deleted" | "src_reconciled_live",
  ) => Promise<void> | void;
  /** Emit a `partial_storage_recovery` incident when entering `superseded_manual_review`. */
  onIncident?: (incident: S3MoveIncident) => Promise<void> | void;
  /** Acquire canonical sorted physical locks (`quota_storage_locks`). Returns release function. */
  acquireLocks?: (sortedKeys: string[]) => Promise<() => Promise<void>>;
  /** Read current persisted phase of `intentId` for fencing recovery against governed mutations. */
  getIntentPhase?: (intentId: string) => Promise<QuotaStorageIntentPhase | null>;
}

export interface S3MoveWithIntentResult {
  intent: S3MoveIntent;
  status: "completed" | "superseded_manual_review" | "superseded_by_governed_mutation";
  gaugeDeltaBytes: bigint;
  srcHeadAfter?: S3HeadWithVersionResult | null;
}

/**
 * Returns `true` ONLY for immutable S3 object version IDs.
 * Unversioned objects (`undefined`/`""`) and suspended-versioning literal `"null"`
 * MUST return `false` so automatic background delete recovery is forbidden.
 */
export function isImmutableVersionId(versionId?: string | null): versionId is string {
  return typeof versionId === "string" && versionId.length > 0 && versionId !== "null";
}

function encodeCopySource(bucket: string, key: string, versionId?: string): string {
  const encodedKey = key
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  const base = `${bucket}/${encodedKey}`;
  if (isImmutableVersionId(versionId)) {
    return `${base}?versionId=${encodeURIComponent(versionId)}`;
  }
  return base;
}

export interface S3StorageConfig {
  /** S3 endpoint URL. Required for MinIO (e.g. http://kb-minio:9000). Optional for AWS. */
  endpoint?: string;
  /** Bucket name. Auto-created on first use if it does not exist. */
  bucket: string;
  /** AWS region. Defaults to "us-east-1" (use any value for MinIO). */
  region?: string;
  /** Access key ID (MINIO_ROOT_USER for MinIO, AWS access key for S3). */
  accessKeyId: string;
  /** Secret access key (MINIO_ROOT_PASSWORD for MinIO, AWS secret for S3). */
  secretAccessKey: string;
  /**
   * Force path-style URLs (bucket in path, not subdomain).
   * Required for MinIO. Defaults to true when endpoint is set.
   */
  forcePathStyle?: boolean;
  /**
   * Maximum bytes buffered in memory by `writeStream()` (default: 64 MiB).
   * `@aws-sdk/lib-storage` is not bundled, so `writeStream()` buffers up to
   * this limit before calling `PutObjectCommand`.
   */
  maxStreamBytes?: number;
}

const DEFAULT_MAX_STREAM_BYTES = 64 * 1024 * 1024;

function toNodeReadable(body: unknown): NodeJS.ReadableStream {
  if (body instanceof Readable) {
    return body;
  }
  if (body && typeof (body as { getReader?: unknown }).getReader === "function") {
    return Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
  }
  return body as NodeJS.ReadableStream;
}

/**
 * Convert a Node.js ReadableStream to a Buffer, optionally enforcing a byte cap.
 */
async function streamToBuffer(
  stream: NodeJS.ReadableStream,
  maxBytes?: number,
): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const fail = (err: Error) => {
      if (settled) {return;}
      settled = true;
      const destroyable = stream as { destroy?: (error?: Error) => void };
      if (typeof destroyable.destroy === "function") {
        destroyable.destroy();
      }
      reject(err);
    };

    stream.on("data", (chunk: Buffer | Uint8Array | string) => {
      if (settled) {return;}
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (maxBytes !== undefined && totalBytes > maxBytes) {
        fail(
          new Error(
            `S3 writeStream exceeded maximum allowed size of ${maxBytes} bytes.`,
          ),
        );
        return;
      }
      chunks.push(buf);
    });
    stream.on("end", () => {
      if (settled) {return;}
      settled = true;
      resolve(Buffer.concat(chunks));
    });
    stream.on("error", (err: Error) => {
      if (settled) {return;}
      settled = true;
      reject(err);
    });
  });
}

export class S3StorageAdapter implements IStorage {
  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly maxStreamBytes: number;
  private bucketEnsured = false;
  private bucketInitPromise: Promise<void> | null = null;
  private closed = false;

  constructor(config: S3StorageConfig) {
    const {
      endpoint,
      bucket,
      region = "us-east-1",
      accessKeyId,
      secretAccessKey,
      forcePathStyle,
      maxStreamBytes = DEFAULT_MAX_STREAM_BYTES,
    } = config;

    if (!Number.isInteger(maxStreamBytes) || maxStreamBytes <= 0) {
      throw new RangeError(
        `S3 maxStreamBytes must be a positive integer, got ${String(maxStreamBytes)}`,
      );
    }

    this.bucket = bucket;
    this.maxStreamBytes = maxStreamBytes;

    const clientConfig: S3ClientConfig = {
      region,
      credentials: { accessKeyId, secretAccessKey },
    };

    if (endpoint) {
      clientConfig.endpoint = endpoint;
      // Default to true for custom endpoints (MinIO requirement)
      clientConfig.forcePathStyle = forcePathStyle ?? true;
    } else if (forcePathStyle !== undefined) {
      clientConfig.forcePathStyle = forcePathStyle;
    }

    this.client = new S3Client(clientConfig);
  }

  /**
   * Ensure bucket exists using a single-flight initialization promise.
   * Only retries on failure (never latches `bucketEnsured` before completion)
   * and propagates auth/network/server errors instead of swallowing them.
   */
  private async ensureBucket(): Promise<void> {
    if (this.bucketEnsured) {return;}
    if (!this.bucketInitPromise) {
      this.bucketInitPromise = (async () => {
        try {
          await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
          this.bucketEnsured = true;
        } catch (headErr: unknown) {
          if (!isBucketNotFoundError(headErr)) {
            throw headErr;
          }
          try {
            await this.client.send(
              new CreateBucketCommand({ Bucket: this.bucket }),
            );
            this.bucketEnsured = true;
          } catch (createErr: unknown) {
            if (isBucketAlreadyExistsError(createErr)) {
              this.bucketEnsured = true;
              return;
            }
            throw createErr;
          }
        } finally {
          this.bucketInitPromise = null;
        }
      })();
    }
    await this.bucketInitPromise;
  }

  async read(path: string): Promise<Buffer | null> {
    await this.ensureBucket();
    try {
      const result = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: path }),
      );
      if (!result.Body) {return null;}
      return streamToBuffer(toNodeReadable(result.Body));
    } catch (err: unknown) {
      if (isNotFoundError(err)) {return null;}
      throw err;
    }
  }

  async write(path: string, data: Buffer): Promise<void> {
    await this.ensureBucket();
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: path,
        Body: data,
        ContentLength: data.length,
      }),
    );
  }

  /**
   * Atomically create an object only if it does not already exist (`If-None-Match: *`).
   * Returns `true` if created, or `false` if the object already existed (HTTP 412 /
   * `PreconditionFailed` / `ConditionalRequestConflict`) without overwriting it.
   */
  async writeIfNotExists(path: string, data: Buffer | string): Promise<boolean> {
    await this.ensureBucket();
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: path,
          Body: body,
          ContentLength: body.length,
          IfNoneMatch: "*",
        }),
      );
      return true;
    } catch (err: unknown) {
      if (isPreconditionFailedError(err)) {
        return false;
      }
      if (isConcurrentConflictError(err) && (await this.exists(path))) {
        return false;
      }
      throw err;
    }
  }

  async delete(path: string): Promise<void> {
    await this.ensureBucket();
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: path }),
    );
  }

  /**
   * Delete ONLY the specified immutable object version generation.
   * Refuses absent, empty, or literal `"null"` versionIds to protect newer
   * objects in unversioned or suspended-versioning buckets.
   */
  async deleteVersion(path: string, versionId: string): Promise<void> {
    if (!isImmutableVersionId(versionId)) {
      throw new Error(
        `Refusing versioned delete on "${path}": versionId must be a non-empty string other than literal "null" (got ${JSON.stringify(versionId)}).`,
      );
    }
    await this.ensureBucket();
    await this.client.send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: path,
        VersionId: versionId,
      }),
    );
  }

  /**
   * Copy an object within the bucket and verify destination metadata via HEAD.
   * When `srcVersionId` is an immutable version ID (non-empty and not `"null"`),
   * pins `CopySource` with `?versionId=...` so concurrent overwrites cannot be copied.
   */
  async copyObject(
    src: string,
    dst: string,
    srcVersionId?: string,
  ): Promise<S3HeadWithVersionResult> {
    await this.ensureBucket();
    const copyResult = await this.client.send(
      new CopyObjectCommand({
        Bucket: this.bucket,
        Key: dst,
        CopySource: encodeCopySource(this.bucket, src, srcVersionId),
      }),
    );
    const dstHead = await this.headWithVersion(dst);
    if (!dstHead) {
      throw new Error(`Copied object "${dst}" could not be verified via HEAD`);
    }
    const etag = dstHead.etag ?? copyResult.CopyObjectResult?.ETag;
    const versionId = dstHead.versionId ?? copyResult.VersionId;
    return {
      size: dstHead.size,
      ...(etag !== undefined ? { etag } : {}),
      ...(versionId !== undefined ? { versionId } : {}),
    };
  }

  /**
   * ADR-0075 Rev 10 fallback S3 `move(src, dst)` coordinated via durable
   * intent records and optional lease locks.
   */
  async moveWithIntent(
    src: string,
    dst: string,
    hooks: S3MoveWithIntentHooks,
  ): Promise<S3MoveWithIntentResult> {
    const lockKeys = Array.from(new Set([src, dst])).sort();
    const release = hooks.acquireLocks ? await hooks.acquireLocks(lockKeys) : undefined;
    try {
      const srcHead = await this.headWithVersion(src);
      if (!srcHead) {
        const err = Object.assign(new Error(`Source object not found: ${src}`), {
          name: "NoSuchKey",
          $metadata: { httpStatusCode: 404 },
        });
        throw err;
      }

      const srcSize = BigInt(srcHead.size);
      if (hooks.assertHeadroom) {
        await hooks.assertHeadroom(srcSize);
      }

      const prevDstHead = src === dst ? srcHead : await this.headWithVersion(dst);
      const prevDstSize = prevDstHead ? BigInt(prevDstHead.size) : 0n;

      let intent: S3MoveIntent = {
        intentId: hooks.intentId ?? randomUUID(),
        srcPhysical: src,
        dstPhysical: dst,
        srcETag: srcHead.etag ?? "",
        ...(srcHead.versionId !== undefined ? { srcVersionId: srcHead.versionId } : {}),
        srcSize: srcSize.toString(),
        phase: "copying_dst",
      };
      await hooks.onIntentChange({ ...intent });

      if (src === dst) {
        intent = {
          ...intent,
          ...(srcHead.etag !== undefined ? { dstETag: srcHead.etag } : {}),
          ...(srcHead.versionId !== undefined ? { dstVersionId: srcHead.versionId } : {}),
          phase: "completed",
        };
        await hooks.onIntentChange({ ...intent });
        return { intent, status: "completed", gaugeDeltaBytes: 0n };
      }

      const dstHead = await this.copyObject(src, dst, intent.srcVersionId);
      intent = {
        ...intent,
        ...(dstHead.etag !== undefined ? { dstETag: dstHead.etag } : {}),
        ...(dstHead.versionId !== undefined ? { dstVersionId: dstHead.versionId } : {}),
        phase: "dst_committed_deleting_src",
      };
      await hooks.onIntentChange({ ...intent });

      const dstCommitDelta = BigInt(dstHead.size) - prevDstSize;
      if (dstCommitDelta !== 0n && hooks.onGaugeDelta) {
        await hooks.onGaugeDelta(dstCommitDelta, "dst_committed");
      }

      try {
        if (isImmutableVersionId(intent.srcVersionId)) {
          await this.deleteVersion(src, intent.srcVersionId);
        } else {
          await this.delete(src);
        }
        intent = { ...intent, phase: "completed" };
        await hooks.onIntentChange({ ...intent });
        if (hooks.onGaugeDelta) {
          await hooks.onGaugeDelta(-srcSize, "src_deleted");
        }
        return {
          intent,
          status: "completed",
          gaugeDeltaBytes: dstCommitDelta - srcSize,
        };
      } catch (deleteErr: unknown) {
        // Delete failed after dst committed.
        // Unversioned OR literal "null" srcVersionId: fail closed immediately —
        // automatic background delete recovery is strictly forbidden.
        if (!isImmutableVersionId(intent.srcVersionId)) {
          intent = { ...intent, phase: "superseded_manual_review" };
          await hooks.onIntentChange({ ...intent });
          if (hooks.onIncident) {
            await hooks.onIncident({
              kind: "partial_storage_recovery",
              intentId: intent.intentId,
              srcPhysical: src,
              dstPhysical: dst,
              reason: `Source delete failed on non-immutable versionId (${JSON.stringify(intent.srcVersionId)}); automatic recovery forbidden: ${deleteErr instanceof Error ? deleteErr.message : String(deleteErr)}`,
              ...(intent.srcVersionId !== undefined ? { srcVersionId: intent.srcVersionId } : {}),
              srcSize: intent.srcSize,
            });
          }
          return {
            intent,
            status: "superseded_manual_review",
            gaugeDeltaBytes: dstCommitDelta,
          };
        }

        // Immutable non-"null" srcVersionId: run fenced versioned recovery.
        const recovered = await this.recoverMoveIntentLocked(intent, hooks);
        return {
          ...recovered,
          gaugeDeltaBytes: dstCommitDelta + recovered.gaugeDeltaBytes,
        };
      }
    } finally {
      if (release) {
        await release();
      }
    }
  }

  /**
   * Execute ADR-0075 Rev 10 fenced recovery for a pending
   * `dst_committed_deleting_src` fallback move intent.
   */
  async recoverMoveIntent(
    intent: S3MoveIntent,
    hooks: S3MoveWithIntentHooks,
  ): Promise<S3MoveWithIntentResult> {
    const release = hooks.acquireLocks
      ? await hooks.acquireLocks([intent.srcPhysical])
      : undefined;
    try {
      return await this.recoverMoveIntentLocked(intent, hooks);
    } finally {
      if (release) {
        await release();
      }
    }
  }

  private async recoverMoveIntentLocked(
    intent: S3MoveIntent,
    hooks: S3MoveWithIntentHooks,
  ): Promise<S3MoveWithIntentResult> {
    const currentPhase = hooks.getIntentPhase
      ? await hooks.getIntentPhase(intent.intentId)
      : intent.phase;
    if (currentPhase !== null && currentPhase !== "dst_committed_deleting_src") {
      return {
        intent: { ...intent, phase: currentPhase },
        status:
          currentPhase === "completed"
            ? "completed"
            : currentPhase === "superseded_by_governed_mutation"
              ? "superseded_by_governed_mutation"
              : "superseded_manual_review",
        gaugeDeltaBytes: 0n,
      };
    }

    if (!isImmutableVersionId(intent.srcVersionId)) {
      const updated: S3MoveIntent = { ...intent, phase: "superseded_manual_review" };
      await hooks.onIntentChange(updated);
      if (hooks.onIncident) {
        await hooks.onIncident({
          kind: "partial_storage_recovery",
          intentId: intent.intentId,
          srcPhysical: intent.srcPhysical,
          dstPhysical: intent.dstPhysical,
          reason: `Automatic background delete forbidden for non-immutable srcVersionId (${JSON.stringify(intent.srcVersionId)})`,
          ...(intent.srcVersionId !== undefined ? { srcVersionId: intent.srcVersionId } : {}),
          srcSize: intent.srcSize,
        });
      }
      return {
        intent: updated,
        status: "superseded_manual_review",
        gaugeDeltaBytes: 0n,
      };
    }

    // Delete ONLY the original generation v1 — never touches a newer v2.
    await this.deleteVersion(intent.srcPhysical, intent.srcVersionId);

    const srcHeadAfter = await this.headWithVersion(intent.srcPhysical);

    // Re-check phase fence before committing gauge delta (CAS guard).
    const postDeletePhase = hooks.getIntentPhase
      ? await hooks.getIntentPhase(intent.intentId)
      : "dst_committed_deleting_src";
    if (postDeletePhase !== null && postDeletePhase !== "dst_committed_deleting_src") {
      return {
        intent: { ...intent, phase: postDeletePhase },
        status:
          postDeletePhase === "completed"
            ? "completed"
            : postDeletePhase === "superseded_by_governed_mutation"
              ? "superseded_by_governed_mutation"
              : "superseded_manual_review",
        gaugeDeltaBytes: 0n,
        srcHeadAfter,
      };
    }

    const srcSize = BigInt(intent.srcSize);
    if (srcHeadAfter === null) {
      const updated: S3MoveIntent = { ...intent, phase: "completed" };
      await hooks.onIntentChange(updated);
      if (hooks.onGaugeDelta) {
        await hooks.onGaugeDelta(-srcSize, "src_deleted");
      }
      return {
        intent: updated,
        status: "completed",
        gaugeDeltaBytes: -srcSize,
        srcHeadAfter: null,
      };
    }

    const liveSize = BigInt(srcHeadAfter.size);
    const delta = liveSize - srcSize;
    const updated: S3MoveIntent = { ...intent, phase: "superseded_manual_review" };
    await hooks.onIntentChange(updated);
    if (delta !== 0n && hooks.onGaugeDelta) {
      await hooks.onGaugeDelta(delta, "src_reconciled_live");
    }
    if (hooks.onIncident) {
      await hooks.onIncident({
        kind: "partial_storage_recovery",
        intentId: intent.intentId,
        srcPhysical: intent.srcPhysical,
        dstPhysical: intent.dstPhysical,
        reason: `Newer live object version present on "${intent.srcPhysical}" after versioned delete of "${intent.srcVersionId}"`,
        srcVersionId: intent.srcVersionId,
        srcSize: intent.srcSize,
        liveSize: liveSize.toString(),
      });
    }
    return {
      intent: updated,
      status: "superseded_manual_review",
      gaugeDeltaBytes: delta,
      srcHeadAfter,
    };
  }

  async list(prefix: string): Promise<string[]> {
    await this.ensureBucket();
    const keys: string[] = [];
    let continuationToken: string | undefined;

    do {
      const result = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );

      for (const obj of result.Contents ?? []) {
        if (obj.Key) {keys.push(obj.Key);}
      }

      continuationToken = result.IsTruncated ? result.NextContinuationToken : undefined;
    } while (continuationToken);

    return keys;
  }

  async exists(path: string): Promise<boolean> {
    await this.ensureBucket();
    try {
      await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: path }),
      );
      return true;
    } catch (err: unknown) {
      if (isNotFoundError(err)) {return false;}
      throw err;
    }
  }

  async readStream(path: string): Promise<NodeJS.ReadableStream | null> {
    await this.ensureBucket();
    try {
      const result = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: path }),
      );
      if (!result.Body) {return null;}
      return toNodeReadable(result.Body);
    } catch (err: unknown) {
      if (isNotFoundError(err)) {return null;}
      throw err;
    }
  }

  async writeStream(path: string, stream: NodeJS.ReadableStream): Promise<void> {
    await this.ensureBucket();
    const data = await streamToBuffer(stream, this.maxStreamBytes);
    await this.write(path, data);
  }

  async headWithVersion(path: string): Promise<S3HeadWithVersionResult | null> {
    await this.ensureBucket();
    try {
      const result = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: path }),
      );
      return {
        size: result.ContentLength ?? 0,
        ...(result.ETag !== undefined ? { etag: result.ETag } : {}),
        ...(result.VersionId !== undefined ? { versionId: result.VersionId } : {}),
      };
    } catch (err: unknown) {
      if (isNotFoundError(err)) {return null;}
      throw err;
    }
  }

  async stat(path: string): Promise<StorageMetadata | null> {
    await this.ensureBucket();
    try {
      const result = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: path }),
      );
      return {
        path,
        size: result.ContentLength ?? 0,
        lastModified: result.LastModified?.toISOString() ?? new Date().toISOString(),
        contentType: result.ContentType,
        etag: result.ETag,
      };
    } catch (err: unknown) {
      if (isNotFoundError(err)) {return null;}
      throw err;
    }
  }

  async listWithMetadata(prefix: string): Promise<StorageMetadata[]> {
    await this.ensureBucket();
    const items: StorageMetadata[] = [];
    let continuationToken: string | undefined;

    do {
      const result = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          ContinuationToken: continuationToken,
        }),
      );

      for (const obj of result.Contents ?? []) {
        if (obj.Key) {
          items.push({
            path: obj.Key,
            size: obj.Size ?? 0,
            lastModified: obj.LastModified?.toISOString() ?? new Date().toISOString(),
            etag: obj.ETag,
          });
        }
      }

      continuationToken = result.IsTruncated ? result.NextContinuationToken : undefined;
    } while (continuationToken);

    return items;
  }

  /**
   * Release underlying S3 client HTTP sockets/resources.
   * Safe to call multiple times (idempotent).
   */
  close(): void {
    if (this.closed) {return;}
    this.closed = true;
    this.client.destroy();
  }

  /**
   * Dispose alias for {@link close}.
   */
  dispose(): void {
    this.close();
  }
}

/**
 * Check if an S3 error is an explicit HTTP 412 / PreconditionFailed.
 */
function isPreconditionFailedError(err: unknown): boolean {
  if (!err || typeof err !== "object") {return false;}
  const typed = err as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const status = typed.$metadata?.httpStatusCode;
  return (
    status === 412 ||
    typed.name === "PreconditionFailed" ||
    typed.Code === "PreconditionFailed"
  );
}

/**
 * Check if an S3 error is an HTTP 409 / ConditionalRequestConflict (verify existence before returning false).
 */
function isConcurrentConflictError(err: unknown): boolean {
  if (!err || typeof err !== "object") {return false;}
  const typed = err as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const status = typed.$metadata?.httpStatusCode;
  return (
    status === 409 ||
    typed.name === "ConditionalRequestConflict" ||
    typed.Code === "ConditionalRequestConflict"
  );
}

/**
 * Check if an S3 error indicates a missing bucket (for HeadBucket -> CreateBucket).
 */
function isBucketNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") {return false;}
  const typed = err as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const code = typed.name ?? typed.Code;
  const status = typed.$metadata?.httpStatusCode;
  return code === "NoSuchBucket" || code === "NotFound" || status === 404;
}

/**
 * Check if an S3 CreateBucket error is benign because the bucket already exists.
 */
function isBucketAlreadyExistsError(err: unknown): boolean {
  if (!err || typeof err !== "object") {return false;}
  const typed = err as { name?: string; Code?: string };
  const code = typed.name ?? typed.Code;
  return (
    code === "BucketAlreadyOwnedByYou" ||
    code === "BucketAlreadyExists" ||
    typed.Code === "BucketAlreadyOwnedByYou" ||
    typed.Code === "BucketAlreadyExists"
  );
}

/**
 * Check if an S3 error indicates a missing object.
 * Deliberately excludes `NoSuchBucket` so bucket misconfiguration errors propagate.
 */
function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") {return false;}
  const typed = err as {
    name?: string;
    Code?: string;
    $metadata?: { httpStatusCode?: number };
  };
  const code = typed.name ?? typed.Code;
  if (code === "NoSuchBucket" || typed.Code === "NoSuchBucket") {
    return false;
  }
  const status = typed.$metadata?.httpStatusCode;
  return code === "NoSuchKey" || code === "NotFound" || status === 404;
}

export function createAdapter(config: S3StorageConfig): S3StorageAdapter {
  return new S3StorageAdapter(config);
}

export default createAdapter;
