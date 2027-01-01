/**
 * @module @kb-labs/plugin-runtime/platform/quota-binding
 *
 * ADR-0075 (Rev 10) quota enforcement helpers and `ImmutableLLMExecutionBinding`.
 *
 * Wrapper composition order for LLM calls:
 *   1. `PermissionSpec` model allowlist checks (fail closed on `models: []`,
 *      disallowed model, or `'default'` placeholder for object allowlists)
 *   2. Execution defaults (`defaultExecution`, `defaultMaxTokens`)
 *   3. `PIIRedactionLLM` (request redaction runs BEFORE `computeHardInputCeilingFemto`;
 *      stream unredaction runs AFTER)
 *   4. `QuotaGovernanceEngine` `tx1` -> `ResourceBroker` permit wait ->
 *      `beforeUpstreamAttempt` (`tx_dispatch`) -> raw I/O -> `tx2`
 *   5. `AnalyticsLLM` (when analytics client is explicitly provided here)
 *   6. Router tier methods (`resolveAdapter`, `getConfiguredTier`, `resolve`,
 *      `hasCapability`, `getCapabilities`) preserved when present.
 */

import { randomUUID } from 'node:crypto';
import { Transform, type TransformCallback } from 'node:stream';
import type {
  BillingContext,
  CanonicalUsageRecord,
  CredentialCheckResult,
  HardInputCeilingParams,
  IAnalytics,
  ILLM,
  ILLMRouter,
  IQuotasClient,
  LLMAdapterBinding,
  LLMExecutionPolicy,
  LLMMessage,
  LLMOptions,
  LLMResponse,
  LLMToolCallOptions,
  LLMToolCallResponse,
  ParentQuotaHealth,
  PIIRedactionConfig,
  PricingDecision,
  QuotaGovernanceEngine,
  QuotaMetric,
  QuotaResource,
  QuotaScopeType,
  QuotaUsageReceiptRecord,
  QuotaWindow,
  UsagePricingConfig,
  UseLLMOptions,
} from '@kb-labs/core-platform';
import {
  AnalyticsLLM,
  ErrorEnvelopeError,
  buildScopeKey,
  canonicalSerializeForBound,
  computeHardInputCeilingFemto,
  createErrorEnvelope,
  createPIIRedactionLLM,
  createQuotaExceededEnvelope,
  calculateExactPricingChargeFemto,
  normalizeDisjointLlmUsage,
  parseExactDecimalToFemtoUsd,
  parseProviderCostUsdToFemto,
  resolveLlmFemtoRates,
} from '@kb-labs/core-platform';
import type { BeforeUpstreamAttempt } from '@kb-labs/core-resource-broker';
import { QuotasHostProxy } from '@kb-labs/core-ipc';
import { PermissionError, type PermissionSpec } from '@kb-labs/plugin-contracts';
import type { AdapterDescriptor } from './middleware.js';

// ─── Operational default bounds (ADR-0075 §8) ────────────────────────────────

export const DEFAULT_EVENT_BUS_MAX_PAYLOAD_BYTES = 256n * 1024n; // 256 KiB
export const DEFAULT_EVENT_BUS_PUBLISHES_PER_MIN = 600;
export const DEFAULT_CACHE_MAX_VALUE_BYTES = 1024n * 1024n; // 1 MiB
export const DEFAULT_FS_MAX_SINGLE_WRITE_BYTES = 50n * 1024n * 1024n; // 50 MiB
export const DEFAULT_FS_RUN_WRITE_BYTES = 500n * 1024n * 1024n; // 500 MiB
export const DEFAULT_EMBEDDINGS_MAX_BATCH_ITEMS = 2048;
export const DEFAULT_VECTOR_STORE_MAX_UPSERT_BATCH = 1000;
export const DEFAULT_STORAGE_MAX_OBJECT_BYTES = 64n * 1024n * 1024n; // 64 MiB
export const DEFAULT_DOCUMENT_MAX_DOC_BYTES = 2n * 1024n * 1024n; // 2 MiB
export const DEFAULT_KV_MAX_VALUE_BYTES = 512n * 1024n; // 512 KiB

// ─── Canonical byte measurement ──────────────────────────────────────────────

/**
 * Measure canonical UTF-8 JSON byte length (or raw byteLength for binary buffers).
 */
export function measureCanonicalJsonBytes(value: unknown): bigint {
  if (value instanceof Uint8Array) {
    return BigInt(value.byteLength);
  }
  const serialized = canonicalSerializeForBound(value);
  return BigInt(Buffer.byteLength(serialized, 'utf8'));
}

// ─── Read-only quotas client & IPC descriptor ────────────────────────────────

/**
 * Read-only host-side `IQuotasClient` backed by
 * `QuotaGovernanceEngine.getCallerStatus(...)` (creates 0 reservations).
 */
export function createHostQuotasClient(
  engine: QuotaGovernanceEngine,
  billing: BillingContext,
): IQuotasClient {
  return Object.freeze({
    async getStatus(opts?: {
      resource?: QuotaResource;
      projectId?: string;
    }) {
      return engine.getCallerStatus({
        billing,
        ...(opts?.resource !== undefined ? { resource: opts.resource } : {}),
        ...(opts?.projectId !== undefined ? { projectId: opts.projectId } : {}),
      });
    },
  });
}

/**
 * Read-only IPC descriptor for the `quotas` client slot.
 * Exposed outside `ADAPTER_REGISTRY` so `PluginServices` exhaustiveness stays intact
 * until `quotas` is added to `IPluginAdapters` in `@kb-labs/core-platform`.
 */
export const QUOTAS_IPC_DESCRIPTOR: AdapterDescriptor<IQuotasClient> = {
  governance: { strategy: 'pass-through' },
  ipc: {
    strategy: 'proxy',
    create: (transport) => new QuotasHostProxy(transport),
  },
};

// ─── Per-execution handle (fs.run_write_bytes) ───────────────────────────────

export interface QuotaExecutionHandle {
  readonly executionId: string;
  readonly billing: BillingContext;
  getRunWriteBytes(): bigint;
  consumeRunWriteBytes(deltaBytes: bigint, limitBytes: bigint): void;
}

/**
 * Create a per-execution accounting handle bound to a `BillingContext`.
 * Enforces `fs.run_write_bytes` atomically in-process across `writeFile`,
 * `writeFile(..., { append: true })`, `copy`, and `move`.
 */
export function createQuotaExecutionHandle(
  billing: BillingContext,
  initialBytes = 0n,
): QuotaExecutionHandle {
  let usedBytes = initialBytes;
  return {
    executionId: billing.executionId,
    billing,
    getRunWriteBytes: () => usedBytes,
    consumeRunWriteBytes(deltaBytes: bigint, limitBytes: bigint): void {
      if (billing.fundingClass === 'platform_system') {
        return;
      }
      if (deltaBytes < 0n) {
        throw new RangeError('deltaBytes must be non-negative');
      }
      const projected = usedBytes + deltaBytes;
      if (projected > limitBytes) {
        const available = usedBytes >= limitBytes ? 0n : limitBytes - usedBytes;
        throw new ErrorEnvelopeError(
          createQuotaExceededEnvelope({
            scopeType: 'project',
            scopeId: billing.projectId,
            resource: 'runtime.fs',
            metric: 'fs.run_write_bytes',
            window: 'per_execution',
            effectiveLimit: limitBytes.toString(),
            settled: usedBytes.toString(),
            held: '0',
            available: available.toString(),
            resetsAt: 'never',
            parentHealth: 'healthy',
            retryable: false,
            recoveryActions: ['reduce_write_size', 'request_limit_increase'],
          }),
        );
      }
      usedBytes = projected;
    },
  };
}

// ─── Operational quota enforcement helpers ───────────────────────────────────

export interface EnforceByteLimitInput {
  readonly resource: QuotaResource;
  readonly metric: QuotaMetric;
  readonly bytes: bigint;
  readonly limit: bigint;
  readonly billing?: BillingContext;
}

/**
 * Enforce a per-call payload/value/write byte limit.
 * Bypasses when `billing.fundingClass === 'platform_system'`.
 */
export function enforceByteLimit(input: EnforceByteLimitInput): void {
  if (input.billing?.fundingClass === 'platform_system') {
    return;
  }
  if (input.bytes > input.limit) {
    throw new ErrorEnvelopeError(
      createQuotaExceededEnvelope({
        scopeType: input.billing ? 'project' : 'installation',
        ...(input.billing ? { scopeId: input.billing.projectId } : {}),
        resource: input.resource,
        metric: input.metric,
        window: 'per_call',
        effectiveLimit: input.limit.toString(),
        settled: input.bytes.toString(),
        held: '0',
        available: '0',
        resetsAt: 'never',
        parentHealth: 'healthy',
        retryable: false,
        recoveryActions: ['reduce_payload_size', 'request_limit_increase'],
      }),
    );
  }
}

export interface EnforceBatchItemLimitInput {
  readonly resource: QuotaResource;
  readonly metric: QuotaMetric;
  readonly itemCount: number;
  readonly limit: number;
  readonly billing?: BillingContext;
}

/**
 * Enforce a per-call batch item count limit (`embeddings.max_batch_items`,
 * `vectorStore.max_upsert_batch`). Bypasses when `fundingClass === 'platform_system'`.
 */
export function enforceBatchItemLimit(input: EnforceBatchItemLimitInput): void {
  if (input.billing?.fundingClass === 'platform_system') {
    return;
  }
  if (input.itemCount > input.limit) {
    throw new ErrorEnvelopeError(
      createQuotaExceededEnvelope({
        scopeType: input.billing ? 'project' : 'installation',
        ...(input.billing ? { scopeId: input.billing.projectId } : {}),
        resource: input.resource,
        metric: input.metric,
        window: 'per_call',
        effectiveLimit: String(input.limit),
        settled: String(input.itemCount),
        held: '0',
        available: '0',
        resetsAt: 'never',
        parentHealth: 'healthy',
        retryable: false,
        recoveryActions: ['reduce_batch_size', 'request_limit_increase'],
      }),
    );
  }
}

export interface RunWithQuotaReservationInput<T> {
  readonly engine: QuotaGovernanceEngine;
  readonly billing: BillingContext;
  readonly resource: QuotaResource;
  readonly metric: QuotaMetric;
  readonly requestedHoldFemto: bigint;
  readonly execute: () => Promise<T>;
  readonly computeSettledFemto?: (result: T, holdFemto: bigint) => bigint;
  readonly usageStatus?: 'verified' | 'finalized_conservative_ceiling' | 'zero_liability' | 'estimated_warn';
  readonly pricingRevision?: string;
  readonly model?: string;
  readonly provider?: string;
  readonly isPriced?: boolean;
  readonly fallbackHoldTokens?: number | bigint;
  readonly verifyActiveCredential?: () => CredentialCheckResult | Promise<CredentialCheckResult>;
  readonly nowMs?: number;
}

export interface RunWithQuotaReservationResult<T> {
  readonly result: T;
  readonly receipt: QuotaUsageReceiptRecord | null;
}

