import type { UsagePricingConfig, IPluginAnalytics } from '@kb-labs/core-platform';
import { validateAnalyticsReadQuery, isBoundPluginAnalytics } from '@kb-labs/core-platform';
/**
 * Adapter Registry — single source of truth for the platform adapter pipeline.
 *
 * Every adapter that exists in PlatformServices must have exactly one entry here.
 * TypeScript enforces exhaustiveness at compile time via `satisfies`.
 *
 * Pipeline per adapter (left → right):
 *   raw → [routerFactory] → [resourceBrokerFactory] → [governance] → plugin
 */

import type {
  PlatformServices,
  PluginServices,
  PermissionSpec,
  VectorRecord,
  VectorFilter,
  LLMAdapter,
  EmbeddingsAdapter,
  VectorStoreAdapter,
  CacheAdapter,
  StorageAdapter,
} from '@kb-labs/plugin-contracts';
import { PermissionError } from '@kb-labs/plugin-contracts';
import type { INotifier, ILLM, IEmbeddings, IVectorStore, IAnalytics, ILogger, PIIRedactionConfig, LogQuery, LogRecord } from '@kb-labs/core-platform';
import {
  AnalyticsLLM,
  AnalyticsEmbeddings,
  createPIIRedactionLLM,
} from '@kb-labs/core-platform';
import type { IResourceBroker } from '@kb-labs/core-resource-broker';
import {
  createQueuedLLM,
  createQueuedEmbeddings,
  createQueuedVectorStore,
} from '@kb-labs/core-resource-broker';
import { LLMRouter, type LLMRouterConfig } from '@kb-labs/llm-router';
import {
  CacheProxy,
  LLMProxy,
  EmbeddingsProxy,
  VectorStoreProxy,
  StorageProxy,
  DocumentDatabaseProxy,
  KVStoreProxy,
  ConfigProxy,
  EventBusProxy,
  McpProxy,
} from '@kb-labs/core-ipc';
import type { AdapterDescriptor, AdapterMiddlewareFn } from './middleware.js';
import { wrapDocumentDatabase, wrapKVStore } from './database-governance.js';
import { getMcpClientFactory, wrapMcpClient } from './mcp-governance.js';
import {
  encodeScopeSegment,
  formatCacheScopePrefix,
  formatStorageScopePrefix,
} from './execution-scope.js';

// ─── Shared helpers ─────────────────────────────────────────────────────────

/** Create a denied stub that throws PermissionError on any property access. */
function createDeniedService<T>(serviceName: string, pluginId: string): T {
  return new Proxy({} as object, {
    get() {
      throw new PermissionError(`Platform service '${serviceName}' access denied`, { plugin: pluginId, permission: `platform.${serviceName}` });
    },
  }) as unknown as T;
}

// ─── Governance wrap functions ───────────────────────────────────────────────

const wrapLogger: AdapterMiddlewareFn<PlatformServices['logger']> = (adapter, ctx) =>
  adapter.child({ plugin: ctx.pluginId });

const wrapLlm: AdapterMiddlewareFn<LLMAdapter> = (adapter, ctx) => {
  if (!ctx.permissions.platform?.llm) {
    return createDeniedService<LLMAdapter>('llm', ctx.pluginId);
  }

  const allowedModels =
    typeof ctx.permissions.platform.llm === 'object'
      ? (ctx.permissions.platform.llm as { models?: string[] }).models
      : undefined;

  if (allowedModels !== undefined && allowedModels.length === 0) {
    throw new PermissionError(
      'LLM model allowlist is empty; no models permitted',
      { plugin: ctx.pluginId, permission: 'platform.llm' },
    );
  }

  const enforceAndPinModel = <T extends { model?: string }>(options: T | undefined): T | undefined => {
    if (!allowedModels) {
      return options;
    }
    if (options?.model) {
      if (!allowedModels.includes(options.model)) {
        throw new PermissionError(
          `LLM model '${options.model}' not allowed. Permitted: ${allowedModels.join(', ')}`,
          { plugin: ctx.pluginId, permission: 'platform.llm' },
        );
      }
      return options;
    }
    return { ...(options ?? ({} as T)), model: allowedModels[0] };
  };

  return {
    complete: async (prompt, options) => {
      const effectiveOptions = enforceAndPinModel(options);
      return adapter.complete(prompt, effectiveOptions);
    },
    stream: async function* (prompt, options) {
      const effectiveOptions = enforceAndPinModel(options);
      yield* adapter.stream(prompt, effectiveOptions);
    },
    ...(adapter.getProtocolCapabilities
      ? {
          getProtocolCapabilities: (options) => adapter.getProtocolCapabilities!(options),
        }
      : {}),
    ...(adapter.chatWithTools
      ? {
          chatWithTools: async (messages, options) => {
            const effectiveOptions = enforceAndPinModel(options) ?? options;
            return adapter.chatWithTools!(messages, effectiveOptions);
          },
        }
      : {}),
  };
};

