import Fastify, { type FastifyInstance } from "fastify";
import {
  InMemoryStateBroker,
  type HealthStatus,
  type StateBroker,
} from "@kb-labs/core-state-broker";
import { AppendOnlyJournalStateBroker } from "./backends/append-only-journal.js";
import {
  createErrorEnvelope,
  createContextLogger,
  type IContextLogger,
  type ILogger,
} from "@kb-labs/core-platform";
import { ConsoleLogger } from "@kb-labs/core-platform/inmemory";
import {
  createHttpLogger,
  logRequestCompleted,
  resolveRequestKind,
  HttpObservabilityCollector,
  createServiceReadyResponse,
  getListenOptions,
  metricLine,
  registerOpenAPI,
} from "@kb-labs/shared-http";
import type {
  ObservabilityCheck,
  ServiceHealthStatus,
} from "@kb-labs/core-contracts";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

export interface StateDaemonConfig {
  port?: number;
  host?: string;
  secret?: string;
  allowedHosts?: string[];
  logger?: ILogger;
  publishListenAddress?: (address: { host: string; port: number }) => Promise<void>;
}

const DEFAULT_ALLOWED_HOSTS = [
  "localhost",
  "127.0.0.1",
  "::1",
  "::ffff:127.0.0.1",
  "kb-state-daemon",
  "state-daemon",
  "state",
] as const;

function normalizeHostHeader(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.startsWith("[")) {
    const closeBracket = trimmed.indexOf("]");
    return closeBracket >= 0 ? trimmed.slice(1, closeBracket) : trimmed;
  }
  const firstColon = trimmed.indexOf(":");
  if (firstColon === -1) {
    return trimmed;
  }
  // Leave bare IPv6 literals (multiple colons, no brackets) intact.
  if (trimmed.indexOf(":", firstColon + 1) !== -1) {
    return trimmed;
  }
  return trimmed.slice(0, firstColon);
}

function buildAllowedHosts(configuredHost: string, extraHosts?: string[]): Set<string> {
  const allowed = new Set<string>(DEFAULT_ALLOWED_HOSTS);
  const normalizedConfigured = normalizeHostHeader(configuredHost);
  if (
    normalizedConfigured.length > 0 &&
    normalizedConfigured !== "0.0.0.0" &&
    normalizedConfigured !== "::"
  ) {
    allowed.add(normalizedConfigured);
  }
  const envEntries = (process.env.KB_STATE_DAEMON_ALLOWED_HOSTS ?? "").split(",");
  for (const entry of [...(extraHosts ?? []), ...envEntries]) {
    for (const part of entry.split(",")) {
      const normalized = normalizeHostHeader(part);
      if (normalized.length > 0) {
        allowed.add(normalized);
      }
    }
  }
  return allowed;
}

function isProtectedStateRoute(requestUrl: string, routeUrl?: string): boolean {
  const pathname = requestUrl.split("?", 1)[0] ?? "";
  return (
    isStateRoute(requestUrl, routeUrl) ||
    pathname === "/stats" ||
    routeUrl === "/stats"
  );
}

function isStateRoute(requestUrl: string, routeUrl?: string): boolean {
  const pathname = requestUrl.split("?", 1)[0] ?? "";
  return (
    pathname === "/state" ||
    pathname.startsWith("/state/") ||
    routeUrl === "/state" ||
    (routeUrl?.startsWith("/state/") ?? false)
  );
}

function isSecuredTopology(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.KB_SECURED_MODE === "true" || env.KB_TOPOLOGY === "secured";
}

