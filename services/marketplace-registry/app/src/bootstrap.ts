#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { makeAssemblyHook } from "@kb-labs/plugin-runtime";
import { requireEnvironmentSecret, runService } from "@kb-labs/shared-daemon";
import { getListenOptions } from "@kb-labs/shared-http";
import { RegistryService } from "@kb-labs/marketplace-registry-core";
import { createRegistryServer } from "@kb-labs/marketplace-registry-api";

const OUTBOX_CLAIM_LIMIT = 25;
const OUTBOX_LEASE_MS = 30_000;

function isOutboxLeaseLostError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: unknown }).code === "OUTBOX_LEASE_LOST"
  );
}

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
        const outboxWorkerId = `marketplace-outbox-${process.pid}-${randomUUID().slice(0, 8)}`;
        const dispatchOutbox = async () => {
          if (drainingOutbox) { return; }
          drainingOutbox = true;
          try {
            const claimed = await service.claimPendingOutbox(
              OUTBOX_CLAIM_LIMIT,
              outboxWorkerId,
              OUTBOX_LEASE_MS,
            );
            for (const record of claimed) {
              try {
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
              } catch (err) {
                const message = err instanceof Error ? err.message : String(err);
                try {
                  await service.markOutboxRetryableFailure(record.id, err, outboxWorkerId);
                } catch (fenceErr) {
                  if (isOutboxLeaseLostError(fenceErr)) {
                    platform.logger.warn("Marketplace outbox lease lost before recording failure", {
                      outboxId: record.id,
                      workerId: outboxWorkerId,
                      error: fenceErr instanceof Error ? fenceErr.message : String(fenceErr),
                    });
                  } else {
                    throw fenceErr;
                  }
                }
                platform.logger.warn("Marketplace outbox dispatch failed", {
                  outboxId: record.id,
                  eventType: record.eventType,
                  workerId: outboxWorkerId,
                  error: message,
                });
                continue;
              }

              try {
                await service.markOutboxDispatched(record.id, outboxWorkerId);
              } catch (fenceErr) {
                if (isOutboxLeaseLostError(fenceErr)) {
                  platform.logger.warn("Marketplace outbox lease lost before marking dispatched", {
                    outboxId: record.id,
                    workerId: outboxWorkerId,
                    error: fenceErr instanceof Error ? fenceErr.message : String(fenceErr),
                  });
                  continue;
                }
                throw fenceErr;
              }
            }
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