const wrapEmbeddings: AdapterMiddlewareFn<EmbeddingsAdapter> = (adapter, ctx) => {
  if (!ctx.permissions.platform?.embeddings) {
    return createDeniedService<EmbeddingsAdapter>('embeddings', ctx.pluginId);
  }
  return {
    embed: (text) => adapter.embed(text),
    embedBatch: (texts) => adapter.embedBatch(texts),
    ...(adapter.embedWithUsage
      ? { embedWithUsage: (text) => adapter.embedWithUsage!(text) }
      : {}),
    ...(adapter.embedBatchWithUsage
      ? { embedBatchWithUsage: (texts) => adapter.embedBatchWithUsage!(texts) }
      : {}),
    get dimensions() { return adapter.dimensions; },
    getDimensions: () => adapter.getDimensions(),
  };
};

const wrapVectorStore: AdapterMiddlewareFn<VectorStoreAdapter> = (adapter, ctx) => {
  if (!ctx.permissions.platform?.vectorStore) {
    return createDeniedService<VectorStoreAdapter>('vectorStore', ctx.pluginId);
  }

  const rawPermission = ctx.permissions.platform.vectorStore;
  const allowedCollections: string[] | undefined =
    typeof rawPermission === 'object' && Array.isArray((rawPermission as { collections?: string[] }).collections)
      ? (rawPermission as { collections: string[] }).collections
      : undefined;

  const defaultNamespace: string | undefined =
    rawPermission === true || !allowedCollections || allowedCollections.length === 0
      ? undefined
      : allowedCollections[0];

  const scope = ctx.scope;

  const validateCallerNamespace = (ns?: string): string | undefined => {
    if (allowedCollections && allowedCollections.length > 0 && ns !== undefined) {
      if (!allowedCollections.includes(ns)) {
        throw new PermissionError(
          `VectorStore collection '${ns}' not allowed. Permitted: ${allowedCollections.join(', ')}`,
          { plugin: ctx.pluginId, permission: 'platform.vectorStore' },
        );
      }
      return ns;
    }
    return ns ?? defaultNamespace;
  };

  const resolveEffectiveNamespace = (ns?: string): string | undefined => {
    const chosen = validateCallerNamespace(ns);
    if (scope) {
      const colSegment = chosen !== undefined
        ? `col:${encodeScopeSegment(chosen)}`
        : `pl:${encodeScopeSegment(scope.principalId)}`;
      return `v1/t:${encodeScopeSegment(scope.tenantId)}/p:${encodeScopeSegment(scope.projectId)}/${colSegment}/`;
    }
    return chosen;
  };

  const prefixId = (id: string, effectiveNamespace: string | undefined): string => {
    if (!effectiveNamespace) { return id; }
    if (scope) { return `${effectiveNamespace}${id}`; }
    if (id.startsWith(effectiveNamespace)) { return id; }
    return `${effectiveNamespace}${id}`;
  };

  // Inverse of `prefixId`: results must round-trip the id the caller upserted,
  // otherwise consumers that correlate results by id (e.g. fusing vector hits
  // back to their source records) silently drop every result.
  const stripId = <T extends { id: string }>(r: T, effectiveNamespace: string | undefined): T =>
    effectiveNamespace && r.id.startsWith(effectiveNamespace)
      ? { ...r, id: r.id.slice(effectiveNamespace.length) }
      : r;

  const filterByNamespace = <T extends { metadata?: Record<string, unknown> }>(
    results: T[],
    effectiveNamespace: string | undefined,
  ): T[] => {
    if (!effectiveNamespace) { return results; }
    if (scope) {
      return results.filter((r) => r.metadata?.['_kbNamespace'] === effectiveNamespace);
    }
    return results.filter(
      (r) => !r.metadata?.['_kbNamespace'] || r.metadata['_kbNamespace'] === effectiveNamespace,
    );
  };

  const resolveCallNs = (ns?: string, effectiveNamespace?: string): string | undefined =>
    scope ? effectiveNamespace : ns;

  return {
    search: async (query: number[], limit: number, filter?: VectorFilter, ns?: string) => {
      const effectiveNamespace = resolveEffectiveNamespace(ns);
      const results = await adapter.search(query, limit, filter, resolveCallNs(ns, effectiveNamespace));
      return filterByNamespace(results, effectiveNamespace).map((r) => stripId(r, effectiveNamespace));
    },
    upsert: async (vectors: VectorRecord[], ns?: string) => {
      const effectiveNamespace = resolveEffectiveNamespace(ns);
      const prefixed = vectors.map((v) => ({
        ...v,
        id: prefixId(v.id, effectiveNamespace),
        metadata: effectiveNamespace ? { ...v.metadata, _kbNamespace: effectiveNamespace } : v.metadata,
      }));
      return adapter.upsert(prefixed, resolveCallNs(ns, effectiveNamespace));
    },
    delete: async (ids: string[], ns?: string) => {
      const effectiveNamespace = resolveEffectiveNamespace(ns);
      return adapter.delete(ids.map((id) => prefixId(id, effectiveNamespace)), resolveCallNs(ns, effectiveNamespace));
    },
    count: (ns?: string) => {
      const effectiveNamespace = resolveEffectiveNamespace(ns);
      return adapter.count(resolveCallNs(ns, effectiveNamespace));
    },
    ...(adapter.get
      ? {
          get: async (ids: string[], ns?: string) => {
            const effectiveNamespace = resolveEffectiveNamespace(ns);
            const results = await adapter.get!(ids.map((id) => prefixId(id, effectiveNamespace)), resolveCallNs(ns, effectiveNamespace));
            return (scope ? filterByNamespace(results, effectiveNamespace) : results).map((r) => stripId(r, effectiveNamespace));
          },
        }
      : {}),
    ...(adapter.query
      ? {
          query: async (filter: VectorFilter, ns?: string) => {
            const effectiveNamespace = resolveEffectiveNamespace(ns);
            const results = await adapter.query!(filter, resolveCallNs(ns, effectiveNamespace));
            return filterByNamespace(results, effectiveNamespace).map((r) => stripId(r, effectiveNamespace));
          },
        }
      : {}),
  } as VectorStoreAdapter;
};

