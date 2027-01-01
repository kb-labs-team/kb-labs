/**
 * @module @kb-labs/adapters-fs/quota-stream
 *
 * Streaming byte-counting transform that enforces
 * `min(maxObjectBytes, availableStoredBytes, availableWriteBytes)` and fails
 * immediately with a validated `KB_QUOTA_EXCEEDED` error envelope so upstream
 * writers abort and temporary files are removed.
 */

import { Transform, type TransformCallback } from "node:stream";
import {
  ErrorEnvelopeError,
  createQuotaExceededEnvelope,
  type QuotaExceededDetails,
  type QuotaMetric,
  type QuotaResource,
  type QuotaScopeType,
  type QuotaWindow,
  type ParentQuotaHealth,
} from "@kb-labs/sdk/adapters";

export interface QuotaStreamLimits {
  /** Maximum size allowed for a single object (`storage.max_object_bytes`). */
  maxObjectBytes?: number | bigint;
  /** Remaining stored-bytes headroom (`storage.stored_bytes`). */
  availableStoredBytes?: number | bigint;
  /** Remaining write-bytes headroom (`storage.write_bytes`). */
  availableWriteBytes?: number | bigint;
  /** Optional scope/envelope metadata for structured `KB_QUOTA_EXCEEDED` errors. */
  scopeType?: QuotaScopeType;
  scopeId?: string;
  resource?: QuotaResource;
  resetsAt?: string;
  parentHealth?: ParentQuotaHealth;
}

export interface EffectiveByteLimit {
  limit: bigint;
  metric: QuotaMetric;
  window: QuotaWindow;
}

const toNonNegativeBigInt = (value: number | bigint, name: string): bigint => {
  if (typeof value === "bigint") {
    return value < 0n ? 0n : value;
  }
  if (!Number.isFinite(value)) {
    throw new RangeError(`${name} must be a finite number or bigint, got ${String(value)}`);
  }
  if (value <= 0) {
    return 0n;
  }
  return BigInt(Math.floor(value));
};

/**
 * Compute `min(maxObjectBytes, availableStoredBytes, availableWriteBytes)` and
 * identify the tightest metric/window for error reporting.
 */
export function resolveEffectiveByteLimit(limits?: QuotaStreamLimits): EffectiveByteLimit | undefined {
  if (!limits) {
    return undefined;
  }

  const candidates: Array<EffectiveByteLimit> = [];
  if (limits.maxObjectBytes !== undefined) {
    candidates.push({
      limit: toNonNegativeBigInt(limits.maxObjectBytes, "maxObjectBytes"),
      metric: "storage.max_object_bytes",
      window: "per_call",
    });
  }
  if (limits.availableStoredBytes !== undefined) {
    candidates.push({
      limit: toNonNegativeBigInt(limits.availableStoredBytes, "availableStoredBytes"),
      metric: "storage.stored_bytes",
      window: "gauge",
    });
  }
  if (limits.availableWriteBytes !== undefined) {
    candidates.push({
      limit: toNonNegativeBigInt(limits.availableWriteBytes, "availableWriteBytes"),
      metric: "storage.write_bytes",
      window: "day",
    });
  }

  if (candidates.length === 0) {
    return undefined;
  }

  let tightest = candidates[0]!;
  for (let i = 1; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    if (candidate.limit < tightest.limit) {
      tightest = candidate;
    }
  }
  return tightest;
}

/**
 * Transform stream that counts cumulative UTF-8/binary bytes passing through
 * and aborts immediately with `KB_QUOTA_EXCEEDED` once cumulative bytes exceed
 * `min(maxObjectBytes, availableStoredBytes, availableWriteBytes)`.
 */
export class QuotaByteCountingTransform extends Transform {
  private readonly limits?: QuotaStreamLimits;
  private readonly effective?: EffectiveByteLimit;
  private bytesForwarded = 0n;
  private _breachedMetric?: QuotaMetric;

  constructor(limits?: QuotaStreamLimits) {
    super();
    this.limits = limits;
    this.effective = resolveEffectiveByteLimit(limits);
  }

  get totalBytes(): bigint {
    return this.bytesForwarded;
  }

  get bytesCount(): number {
    return Number(this.bytesForwarded);
  }

  get effectiveLimit(): bigint | undefined {
    return this.effective?.limit;
  }

  get breachedMetric(): QuotaMetric | undefined {
    return this._breachedMetric;
  }

  override _transform(
    chunk: Buffer | Uint8Array | string,
    encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    const byteLength = Buffer.isBuffer(chunk)
      ? chunk.byteLength
      : typeof chunk === "string"
        ? Buffer.byteLength(chunk, encoding)
        : chunk.byteLength;

    const nextTotal = this.bytesForwarded + BigInt(byteLength);
    if (this.effective !== undefined && nextTotal > this.effective.limit) {
      this._breachedMetric = this.effective.metric;
      const details: QuotaExceededDetails = {
        scopeType: this.limits?.scopeType ?? "project",
        ...(this.limits?.scopeId !== undefined ? { scopeId: this.limits.scopeId } : {}),
        resource: this.limits?.resource ?? "storage",
        metric: this.effective.metric,
        window: this.effective.window,
        effectiveLimit: this.effective.limit.toString(),
        available: this.effective.limit.toString(),
        resetsAt: this.limits?.resetsAt ?? new Date(Date.now() + 86_400_000).toISOString(),
        parentHealth: this.limits?.parentHealth ?? "healthy",
        retryable: false,
        recoveryActions: ["reduce_payload_size", "delete_unused_data"],
      };
      callback(
        new ErrorEnvelopeError(
          createQuotaExceededEnvelope(details, {
            message: `Stream write exceeded ${this.effective.metric} limit of ${this.effective.limit.toString()} bytes.`,
          }),
        ),
      );
      return;
    }

    this.bytesForwarded = nextTotal;
    callback(null, chunk);
  }
}
