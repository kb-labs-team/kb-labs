/**
 * @module @kb-labs/adapters-sqlite/quota-enforcer
 *
 * Pre-commit `BEGIN IMMEDIATE` capacity enforcement hooks, system collection
 * and KV prefix exemptions, TTL byte-reclaim reporting, and accounting
 * capability helpers for ADR-0075 (Rev 10).
 */

import {
  ErrorEnvelopeError,
  createErrorEnvelope,
  type AdapterAccountingCapabilities,
  type QuotaMetric,
} from '@kb-labs/sdk/adapters';
import { areHandlesColocated, getResolvedFilename, type SharedHandle } from './shared-handle.js';

export interface QuotaTxInfo {
  collection?: string;
  key?: string;
  store: 'document' | 'kv';
  netByteDelta: number;
  operation: string;
  subject?: Record<string, unknown>;
}

/**
 * Synchronous pre-commit hook invoked inside SQLite `BEGIN IMMEDIATE` transactions.
 * Throwing (e.g. a `KB_QUOTA_EXCEEDED` error) rolls back the SQLite transaction
 * cleanly with zero persisted bytes.
 */
export type QuotaBeforeCommitHook = (txInfo: QuotaTxInfo) => void;

export interface QuotaBytesFreedEvent {
  store: 'document' | 'kv';
  collection?: string;
  bytesFreed: number;
}

/**
 * Hook invoked inside the TTL sweeper transaction after computing exact freed
 * bytes for expired non-exempt rows and deleting them.
 */
export type QuotaOnBytesFreedHook = (event: QuotaBytesFreedEvent) => void;

const EXEMPT_DOCUMENT_COLLECTIONS = new Set([
  'logs',
  'execution_metering_events',
]);

/**
 * System document collections excluded from quota capacity accounting and
 * pre-commit capacity enforcement (`sys__*`, `logs`, `quota_*`,
 * `execution_metering_events`).
 */
export function isExemptDocumentCollection(collection: string): boolean {
  return (
    EXEMPT_DOCUMENT_COLLECTIONS.has(collection) ||
    collection.startsWith('sys__') ||
    collection.startsWith('quota_')
  );
}

/**
 * System KV key prefixes excluded from quota capacity accounting and
 * pre-commit capacity enforcement (`auth:*`, `sys:*`).
 */
export function isExemptKVKey(key: string): boolean {
  return key.startsWith('auth:') || key.startsWith('sys:');
}

/**
 * Exact UTF-8 byte length matching SQLite `LENGTH(CAST(col AS BLOB))`.
 */
export function utf8ByteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8');
}

/**
 * Build an `AdapterAccountingCapabilities` descriptor for `documentDatabase.stored_bytes`.
 */
export function getDocumentAccountingCapabilities(
  handle: SharedHandle,
  hasBeforeCommitHook: boolean,
): AdapterAccountingCapabilities[] {
  const resolved = getResolvedFilename(handle);
  const isPhysical = resolved !== null;
  const supportsHard = isPhysical && hasBeforeCommitHook;
  return [
    {
      surface: 'documentDatabase',
      metric: 'documentDatabase.stored_bytes',
      mode: supportsHard ? 'authoritative_pre_commit' : 'monitored_reconciled',
      supportsHardEnforcement: supportsHard,
      supportsAtomicPreCommitBytes: isPhysical,
      sharedSqliteHandle: isPhysical,
      ...(isPhysical
        ? hasBeforeCommitHook
          ? {}
          : { reason: 'No pre-commit quota enforcer hook attached to SqliteDocumentDatabase' }
        : { reason: 'SQLite :memory: databases cannot provide atomic durable pre-commit enforcement' }),
    },
  ];
}

/**
 * Build an `AdapterAccountingCapabilities` descriptor for `kvStore.stored_bytes`.
 * Only reports `hard` / `authoritative_pre_commit` when `docFilename` and `handle`
 * resolve to the exact same non-`:memory:` physical file path and a pre-commit
 * hook is attached.
 */
export function getKVAccountingCapabilities(
  handle: SharedHandle,
  docFilename: SharedHandle | string | null | undefined,
  hasBeforeCommitHook: boolean,
): AdapterAccountingCapabilities[] {
  const colocated = areHandlesColocated(docFilename, handle);
  const supportsHard = colocated && hasBeforeCommitHook;
  let reason: string | undefined;
  if (!colocated) {
    if (getResolvedFilename(handle) === null || (docFilename !== undefined && docFilename !== null && getResolvedFilename(docFilename) === null)) {
      reason = 'SQLite :memory: handles cannot be co-located for atomic hard kvStore.stored_bytes enforcement';
    } else if (docFilename === undefined || docFilename === null) {
      reason = 'KV store is not confirmed co-located with the document database SQLite file';
    } else {
      reason = 'KV store and document database use distinct SQLite filenames; hard kvStore.stored_bytes requires co-location';
    }
  } else if (!hasBeforeCommitHook) {
    reason = 'No pre-commit quota enforcer hook attached to SqliteKVStore';
  }

  return [
    {
      surface: 'kvStore',
      metric: 'kvStore.stored_bytes',
      mode: supportsHard ? 'authoritative_pre_commit' : 'monitored_reconciled',
      supportsHardEnforcement: supportsHard,
      supportsAtomicPreCommitBytes: colocated,
      sharedSqliteHandle: colocated,
      ...(reason ? { reason } : {}),
    },
  ];
}

/**
 * Create a validated HTTP 400 `KB_QUOTA_CAPABILITY_UNSUPPORTED` error when a
 * caller requests `hard` enforcement on a non-co-located or `:memory:` SQLite handle.
 */
export function createCapabilityUnsupportedError(
  metric: QuotaMetric,
  adapter: string,
  reason: string,
): ErrorEnvelopeError {
  return new ErrorEnvelopeError(
    createErrorEnvelope('KB_QUOTA_CAPABILITY_UNSUPPORTED', {
      details: {
        metric,
        adapter,
        capability: 'authoritative_pre_commit',
        resource: metric.startsWith('kvStore.') ? 'kvStore' : 'documentDatabase',
      },
      cause: reason,
    }),
  );
}
