/**
 * @module @kb-labs/marketplace-app/bootstrap
 * Server bootstrap: runService → PlatformRuntime → MarketplaceService → Fastify server.
 */

import { makeAssemblyHook } from "@kb-labs/plugin-runtime";
import { getListenOptions, publishTcpListenAddress } from "@kb-labs/shared-http";
import { runService, type ServiceContext } from "@kb-labs/shared-daemon";
import { clearCaches, interpolateConfig, loadEffectiveConfig, type MarketplaceSourcesConfig } from "@kb-labs/core-config";
import { createErrorEnvelope, ErrorEnvelopeError } from "@kb-labs/core-platform/error-envelope";
import { resolveKbHome } from "@kb-labs/core-platform";
import { createServer } from "@kb-labs/marketplace-api";
import { MarketplaceService } from "@kb-labs/marketplace-core";
import { createExtensionStore } from "@kb-labs/core-extension-store";
import * as path from "node:path";
import type { ILogger } from "@kb-labs/core-platform";
import {
  CompositeRegistryCatalog,
  NpmPackageSource,
  RegistryCatalogClient,
  RegistryPackageSource,
} from "@kb-labs/marketplace-npm";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface MarketplaceSetupOptions {
  resolveProjectRoot?: (projectId: string) => Promise<string | undefined>;
}

/**
 * Marketplace service body. Importable and side-effect-free: it only starts
 * work when called with a resolved {@link ServiceContext}.
 */
export async function setup(
  {
    logger,
    port,
    host,
    platformRoot,
    publishListenAddress,
  }: ServiceContext,
  options?: MarketplaceSetupOptions,
): Promise<() => Promise<void>> {
  const service = await createMarketplaceService(platformRoot, logger);
  const server = await createServer({
    service,
    port,
    logger,
    ...(options?.resolveProjectRoot ? { resolveProjectRoot: options.resolveProjectRoot } : {}),
  });
  await server.listen(getListenOptions(port, host));
  await publishTcpListenAddress(server.server.address(), host, publishListenAddress, "Marketplace service");

  logger.info(`Marketplace service listening on http://${host}:${port}`);
  logger.info(`OpenAPI docs: http://localhost:${port}/docs`);

  return async () => {
    await server.close();
  };
}

async function buildMarketplaceSourcesAndCatalog(platformRoot: string, logger: ILogger) {
  const kbConfig = await loadEffectiveConfig({ platformRoot });
  const marketplace = (kbConfig?.data as { marketplace?: { sources?: MarketplaceSourcesConfig } } | undefined)?.marketplace;
  const rawSources = marketplace?.sources;
  // Never expand `${ENV}` references inside `authToken` fields added or modified
  // in the API-writable local config layer; preserve env expansion ONLY for
  // verbatim `(url, authToken)` pairs originating from platform/generated layers.
  const trustedLayerTokens = new Set<string>();
  for (const layer of kbConfig?.layers ?? []) {
    if (layer.layer !== 'platform' && layer.layer !== 'generated') { continue; }
    const layerSources = (layer.data as { marketplace?: { sources?: unknown } } | undefined)?.marketplace?.sources;
    if (!Array.isArray(layerSources)) { continue; }
    for (const entry of layerSources) {
      if (isRecord(entry) && entry.kind === 'registry' && typeof entry.url === 'string' && typeof entry.authToken === 'string') {
        trustedLayerTokens.add(`${entry.url.trim()}\0${entry.authToken}`);
      }
    }
  }
  const hasLocalSourcesOverride = (kbConfig?.layers ?? []).some(
    layer => layer.layer === 'local'
      && Array.isArray((layer.data as { marketplace?: { sources?: unknown } } | undefined)?.marketplace?.sources),
  );
  const sourcesConfig = rawSources?.map((source) => {
    if (!source || source.kind !== 'registry') {
      return interpolateConfig(source);
    }
    const interpolated = interpolateConfig({ ...source, authToken: undefined });
    const rawToken = source.authToken;
    const isTrustedEnvToken = typeof rawToken === 'string'
      && (!hasLocalSourcesOverride || trustedLayerTokens.has(`${source.url.trim()}\0${rawToken}`));
    const authToken = typeof rawToken === 'string' && rawToken.length > 0
      ? (isTrustedEnvToken ? interpolateConfig(rawToken) : (rawToken.includes('${') ? undefined : rawToken))
      : undefined;
    return {
      ...interpolated,
      ...(authToken ? { authToken } : {}),
    };
  }) as MarketplaceSourcesConfig | undefined;
  if (!sourcesConfig?.[0]) {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_CONFIG_INVALID', { details: { path: 'marketplace.sources' } }));
  }
  const artifactCacheRoot = path.join(resolveKbHome(), 'store', 'artifacts');
  const firstNpmSource = sourcesConfig.find(source => source?.kind === 'npm' && typeof source.url === 'string' && source.url.trim().length > 0);
  const dependencyRegistryUrl = firstNpmSource?.url;
  const sources = [
    ...sourcesConfig.flatMap(source => {
      if (source?.kind !== 'registry') { return []; }
      const parsedUrl = new URL(source.url);
      if (source.authToken && parsedUrl.protocol !== 'https:') {
        throw new ErrorEnvelopeError(createErrorEnvelope('KB_CONFIG_INVALID', {
          details: { path: 'marketplace.sources' },
          message: `Registry source "${source.url}" requires HTTPS when authToken is configured.`,
        }));
      }
      return [new RegistryPackageSource({
        registryUrl: source.url,
        signingPublicKey: source.signingPublicKey,
        authToken: source.authToken,
        artifactCacheRoot,
        ...(dependencyRegistryUrl ? { dependencyRegistryUrl } : {}),
      })];
    }),
    ...sourcesConfig.flatMap(source => source?.kind === 'npm'
      ? [new NpmPackageSource({
        registryUrl: source.url,
        platformRoot,
        artifactCacheRoot,
        redactSensitiveValues: value => 'redactSensitiveValues' in logger && typeof logger.redactSensitiveValues === 'function'
          ? logger.redactSensitiveValues(value) : value,
      })]
      : []),
  ];
  // Public catalog routes are intentionally exempt from Marketplace read auth,
  // so RegistryCatalogClient must NEVER inherit private install authTokens.
  const registryCatalogClients = sourcesConfig.flatMap(source => source?.kind === 'registry'
    ? [new RegistryCatalogClient(source.url)]
    : []);
  const registryCatalog = registryCatalogClients.length === 1
    ? registryCatalogClients[0]
    : registryCatalogClients.length > 1
      ? new CompositeRegistryCatalog(registryCatalogClients)
      : undefined;
  return { kbConfig, sources, registryCatalog };
}