const RESERVED_CACHE_PREFIXES = ['auth:', 'sys__', 'host:token:', 'host:enrollment:'] as const;

const MAX_CACHE_CLEAR_PATTERN_LENGTH = 256;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

const wrapCache: AdapterMiddlewareFn<CacheAdapter> = (adapter, ctx) => {
  const perm = ctx.permissions.platform?.cache;

  if (!perm) {return createDeniedService<CacheAdapter>('cache', ctx.pluginId);}

  const scopePrefix = ctx.scope ? formatCacheScopePrefix(ctx.scope) : undefined;

  const checkKey = (key: string) => {
    if (typeof key !== 'string' || key.length === 0 || key.includes('\0')) {
      throw new PermissionError(
        'Cache key must be a non-empty string without null bytes',
        { plugin: ctx.pluginId, permission: 'platform.cache' },
      );
    }
    if (ctx.scope || perm !== true) {
      if (RESERVED_CACHE_PREFIXES.some((prefix) => key.startsWith(prefix))) {
        throw new PermissionError(
          `Cache key '${key}' uses a reserved prefix`,
          { plugin: ctx.pluginId, permission: 'platform.cache' },
        );
      }
    }
    if (perm === true) {return;}
    const allowed = (perm as { namespaces?: string[] }).namespaces ?? [];
    if (!allowed.some((ns) => key.startsWith(ns))) {
      throw new PermissionError(
        `Cache key '${key}' not allowed. Permitted namespaces: ${allowed.join(', ')}`,
        { plugin: ctx.pluginId, permission: 'platform.cache' },
      );
    }
  };

  const toPhysical = (key: string): string => {
    checkKey(key);
    return scopePrefix ? `${scopePrefix}${key}` : key;
  };

  return {
    get: async (key) => adapter.get(toPhysical(key)),
    set: async (key, value, ttl) => adapter.set(toPhysical(key), value, ttl),
    delete: async (key) => adapter.delete(toPhysical(key)),
    clear: async (pattern) => {
      if (perm !== true) {throw new PermissionError('Cache.clear() requires full cache permission', { plugin: ctx.pluginId, permission: 'platform.cache.clear' });}
      let safePattern: string | undefined;
      if (pattern !== undefined) {
        if (typeof pattern !== 'string' || pattern.length > MAX_CACHE_CLEAR_PATTERN_LENGTH || hasControlChar(pattern)) {
          throw new PermissionError(
            `Cache clear pattern is invalid or exceeds ${MAX_CACHE_CLEAR_PATTERN_LENGTH} characters`,
            { plugin: ctx.pluginId, permission: 'platform.cache.clear' },
          );
        }
        safePattern = pattern.replace(/\*+/g, '*');
      }
      return adapter.clear(scopePrefix ? `${scopePrefix}${safePattern ?? '*'}` : safePattern);
    },
    zadd: async (key, score, member) => adapter.zadd(toPhysical(key), score, member),
    zrangebyscore: async (key, min, max) => adapter.zrangebyscore(toPhysical(key), min, max),
    zrem: async (key, member) => adapter.zrem(toPhysical(key), member),
    setIfNotExists: async (key, value, ttl) => adapter.setIfNotExists(toPhysical(key), value, ttl),
    ...(adapter.refreshIfEquals
      ? {
          refreshIfEquals: async (key, expectedValue, ttl) =>
            adapter.refreshIfEquals!(toPhysical(key), expectedValue, ttl),
        }
      : {}),
    ...(adapter.deleteIfEquals
      ? {
          deleteIfEquals: async (key, expectedValue) =>
            adapter.deleteIfEquals!(toPhysical(key), expectedValue),
        }
      : {}),
    ...(adapter.replaceIfEquals
      ? {
          replaceIfEquals: async (key, expectedValue, nextValue, ttl) =>
            adapter.replaceIfEquals!(toPhysical(key), expectedValue, nextValue, ttl),
        }
      : {}),
  };
};