function secretsMatch(provided: string, expected: string): boolean {
  const providedDigest = createHash("sha256").update(provided).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function createFallbackLogger(): IContextLogger {
  return createContextLogger(new ConsoleLogger(), {
    applicationId: "kb-labs",
    serviceId: "state-daemon",
    instanceId: `local:${process.pid}`,
    layer: "service",
  });
}

class StateDaemonRuntime {
  private broker: StateBroker = new InMemoryStateBroker();
  private readonly observability = new HttpObservabilityCollector({
    serviceId: "state-daemon",
    serviceType: "state-daemon",
    version: "1.2.0",
    logsSource: "state-daemon",
  });
  private readonly logger: IContextLogger;
  private server: FastifyInstance | null = null;
  private acceptingRequests = true;

  constructor(
    private readonly config: StateDaemonConfig = {},
    private readonly platformDataRoot?: string,
  ) {
    this.logger = createContextLogger(config.logger ?? createFallbackLogger(), {
      applicationId: "kb-labs",
      serviceId: "state-daemon",
      instanceId: `local:${process.pid}`,
      layer: "service",
    });
  }

  async start(): Promise<void> {
    const port = this.config.port;
    if (port === undefined) {
      throw new Error(
        "State Daemon has no assigned port. Start it through the host or set KB_STATE_DAEMON_PORT before starting the standalone daemon.",
      );
    }
    const host = this.config.host ?? "localhost";

    let server: FastifyInstance | null = null;
    this.acceptingRequests = true;
    try {
      if (this.platformDataRoot) {
        await this.broker.stop();
        const broker = await AppendOnlyJournalStateBroker.open(
          this.platformDataRoot,
        );
        this.broker = broker;
        if (broker.journalWasCorrupt) {
          const diagnostic = createErrorEnvelope(
            "KB_STATE_BROKER_PERSISTENCE_CORRUPT",
          );
          this.logger.warn(diagnostic.message, {
            code: diagnostic.code,
            hint: diagnostic.hint,
          });
        }
      }

      const instance = Fastify({
        logger: false,
        bodyLimit: 1048576,
        routerOptions: { maxParamLength: 2048 },
      });
      server = instance;
      this.server = instance;

      const allowedHosts = buildAllowedHosts(host, this.config.allowedHosts);

      instance.addHook("onRequest", async (request, reply) => {
        if (!this.acceptingRequests) {
          reply.code(503).send();
          return;
        }
        const requestId =
          (request.headers["x-request-id"] as string | undefined) ||
          randomUUID();
        const traceId =
          (request.headers["x-trace-id"] as string | undefined) || randomUUID();

        request.id = requestId;
        reply.header("X-Request-Id", requestId);
        reply.header("X-Trace-Id", traceId);

        request.kbLogger = createHttpLogger(this.logger, {
          serviceId: "state-daemon",
          layer: "service",
          component: "http-request",
          requestId,
          traceId,
          method: request.method,
          // Use the route template so dynamic cache keys are never logged.
          url: request.routeOptions.url ?? request.url,
          operation: "http.request",
        });
        const requestKind = resolveRequestKind(request, reply);
        request.kbLogger.debug("HTTP request started", {
          "http.request_kind": requestKind,
        });

        if (request.headers.origin !== undefined) {
          reply.code(403).send({
            ok: false,
            error: createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              message: "Browser cross-origin access to State Daemon is forbidden.",
            }),
          });
          return;
        }

        const rawHost = request.headers.host;
        if (
          typeof rawHost !== "string" ||
          rawHost.trim().length === 0 ||
          !allowedHosts.has(normalizeHostHeader(rawHost))
        ) {
          reply.code(403).send({
            ok: false,
            error: createErrorEnvelope("KB_AUTH_FORBIDDEN", {
              message: "Untrusted Host header for State Daemon.",
              hint: "Connect via localhost, loopback, or a host listed in KB_STATE_DAEMON_ALLOWED_HOSTS.",
            }),
          });
          return;
        }

        const expectedSecret =
          this.config.secret ?? process.env.KB_STATE_DAEMON_SECRET;
        if (isProtectedStateRoute(request.url, request.routeOptions.url)) {
          if (!expectedSecret) {
            if (
              isSecuredTopology() ||
              Boolean(process.env.GATEWAY_INTERNAL_SECRET)
            ) {
              reply.code(503).send({
                ok: false,
                error: createErrorEnvelope("KB_AUTH_REQUIRED", {
                  message: "State daemon authentication secret is not configured in secured mode.",
                  hint: "Set KB_STATE_DAEMON_SECRET before handling protected state requests.",
                }),
              });
              return;
            }
          } else {
            const rawSecret =
              request.headers["x-state-secret"] ??
              request.headers["x-internal-secret"];
            const providedSecret =
              typeof rawSecret === "string" ? rawSecret : undefined;
            if (!providedSecret || !secretsMatch(providedSecret, expectedSecret)) {
              reply.code(401).send({
                ok: false,
                error: createErrorEnvelope("KB_AUTH_REQUIRED", {
                  message: "State daemon authentication required.",
                  hint: "Provide the matching x-state-secret or x-internal-secret header.",
                }),
              });
              return;
            }
          }
        }

        if (request.method === "OPTIONS") {
          reply.code(204).send();
        }
      });
      instance.addHook("onResponse", async (request, reply) => {
        logRequestCompleted(request, reply);
      });

      await registerOpenAPI(instance, {
        title: "KB Labs State Daemon",
        description:
          "State broker service for persistent cross-invocation state",
        version: "1.2.0",
        servers: [{ url: `http://${host}:${port}`, description: "Local dev" }],
        ui: false,
      });

      this.observability.register(instance);
      this.registerRoutes(instance);
      this.observability.recordOperation("state.bootstrap", 0, "ok");
      await instance.listen(getListenOptions(port, host));
      const address = instance.server.address();
      if (address === null) {
        throw new Error("State daemon did not bind an address.");
      }
      if (typeof address !== "string") {
        await this.config.publishListenAddress?.({ host, port: address.port });
      }
    } catch (startupError) {
      this.acceptingRequests = false;
      const cleanup = await Promise.allSettled([
        Promise.resolve().then(() => server?.close()),
        Promise.resolve().then(() => this.broker.stop()),
      ]);
      this.server = null;
      this.broker = new InMemoryStateBroker();
      const cleanupErrors = cleanup
        .filter(
          (result): result is PromiseRejectedResult =>
            result.status === "rejected",
        )
        .map((result) => result.reason);
      if (cleanupErrors.length > 0) {
        throw new AggregateError(
          [startupError, ...cleanupErrors],
          "State Daemon startup and cleanup failed.",
        );
      }
      throw startupError;
    }
  }

  async stop(): Promise<void> {
    if (this.server) {
      this.acceptingRequests = false;
      await this.server.close();
      this.server = null;
    }
    await this.broker.stop();
  }

  private getBrokerHealth() {
    return this.observability.observeOperation("state.health", () =>
      this.broker.getHealth(),
    );
  }

  private getBrokerStats() {
    return this.observability.observeOperation("state.stats", () =>
      this.broker.getStats(),
    );
  }

  private registerRoutes(server: FastifyInstance): void {
    server.get("/health", { config: { kbRequestKind: "probe" } }, async (request) => {
      const health = await this.getBrokerHealth();
      const expectedSecret = this.config.secret ?? process.env.KB_STATE_DAEMON_SECRET;
      const rawSecret = request.headers["x-state-secret"] ?? request.headers["x-internal-secret"];
      const authenticated = Boolean(expectedSecret && typeof rawSecret === "string" && secretsMatch(rawSecret, expectedSecret));
      if (authenticated || (!expectedSecret && !isSecuredTopology() && !process.env.GATEWAY_INTERNAL_SECRET)) {
        return health;
      }
      const { namespaces: _namespaces, byTenant: _byTenant, ...redacted } = health as unknown as Record<string, unknown>;
      return redacted;
    });

    server.get("/ready", { config: { kbRequestKind: "probe" } }, async (_request, reply) => {
      const health = await this.getBrokerHealth();
      const degraded = health.status !== "ok";
      if (degraded) {
        reply.code(503);
      }
      return createServiceReadyResponse({
        ready: health.status === "ok",
        status: degraded ? "degraded" : "ready",
        reason: degraded ? `state_broker_${health.status}` : "ready",
        components: {
          stateBroker: {
            ready: health.status === "ok",
            status: health.status,
          },
        },
      });
    });

    server.get("/stats", { config: { kbRequestKind: "probe" } }, async () => {
      const stats = await this.getBrokerStats();
      if (this.broker instanceof AppendOnlyJournalStateBroker) {
        return { ...stats, journal: this.broker.getJournalStats() };
      }
      return stats;
    });

    server.get("/metrics", { config: { kbRequestKind: "probe" } }, async (_request, reply) => {
      const health = await this.getBrokerHealth();
      const stats = await this.getBrokerStats();
      reply.header("Content-Type", "text/plain; version=0.0.4; charset=utf-8");
      return this.observability.renderPrometheusMetrics(
        mapBrokerHealthStatus(health.status),
        buildBrokerMetricLines(stats),
      );
    });

    server.get("/observability/describe", { config: { kbRequestKind: "probe" } }, async () =>
      this.observability.buildDescribe(),
    );

    server.get("/observability/health", { config: { kbRequestKind: "probe" } }, async () => {
      const health = await this.getBrokerHealth();
      const stats = await this.getBrokerStats();

      return this.observability.buildHealth({
        status: mapBrokerHealthStatus(health.status),
        checks: buildBrokerChecks(health),
        meta: {
          serviceHealthEndpoint: "/health",
          statsEndpoint: "/stats",
          totalEntries: stats.totalEntries,
          totalSize: stats.totalSize,
          hitRate: stats.hitRate,
          missRate: stats.missRate,
          evictions: stats.evictions,
        },
      });
    });

    server.get("/state/:key", { config: { kbRequestKind: "polling" } }, async (request, reply) => {
      const { key } = request.params as { key: string };
      const value = await this.observability.observeOperation("state.get", () =>
        this.broker.get(key),
      );

      if (value === null) {
        reply.code(404);
        return null;
      }

      reply.type("application/json");
      return JSON.stringify(value);
    });

    server.put("/state/:key", { config: { kbRequestKind: "polling" } }, async (request, reply) => {
      const { key } = request.params as { key: string };
      const { value, ttl } = request.body as { value: unknown; ttl?: unknown };
      const parsedTtl = parseRequestTtl(ttl);
      if (!parsedTtl.ok) {
        reply.code(400);
        return invalidTtlResponse();
      }
      await this.observability.observeOperation("state.set", () =>
        this.broker.set(key, value, parsedTtl.ttl),
      );
      reply.code(204);
      return null;
    });

    server.put("/state/:key/if-absent", { config: { kbRequestKind: "polling" } }, async (request, reply) => {
      const { key } = request.params as { key: string };
      const { value, ttl } = request.body as { value: unknown; ttl?: unknown };
      const parsedTtl = parseRequestTtl(ttl);
      if (!parsedTtl.ok) {
        reply.code(400);
        return invalidTtlResponse();
      }
      const inserted = await this.observability.observeOperation(
        "state.setIfNotExists",
        () => this.broker.setIfNotExists(key, value, parsedTtl.ttl),
      );
      reply.code(inserted ? 204 : 409);
      return null;
    });

    server.put("/state/:key/zset", { config: { kbRequestKind: "polling" } }, async (request, reply) => {
      const { key } = request.params as { key: string };
      const { score, member } = request.body as {
        score: number;
        member: string;
      };
      await this.observability.observeOperation("state.zadd", () =>
        this.broker.zadd(key, score, member),
      );
      reply.code(204);
      return null;
    });

    server.delete("/state/:key/zset", { config: { kbRequestKind: "polling" } }, async (request, reply) => {
      const { key } = request.params as { key: string };
      const { member } = request.body as { member: string };
      await this.observability.observeOperation("state.zrem", () =>
        this.broker.zrem(key, member),
      );
      reply.code(204);
      return null;
    });

    server.get("/state/:key/range", { config: { kbRequestKind: "polling" } }, async (request, reply) => {
      const { key } = request.params as { key: string };
      const query = request.query as { min?: string; max?: string };
      const members = await this.observability.observeOperation(
        "state.zrangebyscore",
        () =>
          this.broker.zrangebyscore(key, Number(query.min), Number(query.max)),
      );
      reply.type("application/json");
      return members;
    });

    server.delete("/state/:key/range", { config: { kbRequestKind: "polling" } }, async (request, reply) => {
      const { key } = request.params as { key: string };
      const query = request.query as { min?: unknown; max?: unknown };
      const parseBound = (raw: unknown): number | null => {
        if (typeof raw !== "string" || raw.trim().length === 0) {
          return null;
        }
        const parsed = Number(raw);
        return Number.isFinite(parsed) ? parsed : null;
      };
      const min = parseBound(query.min);
      const max = parseBound(query.max);
      if (min === null || max === null) {
        reply.code(400);
        return {
          ok: false,
          error: createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
            message: "Query parameters min and max must be finite numbers.",
            hint: "Pass numeric min and max query parameters (for example ?min=0&max=1000).",
          }),
        };
      }
      const removed = await this.observability.observeOperation(
        "state.zremrangebyscore",
        () => this.broker.zremrangebyscore(key, min, max),
      );
      reply.type("application/json");
      return { removed };
    });

    server.delete("/state/:key", { config: { kbRequestKind: "polling" } }, async (request, reply) => {
      const { key } = request.params as { key: string };
      await this.observability.observeOperation("state.delete", () =>
        this.broker.delete(key),
      );
      reply.code(204);
      return null;
    });

    server.post("/state/clear", { config: { kbRequestKind: "polling" } }, async (request, reply) => {
      const pattern = (request.query as { pattern?: string }).pattern;
      await this.observability.observeOperation("state.clear", () =>
        this.broker.clear(pattern),
      );
      reply.code(204);
      return null;
    });

    server.post("/state/lookup", { config: { kbRequestKind: "polling" } }, async (request, reply) => {
      const { key } = request.body as { key: string };
      const value = await this.observability.observeOperation("state.get", () => this.broker.get(key));
      if (value === null) {
        reply.type("application/json");
        return JSON.stringify(null);
      }
      reply.type("application/json");
      return JSON.stringify(value);
    });

    server.post("/state/store", { config: { kbRequestKind: "polling" } }, async (request, reply) => {
      const { key, value, ttl } = request.body as { key: string; value: unknown; ttl?: unknown };
      const parsedTtl = parseRequestTtl(ttl);
      if (!parsedTtl.ok) {
        reply.code(400);
        return invalidTtlResponse();
      }
      await this.observability.observeOperation("state.set", () => this.broker.set(key, value, parsedTtl.ttl));
      reply.code(204);
      return null;
    });

    server.post("/state/remove", { config: { kbRequestKind: "polling" } }, async (request, reply) => {
      const { key } = request.body as { key: string };
      await this.observability.observeOperation("state.delete", () => this.broker.delete(key));
      reply.code(204);
      return null;
    });

    server.post("/state/put-if-absent", { config: { kbRequestKind: "polling" } }, async (request, reply) => {
      const { key, value, ttl } = request.body as { key: string; value: unknown; ttl?: unknown };
      const parsedTtl = parseRequestTtl(ttl);
      if (!parsedTtl.ok) {
        reply.code(400);
        return invalidTtlResponse();
      }
      const inserted = await this.observability.observeOperation("state.setIfNotExists", () =>
        this.broker.setIfNotExists(key, value, parsedTtl.ttl));
      reply.code(inserted ? 204 : 409);
      return null;
    });
  }
}

