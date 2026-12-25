/**
 * @module @kb-labs/marketplace-app/bootstrap
 * Server bootstrap: runService → PlatformRuntime → MarketplaceService → Fastify server.
 */

import { makeAssemblyHook } from "@kb-labs/plugin-runtime";
import { getListenOptions, publishTcpListenAddress } from "@kb-labs/shared-http";
import { runService, type ServiceContext } from "@kb-labs/shared-daemon";
import { interpolateConfig, loadEffectiveConfig, type MarketplaceSourcesConfig } from "@kb-labs/core-config";
import { createErrorEnvelope, ErrorEnvelopeError } from "@kb-labs/core-platform/error-envelope";
import { resolveKbHome } from "@kb-labs/core-platform";
import { createServer } from "@kb-labs/marketplace-api";
import { MarketplaceService } from "@kb-labs/marketplace-core";
import { createExtensionStore } from "@kb-labs/core-extension-store";
import * as path from "node:path";
import type { ILogger } from "@kb-labs/core-platform";
import {
  NpmPackageSource,
  RegistryCatalogClient,
  RegistryPackageSource,
} from "@kb-labs/marketplace-npm";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Marketplace service body. Importable and side-effect-free: it only starts
 * work when called with a resolved {@link ServiceContext}.
 */
export async function setup({
  logger,
  port,
  host,
  platformRoot,
  publishListenAddress,
}: ServiceContext): Promise<() => Promise<void>> {
  const service = await createMarketplaceService(platformRoot, logger);
  const server = await createServer({ service, port, logger });
  await server.listen(getListenOptions(port, host));
  await publishTcpListenAddress(server.server.address(), host, publishListenAddress, "Marketplace service");

  logger.info(`Marketplace service listening on http://${host}:${port}`);
  logger.info(`OpenAPI docs: http://localhost:${port}/docs`);

  return async () => {
    await server.close();
  };
}

/** Construct the same Marketplace resolver used by the daemon, without starting HTTP or Gateway. */
export async function createMarketplaceService(
  platformRoot: string,
  logger: ILogger,
  options: { useExtensionStore?: boolean } = {},
) {
  const kbConfig = await loadEffectiveConfig({ platformRoot });
  const cfgData = isRecord(kbConfig?.data) ? kbConfig.data : {};
  const platformCfg = isRecord(cfgData.platform) ? cfgData.platform : {};
  const deploymentCfg = isRecord(platformCfg.deployment) ? platformCfg.deployment : {};
  const topology = typeof deploymentCfg.topology === 'string' ? deploymentCfg.topology : undefined;
  const allowLocalPaths = topology === undefined || topology === 'local';
  const marketplace = (kbConfig?.data as { marketplace?: { sources?: MarketplaceSourcesConfig } } | undefined)?.marketplace;
  const sourcesConfig = interpolateConfig(marketplace?.sources);
  if (!sourcesConfig?.[0]) {
    throw new ErrorEnvelopeError(createErrorEnvelope('KB_CONFIG_INVALID', { details: { path: 'marketplace.sources' } }));
  }
  const artifactCacheRoot = path.join(resolveKbHome(), 'store', 'artifacts');
  const sources = [
    ...sourcesConfig.flatMap(source => source?.kind === 'registry'
      ? [new RegistryPackageSource({
        registryUrl: source.url,
        signingPublicKey: source.signingPublicKey,
        authToken: source.authToken,
        artifactCacheRoot,
      })]
      : []),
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
  const registryCatalogSource = sourcesConfig.find(source => source?.kind === 'registry');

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
    ...(registryCatalogSource ? { registryCatalog: new RegistryCatalogClient(registryCatalogSource.url) } : {}),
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
