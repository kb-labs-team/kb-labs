/**
 * @module @kb-labs/core-platform/adapter-status
 *
 * Pure adapter status types and read-only global registry helpers.
 *
 * Storage: global singleton on `globalThis` via `Symbol.for('kb.adapter-status')`,
 * shared across module realms. `@kb-labs/core-runtime` owns writing records during
 * `initPlatform()`; SDK hooks and diagnostics read the same map here without
 * depending on `@kb-labs/core-runtime`.
 */

import type { AdapterSlot } from './adapter-defaults.js';

/**
 * Whether the slot is backed by a real configured adapter, an honest
 * in-process implementation, or a fail-loud NoOp stub.
 */
export type AdapterMode = 'real' | 'inmemory' | 'noop' | 'degraded';

/**
 * Why the slot ended up in its current mode. Only meaningful when
 * `mode !== 'real'`.
 */
export type AdapterStatusReason = 'not-configured' | 'load-failed';

export interface AdapterSlotStatus {
  /** Slot key, e.g. 'llm', 'cache', 'documentDatabase'. */
  slot: AdapterSlot;
  /** Real / inmemory / noop / degraded. */
  mode: AdapterMode;
  /**
   * Implementation identifier — package id for real adapters
   * (e.g. `'@kb-labs/adapters-sqlite'`), class name for fallbacks
   * (e.g. `'InMemoryCache'`, `'NoOpLLM'`).
   */
  implementation: string;
  /**
   * What the user wrote in the platform config key mapped to this slot, if anything.
   * Useful for diagnostics: "configured but fell back" should never happen
   * by policy, but recording the configured value makes audits cheap.
   */
  configuredPackage?: string;
  /** Why `mode !== 'real'`. */
  reason?: AdapterStatusReason;
  /** Correlation ID for the single startup diagnostic that recorded this failure. */
  correlationId?: string;
  /** Copy-ready package repair command for a degraded configured slot. */
  action?: { id: string; label: string; command: string };
  /** ISO timestamp of the record. */
  recordedAt: string;
}

const REGISTRY_KEY = Symbol.for('kb.adapter-status');

type GlobalWithRegistry = typeof globalThis & {
  [REGISTRY_KEY]?: Map<AdapterSlot, AdapterSlotStatus>;
};

/**
 * Backing map shared with `@kb-labs/core-runtime`'s writable registry.
 */
export function getAdapterStatusStore(): Map<AdapterSlot, AdapterSlotStatus> {
  const g = globalThis as GlobalWithRegistry;
  let store = g[REGISTRY_KEY];
  if (!store) {
    store = new Map();
    g[REGISTRY_KEY] = store;
  }
  return store;
}

/**
 * Snapshot of the current adapter status across all slots. Empty array
 * means `initPlatform()` has not run yet (or `resetAdapterStatus()` was
 * called and no init has happened since).
 */
export function getAdapterStatus(): AdapterSlotStatus[] {
  return [...getAdapterStatusStore().values()];
}

/**
 * Look up the status of a single slot.
 */
export function getAdapterStatusFor(slot: AdapterSlot): AdapterSlotStatus | undefined {
  return getAdapterStatusStore().get(slot);
}

/**
 * Clear all recorded statuses. Called from `resetPlatform()` so tests
 * that re-run `initPlatform()` see fresh state, never stale records
 * from a previous test.
 */
export function resetAdapterStatus(): void {
  getAdapterStatusStore().clear();
}
