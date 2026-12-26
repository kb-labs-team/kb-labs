#!/usr/bin/env node
import { makeAssemblyHook } from "@kb-labs/plugin-runtime";
import { requireEnvironmentSecret, runService } from "@kb-labs/shared-daemon";
import { getListenOptions } from "@kb-labs/shared-http";
import { RegistryService } from "@kb-labs/marketplace-registry-core";
import { createRegistryServer } from "@kb-labs/marketplace-registry-api";

function parseCsvEnv(value: string | undefined): string[] | undefined {
  if (!value) { return undefined; }
  const entries = value.split(',').map((item) => item.trim()).filter(Boolean);
  return entries.length > 0 ? entries : undefined;
}

async function main(): Promise<void> {
  await runService({
    appId: "marketplace-registry",
    projectScope: "platform",
    defaultPort: 5071,
    portEnvVar: "KB_REGISTRY_PORT",
    // The registry API is an internal Gateway upstream, not an internet edge.
    defaultHost: "127.0.0.1",
    hostEnvVar: "KB_REGISTRY_HOST",
    platform: {
      assemblyHook: makeAssemblyHook(),
    },
    async setup({ platform, logger, port, host, platformRoot }) {
      void platformRoot; // reserved for future per-project scoping

      const service = new RegistryService({
        storage: platform.storage,
        cache: platform.cache,
        logger: platform.logger,
        baseUrl: process.env.KB_REGISTRY_URL ?? `http://localhost:${port}`,
        signingPrivateKey: process.env.KB_REGISTRY_SIGNING_KEY,
        officialNamespaces: parseCsvEnv(process.env.KB_REGISTRY_OFFICIAL_NAMESPACES),
        officialPublisherNamespaces: parseCsvEnv(process.env.KB_REGISTRY_OFFICIAL_PUBLISHER_NAMESPACES),
        siteUrl: process.env.KB_SITE_URL ?? "https://kblabs.ru",
      });

      const internalSecret = requireEnvironmentSecret("GATEWAY_INTERNAL_SECRET");

      const server = await createRegistryServer({
        port,
        host,
        logger: platform.logger,
        registry: service,
        internalSecret,
      });
      await server.listen(getListenOptions(port, host));

      const outboxGatewayUrl = process.env.KB_MARKETPLACE_OUTBOX_GATEWAY_URL?.trim();
      const rawDrainInterval = Number.parseInt(process.env.KB_MARKETPLACE_OUTBOX_INTERVAL_MS ?? "", 10);
      const outboxDrainIntervalMs = Number.isFinite(rawDrainInterval) && rawDrainInterval >= 1_000
        ? rawDrainInterval
        : 5_000;
      let outboxTimer: ReturnType<typeof setInterval> | undefined;
      let drainingOutbox = false;

      if (outboxGatewayUrl) {
        const dispatchOutbox = async () => {
          if (drainingOutbox) { return; }
          drainingOutbox = true;
          try {
            await service.drainOutbox(async (record) => {
              const res = await fetch(outboxGatewayUrl, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  "x-internal-secret": internalSecret,
                  "x-idempotency-key": record.idempotencyKey,
                },
                body: JSON.stringify(record),
              });
              if (!res.ok) {
                throw new Error(`Outbox gateway responded with HTTP ${res.status}`);
              }
            });
          } catch (err) {
            platform.logger.warn("Marketplace outbox drain tick failed", {
              error: err instanceof Error ? err.message : String(err),
            });
          } finally {
            drainingOutbox = false;
          }
        };

        outboxTimer = setInterval(() => {
          void dispatchOutbox();
        }, outboxDrainIntervalMs);
        outboxTimer.unref();
      }

      // Note: actual binding may be via Unix socket (KB_SOCKET_PATH) — see getListenOptions()

      return async () => {
        if (outboxTimer) {
          clearInterval(outboxTimer);
          outboxTimer = undefined;
        }
        await server.close();
      };
    },
  });
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(message);
  process.exitCode = 1;
});