const wrapStorage: AdapterMiddlewareFn<StorageAdapter> = (adapter, ctx) => {
  const perm = ctx.permissions.platform?.storage;
  if (!perm) {return createDeniedService<StorageAdapter>('storage', ctx.pluginId);}

  const scopePrefix = ctx.scope ? formatStorageScopePrefix(ctx.scope) : undefined;

  const normalizeForSegmentCheck = (value: string): string =>
    value.replace(/^\/+/, '').replace(/\/+$/, '');

  const checkPath = (rawPath: string, allowEmpty = false) => {
    if (
      typeof rawPath !== 'string' ||
      rawPath.includes('\0') ||
      rawPath.includes('\\') ||
      rawPath.split('/').some((segment) => segment === '..' || segment === '.')
    ) {
      throw new PermissionError(
        `Storage path '${String(rawPath)}' is invalid or contains disallowed traversal`,
        { plugin: ctx.pluginId, permission: 'platform.storage' },
      );
    }
    const norm = normalizeForSegmentCheck(rawPath);
    if (!allowEmpty && norm.length === 0) {
      throw new PermissionError(
        `Storage path '${rawPath}' must refer to a non-empty key`,
        { plugin: ctx.pluginId, permission: 'platform.storage' },
      );
    }
    if (perm === true) {return;}
    const allowed = (perm as { paths?: string[] }).paths ?? [];
    const matched = allowed.some((base) => {
      const normBase = normalizeForSegmentCheck(base);
      if (normBase.length === 0) {
        return true;
      }
      return norm === normBase || norm.startsWith(`${normBase}/`);
    });
    if (!matched) {
      throw new PermissionError(
        `Storage path '${rawPath}' not allowed. Permitted paths: ${allowed.join(', ')}`,
        { plugin: ctx.pluginId, permission: 'platform.storage' },
      );
    }
  };

  const toPhysical = (rawPath: string, allowEmpty = false): string => {
    checkPath(rawPath, allowEmpty);
    return scopePrefix ? `${scopePrefix}${rawPath.replace(/^\/+/, '')}` : rawPath;
  };

  const stripListEntry = (entry: string, restoreSlash: boolean): string | null => {
    if (!scopePrefix) {
      return entry;
    }
    if (!entry.startsWith(scopePrefix)) {
      return null;
    }
    const stripped = entry.slice(scopePrefix.length);
    return restoreSlash ? `/${stripped}` : stripped;
  };

  return {
    read: async (path) => adapter.read(toPhysical(path, false)),
    write: async (path, data) => adapter.write(toPhysical(path, false), data),
    delete: async (path) => adapter.delete(toPhysical(path, false)),
    exists: async (path) => adapter.exists(toPhysical(path, false)),
    list: async (prefix) => {
      const physicalPrefix = toPhysical(prefix, true);
      const entries = await adapter.list(physicalPrefix);
      if (!scopePrefix) {
        return entries;
      }
      const restoreSlash = prefix.startsWith('/');
      return entries
        .map((entry) => stripListEntry(entry, restoreSlash))
        .filter((entry): entry is string => entry !== null);
    },
    ...(adapter.writeIfNotExists
      ? {
          writeIfNotExists: async (path, data) =>
            adapter.writeIfNotExists!(toPhysical(path, false), data),
        }
      : {}),
    ...(adapter.stat
      ? {
          stat: async (path) => {
            const meta = await adapter.stat!(toPhysical(path, false));
            if (!meta || !scopePrefix) {
              return meta;
            }
            const stripped = stripListEntry(meta.path, path.startsWith('/'));
            return stripped === null ? null : { ...meta, path: stripped };
          },
        }
      : {}),
    ...(adapter.copy
      ? {
          copy: async (sourcePath, destPath) =>
            adapter.copy!(toPhysical(sourcePath, false), toPhysical(destPath, false)),
        }
      : {}),
    ...(adapter.move
      ? {
          move: async (sourcePath, destPath) =>
            adapter.move!(toPhysical(sourcePath, false), toPhysical(destPath, false)),
        }
      : {}),
    ...(adapter.listWithMetadata
      ? {
          listWithMetadata: async (prefix) => {
            const physicalPrefix = toPhysical(prefix, true);
            const entries = await adapter.listWithMetadata!(physicalPrefix);
            if (!scopePrefix) {
              return entries;
            }
            const restoreSlash = prefix.startsWith('/');
            return entries.flatMap((entry) => {
              const stripped = stripListEntry(entry.path, restoreSlash);
              return stripped === null ? [] : [{ ...entry, path: stripped }];
            });
          },
        }
      : {}),
    ...(adapter.readStream
      ? {
          readStream: async (path) => adapter.readStream!(toPhysical(path, false)),
        }
      : {}),
    ...(adapter.writeStream
      ? {
          writeStream: async (path, stream) => adapter.writeStream!(toPhysical(path, false), stream),
        }
      : {}),
  };
};

