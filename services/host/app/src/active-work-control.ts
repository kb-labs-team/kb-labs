import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ActiveWorkRegistry } from "@kb-labs/shared-daemon";
import type { HostActiveWorkItem, ProjectRuntimeManager } from "./project-runtime/manager.js";

export const HOST_ACTIVE_WORK_ADDRESS_HEADER = "x-kb-host-active-work-address";
export const DEFAULT_ACTIVE_WORK_TIMEOUT_MS = 1500;
export const DEFAULT_DRAIN_LEASE_TTL_MS = 30_000;

const MAX_CONTROL_BODY_BYTES = 16 * 1024;

const DRAIN_ALLOWED_PATHS = new Set([
  "/health",
  "/health/live",
  "/health/ready",
  "/health/adapters",
  "/v1/drain",
  "/v1/active-work",
  "/v1/undrain",
  "/v1/shutdown",
]);

export function shouldRejectWhileDraining(
  method: string | undefined,
  rawUrl: string | undefined,
): boolean {
  const path = (rawUrl ?? "/").split("?")[0] || "/";
  if (DRAIN_ALLOWED_PATHS.has(path)) {
    return false;
  }
  const upper = (method ?? "GET").toUpperCase();
  return upper !== "GET" && upper !== "HEAD" && upper !== "OPTIONS";
}

export interface HostActiveWorkControl {
  address: string;
  isDraining(): boolean;
  close(): Promise<void>;
}

export interface HostActiveWorkControlOptions {
  drainLeaseTtlMs?: number;
  activeWorkTimeoutMs?: number;
  onDrainStart?: () => void;
  onDrainEnd?: () => void;
  onShutdown?: () => void;
}

type DrainState = "open" | "draining" | "shutting-down";

function credentialMatches(expected: string, received: string | undefined): boolean {
  if (!received) {return false;}
  const expectedDigest = createHash("sha256").update(expected).digest();
  const receivedDigest = createHash("sha256").update(received).digest();
  return timingSafeEqual(expectedDigest, receivedDigest);
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  response.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
  response.end(body);
}

function readDrainToken(request: IncomingMessage): Promise<string | undefined> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = (value: string | undefined): void => {
      if (settled) {return;}
      settled = true;
      resolve(value);
    };
    request.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_CONTROL_BODY_BYTES) {
        finish(undefined);
        request.resume();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) {return;}
      try {
        const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          finish(undefined);
          return;
        }
        const token = (parsed as Record<string, unknown>).drainToken;
        if (typeof token !== "string" || token.trim().length === 0) {
          finish(undefined);
          return;
        }
        finish(token);
      } catch {
        finish(undefined);
      }
    });
    request.on("error", () => finish(undefined));
  });
}

function listProvidersBounded(
  providers: ActiveWorkRegistry,
  signal: AbortSignal,
): Promise<HostActiveWorkItem[]> {
  if (signal.aborted) {
    return Promise.resolve([{ kind: "project-runtime-indeterminate", id: "host-providers", owningService: "host" }]);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (items: HostActiveWorkItem[]): void => {
      if (settled) {return;}
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(items);
    };
    const onAbort = (): void => {
      finish([{ kind: "project-runtime-indeterminate", id: "host-providers", owningService: "host" }]);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(() => providers.list())
      .then(
        (items) => finish([...items]),
        () => finish([{ kind: "project-runtime-indeterminate", id: "host-providers", owningService: "host" }]),
      );
  });
}