export class StateDaemonServer {
  private readonly runtime: StateDaemonRuntime;

  constructor(config: StateDaemonConfig = {}) {
    this.runtime = new StateDaemonRuntime(config);
  }

  async start(): Promise<void> {
    await this.runtime.start();
  }

  async stop(): Promise<void> {
    await this.runtime.stop();
  }
}

/** Internal host composition entry point; omitted from the package root. */
export function createDurableStateDaemon(
  config: StateDaemonConfig,
  platformDataRoot: string,
): Pick<StateDaemonServer, "start" | "stop"> {
  const runtime = new StateDaemonRuntime(config, platformDataRoot);
  return {
    start: () => runtime.start(),
    stop: () => runtime.stop(),
  };
}

const MAX_TTL_MS = 365 * 24 * 60 * 60 * 1000 * 100;

function parseRequestTtl(
  raw: unknown,
): { ok: true; ttl: number | null | undefined } | { ok: false } {
  if (raw === undefined || raw === null) {
    return { ok: true, ttl: raw };
  }
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 && raw <= MAX_TTL_MS) {
    return { ok: true, ttl: raw };
  }
  return { ok: false };
}

function invalidTtlResponse() {
  return {
    ok: false,
    error: createErrorEnvelope("KB_RUNTIME_INPUT_INVALID", {
      message: "ttl must be a positive safe integer within bounds or null.",
      hint: "Omit ttl for the 5-minute default, pass null for a non-expiring entry, or pass a positive integer millisecond duration up to 100 years.",
    }),
  };
}