/** Construct the same Marketplace resolver used by the daemon, without starting HTTP or Gateway. */
export async function createMarketplaceService(
  platformRoot: string,
  logger: ILogger,
  options: { useExtensionStore?: boolean } = {},
) {
  const { kbConfig, sources, registryCatalog } = await buildMarketplaceSourcesAndCatalog(platformRoot, logger);
  const cfgData = isRecord(kbConfig?.data) ? kbConfig.data : {};
  const platformCfg = isRecord(cfgData.platform) ? cfgData.platform : {};
  const deploymentCfg = isRecord(platformCfg.deployment) ? platformCfg.deployment : {};
  const topology = typeof deploymentCfg.topology === 'string' ? deploymentCfg.topology : undefined;
  const allowLocalPaths = topology === undefined || topology === 'local';

  const resolveAdapterSlots = async (packageId: string): Promise<string[]> => {
    const currentConfig = await loadEffectiveConfig({ platformRoot });
    const data = isRecord(currentConfig?.data) ? currentConfig.data : {};
    const platform = isRecord(data.platform) ? data.platform : {};
    const adapters = isRecord(platform.adapters) ? interpolateConfig(platform.adapters, false) : {};
    const slots: string[] = [];
    for (const [slot, binding] of Object.entries(adapters)) {
      if (binding === packageId || (Array.isArray(binding) && binding.includes(packageId))) {
        slots.push(slot);
      }
    }
    return slots;
  };

  const service = new MarketplaceService({
    platformRoot,
    logger,
    allowLocalPaths,
    ...(options.useExtensionStore === false ? {} : { extensionStore: createExtensionStore({ platformRoot }) }),
    sources,
    ...(registryCatalog ? { registryCatalog } : {}),
    reloadSources: async () => {
      clearCaches();
      const next = await buildMarketplaceSourcesAndCatalog(platformRoot, logger);
      return { sources: next.sources, registryCatalog: next.registryCatalog };
    },
    resolveAdapterSlots,
    resolveSelectedAdapterSlot: async (packageId) => (await resolveAdapterSlots(packageId))[0] ?? null,
  });

  return service;
}

export async function bootstrap(_cwd: string = process.cwd()): Promise<void> {
  await runService({
    appId: "marketplace",
    projectScope: "platform",
    startDir: _cwd,
    defaultPort: 5070,
    portEnvVar: "KB_MARKETPLACE_PORT",
    // Defaults to 0.0.0.0 for Docker/dev compat. Set KB_MARKETPLACE_HOST=127.0.0.1 to restrict to loopback.
    defaultHost: "0.0.0.0",
    hostEnvVar: "KB_MARKETPLACE_HOST",
    platform: {
      assemblyHook: makeAssemblyHook(),
    },
    setup,
  });
}