const RESERVED_EVENT_PREFIXES = ['sys.', 'internal.'] as const;

function matchesTopicPattern(pattern: string, topic: string): boolean {
  if (pattern === '*') {return true;}
  if (pattern.endsWith('*')) {return topic.startsWith(pattern.slice(0, -1));}
  return topic === pattern;
}

const wrapEventBus: AdapterMiddlewareFn<PlatformServices['eventBus']> = (adapter, ctx) => {
  const perm = ctx.permissions.platform?.events;
  if (ctx.scope?.actorType === 'app' && !perm) {
    return createDeniedService<PlatformServices['eventBus']>('eventBus', ctx.pluginId);
  }

  const scopePrefix = ctx.scope
    ? `v1.t.${encodeScopeSegment(ctx.scope.tenantId)}.p.${encodeScopeSegment(ctx.scope.projectId)}.`
    : '';

  const checkTopic = (topic: string, op: 'publish' | 'subscribe') => {
    if (typeof topic !== 'string' || topic.length === 0 || topic.includes('\0')) {
      throw new PermissionError(
        'EventBus topic must be a non-empty string without null bytes',
        { plugin: ctx.pluginId, permission: `platform.events.${op}` },
      );
    }
    if (RESERVED_EVENT_PREFIXES.some((prefix) => topic.startsWith(prefix))) {
      throw new PermissionError(
        `EventBus topic '${topic}' uses a reserved prefix`,
        { plugin: ctx.pluginId, permission: `platform.events.${op}` },
      );
    }
    if (typeof perm === 'object' && perm !== null) {
      const allowed = op === 'publish' ? perm.publish : perm.subscribe;
      if (allowed !== undefined && !allowed.some((pattern) => matchesTopicPattern(pattern, topic))) {
        throw new PermissionError(
          `EventBus topic '${topic}' not allowed for ${op}. Permitted: ${allowed.join(', ')}`,
          { plugin: ctx.pluginId, permission: `platform.events.${op}` },
        );
      }
    }
  };

  return {
    publish: async (topic, event) => {
      checkTopic(topic, 'publish');
      return adapter.publish(`${scopePrefix}${topic}`, event);
    },
    subscribe: (topic, handler) => {
      checkTopic(topic, 'subscribe');
      return adapter.subscribe(`${scopePrefix}${topic}`, handler);
    },
  };
};

const wrapLogs: AdapterMiddlewareFn<PlatformServices['logs']> = (adapter, ctx) => {
  const allowAll = ctx.permissions.platform?.logs === true;
  if (ctx.scope?.actorType === 'app' && !allowAll) {
    return createDeniedService<PlatformServices['logs']>('logs', ctx.pluginId);
  }
  if (ctx.scope?.mode === 'secured' && !ctx.scope.tenantId) {
    throw new PermissionError('Logs access requires tenantId in secured mode', {
      plugin: ctx.pluginId,
      permission: 'platform.logs',
    });
  }
  if (allowAll && !ctx.scope) {
    return adapter;
  }

  const scope = ctx.scope;

  const matchesRecord = (record: LogRecord): boolean => {
    const fields = record.fields ?? {};
    if (scope) {
      if (fields['tenantId'] !== scope.tenantId) {
        return false;
      }
      if (!allowAll && fields['projectId'] !== scope.projectId) {
        return false;
      }
    }
    if (allowAll) {
      return true;
    }
    const owner = fields['plugin'] ?? fields['pluginId'];
    return owner === ctx.pluginId;
  };

  const scopeFilters = (filters?: LogQuery): LogQuery => {
    const forced: Record<string, unknown> = {};
    if (scope) {
      forced['tenantId'] = scope.tenantId;
      if (!allowAll) {
        forced['projectId'] = scope.projectId;
      }
    }
    if (!allowAll) {
      forced['pluginId'] = ctx.pluginId;
      forced['plugin'] = ctx.pluginId;
    }
    return Object.assign({}, filters, forced) as LogQuery;
  };

  return {
    query: async (q, options) => {
      const result = await adapter.query(scopeFilters(q), options);
      const filtered = result.logs.filter(matchesRecord);
      if (filtered.length === result.logs.length) {
        return result;
      }
      return {
        ...result,
        logs: filtered,
        total: filtered.length,
        hasMore: false,
      };
    },
    getById: async (id) => {
      const record = await adapter.getById(id);
      if (!record || !matchesRecord(record)) {
        return null;
      }
      return record;
    },
    search: async (searchText, options) => {
      const result = await adapter.search(searchText, {
        ...options,
        filters: scopeFilters(options?.filters),
      });
      const filtered = result.logs.filter(matchesRecord);
      if (filtered.length === result.logs.length) {
        return result;
      }
      return {
        ...result,
        logs: filtered,
        total: filtered.length,
        hasMore: false,
      };
    },
    subscribe: (callback, filters) =>
      adapter.subscribe((record) => {
        if (matchesRecord(record)) {
          callback(record);
        }
      }, scopeFilters(filters)),
    getStats: () => adapter.getStats(),
    getCapabilities: () => adapter.getCapabilities(),
  };
};