/**
 * Execute an adapter operation under the ADR-0075 3-commit protocol:
 *   `admitAndReserve (tx1) -> authorizeDispatchAttempt (tx_dispatch) -> execute -> settleReservation (tx2)`.
 * Bypasses completely when `billing.fundingClass === 'platform_system'`.
 */
export async function runWithQuotaReservation<T>(
  input: RunWithQuotaReservationInput<T>,
): Promise<RunWithQuotaReservationResult<T>> {
  if (input.billing.fundingClass === 'platform_system') {
    const result = await input.execute();
    return { result, receipt: null };
  }
  const admission = await input.engine.admitAndReserve({
    billing: input.billing,
    resource: input.resource,
    metric: input.metric,
    requestedHoldFemto: input.requestedHoldFemto,
    pricingRevision: input.pricingRevision ?? 'builtin',
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.provider !== undefined ? { provider: input.provider } : {}),
    ...(input.isPriced !== undefined ? { isPriced: input.isPriced } : {}),
    ...(input.fallbackHoldTokens !== undefined ? { fallbackHoldTokens: input.fallbackHoldTokens } : {}),
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  });
  const reservation = admission.reservation;
  if (!reservation) {
    const result = await input.execute();
    return { result, receipt: null };
  }

  let dispatched = false;
  let ownerEpoch = reservation.ownerEpoch;
  let attemptEpoch = reservation.activeAttemptEpoch;
  try {
    const dispatchRes = await input.engine.authorizeDispatchAttempt({
      reservationId: reservation.reservationId,
      expectedOwnerEpoch: ownerEpoch,
      expectedAttemptEpoch: attemptEpoch,
      isRetry: false,
      ...(input.verifyActiveCredential
        ? { verifyActiveCredential: input.verifyActiveCredential }
        : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    });
    dispatched = true;
    ownerEpoch = dispatchRes.ownerEpoch;
    attemptEpoch = dispatchRes.activeAttemptEpoch;

    const result = await input.execute();
    const settledFemto = input.computeSettledFemto
      ? input.computeSettledFemto(result, input.requestedHoldFemto)
      : input.requestedHoldFemto;

    let settlement: Awaited<ReturnType<typeof input.engine.settleReservation>>;
    try {
      settlement = await input.engine.settleReservation({
        reservationId: reservation.reservationId,
        expectedState: 'dispatched',
        expectedOwnerEpoch: ownerEpoch,
        expectedAttemptEpoch: attemptEpoch,
        settledFemto: settledFemto < 0n ? 0n : settledFemto,
        usageStatus: input.usageStatus ?? 'verified',
        ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
      });
    } catch (settleErr) {
      await input.engine
        .markPendingReconciliation(
          reservation.reservationId,
          attemptEpoch,
          settleErr instanceof Error ? settleErr.message : 'post_call_settlement_failed',
          input.nowMs,
        )
        .catch(() => {});
      return { result, receipt: null };
    }

    return {
      result,
      receipt: settlement.status === 'settled' ? settlement.receipt : null,
    };
  } catch (err) {
    if (!dispatched) {
      await input.engine.releaseZeroLiability(
        reservation.reservationId,
        attemptEpoch,
        err instanceof Error ? err.message : 'pre_dispatch_error',
        input.nowMs,
      );
    } else {
      await input.engine.markPendingReconciliation(
        reservation.reservationId,
        attemptEpoch,
        err instanceof Error ? err.message : 'post_dispatch_error',
        input.nowMs,
      );
    }
    throw err;
  }
}

// ─── Streaming byte-limit transform (storage.writeStream) ────────────────────

export interface QuotaStreamLimitCandidate {
  readonly limit: bigint;
  readonly metric: QuotaMetric;
  readonly window: QuotaWindow;
}

export interface QuotaStreamTransformOptions {
  readonly candidates: readonly QuotaStreamLimitCandidate[];
  readonly billing?: BillingContext;
  readonly resource?: QuotaResource;
  readonly parentHealth?: ParentQuotaHealth;
}

/**
 * Transform stream that counts bytes and immediately aborts with a validated
 * `KB_QUOTA_EXCEEDED` envelope once cumulative bytes exceed the tightest limit.
 */
export class QuotaByteCountingTransform extends Transform {
  private readonly tightest: QuotaStreamLimitCandidate | undefined;
  private readonly billing: BillingContext | undefined;
  private readonly resource: QuotaResource;
  private readonly parentHealth: ParentQuotaHealth;
  private bytesForwarded = 0n;

  constructor(options: QuotaStreamTransformOptions) {
    super();
    this.billing = options.billing;
    this.resource = options.resource ?? 'storage';
    this.parentHealth = options.parentHealth ?? 'healthy';
    if (options.candidates.length > 0) {
      let best = options.candidates[0]!;
      for (let i = 1; i < options.candidates.length; i += 1) {
        if (options.candidates[i]!.limit < best.limit) {
          best = options.candidates[i]!;
        }
      }
      this.tightest = best;
    }
  }

  get totalBytes(): bigint {
    return this.bytesForwarded;
  }

  override _transform(
    chunk: Buffer | Uint8Array | string,
    encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    const byteLength = Buffer.isBuffer(chunk)
      ? BigInt(chunk.byteLength)
      : chunk instanceof Uint8Array
        ? BigInt(chunk.byteLength)
        : BigInt(Buffer.byteLength(chunk, encoding));
    const projected = this.bytesForwarded + byteLength;
    if (
      this.billing?.fundingClass !== 'platform_system' &&
      this.tightest !== undefined &&
      projected > this.tightest.limit
    ) {
      callback(
        new ErrorEnvelopeError(
          createQuotaExceededEnvelope({
            scopeType: this.billing ? 'project' : 'installation',
            ...(this.billing ? { scopeId: this.billing.projectId } : {}),
            resource: this.resource,
            metric: this.tightest.metric,
            window: this.tightest.window,
            effectiveLimit: this.tightest.limit.toString(),
            settled: projected.toString(),
            held: '0',
            available: '0',
            resetsAt: 'never',
            parentHealth: this.parentHealth,
            retryable: false,
            recoveryActions: ['reduce_payload_size', 'request_limit_increase'],
          }),
        ),
      );
      return;
    }
    this.bytesForwarded = projected;
    callback(null, chunk);
  }
}

// ─── Gauge receipt tracker (credits on delete / shrink overwrite) ─────────────

interface TrackedReceiptState {
  readonly receiptId: string;
  correctionEpoch: number;
  remainingFemto: bigint;
}

interface KeyReceiptAllocation {
  readonly receipt: TrackedReceiptState;
  amountFemto: bigint;
}

class GaugeReceiptTracker {
  private readonly entries = new Map<string, KeyReceiptAllocation[]>();

  record(
    key: string,
    receipt: { receiptId: string; correctionEpoch: number },
    amountFemto: bigint,
  ): void {
    if (amountFemto <= 0n) {
      return;
    }
    const state: TrackedReceiptState = {
      receiptId: receipt.receiptId,
      correctionEpoch: receipt.correctionEpoch,
      remainingFemto: amountFemto,
    };
    const list = this.entries.get(key) ?? [];
    list.push({ receipt: state, amountFemto });
    this.entries.set(key, list);
  }

  recordShared(
    keys: readonly string[],
    receipt: { receiptId: string; correctionEpoch: number },
    totalAmountFemto: bigint,
    perKeyAmountFemto = 1n,
  ): void {
    if (totalAmountFemto <= 0n || keys.length === 0) {
      return;
    }
    const state: TrackedReceiptState = {
      receiptId: receipt.receiptId,
      correctionEpoch: receipt.correctionEpoch,
      remainingFemto: totalAmountFemto,
    };
    for (const key of keys) {
      const list = this.entries.get(key) ?? [];
      list.push({ receipt: state, amountFemto: perKeyAmountFemto });
      this.entries.set(key, list);
    }
  }

  async credit(
    engine: QuotaGovernanceEngine,
    key: string,
    creditAmountFemto: bigint | 'all',
    reason: string,
  ): Promise<bigint> {
    const list = this.entries.get(key);
    if (!list || list.length === 0) {
      return 0n;
    }
    let remainingToCredit = creditAmountFemto;
    let totalCredited = 0n;

    while (list.length > 0) {
      if (remainingToCredit !== 'all' && remainingToCredit <= 0n) {
        break;
      }
      const alloc = list[list.length - 1]!;
      const availableOnAlloc =
        alloc.amountFemto < alloc.receipt.remainingFemto
          ? alloc.amountFemto
          : alloc.receipt.remainingFemto;
      if (availableOnAlloc <= 0n) {
        list.pop();
        continue;
      }
      const delta =
        remainingToCredit === 'all' || remainingToCredit >= availableOnAlloc
          ? availableOnAlloc
          : remainingToCredit;
      try {
        const res = await engine.applyReceiptCorrection({
          receiptId: alloc.receipt.receiptId,
          correctionId: randomUUID(),
          expectedCorrectionEpoch: alloc.receipt.correctionEpoch,
          signedDeltaFemto: -delta,
          reason,
        });
        alloc.receipt.correctionEpoch = res.receipt.correctionEpoch;
      } catch {
        // Best-effort credit: never fail delete or shrink if receipt aged out or CAS raced.
      }
      alloc.amountFemto -= delta;
      alloc.receipt.remainingFemto -= delta;
      totalCredited += delta;
      if (remainingToCredit !== 'all') {
        remainingToCredit -= delta;
      }
      if (alloc.amountFemto <= 0n) {
        list.pop();
      }
    }

    if (list.length === 0) {
      this.entries.delete(key);
    }
    return totalCredited;
  }
}

const gaugeReceiptTrackers = new WeakMap<QuotaGovernanceEngine, GaugeReceiptTracker>();

export function getGaugeReceiptTracker(engine: QuotaGovernanceEngine): GaugeReceiptTracker {
  let tracker = gaugeReceiptTrackers.get(engine);
  if (!tracker) {
    tracker = new GaugeReceiptTracker();
    gaugeReceiptTrackers.set(engine, tracker);
  }
  return tracker;
}

export function buildGaugeTrackerKey(
  billing: BillingContext,
  metric: QuotaMetric,
  objectKey: string,
): string {
  return `${billing.installationId}|${billing.tenantId}|${billing.projectId}|${metric}|${objectKey}`;
}

export interface AccountingCapabilityLike {
  readonly surface: QuotaResource;
  readonly metric: QuotaMetric;
  readonly supportsHardEnforcement: boolean;
  readonly reason?: string;
}

/**
 * Validate `adapter.getAccountingCapabilities?.()` when a hard policy is active.
 */