export async function startHostActiveWorkControl(
  credential: string,
  providers: ActiveWorkRegistry,
  projectRuntimes: ProjectRuntimeManager,
  options: HostActiveWorkControlOptions = {},
): Promise<HostActiveWorkControl> {
  if (credential.length < 32) {throw new Error("Host active-work control credential is missing or too short.");}
  const drainLeaseTtlMs = options.drainLeaseTtlMs ?? DEFAULT_DRAIN_LEASE_TTL_MS;
  const activeWorkTimeoutMs = options.activeWorkTimeoutMs ?? DEFAULT_ACTIVE_WORK_TIMEOUT_MS;

  let state: DrainState = "open";
  let drainToken: string | undefined;
  let drainExpiresAt = 0;
  let drainTimer: NodeJS.Timeout | undefined;
  let lastReleasedToken: string | undefined;
  let lastReleasedExpiresAt = 0;

  const clearDrainTimer = (): void => {
    if (drainTimer) {
      clearTimeout(drainTimer);
      drainTimer = undefined;
    }
  };

  const applyDrainStart = (): void => {
    if (options.onDrainStart) {
      options.onDrainStart();
    } else {
      projectRuntimes.beginDrain();
    }
  };

  const applyDrainEnd = (): void => {
    if (options.onDrainEnd) {
      options.onDrainEnd();
    } else {
      projectRuntimes.endDrain();
    }
  };

  const releaseDrain = (reason: "undrain" | "expired"): void => {
    if (state !== "draining") {return;}
    const previousToken = drainToken;
    state = "open";
    drainToken = undefined;
    drainExpiresAt = 0;
    clearDrainTimer();
    if (reason === "undrain" && previousToken) {
      lastReleasedToken = previousToken;
      lastReleasedExpiresAt = Date.now() + drainLeaseTtlMs;
    } else {
      lastReleasedToken = undefined;
      lastReleasedExpiresAt = 0;
    }
    applyDrainEnd();
  };

  const scheduleDrainExpiry = (): void => {
    clearDrainTimer();
    drainTimer = setTimeout(() => {
      releaseDrain("expired");
    }, drainLeaseTtlMs);
    drainTimer.unref?.();
  };

  const isLeaseActive = (now: number): boolean => {
    if (state === "draining" && now >= drainExpiresAt) {
      releaseDrain("expired");
      return false;
    }
    return state === "draining";
  };

  const server: Server = createServer((request, response) => {
    if (!credentialMatches(credential, request.headers.authorization?.replace(/^Bearer /, ""))) {
      response.writeHead(403).end();
      request.resume();
      return;
    }
    if (request.method === "GET" && request.url === "/v1/active-work") {
      const controller = new AbortController();
      const timeout = setTimeout(() => {
        controller.abort(new Error("Host active-work query deadline exceeded"));
      }, activeWorkTimeoutMs);
      timeout.unref?.();
      void Promise.all([
        listProvidersBounded(providers, controller.signal),
        projectRuntimes.listActiveWork(controller.signal).catch((): HostActiveWorkItem[] => [
          { kind: "project-runtime-indeterminate", id: "project-runtimes", owningService: "host" },
        ]),
      ]).then(([local, project]): void => {
        clearTimeout(timeout);
        const items: HostActiveWorkItem[] = [...local, ...project].sort((left, right) =>
          left.owningService.localeCompare(right.owningService) || left.kind.localeCompare(right.kind) || left.id.localeCompare(right.id));
        sendJson(response, 200, items);
      });
      return;
    }

    if (request.method === "POST" && request.url === "/v1/drain") {
      void readDrainToken(request).then((token) => {
        if (!token) {
          sendJson(response, 400, { ok: false, error: "drainToken is required" });
          return;
        }
        if (state === "shutting-down") {
          sendJson(response, 409, { ok: false, error: "host is shutting down" });
          return;
        }
        const now = Date.now();
        if (isLeaseActive(now)) {
          if (!credentialMatches(drainToken!, token)) {
            sendJson(response, 409, { ok: false, error: "drain lease is held by another owner" });
            return;
          }
          drainExpiresAt = now + drainLeaseTtlMs;
          scheduleDrainExpiry();
          sendJson(response, 200, { ok: true, draining: true, expiresAt: new Date(drainExpiresAt).toISOString() });
          return;
        }
        state = "draining";
        drainToken = token;
        drainExpiresAt = now + drainLeaseTtlMs;
        lastReleasedToken = undefined;
        lastReleasedExpiresAt = 0;
        applyDrainStart();
        scheduleDrainExpiry();
        sendJson(response, 200, { ok: true, draining: true, expiresAt: new Date(drainExpiresAt).toISOString() });
      });
      return;
    }

    if (request.method === "POST" && request.url === "/v1/undrain") {
      void readDrainToken(request).then((token) => {
        if (!token) {
          sendJson(response, 400, { ok: false, error: "drainToken is required" });
          return;
        }
        if (state === "shutting-down") {
          sendJson(response, 409, { ok: false, error: "host is shutting down" });
          return;
        }
        const now = Date.now();
        if (!isLeaseActive(now)) {
          if (lastReleasedToken && now < lastReleasedExpiresAt && credentialMatches(lastReleasedToken, token)) {
            sendJson(response, 200, { ok: true, draining: false, idempotent: true });
            return;
          }
          sendJson(response, 409, { ok: false, error: "drain lease is missing, expired, or held by another owner" });
          return;
        }
        if (!credentialMatches(drainToken!, token)) {
          sendJson(response, 409, { ok: false, error: "drain lease is missing, expired, or held by another owner" });
          return;
        }
        releaseDrain("undrain");
        sendJson(response, 200, { ok: true, draining: false });
      });
      return;
    }

    if (request.method === "POST" && request.url === "/v1/shutdown") {
      void readDrainToken(request).then((token) => {
        if (!token) {
          sendJson(response, 400, { ok: false, error: "drainToken is required" });
          return;
        }
        if (state === "shutting-down") {
          sendJson(response, 409, { ok: false, error: "host is already shutting down" });
          return;
        }
        if (!isLeaseActive(Date.now()) || !credentialMatches(drainToken!, token)) {
          sendJson(response, 409, { ok: false, error: "drain lease is missing, expired, or held by another owner" });
          return;
        }
        clearDrainTimer();
        state = "shutting-down";
        sendJson(response, 200, { ok: true, shuttingDown: true });
        if (options.onShutdown) {
          setImmediate(() => {
            options.onShutdown?.();
          });
        }
      });
      return;
    }

    response.writeHead(404).end();
    request.resume();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") {throw new Error("Host active-work control endpoint did not bind a TCP address.");}
  return {
    address: `http://127.0.0.1:${address.port}`,
    isDraining: () => state === "draining" || state === "shutting-down",
    close: () => {
      clearDrainTimer();
      return new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    },
  };
}