function mapBrokerHealthStatus(
  status: HealthStatus["status"],
): ServiceHealthStatus {
  if (status === "ok") {
    return "healthy";
  }
  if (status === "degraded") {
    return "degraded";
  }
  return "unhealthy";
}

function buildBrokerChecks(
  health: Awaited<ReturnType<StateBroker["getHealth"]>>,
): ObservabilityCheck[] {
  return [
    {
      id: "state-broker",
      status:
        health.status === "ok"
          ? "ok"
          : health.status === "degraded"
            ? "warn"
            : "error",
      message: `Broker status is ${health.status}`,
    },
  ];
}

function buildBrokerMetricLines(
  stats: Awaited<ReturnType<StateBroker["getStats"]>>,
): string[] {
  return [
    "# HELP state_broker_entries_total Total entries stored by the state broker",
    "# TYPE state_broker_entries_total gauge",
    metricLine("state_broker_entries_total", stats.totalEntries),
    "# HELP state_broker_size_bytes Estimated total size of state broker entries",
    "# TYPE state_broker_size_bytes gauge",
    metricLine("state_broker_size_bytes", stats.totalSize),
    "# HELP state_broker_evictions_total Number of evicted state broker entries",
    "# TYPE state_broker_evictions_total gauge",
    metricLine("state_broker_evictions_total", stats.evictions),
  ];
}