export function assertHardCapabilitySupported(
  adapter: { readonly getAccountingCapabilities?: () => readonly AccountingCapabilityLike[] },
  resource: QuotaResource,
  metric: QuotaMetric,
): void {
  if (typeof adapter.getAccountingCapabilities !== 'function') {
    return;
  }
  const caps = adapter.getAccountingCapabilities();
  const match = caps.find((c) => c.surface === resource && c.metric === metric);
  if (match && !match.supportsHardEnforcement) {
    throw new ErrorEnvelopeError(
      createErrorEnvelope('KB_QUOTA_CAPABILITY_UNSUPPORTED', {
        details: {
          resource,
          metric,
          adapter: resource,
          capability: match.reason ?? 'hard_enforcement',
        },
      }),
    );
  }
}

// ─── Engine-to-docs association (prevents nested SQLite transactions) ────────

const engineDocsMap = new WeakMap<QuotaGovernanceEngine, object>();

export function registerEngineDocs(
  engine: QuotaGovernanceEngine,
  docs: object,
): void {
  engineDocsMap.set(engine, docs);
}

export function isSameEngineDocs(
  engine: QuotaGovernanceEngine | undefined,
  docs: object | undefined,
): boolean {
  if (!engine || !docs) {
    return false;
  }
  return engineDocsMap.get(engine) === docs;
}

export interface EnforceBurstLimitInput {
  readonly engine: QuotaGovernanceEngine;
  readonly billing: BillingContext;
  readonly resource: QuotaResource;
  readonly metric: QuotaMetric;
  readonly limit: number;
  readonly cost?: number;
  readonly nowMs?: number;
}

function billingScopeKey(billing: BillingContext): {
  scopeType: QuotaScopeType;
  scopeId: string;
  scopeKey: string;
} {
  const scopeType: QuotaScopeType =
    billing.projectId === '_platform' || billing.projectId === '_org'
      ? 'tenant'
      : 'project';
  const scopeId = scopeType === 'tenant' ? billing.tenantId : billing.projectId;
  return {
    scopeType,
    scopeId,
    scopeKey: buildScopeKey({
      installationId: billing.installationId,
      tenantId: billing.tenantId,
      projectId: billing.projectId,
      scopeType,
      scopeId,
    }),
  };
}

/**
 * Enforce a Class-C per-minute burst limit via `QuotaGovernanceEngine.checkBurstLimit`.
 * Bypasses when `billing.fundingClass === 'platform_system'`.
 */
export async function enforceBurstLimit(
  input: EnforceBurstLimitInput,
): Promise<void> {
  if (input.billing.fundingClass === 'platform_system') {
    return;
  }
  const { scopeType, scopeId, scopeKey } = billingScopeKey(input.billing);
  const result = await input.engine.checkBurstLimit({
    scopeKey,
    resource: input.resource,
    metric: input.metric,
    limit: input.limit,
    cost: input.cost ?? 1,
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  });
  if (!result.allowed) {
    throw new ErrorEnvelopeError(
      createQuotaExceededEnvelope({
        scopeType,
        scopeId,
        resource: input.resource,
        metric: input.metric,
        window: 'minute',
        effectiveLimit: String(result.limit),
        settled: String(result.current),
        held: '0',
        available: '0',
        resetsAt: result.resetsAt,
        parentHealth: 'healthy',
        retryable: false,
        recoveryActions: ['wait_for_window_reset', 'request_limit_increase'],
      }),
    );
  }
}

export interface RunWithNotifierQuotaInput {
  readonly engine: QuotaGovernanceEngine;
  readonly billing: BillingContext;
  readonly execute: () => Promise<void>;
  readonly verifyActiveCredential?: () => CredentialCheckResult | Promise<CredentialCheckResult>;
  readonly nowMs?: number;
}

/**
 * Reserve, dispatch, and settle 1 `notifier.deliveries` unit around `execute()`.
 * Completely bypassed when `billing.fundingClass === 'platform_system'`.
 */
export async function runWithNotifierQuota(
  input: RunWithNotifierQuotaInput,
): Promise<void> {
  if (input.billing.fundingClass === 'platform_system') {
    await input.execute();
    return;
  }
  const admission = await input.engine.admitAndReserve({
    billing: input.billing,
    resource: 'notifier',
    metric: 'notifier.deliveries',
    requestedHoldFemto: 1n,
    pricingRevision: 'builtin',
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  });
  const reservation = admission.reservation;
  if (!reservation) {
    await input.execute();
    return;
  }

  let dispatched = false;
  let ownerEpoch = reservation.ownerEpoch;
  let attemptEpoch = reservation.activeAttemptEpoch;
  try {
    const dispatchRes = await input.engine.authorizeDispatchAttempt({
      reservationId: reservation.reservationId,
      expectedOwnerEpoch: ownerEpoch,
      expectedAttemptEpoch: attemptEpoch,
      isRetry: false,
      ...(input.verifyActiveCredential
        ? { verifyActiveCredential: input.verifyActiveCredential }
        : {}),
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    });
    dispatched = true;
    ownerEpoch = dispatchRes.ownerEpoch;
    attemptEpoch = dispatchRes.activeAttemptEpoch;

    await input.execute();

    await input.engine.settleReservation({
      reservationId: reservation.reservationId,
      expectedState: 'dispatched',
      expectedOwnerEpoch: ownerEpoch,
      expectedAttemptEpoch: attemptEpoch,
      settledFemto: 1n,
      usageStatus: 'verified',
      ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
    });
  } catch (err) {
    if (!dispatched) {
      await input.engine.releaseZeroLiability(
        reservation.reservationId,
        attemptEpoch,
        err instanceof Error ? err.message : 'pre_dispatch_error',
        input.nowMs,
      );
    } else {
      await input.engine.markPendingReconciliation(
        reservation.reservationId,
        attemptEpoch,
        err instanceof Error ? err.message : 'post_dispatch_error',
        input.nowMs,
      );
    }
    throw err;
  }
}

// ─── Model allowlist helpers ─────────────────────────────────────────────────

export interface ModelAllowlistCheckResult {
  readonly isObjectAllowlist: boolean;
  readonly allowedModels?: readonly string[];
}

/**
 * Inspect `permissions.platform.llm` and fail closed immediately when an object
 * allowlist declares `models: []`.
 */
export function inspectLlmModelAllowlist(
  permissions: PermissionSpec,
  pluginId: string,
): ModelAllowlistCheckResult {
  const llmPerm = permissions.platform?.llm;
  if (!llmPerm) {
    throw new PermissionError("Platform service 'llm' access denied", {
      plugin: pluginId,
      permission: 'platform.llm',
    });
  }
  if (typeof llmPerm === 'object') {
    const allowedModels = (llmPerm as { models?: string[] }).models;
    if (allowedModels !== undefined) {
      if (allowedModels.length === 0) {
        throw new PermissionError(
          'LLM model allowlist is empty; no models permitted',
          { plugin: pluginId, permission: 'platform.llm' },
        );
      }
      return { isObjectAllowlist: true, allowedModels };
    }
  }
  return { isObjectAllowlist: false };
}

/**
 * Enforce `PermissionSpec` model allowlist strictly:
 * - Rejects empty `models: []`.
 * - Rejects `'default'` placeholder for object allowlists (0 upstream calls).
 * - Rejects omitted model when object allowlist is active unless `pinnedModel`
 *   was resolved to an explicit allowed model.
 * - Rejects any model absent from `allowedModels`.
 */
export function assertAllowedModel(
  allowlist: ModelAllowlistCheckResult,
  requestedModel: string | undefined,
  pluginId: string,
  pinnedModel?: string,
): string | undefined {
  if (!allowlist.isObjectAllowlist || !allowlist.allowedModels) {
    return requestedModel ?? pinnedModel;
  }
  const effectiveModel = requestedModel ?? pinnedModel;
  if (!effectiveModel || effectiveModel === 'default') {
    throw new PermissionError(
      `LLM model '${effectiveModel ?? 'default'}' is rejected for object model allowlist. Permitted: ${allowlist.allowedModels.join(', ')}`,
      { plugin: pluginId, permission: 'platform.llm' },
    );
  }
  if (!allowlist.allowedModels.includes(effectiveModel)) {
    throw new PermissionError(
      `LLM model '${effectiveModel}' not allowed. Permitted: ${allowlist.allowedModels.join(', ')}`,
      { plugin: pluginId, permission: 'platform.llm' },
    );
  }
  return effectiveModel;
}

// ─── ImmutableLLMExecutionBinding & wrapLlmWithQuota ─────────────────────────

export interface QuotaLLMOptions {
  readonly engine: QuotaGovernanceEngine;
  readonly billing: BillingContext;
  readonly permissions: PermissionSpec;
  readonly pluginId: string;
  readonly pricingRevision?: string;
  readonly provider?: string;
  readonly pinnedModel?: string;
  readonly isPriced?: boolean;
  readonly mode?: 'hard' | 'warn';
  readonly defaultMaxTokens?: number;
  readonly defaultExecution?: LLMExecutionPolicy;
  readonly privacyConfig?: PIIRedactionConfig;
  readonly analytics?: IAnalytics;
  readonly analyticsPricing?: UsagePricingConfig;
  readonly rates?: HardInputCeilingParams['rates'];
  readonly brokerWait?: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly usesQueuedLlm?: boolean;
  readonly verifyActiveCredential?: () => CredentialCheckResult | Promise<CredentialCheckResult>;
  readonly computeSettledFemto?: (
    response: LLMResponse | undefined,
    usage: Partial<CanonicalUsageRecord>,
    ceilingFemto: bigint,
  ) => bigint;
  readonly logger?: {
    warn(msg: string, meta?: Record<string, unknown>): void;
  };
  readonly now?: () => number;
}

const ZERO_RATES: HardInputCeilingParams['rates'] = {
  uncachedInputFemtoPerToken: 0n,
  visibleOutputFemtoPerToken: 0n,
};

type RouterLike = Partial<ILLMRouter>;

function isRouterLike(adapter: ILLM): adapter is ILLM & RouterLike {
  const candidate = adapter as unknown as Record<string, unknown>;
  return (
    typeof candidate.resolveAdapter === 'function' ||
    typeof candidate.getConfiguredTier === 'function'
  );
}

export function inferAdapterProviderKey(adapter: unknown): string | undefined {
  if (!adapter || typeof adapter !== 'object') {
    return undefined;
  }
  const obj = adapter as { provider?: unknown; adapterId?: unknown; constructor?: { name?: string } };
  for (const candidate of [obj.provider, obj.adapterId]) {
    if (typeof candidate === 'string') {
      const cleaned = candidate
        .trim()
        .toLowerCase()
        .replace(/^@[^/]+\/adapters-/, '')
        .replace(/^adapters-/, '');
      if (cleaned && cleaned !== 'default' && cleaned !== 'unknown' && cleaned !== '*') {
        return cleaned;
      }
    }
  }
  const ctorName = obj.constructor?.name?.toLowerCase() ?? '';
  if (ctorName.includes('vibeproxy')) { return 'vibeproxy'; }
  if (ctorName.includes('openai')) { return 'openai'; }
  if (ctorName.includes('ollama')) { return 'ollama'; }
  if (ctorName.includes('anthropic')) { return 'anthropic'; }
  if (ctorName.includes('gemini')) { return 'gemini'; }
  return undefined;
}

