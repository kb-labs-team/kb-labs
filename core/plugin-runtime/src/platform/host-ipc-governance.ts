/**
 * Host-side IPC governance for out-of-process plugin executions.
 *
 * Applies ExecutionScope prefixing and permission wrappers exactly ONCE on the
 * trusted host before exposing platform adapters over stdio/socket IPC, and
 * derives a host-side adapter allowlist that never exposes `processExecutor`.
 */

import {
  bindPluginActivity,
  bindPluginAnalytics,
  type BillingContext,
  type IPlatformAdapters,
  type IQuotasClient,
  type QuotaGovernanceEngine,
} from '@kb-labs/core-platform';
import { PermissionError, type PermissionSpec, type PluginContextDescriptor } from '@kb-labs/plugin-contracts';
import { applyPluginGovernance, getPlatformQuotaEngine, getPlatformQuotaMetadata } from './pipeline.js';
import { encodeScopeSegment, normalizeExecutionScope } from './execution-scope.js';
import { resolveBillingContext } from './billing-context.js';
import { createHostQuotasClient } from './quota-binding.js';
import { wrapCache } from './adapter-registry.js';
import {
  extractSafeCallerAuthHeaders,
  getMcpClientFactory,
  isAutomationMcpCaller,
  isEligibleForPersonalMcp,
  wrapMcpClient,
} from './mcp-governance.js';

const NOOP_LIFECYCLE = {
  onReady: () => {},
  onDispose: () => {},
  on: () => {},
};

/**
 * Compute the host-side IPC adapter allowlist from a plugin's permissions.
 *
 * Always includes `'logger'`, and NEVER includes `'processExecutor'`.
 */
export function computeAllowedIpcAdapters(
  permissions: PermissionSpec,
  descriptor?: PluginContextDescriptor,
): string[] {
  const allowed: string[] = ['logger'];
  const p = permissions.platform;

  if (Boolean(p?.cache) || Boolean(permissions.state?.namespaces?.length)) {
    allowed.push('cache');
  }
  if (Boolean(p?.storage)) {
    allowed.push('storage');
  }
  if (Boolean(p?.vectorStore)) {
    allowed.push('vectorStore');
  }
  if (Boolean(p?.database?.document)) {
    allowed.push('database.document');
  }
  if (Boolean(p?.database?.kvStore)) {
    allowed.push('database.kv');
  }
  if (Boolean(p?.llm)) {
    allowed.push('llm');
  }
  if (Boolean(p?.embeddings)) {
    allowed.push('embeddings');
  }
  if (Boolean(p?.events)) {
    allowed.push('eventBus');
  }
  if (Boolean(p?.analytics)) {
    allowed.push('analytics');
  }
  if (Boolean(p?.analyticsRead) && (!descriptor || Boolean(descriptor.analyticsReadScope))) {
    allowed.push('analyticsReadHost');
  }
  if (Boolean(p?.activity) && (!descriptor || Boolean(descriptor.activityScope))) {
    allowed.push('activityHost');
  }
  if (Boolean(p?.mcp)) {
    allowed.push('mcp');
  }
  if (Boolean(p?.notifier?.emit) || Boolean(p?.notifier?.subscribe)) {
    allowed.push('notifier');
  }
  if (Boolean(permissions.invoke?.allow?.length)) {
    allowed.push('invoke');
  }

  return allowed;
}

export interface HostGovernedIpcPlatform {
  governed: IPlatformAdapters;
  allowedAdapters: string[];
}

/**
 * Wrap a raw host platform with per-plugin governance and ExecutionScope
 * prefixing for out-of-process IPC, and return the matching adapter allowlist.
 */
