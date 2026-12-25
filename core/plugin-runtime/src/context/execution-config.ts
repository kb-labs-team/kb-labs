/**
 * @module @kb-labs/plugin-runtime/context/execution-config
 *
 * Execution-scoped governed `IConfig` adapter (ADR-0064).
 *
 * Replaces process-global `globalThis.__KB_CONFIG_SECTION__` and direct
 * `globalThis.__KB_EFFECTIVE_CONFIG__` reads inside plugin handlers with an
 * immutable per-execution snapshot carried in `platformContext` ALS.
 */

import { PermissionError, type PluginContextDescriptor, type PluginCallerContext } from '@kb-labs/plugin-contracts';
import type { IConfig } from '@kb-labs/core-platform';

export interface ExecutionConfigResolverInput {
  readonly descriptor: PluginContextDescriptor;
  readonly configSection: string;
  readonly cwd: string;
  readonly platformRoot?: string;
  readonly mode: 'local' | 'secured';
  readonly tenantId: string;
  readonly projectId?: string;
  /** Present ONLY for authenticated human/user executions; undefined for cron/webhook/service runs. */
  readonly userId?: string;
}

export type ExecutionConfigResolver = (
  input: ExecutionConfigResolverInput,
) => Promise<unknown> | unknown;

const RESOLVER_KEY = Symbol.for('kb.executionConfigResolver');

type GlobalWithResolver = typeof globalThis & {
  [RESOLVER_KEY]?: ExecutionConfigResolver;
};

/** Register the platform-owned execution config resolver (used by host/project-runtime). */
export function setExecutionConfigResolver(resolver: ExecutionConfigResolver | undefined): void {
  const g = globalThis as GlobalWithResolver;
  if (resolver) {
    g[RESOLVER_KEY] = resolver;
  } else {
    delete g[RESOLVER_KEY];
  }
}

export function getExecutionConfigResolver(): ExecutionConfigResolver | undefined {
  return (globalThis as GlobalWithResolver)[RESOLVER_KEY];
}

/** Determine whether this execution may receive user-level personal plugin preferences. */
export function resolveEligibleConfigUserId(
  descriptor: PluginContextDescriptor,
  caller: PluginCallerContext,
  fallbackUserId?: string,
): string | undefined {
  if (descriptor.hostType === 'cron' || descriptor.hostType === 'webhook') {
    return undefined;
  }
  if (
    caller.principalType === 'automation' ||
    caller.principalType === 'machine' ||
    caller.principalType === 'platform-app'
  ) {
    return undefined;
  }
  if (caller.principalType === 'user' || caller.principalType === 'proxy-session' || caller.principalType === 'pat') {
    return caller.userId ?? descriptor.userId ?? fallbackUserId;
  }
  if (caller.principalType === 'local') {
    return caller.userId ?? descriptor.userId ?? fallbackUserId;
  }
  return undefined;
}

/** Clone and deeply freeze a JSON-like config snapshot so handlers cannot mutate shared objects. */
export function freezeConfigSnapshot<T>(value: T): T {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => freezeConfigSnapshot(item))) as unknown as T;
  }
  const cloned: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (entry !== undefined) {
      cloned[key] = freezeConfigSnapshot(entry);
    }
  }
  return Object.freeze(cloned) as T;
}

export interface CreateExecutionScopedConfigOptions {
  descriptor: PluginContextDescriptor;
  upstreamConfig?: IConfig;
  initialSnapshot?: unknown;
  hasInitialSnapshot?: boolean;
  resolveSnapshot?: () => Promise<unknown> | unknown;
}

/**
 * Create a governed `IConfig` pinned to one plugin execution.
 *
 * - Auto-resolves `productId` from `descriptor.configSection` when omitted.
 * - Rejects access to foreign sections (including `'platform'`) with `PermissionError`.
 * - Rejects `getRawConfig()` with `PermissionError`.
 * - Caches the first resolved immutable snapshot for the full execution lifetime.
 */
export function createExecutionScopedConfig(options: CreateExecutionScopedConfigOptions): {
  config: IConfig;
  getCachedSnapshot(): unknown;
  primeSnapshot(value: unknown): void;
} {
  const { descriptor, upstreamConfig, resolveSnapshot } = options;
  const allowedSection = descriptor.configSection;
  let resolved = options.hasInitialSnapshot === true;
  let cachedSnapshot: unknown = resolved ? freezeConfigSnapshot(options.initialSnapshot) : undefined;
  let pending: Promise<unknown> | undefined;

  const ensureSnapshot = async (profileId?: string): Promise<unknown> => {
    if (resolved) {
      return cachedSnapshot;
    }
    if (!allowedSection) {
      resolved = true;
      cachedSnapshot = undefined;
      return undefined;
    }
    if (!pending) {
      pending = (async () => {
        try {
          const raw = resolveSnapshot
            ? await resolveSnapshot()
            : upstreamConfig
              ? await upstreamConfig.getConfig(allowedSection, profileId)
              : undefined;
          cachedSnapshot = freezeConfigSnapshot(raw);
          resolved = true;
          return cachedSnapshot;
        } finally {
          pending = undefined;
        }
      })();
    }
    return pending;
  };

  const config: IConfig = {
    async getConfig(productId?: string, profileId?: string): Promise<unknown> {
      const target = productId ?? allowedSection;
      if (!allowedSection) {
        if (productId !== undefined) {
          throw new PermissionError(
            `Config section '${productId}' is not permitted; plugin declares no configSection`,
            { plugin: descriptor.pluginId, permission: 'config' },
          );
        }
        return undefined;
      }
      if (target !== allowedSection) {
        throw new PermissionError(
          `Config section '${target}' is not permitted; only '${allowedSection}' is allowed`,
          { plugin: descriptor.pluginId, permission: 'config' },
        );
      }
      return ensureSnapshot(profileId);
    },
    async getRawConfig(): Promise<never> {
      throw new PermissionError(
        'Raw config access is not permitted for plugin executions',
        { plugin: descriptor.pluginId, permission: 'config' },
      );
    },
  };

  return {
    config,
    getCachedSnapshot: () => cachedSnapshot,
    primeSnapshot: (value: unknown) => {
      cachedSnapshot = freezeConfigSnapshot(value);
      resolved = true;
    },
  };
}