function buildCanonicalUsageFromResponse(
  response: LLMResponse,
  fallbackProvider: string,
  fallbackModel: string,
  pricingRevision: string,
): CanonicalUsageRecord {
  const existing = (response as { canonicalUsage?: CanonicalUsageRecord }).canonicalUsage
    ?? (response.usage?.providerUsage?.canonicalUsage as CanonicalUsageRecord | undefined);
  if (existing && typeof existing === 'object' && typeof existing.usageStatus === 'string') {
    return existing;
  }
  const usage = response.usage ?? { promptTokens: 0, completionTokens: 0 };
  const parsedCost = parseProviderCostUsdToFemto(response.costUsd as string | number | undefined);
  const disjoint = normalizeDisjointLlmUsage({
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    billablePromptTokens: usage.billablePromptTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    cacheWrite5mTokens: (usage as { cacheWrite5mTokens?: number }).cacheWrite5mTokens,
    cacheWrite1hTokens: (usage as { cacheWrite1hTokens?: number }).cacheWrite1hTokens,
    reasoningTokens:
      (usage as { reasoningTokens?: number; reasoningOutputTokens?: number }).reasoningTokens ??
      (usage as { reasoningOutputTokens?: number }).reasoningOutputTokens,
    providerUsage: usage.providerUsage as Record<string, unknown> | undefined,
  });
  return {
    provider: fallbackProvider,
    model: response.model || fallbackModel,
    inputTokens: disjoint.uncachedInputTokens,
    cachedReadTokens: disjoint.cachedReadTokens,
    cacheWrite5mTokens: disjoint.cacheWrite5mTokens,
    cacheWrite1hTokens: disjoint.cacheWrite1hTokens,
    outputTokens: disjoint.visibleOutputTokens,
    reasoningOutputTokens: disjoint.reasoningOutputTokens,
    ...(parsedCost !== undefined ? { providerCostUsd: parsedCost.costUsdString } : {}),
    pricingSource: parsedCost !== undefined ? 'provider' : 'config',
    pricingRevision,
    usageStatus: 'verified',
  };
}

function computeUsageFemto(
  usage: Partial<CanonicalUsageRecord>,
  rates: HardInputCeilingParams['rates'],
): bigint {
  const inputTokens = BigInt(Math.max(0, usage.inputTokens ?? 0));
  const cachedRead = BigInt(Math.max(0, usage.cachedReadTokens ?? 0));
  const cacheWrite5m = BigInt(Math.max(0, usage.cacheWrite5mTokens ?? 0));
  const cacheWrite1h = BigInt(Math.max(0, usage.cacheWrite1hTokens ?? 0));
  const outputTokens = BigInt(Math.max(0, usage.outputTokens ?? 0));
  const reasoningTokens = BigInt(Math.max(0, usage.reasoningOutputTokens ?? 0));

  return (
    inputTokens * rates.uncachedInputFemtoPerToken +
    cachedRead * (rates.cacheReadFemtoPerToken ?? rates.uncachedInputFemtoPerToken) +
    cacheWrite5m * (rates.cacheWrite5mFemtoPerToken ?? rates.uncachedInputFemtoPerToken) +
    cacheWrite1h * (rates.cacheWrite1hFemtoPerToken ?? rates.uncachedInputFemtoPerToken) +
    outputTokens * rates.visibleOutputFemtoPerToken +
    reasoningTokens * (rates.reasoningOutputFemtoPerToken ?? rates.visibleOutputFemtoPerToken)
  );
}

/**
 * Immutable resolved LLM execution binding carrying a pinned wrapper chain:
 *   allowlist -> defaults -> PIIRedactionLLM -> Quota(tx1 -> wait -> tx_dispatch -> IO -> tx2) -> AnalyticsLLM
 */
export interface ImmutableLLMExecutionBinding extends ILLM {
  readonly model?: string;
  readonly billing: BillingContext;
}

/**
 * Wrap an `ILLM` (or `ILLM & ILLMRouter`) with the full ADR-0075 Rev 10 chain.
 */
function resolveEffectiveLlmPricing(params: {
  rawAdapter: ILLM;
  requestedModel?: string;
  pinnedModel?: string;
  explicitRates?: HardInputCeilingParams['rates'];
  analyticsPricing?: UsagePricingConfig;
  explicitIsPriced?: boolean;
  explicitPricingRevision?: string;
}): {
  model: string;
  rates: HardInputCeilingParams['rates'] | undefined;
  isPriced: boolean;
  pricingRevision: string;
} {
  let effectiveModel: string | undefined;
  if (params.requestedModel && params.requestedModel !== 'default') {
    effectiveModel = params.requestedModel;
  } else if (params.pinnedModel && params.pinnedModel !== 'default') {
    effectiveModel = params.pinnedModel;
  } else if (isRouterLike(params.rawAdapter) && typeof params.rawAdapter.resolve === 'function') {
    try {
      const resolved = params.rawAdapter.resolve();
      if (resolved?.model && resolved.model !== 'default') {
        effectiveModel = resolved.model;
      }
    } catch {
      // Ignore router probe errors; fall back to requested/pinned model.
    }
  }
  const model = effectiveModel ?? params.requestedModel ?? params.pinnedModel ?? 'unknown';

  if (params.explicitRates !== undefined) {
    return {
      model,
      rates: params.explicitRates,
      isPriced: params.explicitIsPriced ?? true,
      pricingRevision: params.explicitPricingRevision ?? 'builtin',
    };
  }

  const resolvedRates = resolveLlmFemtoRates(
    model === 'unknown' || model === 'default' ? undefined : model,
    params.analyticsPricing,
  );
  if (resolvedRates.isPriced) {
    return {
      model,
      rates: {
        uncachedInputFemtoPerToken: resolvedRates.uncachedInputFemtoPerToken,
        visibleOutputFemtoPerToken: resolvedRates.visibleOutputFemtoPerToken,
        ...(resolvedRates.cacheReadFemtoPerToken !== undefined
          ? { cacheReadFemtoPerToken: resolvedRates.cacheReadFemtoPerToken }
          : {}),
      },
      isPriced: params.explicitIsPriced ?? true,
      pricingRevision: params.explicitPricingRevision ?? resolvedRates.pricingSource,
    };
  }

  return {
    model,
    rates: undefined,
    isPriced: false,
    pricingRevision: params.explicitPricingRevision ?? 'unknown',
  };
}

async function resolveEffectiveLlmPricingWithCatalog(params: {
  engine: QuotaGovernanceEngine;
  billing: BillingContext;
  provider: string;
  rawAdapter: ILLM;
  requestedModel?: string;
  pinnedModel?: string;
  explicitRates?: HardInputCeilingParams['rates'];
  analyticsPricing?: UsagePricingConfig;
  explicitIsPriced?: boolean;
  explicitPricingRevision?: string;
  forceRefresh?: boolean;
}): Promise<{
  model: string;
  rates: HardInputCeilingParams['rates'] | undefined;
  isPriced: boolean;
  pricingRevision: string;
  pricingDecision?: PricingDecision;
}> {
  const base = resolveEffectiveLlmPricing(params);
  if (params.explicitRates !== undefined || params.billing.fundingClass === 'platform_system') {
    return base;
  }
  const catalog = params.engine.getPricingCatalog(params.billing.installationId);
  const decision = await catalog.resolve({
    resource: 'llm',
    providerKey: params.provider,
    model: base.model === 'unknown' ? '' : base.model,
    ...(params.forceRefresh ? { forceRefresh: true } : {}),
  });
  if (!decision.isPriced) {
    return {
      model: base.model,
      rates: undefined,
      isPriced: params.explicitIsPriced ?? false,
      pricingRevision: decision.catalogRevision,
      pricingDecision: decision,
    };
  }
  const rates: HardInputCeilingParams['rates'] = {
    uncachedInputFemtoPerToken: decision.isFree
      ? 0n
      : BigInt(decision.ratesFemto.uncachedInputFemtoPerToken),
    visibleOutputFemtoPerToken: decision.isFree
      ? 0n
      : BigInt(decision.ratesFemto.visibleOutputFemtoPerToken),
    cacheReadFemtoPerToken: decision.isFree
      ? 0n
      : BigInt(decision.ratesFemto.cacheReadFemtoPerToken),
    cacheWrite5mFemtoPerToken: decision.isFree
      ? 0n
      : BigInt(decision.ratesFemto.cacheWrite5mFemtoPerToken),
    cacheWrite1hFemtoPerToken: decision.isFree
      ? 0n
      : BigInt(decision.ratesFemto.cacheWrite1hFemtoPerToken),
    reasoningOutputFemtoPerToken: decision.isFree
      ? 0n
      : BigInt(decision.ratesFemto.reasoningOutputFemtoPerToken),
  };
  return {
    model: base.model,
    rates,
    isPriced: params.explicitIsPriced ?? true,
    pricingRevision: decision.catalogRevision,
    pricingDecision: decision,
  };
}

interface StreamUsagePayload {
  promptTokens?: number;
  completionTokens?: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  reasoningTokens?: number;
  cachedReadTokens?: number;
  promptIncludesCacheRead?: boolean;
  completionIncludesReasoning?: boolean;
  costUsd?: number | string;
  providerUsage?: Record<string, unknown>;
}

function buildCanonicalUsageFromStreamUsage(
  captured: StreamUsagePayload,
  fallbackProvider: string,
  fallbackModel: string,
  pricingRevision: string,
  isPriced: boolean,
): CanonicalUsageRecord {
  const existing = captured.providerUsage?.canonicalUsage as CanonicalUsageRecord | undefined;
  if (existing && typeof existing === 'object' && typeof existing.usageStatus === 'string') {
    return existing;
  }
  const parsedCost = parseProviderCostUsdToFemto(captured.costUsd);
  const disjoint = normalizeDisjointLlmUsage({
    promptTokens: captured.promptTokens ?? captured.inputTokens,
    completionTokens: captured.completionTokens ?? captured.outputTokens,
    cacheReadTokens: captured.cacheReadTokens ?? captured.cachedReadTokens,
    cacheWriteTokens: captured.cacheWriteTokens,
    cacheWrite5mTokens: captured.cacheWrite5mTokens,
    cacheWrite1hTokens: captured.cacheWrite1hTokens,
    reasoningTokens: captured.reasoningTokens,
    promptIncludesCacheRead: captured.promptIncludesCacheRead,
    completionIncludesReasoning: captured.completionIncludesReasoning,
    providerUsage: captured.providerUsage,
  });
  return {
    provider: fallbackProvider,
    model: fallbackModel,
    inputTokens: disjoint.uncachedInputTokens,
    cachedReadTokens: disjoint.cachedReadTokens,
    cacheWrite5mTokens: disjoint.cacheWrite5mTokens,
    cacheWrite1hTokens: disjoint.cacheWrite1hTokens,
    outputTokens: disjoint.visibleOutputTokens,
    reasoningOutputTokens: disjoint.reasoningOutputTokens,
    ...(parsedCost !== undefined ? { providerCostUsd: parsedCost.costUsdString } : {}),
    pricingSource: parsedCost !== undefined ? 'provider' : (isPriced ? 'config' : 'unknown'),
    pricingRevision,
    usageStatus: 'verified',
  };
}