export function createHostGovernedIpcPlatform(
  rawPlatform: IPlatformAdapters,
  descriptor: PluginContextDescriptor,
): HostGovernedIpcPlatform {
  const hostSecured =
    (descriptor.hostContext.host === 'rest' && descriptor.hostContext.securedMode === true) ||
    (descriptor.hostContext.host === 'ws' && descriptor.hostContext.securedMode === true);
  const mode =
    descriptor.mode ??
    (hostSecured || process.env.KB_SECURED_MODE === 'true' || Boolean(process.env.GATEWAY_INTERNAL_SECRET)
      ? 'secured'
      : 'local');

  const scope = normalizeExecutionScope({
    mode,
    tenantId: descriptor.tenantId,
    projectId: descriptor.projectId,
    userId: descriptor.userId,
    actorType: 'plugin',
    principalId: descriptor.pluginId,
  });

  const scopedPlatform = Object.create(rawPlatform) as IPlatformAdapters;
  if (rawPlatform.analyticsReadHost && descriptor.analyticsReadScope) {
    Object.defineProperty(scopedPlatform, 'analytics', {
      value: bindPluginAnalytics(
        rawPlatform.analytics,
        rawPlatform.analyticsReadHost,
        descriptor.analyticsReadScope,
      ),
      enumerable: true,
    });
  }
  if (rawPlatform.activityHost) {
    Object.defineProperty(scopedPlatform, 'activity', {
      value: bindPluginActivity(rawPlatform.activityHost, descriptor.activityScope ?? ''),
      enumerable: true,
    });
  }

  const allowPersonalMcp = isEligibleForPersonalMcp(descriptor, descriptor.caller, mode);
  const isAutomation = isAutomationMcpCaller(descriptor, descriptor.caller);
  const mcpAuthHeaders = extractSafeCallerAuthHeaders(descriptor.hostContext);

  const platformMeta = getPlatformQuotaMetadata(rawPlatform);
  const billing = resolveBillingContext({
    installationId: platformMeta?.installationId ?? process.env.KB_INSTALLATION_ID ?? 'default',
    mode,
    tenantId: descriptor.tenantId,
    projectId: descriptor.projectId,
    userId: descriptor.userId,
    caller: descriptor.caller,
    executingPluginId: descriptor.pluginId,
    executionId: descriptor.executionId,
  });
  const platformWithQuota = rawPlatform as IPlatformAdapters & {
    readonly quotaEngine?: QuotaGovernanceEngine;
    readonly quotas?: IQuotasClient;
    readonly billing?: BillingContext;
  };
  const quotaEngine = platformWithQuota.quotaEngine ?? getPlatformQuotaEngine(rawPlatform);
  const quotasClient =
    platformWithQuota.quotas ??
    (quotaEngine ? createHostQuotasClient(quotaEngine, billing) : undefined);

  const mergedLlmQuotaOptions =
    platformMeta?.usagePricing || platformMeta?.usesQueuedLlm || platformMeta?.llmModel
      ? {
          ...(platformMeta.llmModel ? { pinnedModel: platformMeta.llmModel } : {}),
          ...(platformMeta.usagePricing ? { analyticsPricing: platformMeta.usagePricing } : {}),
          ...(platformMeta.usesQueuedLlm ? { usesQueuedLlm: true } : {}),
        }
      : undefined;

  const governedServices = applyPluginGovernance(
    scopedPlatform,
    descriptor.permissions,
    descriptor.pluginId,
    [],
    NOOP_LIFECYCLE,
    undefined,
    scope,
    false,
    { allowPersonalMcp, isAutomation, mcpAuthHeaders },
    {
      billing,
      ...(quotaEngine ? { quotaEngine } : {}),
      ...(quotasClient ? { quotas: quotasClient } : {}),
      ...(platformMeta?.usagePricing ? { usagePricing: platformMeta.usagePricing } : {}),
      ...(mergedLlmQuotaOptions ? { llmQuotaOptions: mergedLlmQuotaOptions } : {}),
    },
  );

  // If only `state.namespaces` is granted (not general `platform.cache`), allow
  // scoped state keys (`state:*` and `u:<user>/state:*`) without exposing
  // arbitrary cache namespaces over IPC.
  const hasStateGrant = Boolean(descriptor.permissions.state?.namespaces?.length);
  const hasCacheGrant = Boolean(descriptor.permissions.platform?.cache);
  if (!hasCacheGrant && hasStateGrant && rawPlatform.cache) {
    const stateNamespaces = [
      'state:',
      ...(scope?.userId ? [`u:${encodeScopeSegment(scope.userId)}/state:`] : []),
    ];
    const stateOnlyCache = wrapCache(rawPlatform.cache, {
      pluginId: descriptor.pluginId,
      permissions: { platform: { cache: { namespaces: stateNamespaces } } },
      lifecycle: NOOP_LIFECYCLE,
      scope,
    });
    Object.defineProperty(governedServices, 'cache', {
      value: stateOnlyCache,
      enumerable: true,
      configurable: true,
    });
  }

  const allowedAdapters = computeAllowedIpcAdapters(descriptor.permissions, descriptor);

  let activityHost: IPlatformAdapters['activityHost'];
  if (rawPlatform.activityHost && descriptor.permissions.platform?.activity && descriptor.activityScope) {
    const pinnedActivityScope = descriptor.activityScope;
    const rawActivityHost = rawPlatform.activityHost;
    activityHost = {
      call: (_clientScope, operation, input) =>
        rawActivityHost.call(pinnedActivityScope, operation, input),
    };
  }

  let analyticsReadHost: IPlatformAdapters['analyticsReadHost'];
  if (rawPlatform.analyticsReadHost && descriptor.permissions.platform?.analyticsRead && descriptor.analyticsReadScope) {
    const pinnedAnalyticsScope = descriptor.analyticsReadScope;
    const rawAnalyticsReadHost = rawPlatform.analyticsReadHost;
    analyticsReadHost = {
      getDailyStats: (_s, q) => rawAnalyticsReadHost.getDailyStats(pinnedAnalyticsScope, q),
      getEvents: (_s, q) => rawAnalyticsReadHost.getEvents(pinnedAnalyticsScope, q),
      getStats: (_s) => rawAnalyticsReadHost.getStats(pinnedAnalyticsScope),
      getEventTypeStats: (_s, q) => rawAnalyticsReadHost.getEventTypeStats(pinnedAnalyticsScope, q),
    };
  }

  let websocket: IPlatformAdapters['websocket'];
  if (rawPlatform.websocket && descriptor.hostType === 'ws') {
    websocket = rawPlatform.websocket;
    if (!allowedAdapters.includes('websocket')) {
      allowedAdapters.push('websocket');
    }
  }

  let config: IPlatformAdapters['config'] = {
    getConfig: async () => {
      throw new PermissionError('Config section access is not permitted over IPC', {
        plugin: descriptor.pluginId,
        permission: 'config',
      });
    },
    getRawConfig: async () => {
      throw new PermissionError('Raw config access is not permitted over IPC', {
        plugin: descriptor.pluginId,
        permission: 'config',
      });
    },
  };
  if (rawPlatform.config && descriptor.configSection) {
    const allowedSection = descriptor.configSection;
    const rawConfig = rawPlatform.config;
    config = {
      getConfig: async (productId, profileId) => {
        const target = productId ?? allowedSection;
        if (target !== allowedSection) {
          throw new PermissionError(
            `Config section '${target}' is not permitted; only '${allowedSection}' is allowed`,
            { plugin: descriptor.pluginId, permission: 'config' },
          );
        }
        return rawConfig.getConfig(target, profileId);
      },
      getRawConfig: async () => {
        throw new PermissionError(
          'Raw config access is not permitted over IPC',
          { plugin: descriptor.pluginId, permission: 'config' },
        );
      },
    };
    if (!allowedAdapters.includes('config')) {
      allowedAdapters.push('config');
    }
  }

  let invoke: IPlatformAdapters['invoke'] = governedServices.invoke;
  if (rawPlatform.invoke && descriptor.permissions.invoke?.allow?.length) {
    const allowList = descriptor.permissions.invoke.allow;
    const rawInvoke = rawPlatform.invoke;
    const isAllowedTarget = (targetPluginId: string): boolean =>
      typeof targetPluginId === 'string' &&
      allowList.some((pattern) =>
        pattern.endsWith('*')
          ? targetPluginId.startsWith(pattern.slice(0, -1))
          : targetPluginId === pattern,
      );
    invoke = {
      call: async <T = unknown>(request: Parameters<IPlatformAdapters['invoke']['call']>[0]) => {
        if (!request || typeof request.pluginId !== 'string' || !isAllowedTarget(request.pluginId)) {
          throw new PermissionError(
            `Invoke target '${request?.pluginId}' is not permitted`,
            { plugin: descriptor.pluginId, permission: 'invoke' },
          );
        }
        return rawInvoke.call<T>(request);
      },
      isAvailable: async (pluginId, command) => {
        if (!isAllowedTarget(pluginId)) {
          throw new PermissionError(
            `Invoke target '${pluginId}' is not permitted`,
            { plugin: descriptor.pluginId, permission: 'invoke' },
          );
        }
        return rawInvoke.isAvailable(pluginId, command);
      },
    };
  }

  const rawMcp = rawPlatform.mcp ?? getMcpClientFactory()?.({
    tenantId: descriptor.tenantId,
    projectId: descriptor.projectId,
    userId: descriptor.userId,
    pluginId: descriptor.pluginId,
    securedMode: mode === 'secured',
    allowPersonalServers: allowPersonalMcp,
    isAutomation,
    authHeaders: mcpAuthHeaders,
  });
  const mcp = rawMcp
    ? wrapMcpClient(rawMcp, descriptor.permissions, descriptor.pluginId)
    : undefined;

  const governed: IPlatformAdapters = {
    ...governedServices,
    processExecutor: undefined,
    activityHost,
    analyticsReadHost,
    websocket,
    config,
    invoke,
    ...(mcp ? { mcp } : {}),
  };

  if (quotasClient) {
    Object.defineProperty(governed, 'quotas', {
      value: quotasClient,
      enumerable: true,
      writable: false,
      configurable: false,
    });
    if (!allowedAdapters.includes('quotas')) {
      allowedAdapters.push('quotas');
    }
  }

  return { governed, allowedAdapters };
}
