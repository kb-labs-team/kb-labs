/**
 * @module @kb-labs/core-runtime/adapter-status
 *
 * Adapter status registry. Records the mode (real / inmemory / noop) of
 * every platform adapter slot picked up by `initPlatform()`, so operators
 * can inspect what the platform is actually running with.
 *
 * The loader writes to this registry once per slot during startup;
 * `getAdapterStatus()` is the read API. Plugins consume the same data via
 * the `useAdapterStatus()` SDK hook; the gateway publishes it at
 * `/health/adapters`; `kb-create doctor` polls that endpoint for the
 * installed-platform operator report.
 *
 * Storage: global singleton on `globalThis` via `Symbol.for(...)`, the same
 * cross-realm pattern used by the platform container singleton in
 * `container.ts`. `resetAdapterStatus()` clears it and is called from
 * `resetPlatform()` so test runs stay hermetic.
 */

import {
  getAdapterStatusStore,
  getAdapterStatus,
  getAdapterStatusFor,
  resetAdapterStatus,
  type AdapterMode,
  type AdapterSlot,
  type AdapterSlotStatus,
  type AdapterStatusReason,
} from '@kb-labs/core-platform';
import { configuredAdapterForSlot, projectEffectiveAdapterImplementation, type AdapterConfigValues } from './default-adapters.js';

export {
  getAdapterStatus,
  getAdapterStatusFor,
  resetAdapterStatus,
  type AdapterMode,
  type AdapterSlotStatus,
  type AdapterStatusReason,
};

/**
 * Mutable view of the registry — only the loader should call `record()`.
 */
export interface AdapterStatusRegistry {
  record(status: AdapterSlotStatus, adapters: AdapterConfigValues): void;
  get(slot: AdapterSlot): AdapterSlotStatus | undefined;
  list(): AdapterSlotStatus[];
  clear(): void;
}

/**
 * Read-write handle on the global registry. Loader uses `record()`;
 * everything else should prefer `getAdapterStatus()` / `getAdapterStatusFor()`.
 */
export function getAdapterStatusRegistry(): AdapterStatusRegistry {
  const store = getAdapterStatusStore();
  return {
    record(status: AdapterSlotStatus, adapters: AdapterConfigValues): void {
      const configuredPackage = configuredAdapterForSlot(status.slot, adapters)?.value;
      const configuredPath = typeof configuredPackage === 'string'
        ? configuredPackage
        : Array.isArray(configuredPackage) ? configuredPackage[0] : undefined;
      store.set(status.slot, {
        ...status,
        implementation: projectEffectiveAdapterImplementation(
          status.slot,
          adapters,
          status.implementation,
        ) ?? status.implementation,
        ...(configuredPath !== undefined ? { configuredPackage: configuredPath } : {}),
      });
    },
    get(slot: AdapterSlot): AdapterSlotStatus | undefined {
      return store.get(slot);
    },
    list(): AdapterSlotStatus[] {
      return [...store.values()];
    },
    clear(): void {
      store.clear();
    },
  };
}