function computeSettledFemtoAmount(params: {
  response: LLMResponse | undefined;
  canonicalUsage: Partial<CanonicalUsageRecord>;
  ceilingFemto: bigint;
  rates: HardInputCeilingParams['rates'] | undefined;
  pricingDecision?: PricingDecision;
  fallbackFemtoPerToken?: bigint;
  computeSettledFemto?: QuotaLLMOptions['computeSettledFemto'];
}): { settledFemto: bigint; effectiveSource?: CanonicalUsageRecord['pricingSource']; reportedProviderCostFemto?: string } {
  if (params.computeSettledFemto) {
    return {
      settledFemto: params.computeSettledFemto(params.response, params.canonicalUsage, params.ceilingFemto),
    };
  }
  if (params.pricingDecision) {
    const disjoint = normalizeDisjointLlmUsage({
      promptTokens: params.canonicalUsage.inputTokens,
      cacheReadTokens: params.canonicalUsage.cachedReadTokens,
      cacheWrite5mTokens: params.canonicalUsage.cacheWrite5mTokens,
      cacheWrite1hTokens: params.canonicalUsage.cacheWrite1hTokens,
      completionTokens: params.canonicalUsage.outputTokens,
      reasoningOutputTokens: params.canonicalUsage.reasoningOutputTokens,
      promptIncludesCacheRead: false,
      completionIncludesReasoning: false,
    });
    const calculated = calculateExactPricingChargeFemto({
      decision: params.pricingDecision,
      llmUsage: disjoint,
      providerCostUsd: params.canonicalUsage.providerCostUsd ?? (params.response?.costUsd as string | number | undefined),
    });
    if (
      !params.pricingDecision.isPriced &&
      calculated.effectiveSource !== 'provider' &&
      params.fallbackFemtoPerToken !== undefined &&
      params.fallbackFemtoPerToken > 0n
    ) {
      const total = computeTotalUsageTokens(params.canonicalUsage, 0n);
      return {
        settledFemto: total > 0n ? total * params.fallbackFemtoPerToken : params.ceilingFemto,
        effectiveSource: 'fallback_max',
        ...(calculated.reportedProviderCostFemto !== undefined
          ? { reportedProviderCostFemto: calculated.reportedProviderCostFemto }
          : {}),
      };
    }
    return calculated;
  }
  if (params.canonicalUsage.providerCostUsd !== undefined) {
    try {
      return {
        settledFemto: parseExactDecimalToFemtoUsd(params.canonicalUsage.providerCostUsd, {
          maxFractionalDigits: 15,
          allowZero: true,
        }),
        effectiveSource: 'provider',
      };
    } catch {
      // Fall back to rate calculation if providerCostUsd cannot be parsed.
    }
  }
  if (params.rates) {
    return { settledFemto: computeUsageFemto(params.canonicalUsage, params.rates) };
  }
  if (params.fallbackFemtoPerToken !== undefined && params.fallbackFemtoPerToken > 0n) {
    const u = params.canonicalUsage;
    const totalTokens =
      Math.max(0, u.inputTokens ?? 0) +
      Math.max(0, u.cachedReadTokens ?? 0) +
      Math.max(0, u.cacheWrite5mTokens ?? 0) +
      Math.max(0, u.cacheWrite1hTokens ?? 0) +
      Math.max(0, u.outputTokens ?? 0) +
      Math.max(0, u.reasoningOutputTokens ?? 0);
    if (totalTokens > 0) {
      return { settledFemto: BigInt(totalTokens) * params.fallbackFemtoPerToken };
    }
    return { settledFemto: params.ceilingFemto };
  }
  return { settledFemto: 0n };
}

function computeTotalUsageTokens(
  usage: Partial<CanonicalUsageRecord>,
  fallbackTokens: bigint,
): bigint {
  const sum =
    Math.max(0, usage.inputTokens ?? 0) +
    Math.max(0, usage.cachedReadTokens ?? 0) +
    Math.max(0, usage.cacheWrite5mTokens ?? 0) +
    Math.max(0, usage.cacheWrite1hTokens ?? 0) +
    Math.max(0, usage.outputTokens ?? 0) +
    Math.max(0, usage.reasoningOutputTokens ?? 0);
  return sum > 0 ? BigInt(sum) : fallbackTokens;
}

interface LlmActiveReservation {
  readonly metric: 'llm.tokens' | 'ai.cost_nano_usd';
  readonly reservationId: string;
  readonly holdFemto: bigint;
  readonly fallbackFemtoPerToken?: bigint;
  ownerEpoch: number;
  attemptEpoch: number;
  dispatched: boolean;
}

async function admitLlmDualReservations(params: {
  engine: QuotaGovernanceEngine;
  billing: BillingContext;
  tokenCeiling: bigint;
  costHoldFemto: bigint;
  pricingRevision: string;
  pricingDecision?: PricingDecision;
  model: string;
  provider: string;
  isPriced: boolean;
  fallbackHoldTokens: bigint;
  nowMs: number;
}): Promise<LlmActiveReservation[]> {
  const active: LlmActiveReservation[] = [];
  const tokAdmission = await params.engine.admitAndReserve({
    billing: params.billing,
    resource: 'llm',
    metric: 'llm.tokens',
    requestedHoldFemto: params.tokenCeiling,
    pricingRevision: params.pricingDecision?.catalogRevision ?? params.pricingRevision,
    model: params.model,
    provider: params.provider,
    nowMs: params.nowMs,
  });
  if (tokAdmission.reservation) {
    active.push({
      metric: 'llm.tokens',
      reservationId: tokAdmission.reservation.reservationId,
      holdFemto: BigInt(tokAdmission.reservation.requestedHoldFemto),
      ownerEpoch: tokAdmission.reservation.ownerEpoch,
      attemptEpoch: tokAdmission.reservation.activeAttemptEpoch,
      dispatched: false,
    });
  }

  let costAdmission: Awaited<ReturnType<QuotaGovernanceEngine['admitAndReserve']>>;
  try {
    costAdmission = await params.engine.admitAndReserve({
      billing: params.billing,
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      requestedHoldFemto: params.costHoldFemto,
      pricingRevision: params.pricingDecision?.catalogRevision ?? params.pricingRevision,
      ...(params.pricingDecision ? { pricingDecision: params.pricingDecision } : {}),
      model: params.model,
      provider: params.provider,
      isPriced: params.isPriced,
      ...(params.isPriced ? {} : { fallbackHoldTokens: params.fallbackHoldTokens }),
      nowMs: params.nowMs,
    });
  } catch (costErr) {
    if (tokAdmission.reservation) {
      await params.engine
        .releaseZeroLiability(
          tokAdmission.reservation.reservationId,
          tokAdmission.reservation.activeAttemptEpoch,
          costErr instanceof Error ? costErr.message : 'cost_admission_rejected',
          params.nowMs,
        )
        .catch(() => {});
    }
    throw costErr;
  }

  if (costAdmission.reservation) {
    active.push({
      metric: 'ai.cost_nano_usd',
      reservationId: costAdmission.reservation.reservationId,
      holdFemto: BigInt(costAdmission.reservation.requestedHoldFemto),
      ...(costAdmission.fallbackFemtoPerToken !== undefined
        ? { fallbackFemtoPerToken: costAdmission.fallbackFemtoPerToken }
        : {}),
      ownerEpoch: costAdmission.reservation.ownerEpoch,
      attemptEpoch: costAdmission.reservation.activeAttemptEpoch,
      dispatched: false,
    });
  }

  return active;
}

async function authorizeLlmReservationsDispatch(params: {
  engine: QuotaGovernanceEngine;
  reservations: LlmActiveReservation[];
  isRetry: boolean;
  verifyActiveCredential?: () => CredentialCheckResult | Promise<CredentialCheckResult>;
  nowMs: number;
}): Promise<void> {
  for (const r of params.reservations) {
    const res = await params.engine.authorizeDispatchAttempt({
      reservationId: r.reservationId,
      expectedOwnerEpoch: r.ownerEpoch,
      expectedAttemptEpoch: r.attemptEpoch,
      isRetry: params.isRetry,
      ...(params.verifyActiveCredential ? { verifyActiveCredential: params.verifyActiveCredential } : {}),
      nowMs: params.nowMs,
    });
    r.dispatched = true;
    r.ownerEpoch = res.ownerEpoch;
    r.attemptEpoch = res.activeAttemptEpoch;
  }
}

async function finalizeFailedLlmReservations(params: {
  engine: QuotaGovernanceEngine;
  reservations: readonly LlmActiveReservation[];
  reason: string;
  nowMs: number;
}): Promise<void> {
  for (const r of params.reservations) {
    if (!r.dispatched) {
      await params.engine
        .releaseZeroLiability(r.reservationId, r.attemptEpoch, params.reason, params.nowMs)
        .catch(() => {});
    } else {
      await params.engine
        .markPendingReconciliation(r.reservationId, r.attemptEpoch, params.reason, params.nowMs)
        .catch(() => {});
    }
  }
}

async function safeSettleReservation(params: {
  engine: QuotaGovernanceEngine;
  logger?: QuotaLLMOptions['logger'];
  reservationId: string;
  attemptEpoch: number;
  ownerEpoch: number;
  settledFemto: bigint;
  usageStatus: 'verified' | 'finalized_conservative_ceiling' | 'zero_liability' | 'estimated_warn';
  reportedProviderCostFemto?: string;
  usage: Partial<CanonicalUsageRecord>;
  model: string;
  nowMs: number;
}): Promise<void> {
  try {
    await params.engine.settleReservation({
      reservationId: params.reservationId,
      expectedState: 'dispatched',
      expectedOwnerEpoch: params.ownerEpoch,
      expectedAttemptEpoch: params.attemptEpoch,
      settledFemto: params.settledFemto < 0n ? 0n : params.settledFemto,
      usageStatus: params.usageStatus,
      ...(params.reportedProviderCostFemto !== undefined
        ? { reportedProviderCostFemto: params.reportedProviderCostFemto }
        : {}),
      usage: params.usage,
      nowMs: params.nowMs,
    });
  } catch (settleErr) {
    const reason = settleErr instanceof Error ? settleErr.message : 'post_call_settlement_failed';
    try {
      await params.engine.markPendingReconciliation(
        params.reservationId,
        params.attemptEpoch,
        reason,
        params.nowMs,
      );
    } catch {
      // Best-effort pending reconciliation transition.
    }
    params.logger?.warn('Quota settlement failed after upstream success; returning response to avoid double-billing', {
      reservationId: params.reservationId,
      model: params.model,
      error: reason,
    });
  }
}