type ScopedNotificationEvent = Parameters<INotifier['notify']>[0] & {
  _tenantId?: string;
  _projectId?: string;
};

const wrapNotifier: AdapterMiddlewareFn<INotifier> = (adapter, ctx) => {
  const perm = ctx.permissions.platform?.notifier;
  if (!perm) {return createDeniedService<INotifier>('notifier', ctx.pluginId);}

  const canEmit = perm.emit === true;
  const subPerm = perm.subscribe;
  const wildcardSources = subPerm?.sources.includes('*') ?? false;
  const allowedSources: string[] | undefined = wildcardSources ? undefined : subPerm?.sources;
  const allowedSeverity = subPerm?.severity;
  const scope = ctx.scope;

  return {
    notify: canEmit
      ? (event) => {
          const stamped: ScopedNotificationEvent = scope
            ? { ...event, source: ctx.pluginId, _tenantId: scope.tenantId, _projectId: scope.projectId }
            : { ...event, source: ctx.pluginId };
          return adapter.notify(stamped);
        }
      : () => Promise.reject(new PermissionError('Notifier emit access denied', { plugin: ctx.pluginId, permission: 'platform.notifier.emit' })),

    subscribe: subPerm
      ? (filter, handler) =>
          adapter.subscribe(filter, async (event) => {
            if (scope) {
              const scopedEvent = event as ScopedNotificationEvent;
              if (scopedEvent._tenantId !== scope.tenantId || scopedEvent._projectId !== scope.projectId) {
                return;
              }
            }
            if (allowedSources && !allowedSources.includes(event.source ?? '')) {return;}
            if (allowedSeverity && !allowedSeverity.includes(event.severity ?? 'info')) {return;}
            await handler(event);
          })
      : () => { throw new PermissionError('Notifier subscribe access denied', { plugin: ctx.pluginId, permission: 'platform.notifier.subscribe' }); },
  } satisfies INotifier;
};

// ─── Registry ────────────────────────────────────────────────────────────────

/**
 * Single source of truth for all platform adapters.
 *
 * Adding a new field to PluginServices causes a compile error here.
 * Platform-only fields (e.g. serviceTransport) live in PlatformServices only
 * and must NOT be in this registry — they are excluded from plugin context.
 * until a corresponding entry is added. Each entry declares (in pipeline order):
 *   - analyticsFactory:      optional product-usage tracking (LLM and embeddings)
 *   - routerFactory:         optional platform-level routing (LLMRouter, etc.)
 *   - resourceBrokerFactory: optional rate limiting / queuing
 *   - postAssemblyFactory:   optional outermost wrap (e.g. PII redaction)
 *   - governance:            plugin-level permission enforcement
 *   - ipc:                   how the adapter crosses the process boundary
 *
 * Pipeline per adapter (left → right, applied by assemblePlatform):
 *   raw → [analyticsFactory] → [routerFactory] → [resourceBrokerFactory] → [postAssemblyFactory] → [governance] → plugin
 */
