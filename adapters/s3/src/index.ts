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
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  CreateBucketCommand,
  HeadBucketCommand,
  type S3ClientConfig,
} from "@aws-sdk/client-s3";
import { Readable } from "node:stream";
import type { IStorage, StorageMetadata } from "@kb-labs/sdk/adapters";

export { manifest } from "./manifest.js";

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
