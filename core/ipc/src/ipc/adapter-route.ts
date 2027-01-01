/**
 * Canonical mapping between wire-level adapter identifiers and platform slots.
 *
 * Every IPC server must resolve an adapter through this map. Keeping the
 * mapping in one place prevents one transport from silently exposing a
 * smaller adapter surface than another (for example, process IPC previously
 * omitted the document and KV database endpoints).
 */

import type { IPlatformAdapters } from '@kb-labs/core-platform';
import type { AdapterType } from '@kb-labs/core-platform/serializable';
import { platformAdapterTransportPolicy } from './adapter-contract.js';

function createIPCAdapterRoutes(): Partial<Record<AdapterType, keyof IPlatformAdapters>> {
  const routes: Partial<Record<AdapterType, keyof IPlatformAdapters>> = {};

  for (const slot of Object.keys(platformAdapterTransportPolicy) as Array<keyof IPlatformAdapters>) {
    const policy = platformAdapterTransportPolicy[slot];
    if (!('adapter' in policy)) { continue; }

    if (routes[policy.adapter] !== undefined) {
      throw new Error(`Duplicate IPC adapter route '${policy.adapter}'`);
    }
    routes[policy.adapter] = slot;
  }

  return Object.freeze(routes);
}

export const IPC_ADAPTER_ROUTES = createIPCAdapterRoutes();

/** Resolve a wire adapter identifier to its configured platform adapter. */
export function resolveIPCAdapter(
  platform: IPlatformAdapters,
  adapterType: AdapterType,
): unknown {
  if ((adapterType as string) === 'quotas') {
    const quotas = (platform as IPlatformAdapters & { readonly quotas?: unknown }).quotas;
    if (quotas === undefined) {
      throw new Error(`Adapter 'quotas' is not configured for IPC`);
    }
    return quotas;
  }
  const slot = IPC_ADAPTER_ROUTES[adapterType];
  if (!slot) {
    throw new Error(`Adapter '${adapterType}' is not exposed over IPC`);
  }
  const adapter = platform[slot];

  if (adapter === undefined) {
    throw new Error(`Adapter '${adapterType}' is not configured for IPC`);
  }

  return adapter;
}

const FORBIDDEN_OBJECT_METHODS = new Set<string>([
  ...Object.getOwnPropertyNames(Object.prototype),
  '__proto__',
  'prototype',
]);

function createAllowedIPCMethodMap(): Partial<Record<AdapterType, ReadonlySet<string>>> {
  const allowed: Partial<Record<AdapterType, ReadonlySet<string>>> = {
    analytics: new Set(['track', 'identify', 'flush']),
  };

  for (const policy of Object.values(platformAdapterTransportPolicy)) {
    if (policy.mode === 'ipc') {
      allowed[policy.adapter] = new Set(
        Object.entries(policy.operations)
          .filter(([, mode]) => mode !== 'local')
          .map(([method]) => method),
      );
    }
  }

  (allowed as Record<string, ReadonlySet<string>>)['quotas'] = new Set(['getStatus']);

  return Object.freeze(allowed);
}

const ALLOWED_IPC_METHODS = createAllowedIPCMethodMap();

/** Resolve a callable wire method without exposing Object.prototype or host-only analytics reads. */
export function resolveIPCMethod(adapterType: AdapterType, adapter: unknown, method: string): (...args: unknown[]) => unknown {
  if (!adapter || (typeof adapter !== 'object' && typeof adapter !== 'function')) {
    throw new Error(`Adapter '${adapterType}' is not configured for IPC`);
  }
  if (!method || FORBIDDEN_OBJECT_METHODS.has(method)) {
    throw new Error(`Method '${method}' is not exposed on adapter '${adapterType}'`);
  }
  const allowlist = ALLOWED_IPC_METHODS[adapterType];
  if (allowlist && !allowlist.has(method)) {
    throw new Error(`Method '${method}' is not exposed on adapter '${adapterType}'`);
  }
  const operation = (adapter as Record<string, unknown>)[method];
  if (typeof operation !== 'function' || operation === Object || operation === Function) {
    throw new Error(`Method '${method}' not found on adapter '${adapterType}'`);
  }
  return operation as (...args: unknown[]) => unknown;
}