export const ADAPTER_REGISTRY = {
  activity: {
    governance: {
      strategy: 'wrap',
      fn: (adapter: NonNullable<PlatformServices['activity']>, ctx) =>
        ctx.permissions.platform?.activity ? adapter : createDeniedService('activity', ctx.pluginId),
    },
    ipc: { strategy: 'absent' },
  },
  logger: {
    governance: { strategy: 'wrap', fn: wrapLogger },
    ipc: { strategy: 'local' },
  },

  llm: {
    analyticsFactory: (raw: ILLM, analytics: IAnalytics, config: unknown) =>
      new AnalyticsLLM(raw, analytics, (config as { _pricing?: UsagePricingConfig } | undefined)?._pricing),
    routerFactory: (raw: ILLM, config: unknown) => {
      // config includes { adapterLoader, logger, defaultTier, tierMapping, capabilities, ... }
      // assembled by loader.ts and passed through assemblyHook → assemblePlatform
      const c = config as LLMRouterConfig & { logger?: ILogger };
      return new LLMRouter(raw, c, c.logger);
    },
    resourceBrokerFactory: (raw: ILLM, broker: unknown) =>
      createQueuedLLM(broker as IResourceBroker, raw),
    postAssemblyFactory: (raw: ILLM, config: unknown) => {
      const privacyCfg = (config as { _privacy?: PIIRedactionConfig })._privacy;
      if (!privacyCfg || privacyCfg.enabled === false) { return raw; }
      return createPIIRedactionLLM(raw, privacyCfg);
    },
    governance: { strategy: 'wrap', fn: wrapLlm },
    ipc: { strategy: 'proxy', create: (t) => new LLMProxy(t) },
  },

  embeddings: {
    analyticsFactory: (raw: IEmbeddings, analytics: IAnalytics, config: unknown) =>
      new AnalyticsEmbeddings(raw, analytics, (config as { _pricing?: UsagePricingConfig } | undefined)?._pricing),
    resourceBrokerFactory: (raw: IEmbeddings, broker: unknown) =>
      createQueuedEmbeddings(broker as IResourceBroker, raw),
    governance: { strategy: 'wrap', fn: wrapEmbeddings },
    ipc: { strategy: 'proxy', create: (t) => new EmbeddingsProxy(t) },
  },

  vectorStore: {
    resourceBrokerFactory: (raw: IVectorStore, broker: unknown) =>
      createQueuedVectorStore(broker as IResourceBroker, raw),
    governance: { strategy: 'wrap', fn: wrapVectorStore },
    ipc: { strategy: 'proxy', create: (t) => new VectorStoreProxy(t) },
  },

  cache: {
    governance: { strategy: 'wrap', fn: wrapCache },
    ipc: { strategy: 'proxy', create: (t) => new CacheProxy(t) },
  },

  storage: {
    governance: { strategy: 'wrap', fn: wrapStorage },
    ipc: { strategy: 'proxy', create: (t) => new StorageProxy(t) },
  },

  analytics: {
    governance: {
      strategy: 'wrap',
      fn: (adapter: PlatformServices['analytics'], ctx) => {
        if (ctx.scope?.actorType === 'app' && !ctx.permissions.platform?.analytics) {
          return createDeniedService<PlatformServices['analytics']>('analytics', ctx.pluginId);
        }
        const grant = ctx.permissions.platform?.analyticsRead;
        const types = grant?.types;
        const scoped = isBoundPluginAnalytics(adapter) ? adapter as IPluginAnalytics : undefined;
        const scope = ctx.scope;
        return {
          track: (event: string, properties?: Record<string, unknown>) => {
            const stamped = scope
              ? {
                  ...(properties ?? {}),
                  _tenantId: scope.tenantId,
                  _projectId: scope.projectId,
                  _principalId: scope.principalId,
                }
              : properties;
            return adapter.track(event, stamped);
          },
          identify: (userId: string, traits?: Record<string, unknown>) => adapter.identify(userId, traits),
          flush: () => adapter.flush(),
          getEvents: (query: Parameters<NonNullable<IPluginAnalytics['getEvents']>>[0]) => {
            if (!grant?.projectEvents || !scoped?.getEvents) {
              throw new PermissionError('Analytics getEvents access denied', {
                plugin: ctx.pluginId,
                permission: 'platform.analyticsRead.projectEvents',
              });
            }
            return scoped.getEvents(query);
          },
          getStats: () => {
            if (!grant?.projectStats || !scoped?.getStats) {
              throw new PermissionError('Analytics getStats access denied', {
                plugin: ctx.pluginId,
                permission: 'platform.analyticsRead.projectStats',
              });
            }
            return scoped.getStats();
          },
          getEventTypeStats: (query: { from: string; to: string }) => {
            if (!grant?.projectStats || !scoped?.getEventTypeStats) {
              throw new PermissionError('Analytics getEventTypeStats access denied', {
                plugin: ctx.pluginId,
                permission: 'platform.analyticsRead.projectStats',
              });
            }
            return scoped.getEventTypeStats(query);
          },
          getDailyStats: (query: NonNullable<Parameters<NonNullable<typeof adapter.getDailyStats>>[0]>) => {
            if (!Array.isArray(types) || types.length === 0 || !adapter.getDailyStats) {
              throw new PermissionError('Analytics getDailyStats access denied', {
                plugin: ctx.pluginId,
                permission: 'platform.analyticsRead.types',
              });
            }
            return adapter.getDailyStats(validateAnalyticsReadQuery(query, types));
          },
        };
      },
    },
    ipc: {
      strategy: 'noop',
      create: () => ({
        track: async () => {},
        identify: async () => {},
        flush: async () => {},
      }),
    },
  },

  eventBus: {
    governance: { strategy: 'wrap', fn: wrapEventBus },
    ipc: { strategy: 'proxy', create: (t) => new EventBusProxy(t) },
  },

  config: {
    governance: { strategy: 'pass-through' },
    ipc: { strategy: 'proxy', create: (t) => new ConfigProxy(t) },
  },

  invoke: {
    governance: { strategy: 'pass-through' },
    ipc: {
      strategy: 'noop',
      create: () => ({
        call: async () => ({ success: false as const, error: 'Invoke not available in proxy context' }),
        isAvailable: async () => false,
      }),
    },
  },

  documentDatabase: {
    governance: {
      strategy: 'wrap',
      fn: (adapter, ctx) =>
        wrapDocumentDatabase(adapter, ctx.pluginId, ctx.permissions, ctx.scope),
    },
    ipc: { strategy: 'proxy', create: (t) => new DocumentDatabaseProxy(t) },
  },

  kvStore: {
    governance: {
      strategy: 'wrap',
      fn: (adapter, ctx) =>
        wrapKVStore(adapter, ctx.pluginId, ctx.permissions, ctx.scope),
    },
    ipc: { strategy: 'proxy', create: (t) => new KVStoreProxy(t) },
  },

  logs: {
    governance: { strategy: 'wrap', fn: wrapLogs },
    ipc: {
      strategy: 'noop',
      create: () => ({
        query: async () => ({ logs: [] as never[], total: 0, hasMore: false, source: 'buffer' as const }),
        getById: async () => null,
        search: async () => ({ logs: [] as never[], total: 0, hasMore: false }),
        subscribe: () => () => {},
        getStats: async () => ({}),
        getCapabilities: () => ({
          hasBuffer: false,
          hasPersistence: false,
          hasSearch: false,
          hasStreaming: false,
        }),
      }),
    },
  },

  // Governed outbound MCP client (ADR-0068 / S-428)
  mcp: {
    governance: {
      strategy: 'wrap',
      fn: (adapter, ctx) => {
        const resolved = adapter ?? getMcpClientFactory()?.({
          tenantId: ctx.scope?.tenantId,
          projectId: ctx.scope?.projectId,
          userId: ctx.scope?.userId,
          pluginId: ctx.pluginId,
          securedMode: ctx.scope?.mode === 'secured',
          allowPersonalServers: ctx.allowPersonalMcp === true,
          ...(ctx.isAutomation !== undefined ? { isAutomation: ctx.isAutomation } : {}),
          ...(ctx.mcpAutomationContext ? { automationContext: ctx.mcpAutomationContext } : {}),
          authHeaders: ctx.mcpAuthHeaders,
        });
        return wrapMcpClient(resolved, ctx.permissions, ctx.pluginId);
      },
    },
    ipc: { strategy: 'proxy', create: (t) => new McpProxy(t) },
  },

  // Optional adapters — absent from IPC worker (no proxy implementation yet)
  notifier: {
    governance: { strategy: 'wrap', fn: wrapNotifier },
    ipc: { strategy: 'absent' },
  },

  artifacts: {
    governance: { strategy: 'pass-through' },
    ipc: { strategy: 'absent' },
  },

  snapshotManager: {
    governance: { strategy: 'pass-through' },
    ipc: { strategy: 'absent' },
  },
 
} satisfies { [K in keyof Required<PluginServices>]: AdapterDescriptor<any> };

export type AdapterRegistryKey = keyof typeof ADAPTER_REGISTRY;

// Plain data derivative of ADAPTER_REGISTRY's key set — the registry itself
// holds governance/factory functions and isn't safe to serialize or expose
// on a public API surface. This is: consumers (e.g. the kb-create installer)
// that need to validate a capability/role name against the canonical list
// without pulling in the runtime's internals.
export const ADAPTER_REGISTRY_KEYS: AdapterRegistryKey[] =
  Object.keys(ADAPTER_REGISTRY) as AdapterRegistryKey[];

// Re-export for consumers that only need the governance helpers
export {
  wrapLogger,
  wrapLlm,
  wrapEmbeddings,
  wrapVectorStore,
  wrapCache,
  wrapStorage,
  wrapEventBus,
  wrapLogs,
  wrapNotifier,
  wrapMcpClient,
  createDeniedService,
};

// Re-export permission spec type for use by wrap functions
export type { PermissionSpec };