export function wrapLlmWithQuota(
  rawAdapter: ILLM,
  options: QuotaLLMOptions,
): ImmutableLLMExecutionBinding & Partial<ILLMRouter> {
  const {
    engine,
    billing,
    permissions,
    pluginId,
    pricingRevision,
    provider: rawProviderOption,
    pinnedModel,
    isPriced,
    mode = 'hard',
    defaultMaxTokens = 4096,
    defaultExecution,
    privacyConfig,
    analytics,
    analyticsPricing,
    rates: explicitRates,
    brokerWait,
    usesQueuedLlm: _usesQueuedLlm = false,
    verifyActiveCredential,
    computeSettledFemto,
    logger,
    now = () => Date.now(),
  } = options;
  const provider =
    rawProviderOption && rawProviderOption !== 'unknown'
      ? rawProviderOption
      : (inferAdapterProviderKey(rawAdapter) ?? '*');
  const delegatesBeforeUpstreamAttempt =
    (rawAdapter as { hasQueuedBroker?: boolean }).hasQueuedBroker === true;

  // Validate permission upfront — returns denied proxy if llm perm absent,
  // throws PermissionError immediately on empty `models: []`.
  if (!permissions.platform?.llm) {
    const denied = new Proxy({} as object, {
      get() {
        throw new PermissionError("Platform service 'llm' access denied", {
          plugin: pluginId,
          permission: 'platform.llm',
        });
      },
    }) as unknown as ImmutableLLMExecutionBinding & Partial<ILLMRouter>;
    return denied;
  }
  const allowlist = inspectLlmModelAllowlist(permissions, pluginId);

  // Layer 5 (innermost): AnalyticsLLM (only when explicitly supplied here)
  const analyticsWrapped: ILLM = analytics
    ? new AnalyticsLLM(rawAdapter, analytics, analyticsPricing)
    : rawAdapter;

  const mergeDefaults = <T extends LLMOptions>(
    opts: T | undefined,
    model: string | undefined,
  ): T => {
    const mergedExecution: LLMExecutionPolicy | undefined = defaultExecution
      ? {
          ...defaultExecution,
          ...(opts?.execution ?? {}),
          ...(defaultExecution.cache || opts?.execution?.cache
            ? { cache: { ...(defaultExecution.cache ?? {}), ...(opts?.execution?.cache ?? {}) } }
            : {}),
          ...(defaultExecution.stream || opts?.execution?.stream
            ? { stream: { ...(defaultExecution.stream ?? {}), ...(opts?.execution?.stream ?? {}) } }
            : {}),
        }
      : opts?.execution;

    return {
      ...(opts ?? ({} as T)),
      ...(model !== undefined ? { model } : {}),
      maxTokens: opts?.maxTokens ?? defaultMaxTokens,
      ...(mergedExecution !== undefined ? { execution: mergedExecution } : {}),
    };
  };

  // Layer 4: Quota governance (tx1 -> permit wait -> tx_dispatch -> I/O -> tx2).
  // Runs INSIDE PIIRedactionLLM so `computeHardInputCeilingFemto` sees the
  // post-redaction request payload!
  const quotaInnerLlm: ILLM = {
    async complete(prompt: string, opts?: LLMOptions): Promise<LLMResponse> {
      let resolvedPricing = await resolveEffectiveLlmPricingWithCatalog({
        engine,
        billing,
        provider,
        rawAdapter,
        requestedModel: opts?.model,
        pinnedModel,
        explicitRates,
        analyticsPricing,
        explicitIsPriced: isPriced,
        explicitPricingRevision: pricingRevision,
      });
      let { model, rates: effectiveRates } = resolvedPricing;
      const pinnedMaxTokens = opts?.maxTokens ?? defaultMaxTokens;
      const payload = {
        prompt,
        ...(opts?.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
      };
      let ceiling = computeHardInputCeilingFemto({
        model,
        provider,
        canonicalSerializedRequest: payload,
        messageCount: opts?.systemPrompt ? 2 : 1,
        pinnedMaxTokens,
        rates: effectiveRates ?? ZERO_RATES,
        mode,
      });
      let tokenCeiling = BigInt(ceiling.inputTokenBound) + BigInt(pinnedMaxTokens);

      if (billing.fundingClass === 'platform_system') {
        return analyticsWrapped.complete(prompt, opts);
      }

      await engine.enforceMatchingPerCallLimits({
        billing,
        resource: 'llm',
        metric: 'llm.max_tokens_per_request',
        value: tokenCeiling,
        nowMs: now(),
      });
      await engine.enforceMatchingBurstLimits({
        billing,
        resource: 'llm',
        metric: 'llm.rpm',
        cost: 1,
        nowMs: now(),
      });

      let activeReservations: LlmActiveReservation[];
      let admitAttempts = 0;
      while (true) {
        try {
          activeReservations = await admitLlmDualReservations({
            engine,
            billing,
            tokenCeiling,
            costHoldFemto: effectiveRates ? ceiling.totalCeilingFemto : 0n,
            pricingRevision: resolvedPricing.pricingRevision,
            ...(resolvedPricing.pricingDecision ? { pricingDecision: resolvedPricing.pricingDecision } : {}),
            model,
            provider,
            isPriced: resolvedPricing.isPriced,
            fallbackHoldTokens: tokenCeiling,
            nowMs: now(),
          });
          break;
        } catch (admitErr) {
          const isRevConflict =
            admitErr instanceof Error &&
            'envelope' in admitErr &&
            (admitErr as { envelope?: { code?: string } }).envelope?.code ===
              'KB_QUOTA_PRICING_REVISION_CONFLICT';
          if (isRevConflict && admitAttempts < 2) {
            admitAttempts++;
            resolvedPricing = await resolveEffectiveLlmPricingWithCatalog({
              engine,
              billing,
              provider,
              rawAdapter,
              requestedModel: opts?.model,
              pinnedModel,
              explicitRates,
              analyticsPricing,
              explicitIsPriced: isPriced,
              explicitPricingRevision: pricingRevision,
              forceRefresh: true,
            });
            ({ model, rates: effectiveRates } = resolvedPricing);
            ceiling = computeHardInputCeilingFemto({
              model,
              provider,
              canonicalSerializedRequest: payload,
              messageCount: opts?.systemPrompt ? 2 : 1,
              pinnedMaxTokens,
              rates: effectiveRates ?? ZERO_RATES,
              mode,
            });
            tokenCeiling = BigInt(ceiling.inputTokenBound) + BigInt(pinnedMaxTokens);
            continue;
          }
          throw admitErr;
        }
      }
      if (activeReservations.length === 0) {
        return analyticsWrapped.complete(prompt, opts);
      }
      const costRes = activeReservations.find((r) => r.metric === 'ai.cost_nano_usd');
      const holdFemto = costRes?.holdFemto ?? 0n;
      const fallbackFemtoPerToken = costRes?.fallbackFemtoPerToken;

      let lastAuthorizedAttempt = 0;
      const beforeUpstreamAttempt: BeforeUpstreamAttempt = async (attempt: number) => {
        if (attempt <= lastAuthorizedAttempt) {
          return;
        }
        await authorizeLlmReservationsDispatch({
          engine,
          reservations: activeReservations,
          isRetry: attempt > 1,
          verifyActiveCredential,
          nowMs: now(),
        });
        lastAuthorizedAttempt = attempt;
      };

      const callOptions: LLMOptions & {
        beforeUpstreamAttempt?: BeforeUpstreamAttempt;
        requireZeroLiabilityForRetry?: boolean;
      } = {
        ...(opts ?? {}),
        beforeUpstreamAttempt,
        requireZeroLiabilityForRetry: true,
      };

      let response: LLMResponse;
      try {
        const runCall = async (): Promise<LLMResponse> => {
          if (!delegatesBeforeUpstreamAttempt) {
            await beforeUpstreamAttempt(1);
          }
          return analyticsWrapped.complete(prompt, callOptions);
        };
        response = brokerWait ? await brokerWait(runCall) : await runCall();
      } catch (err) {
        await finalizeFailedLlmReservations({
          engine,
          reservations: activeReservations,
          reason: err instanceof Error ? err.message : 'llm_call_error',
          nowMs: now(),
        });
        throw err;
      }

      const canonicalUsage = buildCanonicalUsageFromResponse(
        response,
        provider,
        model,
        resolvedPricing.pricingRevision,
      );
      let executedPricingDecision = resolvedPricing.pricingDecision;
      if (
        executedPricingDecision &&
        typeof response.model === 'string' &&
        response.model.trim() &&
        response.model.trim() !== model
      ) {
        const lookedUp = await engine.getPricingCatalog(billing.installationId).resolve({
          resource: 'llm',
          providerKey: provider,
          model: response.model.trim(),
        });
        if (lookedUp.isPriced) {
          executedPricingDecision = lookedUp;
        }
      }
      const settledCostResult = computeSettledFemtoAmount({
        response,
        canonicalUsage,
        ceilingFemto: holdFemto > 0n ? holdFemto : ceiling.totalCeilingFemto,
        rates: effectiveRates,
        pricingDecision: executedPricingDecision,
        fallbackFemtoPerToken,
        computeSettledFemto,
      });
      const settledFemto = settledCostResult.settledFemto;
      const settledUsage = settledCostResult.effectiveSource
        ? { ...canonicalUsage, pricingSource: settledCostResult.effectiveSource }
        : canonicalUsage;
      const settledTokens = computeTotalUsageTokens(canonicalUsage, tokenCeiling);
      const usageStatus =
        !effectiveRates &&
        settledCostResult.effectiveSource !== 'provider' &&
        fallbackFemtoPerToken !== undefined
          ? 'finalized_conservative_ceiling'
          : canonicalUsage.usageStatus;

      for (const r of activeReservations) {
        await safeSettleReservation({
          engine,
          logger,
          reservationId: r.reservationId,
          ownerEpoch: r.ownerEpoch,
          attemptEpoch: r.attemptEpoch,
          settledFemto: r.metric === 'ai.cost_nano_usd' ? settledFemto : settledTokens,
          usageStatus: r.metric === 'ai.cost_nano_usd' ? usageStatus : canonicalUsage.usageStatus,
          ...(r.metric === 'ai.cost_nano_usd' && settledCostResult.reportedProviderCostFemto !== undefined
            ? { reportedProviderCostFemto: settledCostResult.reportedProviderCostFemto }
            : {}),
          usage: settledUsage,
          model,
          nowMs: now(),
        });
      }

      return {
        ...response,
        usage: {
          ...response.usage,
          providerUsage: {
            ...(response.usage?.providerUsage ?? {}),
            canonicalUsage,
          },
        },
      };
    },

    async *stream(prompt: string, opts?: LLMOptions): AsyncIterable<string> {
      let resolvedPricing = await resolveEffectiveLlmPricingWithCatalog({
        engine,
        billing,
        provider,
        rawAdapter,
        requestedModel: opts?.model,
        pinnedModel,
        explicitRates,
        analyticsPricing,
        explicitIsPriced: isPriced,
        explicitPricingRevision: pricingRevision,
      });
      let { model, rates: effectiveRates } = resolvedPricing;
      const pinnedMaxTokens = opts?.maxTokens ?? defaultMaxTokens;
      const payload = {
        prompt,
        ...(opts?.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
      };
      let ceiling = computeHardInputCeilingFemto({
        model,
        provider,
        canonicalSerializedRequest: payload,
        messageCount: opts?.systemPrompt ? 2 : 1,
        pinnedMaxTokens,
        rates: effectiveRates ?? ZERO_RATES,
        mode,
      });
      let tokenCeiling = BigInt(ceiling.inputTokenBound) + BigInt(pinnedMaxTokens);

      if (billing.fundingClass === 'platform_system') {
        yield* analyticsWrapped.stream(prompt, opts);
        return;
      }

      await engine.enforceMatchingPerCallLimits({
        billing,
        resource: 'llm',
        metric: 'llm.max_tokens_per_request',
        value: tokenCeiling,
        nowMs: now(),
      });
      await engine.enforceMatchingBurstLimits({
        billing,
        resource: 'llm',
        metric: 'llm.rpm',
        cost: 1,
        nowMs: now(),
      });

      let activeReservations: LlmActiveReservation[];
      let admitAttempts = 0;
      while (true) {
        try {
          activeReservations = await admitLlmDualReservations({
            engine,
            billing,
            tokenCeiling,
            costHoldFemto: effectiveRates ? ceiling.totalCeilingFemto : 0n,
            pricingRevision: resolvedPricing.pricingRevision,
            ...(resolvedPricing.pricingDecision ? { pricingDecision: resolvedPricing.pricingDecision } : {}),
            model,
            provider,
            isPriced: resolvedPricing.isPriced,
            fallbackHoldTokens: tokenCeiling,
            nowMs: now(),
          });
          break;
        } catch (admitErr) {
          const isRevConflict =
            admitErr instanceof Error &&
            'envelope' in admitErr &&
            (admitErr as { envelope?: { code?: string } }).envelope?.code ===
              'KB_QUOTA_PRICING_REVISION_CONFLICT';
          if (isRevConflict && admitAttempts < 2) {
            admitAttempts++;
            resolvedPricing = await resolveEffectiveLlmPricingWithCatalog({
              engine,
              billing,
              provider,
              rawAdapter,
              requestedModel: opts?.model,
              pinnedModel,
              explicitRates,
              analyticsPricing,
              explicitIsPriced: isPriced,
              explicitPricingRevision: pricingRevision,
              forceRefresh: true,
            });
            ({ model, rates: effectiveRates } = resolvedPricing);
            ceiling = computeHardInputCeilingFemto({
              model,
              provider,
              canonicalSerializedRequest: payload,
              messageCount: opts?.systemPrompt ? 2 : 1,
              pinnedMaxTokens,
              rates: effectiveRates ?? ZERO_RATES,
              mode,
            });
            tokenCeiling = BigInt(ceiling.inputTokenBound) + BigInt(pinnedMaxTokens);
            continue;
          }
          throw admitErr;
        }
      }
      if (activeReservations.length === 0) {
        yield* analyticsWrapped.stream(prompt, opts);
        return;
      }
      const costRes = activeReservations.find((r) => r.metric === 'ai.cost_nano_usd');
      const holdFemto = costRes?.holdFemto ?? 0n;
      const fallbackFemtoPerToken = costRes?.fallbackFemtoPerToken;

      let dispatched = false;
      let lastAuthorizedAttempt = 0;
      const beforeUpstreamAttempt: BeforeUpstreamAttempt = async (attempt: number) => {
        if (attempt <= lastAuthorizedAttempt) {
          return;
        }
        await authorizeLlmReservationsDispatch({
          engine,
          reservations: activeReservations,
          isRetry: attempt > 1,
          verifyActiveCredential,
          nowMs: now(),
        });
        dispatched = true;
        lastAuthorizedAttempt = attempt;
      };

      let capturedUsage: StreamUsagePayload | undefined;
      const prevMeta = (opts?.metadata ?? {}) as Record<string, unknown>;
      const prevOnUsage =
        typeof prevMeta.onUsage === 'function'
          ? (prevMeta.onUsage as (u: unknown) => void)
          : typeof (opts as { onUsage?: unknown } | undefined)?.onUsage === 'function'
            ? (opts as { onUsage: (u: unknown) => void }).onUsage
            : undefined;
      const onUsageHandler = (u: unknown): void => {
        if (u && typeof u === 'object') {
          capturedUsage = u as StreamUsagePayload;
        }
        prevOnUsage?.(u);
      };

      const metadataWithOnUsage: NonNullable<LLMOptions['metadata']> & {
        onUsage: (u: unknown) => void;
      } = {
        ...prevMeta,
        onUsage: onUsageHandler,
      };
      const callOptions: LLMOptions & {
        beforeUpstreamAttempt?: BeforeUpstreamAttempt;
        requireZeroLiabilityForRetry?: boolean;
        onUsage?: (u: unknown) => void;
      } = {
        ...(opts ?? {}),
        metadata: metadataWithOnUsage,
        onUsage: onUsageHandler,
        beforeUpstreamAttempt,
        requireZeroLiabilityForRetry: true,
      };

      let streamFailed = false;
      try {
        if (brokerWait) {
          type StreamEvent =
            | { readonly type: 'chunk'; readonly value: string }
            | { readonly type: 'done' }
            | { readonly type: 'error'; readonly error: unknown };
          const queuedEvents: StreamEvent[] = [];
          const waitState: { resolve: ((event: StreamEvent) => void) | null } = { resolve: null };
          const ackState: { fn: (() => void) | null } = { fn: null };
          let consumerAborted = false;

          const deliver = (event: StreamEvent): void => {
            if (waitState.resolve) {
              const fn = waitState.resolve;
              waitState.resolve = null;
              fn(event);
            } else {
              queuedEvents.push(event);
            }
          };

          const nextEvent = (): Promise<StreamEvent> => {
            if (queuedEvents.length > 0) {
              return Promise.resolve(queuedEvents.shift()!);
            }
            return new Promise<StreamEvent>((resolve) => {
              waitState.resolve = resolve;
            });
          };

          // Hold `brokerWait` permit across the entire stream iteration.
          const brokerPromise = brokerWait(async () => {
            if (!delegatesBeforeUpstreamAttempt) {
              await beforeUpstreamAttempt(1);
            }
            const iter = analyticsWrapped.stream(prompt, callOptions)[Symbol.asyncIterator]();
            try {
              while (!consumerAborted) {
                const step = await iter.next();
                if (step.done || consumerAborted) {
                  break;
                }
                await new Promise<void>((resolveAck) => {
                  ackState.fn = resolveAck;
                  deliver({ type: 'chunk', value: step.value });
                });
              }
            } finally {
              if (consumerAborted && typeof iter.return === 'function') {
                await iter.return().catch(() => {});
              }
            }
          });
          brokerPromise.then(
            () => deliver({ type: 'done' }),
            (error: unknown) => deliver({ type: 'error', error }),
          );

          try {
            while (true) {
              const event = await nextEvent();
              if (event.type === 'done') {
                break;
              }
              if (event.type === 'error') {
                throw event.error;
              }
              yield event.value;
              const ack = ackState.fn;
              ackState.fn = null;
              ack?.();
            }
          } finally {
            consumerAborted = true;
            const ack = ackState.fn;
            ackState.fn = null;
            ack?.();
            await brokerPromise.catch(() => {});
          }
        } else {
          if (!delegatesBeforeUpstreamAttempt) {
            await beforeUpstreamAttempt(1);
          }
          yield* analyticsWrapped.stream(prompt, callOptions);
        }
      } catch (err) {
        streamFailed = true;
        await finalizeFailedLlmReservations({
          engine,
          reservations: activeReservations,
          reason: err instanceof Error ? err.message : 'stream_error',
          nowMs: now(),
        });
        throw err;
      } finally {
        if (!streamFailed && dispatched) {
          if (capturedUsage) {
            const canonicalUsage = buildCanonicalUsageFromStreamUsage(
              capturedUsage,
              provider,
              model,
              resolvedPricing.pricingRevision,
              resolvedPricing.isPriced,
            );
            const settledCostResult = computeSettledFemtoAmount({
              response: undefined,
              canonicalUsage,
              ceilingFemto: holdFemto > 0n ? holdFemto : ceiling.totalCeilingFemto,
              rates: effectiveRates,
              pricingDecision: resolvedPricing.pricingDecision,
              fallbackFemtoPerToken,
              computeSettledFemto,
            });
            const settledFemto = settledCostResult.settledFemto;
            const settledUsage = settledCostResult.effectiveSource
              ? { ...canonicalUsage, pricingSource: settledCostResult.effectiveSource }
              : canonicalUsage;
            const settledTokens = computeTotalUsageTokens(canonicalUsage, tokenCeiling);
            const usageStatus =
              !effectiveRates &&
              settledCostResult.effectiveSource !== 'provider' &&
              fallbackFemtoPerToken !== undefined
                ? 'finalized_conservative_ceiling'
                : canonicalUsage.usageStatus;
            for (const r of activeReservations) {
              await safeSettleReservation({
                engine,
                logger,
                reservationId: r.reservationId,
                ownerEpoch: r.ownerEpoch,
                attemptEpoch: r.attemptEpoch,
                settledFemto: r.metric === 'ai.cost_nano_usd' ? settledFemto : settledTokens,
                usageStatus: r.metric === 'ai.cost_nano_usd' ? usageStatus : canonicalUsage.usageStatus,
                ...(r.metric === 'ai.cost_nano_usd' && settledCostResult.reportedProviderCostFemto !== undefined
                  ? { reportedProviderCostFemto: settledCostResult.reportedProviderCostFemto }
                  : {}),
                usage: settledUsage,
                model,
                nowMs: now(),
              });
            }
          } else {
            const effectiveCeiling = holdFemto > 0n ? holdFemto : ceiling.totalCeilingFemto;
            const settledFemto = computeSettledFemto
              ? computeSettledFemto(undefined, { provider, model }, effectiveCeiling)
              : effectiveCeiling;
            for (const r of activeReservations) {
              await safeSettleReservation({
                engine,
                logger,
                reservationId: r.reservationId,
                ownerEpoch: r.ownerEpoch,
                attemptEpoch: r.attemptEpoch,
                settledFemto: r.metric === 'ai.cost_nano_usd' ? settledFemto : r.holdFemto,
                usageStatus: 'finalized_conservative_ceiling',
                usage: {
                  provider,
                  model,
                  pricingRevision: resolvedPricing.pricingRevision,
                  pricingSource: resolvedPricing.isPriced ? 'config' : 'unknown',
                },
                model,
                nowMs: now(),
              });
            }
          }
        }
      }
    },

    ...(analyticsWrapped.getProtocolCapabilities
      ? {
          getProtocolCapabilities: (capOpts) =>
            analyticsWrapped.getProtocolCapabilities!(capOpts),
        }
      : {}),

    ...(analyticsWrapped.chatWithTools
      ? {
          async chatWithTools(
            messages: LLMMessage[],
            opts: LLMToolCallOptions,
          ): Promise<LLMToolCallResponse> {
            let resolvedPricing = await resolveEffectiveLlmPricingWithCatalog({
              engine,
              billing,
              provider,
              rawAdapter,
              requestedModel: opts.model,
              pinnedModel,
              explicitRates,
              analyticsPricing,
              explicitIsPriced: isPriced,
              explicitPricingRevision: pricingRevision,
            });
            let { model, rates: effectiveRates } = resolvedPricing;
            const pinnedMaxTokens = opts.maxTokens ?? defaultMaxTokens;
            const payload = {
              messages,
              tools: opts.tools,
              ...(opts.systemPrompt ? { systemPrompt: opts.systemPrompt } : {}),
            };
            let ceiling = computeHardInputCeilingFemto({
              model,
              provider,
              canonicalSerializedRequest: payload,
              messageCount: messages.length + (opts.systemPrompt ? 1 : 0),
              toolCount: opts.tools.length,
              pinnedMaxTokens,
              rates: effectiveRates ?? ZERO_RATES,
              mode,
            });
            let tokenCeiling = BigInt(ceiling.inputTokenBound) + BigInt(pinnedMaxTokens);

            if (billing.fundingClass === 'platform_system') {
              return analyticsWrapped.chatWithTools!(messages, opts);
            }

            await engine.enforceMatchingPerCallLimits({
              billing,
              resource: 'llm',
              metric: 'llm.max_tokens_per_request',
              value: tokenCeiling,
              nowMs: now(),
            });
            await engine.enforceMatchingBurstLimits({
              billing,
              resource: 'llm',
              metric: 'llm.rpm',
              cost: 1,
              nowMs: now(),
            });

            let activeReservations: LlmActiveReservation[];
            let admitAttempts = 0;
            while (true) {
              try {
                activeReservations = await admitLlmDualReservations({
                  engine,
                  billing,
                  tokenCeiling,
                  costHoldFemto: effectiveRates ? ceiling.totalCeilingFemto : 0n,
                  pricingRevision: resolvedPricing.pricingRevision,
                  ...(resolvedPricing.pricingDecision ? { pricingDecision: resolvedPricing.pricingDecision } : {}),
                  model,
                  provider,
                  isPriced: resolvedPricing.isPriced,
                  fallbackHoldTokens: tokenCeiling,
                  nowMs: now(),
                });
                break;
              } catch (admitErr) {
                const isRevConflict =
                  admitErr instanceof Error &&
                  'envelope' in admitErr &&
                  (admitErr as { envelope?: { code?: string } }).envelope?.code ===
                    'KB_QUOTA_PRICING_REVISION_CONFLICT';
                if (isRevConflict && admitAttempts < 2) {
                  admitAttempts++;
                  resolvedPricing = await resolveEffectiveLlmPricingWithCatalog({
                    engine,
                    billing,
                    provider,
                    rawAdapter,
                    requestedModel: opts.model,
                    pinnedModel,
                    explicitRates,
                    analyticsPricing,
                    explicitIsPriced: isPriced,
                    explicitPricingRevision: pricingRevision,
                    forceRefresh: true,
                  });
                  ({ model, rates: effectiveRates } = resolvedPricing);
                  ceiling = computeHardInputCeilingFemto({
                    model,
                    provider,
                    canonicalSerializedRequest: payload,
                    messageCount: messages.length + (opts.systemPrompt ? 1 : 0),
                    toolCount: opts.tools.length,
                    pinnedMaxTokens,
                    rates: effectiveRates ?? ZERO_RATES,
                    mode,
                  });
                  tokenCeiling = BigInt(ceiling.inputTokenBound) + BigInt(pinnedMaxTokens);
                  continue;
                }
                throw admitErr;
              }
            }
            if (activeReservations.length === 0) {
              return analyticsWrapped.chatWithTools!(messages, opts);
            }
            const costRes = activeReservations.find((r) => r.metric === 'ai.cost_nano_usd');
            const holdFemto = costRes?.holdFemto ?? 0n;
            const fallbackFemtoPerToken = costRes?.fallbackFemtoPerToken;

            let lastAuthorizedAttempt = 0;
            const beforeUpstreamAttempt: BeforeUpstreamAttempt = async (attempt: number) => {
              if (attempt <= lastAuthorizedAttempt) {
                return;
              }
              await authorizeLlmReservationsDispatch({
                engine,
                reservations: activeReservations,
                isRetry: attempt > 1,
                verifyActiveCredential,
                nowMs: now(),
              });
              lastAuthorizedAttempt = attempt;
            };

            const callOptions: LLMToolCallOptions & {
              beforeUpstreamAttempt?: BeforeUpstreamAttempt;
              requireZeroLiabilityForRetry?: boolean;
            } = {
              ...opts,
              beforeUpstreamAttempt,
              requireZeroLiabilityForRetry: true,
            };

            let response: LLMToolCallResponse;
            try {
              const runCall = async (): Promise<LLMToolCallResponse> => {
                if (!delegatesBeforeUpstreamAttempt) {
                  await beforeUpstreamAttempt(1);
                }
                return analyticsWrapped.chatWithTools!(messages, callOptions);
              };
              response = brokerWait ? await brokerWait(runCall) : await runCall();
            } catch (err) {
              await finalizeFailedLlmReservations({
                engine,
                reservations: activeReservations,
                reason: err instanceof Error ? err.message : 'llm_tool_call_error',
                nowMs: now(),
              });
              throw err;
            }

            const canonicalUsage = buildCanonicalUsageFromResponse(
              response,
              provider,
              model,
              resolvedPricing.pricingRevision,
            );
            let executedPricingDecision = resolvedPricing.pricingDecision;
            if (
              executedPricingDecision &&
              typeof response.model === 'string' &&
              response.model.trim() &&
              response.model.trim() !== model
            ) {
              const lookedUp = await engine.getPricingCatalog(billing.installationId).resolve({
                resource: 'llm',
                providerKey: provider,
                model: response.model.trim(),
              });
              if (lookedUp.isPriced) {
                executedPricingDecision = lookedUp;
              }
            }
            const settledCostResult = computeSettledFemtoAmount({
              response,
              canonicalUsage,
              ceilingFemto: holdFemto > 0n ? holdFemto : ceiling.totalCeilingFemto,
              rates: effectiveRates,
              pricingDecision: executedPricingDecision,
              fallbackFemtoPerToken,
              computeSettledFemto,
            });
            const settledFemto = settledCostResult.settledFemto;
            const settledUsage = settledCostResult.effectiveSource
              ? { ...canonicalUsage, pricingSource: settledCostResult.effectiveSource }
              : canonicalUsage;
            const settledTokens = computeTotalUsageTokens(canonicalUsage, tokenCeiling);
            const usageStatus =
              !effectiveRates &&
              settledCostResult.effectiveSource !== 'provider' &&
              fallbackFemtoPerToken !== undefined
                ? 'finalized_conservative_ceiling'
                : canonicalUsage.usageStatus;

            for (const r of activeReservations) {
              await safeSettleReservation({
                engine,
                logger,
                reservationId: r.reservationId,
                ownerEpoch: r.ownerEpoch,
                attemptEpoch: r.attemptEpoch,
                settledFemto: r.metric === 'ai.cost_nano_usd' ? settledFemto : settledTokens,
                usageStatus: r.metric === 'ai.cost_nano_usd' ? usageStatus : canonicalUsage.usageStatus,
                ...(r.metric === 'ai.cost_nano_usd' && settledCostResult.reportedProviderCostFemto !== undefined
                  ? { reportedProviderCostFemto: settledCostResult.reportedProviderCostFemto }
                  : {}),
                usage: settledUsage,
                model,
                nowMs: now(),
              });
            }

            return {
              ...response,
              usage: {
                ...response.usage,
                providerUsage: {
                  ...(response.usage?.providerUsage ?? {}),
                  canonicalUsage,
                },
              },
            };
          },
        }
      : {}),
  };

  // Layer 3: PIIRedactionLLM wraps `quotaInnerLlm` so request redaction runs
  // BEFORE `computeHardInputCeilingFemto` and stream unredaction runs AFTER!
  const piiWrapped: ILLM = privacyConfig
    ? createPIIRedactionLLM(quotaInnerLlm, privacyConfig)
    : quotaInnerLlm;

  // Layers 1 & 2 (outermost): PermissionSpec model allowlist checks + defaults.
  const bound: ImmutableLLMExecutionBinding & Partial<ILLMRouter> = {
    ...(pinnedModel !== undefined ? { model: pinnedModel } : {}),
    billing,
    complete: async (prompt, callOpts) => {
      const validatedModel = assertAllowedModel(allowlist, callOpts?.model, pluginId, pinnedModel);
      return piiWrapped.complete(prompt, mergeDefaults(callOpts, validatedModel));
    },
    stream: async function* (prompt, callOpts) {
      const validatedModel = assertAllowedModel(allowlist, callOpts?.model, pluginId, pinnedModel);
      yield* piiWrapped.stream(prompt, mergeDefaults(callOpts, validatedModel));
    },
    ...(piiWrapped.getProtocolCapabilities
      ? {
          getProtocolCapabilities: (capOpts) =>
            piiWrapped.getProtocolCapabilities!(capOpts),
        }
      : {}),
    ...(piiWrapped.chatWithTools
      ? {
          chatWithTools: async (messages, callOpts) => {
            const validatedModel = assertAllowedModel(allowlist, callOpts.model, pluginId, pinnedModel);
            return piiWrapped.chatWithTools!(messages, mergeDefaults(callOpts, validatedModel));
          },
        }
      : {}),
  };

  // Layer 6: Preserve router tier methods when present on the underlying adapter.
  if (isRouterLike(rawAdapter)) {
    const router = rawAdapter as ILLM & RouterLike;
    if (typeof router.getConfiguredTier === 'function') {
      bound.getConfiguredTier = () => router.getConfiguredTier!();
    }
    if (typeof router.resolve === 'function') {
      bound.resolve = (useOpts?: UseLLMOptions) => router.resolve!(useOpts);
    }
    if (typeof router.hasCapability === 'function') {
      bound.hasCapability = (cap) => router.hasCapability!(cap);
    }
    if (typeof router.getCapabilities === 'function') {
      bound.getCapabilities = () => router.getCapabilities!();
    }
    if (typeof router.resolveAdapter === 'function') {
      bound.resolveAdapter = async (useOpts?: UseLLMOptions): Promise<LLMAdapterBinding> => {
        const resolved = await router.resolveAdapter!(useOpts);
        assertAllowedModel(allowlist, resolved.model, pluginId);
        const wrappedBindingAdapter = wrapLlmWithQuota(resolved.adapter, {
          ...options,
          provider: inferAdapterProviderKey(resolved.adapter) ?? provider,
          pinnedModel: resolved.model,
        });
        return {
          ...resolved,
          adapter: wrappedBindingAdapter,
        };
      };
    }
  }

  return bound;
}
