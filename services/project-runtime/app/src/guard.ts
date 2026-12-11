/**
 * @module @kb-labs/project-runtime-app/guard
 *
 * The runtime's single entry point for the host. It
 *
 * - accepts a request only when it carries the shared secret (the runtime is
 *   never a public listener; only the host knows the secret),
 * - answers `GET /__runtime/health` itself, and
 * - forwards `/<moduleId>/<path>` to the module bound on its own loopback
 *   port, with `/<moduleId>` stripped.
 *
 * Modules keep their own ephemeral loopback ports. Those are not secret-gated
 * (the modules are the existing rest/workflow servers); the guard is the only
 * address the host is told about.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { connect } from "node:net";
import type { Duplex } from "node:stream";
import type { IContextLogger } from "@kb-labs/core-platform";
import type { ActiveWorkItem } from "@kb-labs/shared-daemon";
import { FORWARDED_IDENTITY_HEADER_NAMES } from "@kb-labs/gateway-contracts";
import { createProjectCommandExecutionProof, PROJECT_COMMAND_EXECUTION_PROOF_HEADER } from "@kb-labs/shared-daemon";
import {
  RUNTIME_ACTIVE_WORK_PATH,
  RUNTIME_HEALTH_PATH,
  RUNTIME_PROJECT_HEADER,
  RUNTIME_TOKEN_HEADER,
  type RuntimeHealth,
} from "./protocol.js";

export interface GuardModuleAddress {
  host: string;
  port: number;
}

export interface RuntimeGuardOptions {
  token: string;
  projectId: string;
  projectRoot: string;
  /** Module id -> loopback address of that module. */
  modules: Readonly<Record<string, GuardModuleAddress>>;
  logger: IContextLogger;
  listActiveWork: () => Promise<readonly ActiveWorkItem[]>;
}

export interface RuntimeGuard {
  listen(address: { host: string; port: number }): Promise<{ host: string; port: number }>;
  close(): Promise<void>;
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const WS_FORWARD_HEADERS = new Set<string>([
  ...FORWARDED_IDENTITY_HEADER_NAMES,
  "x-request-id",
  "x-trace-id",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-protocol",
  "sec-websocket-extensions",
]);

const WS_PLUGIN_PATH = /^\/rest\/api\/v1\/ws\/plugins\/[A-Za-z0-9._~@-]+(?:\/[A-Za-z0-9._~-]+)*$/;
const WS_HANDSHAKE_TIMEOUT_MS = 10_000;
const MAX_WS_HANDSHAKE_BYTES = 16 * 1024;

function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

/** Constant-time comparison; hashing first makes the lengths equal. */
export function tokenMatches(expected: string, received: unknown): boolean {
  if (typeof received !== "string") {
    return false;
  }
  return timingSafeEqual(digest(expected), digest(received));
}

function forwardHeaders(
  incoming: IncomingHttpHeaders,
  address: GuardModuleAddress,
  projectId: string,
  method: string,
  path: string,
  runtimeToken: string,
): IncomingHttpHeaders {
  const headers: IncomingHttpHeaders = {};
  for (const [name, value] of Object.entries(incoming)) {
    const lower = name.toLowerCase();
    if (
      HOP_BY_HOP.has(lower) ||
      lower === RUNTIME_TOKEN_HEADER ||
      lower === RUNTIME_PROJECT_HEADER ||
      lower === PROJECT_COMMAND_EXECUTION_PROOF_HEADER ||
      lower === "host"
    ) {
      continue;
    }
    headers[lower] = value;
  }
  headers.host = `${address.host}:${address.port}`;
  headers[RUNTIME_PROJECT_HEADER] = projectId;
  headers[PROJECT_COMMAND_EXECUTION_PROOF_HEADER] = createProjectCommandExecutionProof(runtimeToken, {
    projectId,
    method,
    path,
  });
  return headers;
}

function sendJson(
  res: ServerResponse,
  statusCode: number,
  body: unknown,
): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function isReachable(address: GuardModuleAddress): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host: address.host, port: address.port });
    const done = (up: boolean): void => {
      socket.destroy();
      resolve(up);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

export function createRuntimeGuard(options: RuntimeGuardOptions): RuntimeGuard {
  const { token, projectId, projectRoot, modules, logger } = options;
  const startedAt = Date.now();
  const upgradedSockets = new Set<Duplex>();

  const health = async (res: ServerResponse): Promise<void> => {
    const entries = await Promise.all(
      Object.entries(modules).map(
        async ([id, address]) =>
          [id, (await isReachable(address)) ? "up" : "down"] as const,
      ),
    );
    const allUp = entries.every(([, state]) => state === "up");
    const body: RuntimeHealth = {
      status: allUp ? "ok" : "degraded",
      projectId,
      projectRoot,
      pid: process.pid,
      uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
      modules: Object.fromEntries(entries),
    };
    sendJson(res, allUp ? 200 : 503, body);
  };

  const proxy = (
    req: IncomingMessage,
    res: ServerResponse,
    address: GuardModuleAddress,
    path: string,
  ): void => {
    const upstream = httpRequest(
      {
        host: address.host,
        port: address.port,
        method: req.method,
        path,
        headers: forwardHeaders(req.headers, address, projectId, req.method ?? "GET", path, token),
      },
      (upstreamRes) => {
        const headers: IncomingHttpHeaders = {};
        for (const [name, value] of Object.entries(upstreamRes.headers)) {
          if (!HOP_BY_HOP.has(name.toLowerCase())) {
            headers[name] = value;
          }
        }
        res.writeHead(upstreamRes.statusCode ?? 502, headers);
        upstreamRes.pipe(res);
        upstreamRes.once("error", () => res.destroy());
      },
    );
    upstream.once("error", (error) => {
      logger.warn("Runtime guard could not reach a module", {
        error: error.message,
        path,
      });
      sendJson(res, 502, { error: "module_unreachable" });
    });
    res.once("close", () => upstream.destroy());
    req.pipe(upstream);
  };

  const server: Server = createServer((req, res) => {
    if (!tokenMatches(token, req.headers[RUNTIME_TOKEN_HEADER])) {
      // Same answer for a missing and a wrong secret; nothing else is revealed.
      sendJson(res, 403, { error: "forbidden" });
      req.resume();
      return;
    }
    const url = req.url ?? "/";
    const pathname = url.split("?", 1)[0]!;
    if (pathname === RUNTIME_HEALTH_PATH) {
      void health(res);
      return;
    }
    if (pathname === RUNTIME_ACTIVE_WORK_PATH && req.method === "GET") {
      void options.listActiveWork().then((items) => sendJson(res, 200, items), (error: unknown) => {
        logger.error("Runtime could not list active work", error instanceof Error ? error : undefined);
        sendJson(res, 500, { error: "active_work_unavailable" });
      });
      return;
    }
    const match = /^\/([A-Za-z0-9_-]+)(\/.*)?$/.exec(pathname);
    const address = match ? modules[match[1]!] : undefined;
    if (!match || !address) {
      sendJson(res, 404, { error: "unknown_module" });
      req.resume();
      return;
    }
    const query = url.slice(pathname.length);
    proxy(req, res, address, `${match[2] ?? "/"}${query}`);
  });

  // Only Gateway-authenticated project plugin channels may be upgraded. The
  // runtime token is checked here and stripped before the request reaches the
  // REST module; browser credentials and Origin never cross this boundary.
  server.on("upgrade", (req, socket, head) => {
    upgradedSockets.add(socket);
    socket.on("error", () => { /* a rejected or disconnected peer has no HTTP response channel */ });
    socket.once("close", () => upgradedSockets.delete(socket));
    const reject = (status: number, message: string): void => {
      if (!socket.destroyed) {
        socket.end(`HTTP/1.1 ${status} ${message}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      }
    };
    if (!tokenMatches(token, req.headers[RUNTIME_TOKEN_HEADER]) || req.headers[RUNTIME_PROJECT_HEADER] !== projectId) {
      reject(403, "Forbidden");
      return;
    }
    const rawUrl = req.url ?? "/";
    const queryIndex = rawUrl.indexOf("?");
    const rawPath = queryIndex < 0 ? rawUrl : rawUrl.slice(0, queryIndex);
    if (!WS_PLUGIN_PATH.test(rawPath) || req.method !== "GET" ||
      rawPath.split("/").some((part) => part === "." || part === "..") ||
      req.headers.upgrade?.toLowerCase() !== "websocket" ||
      typeof req.headers["sec-websocket-key"] !== "string" ||
      req.headers["sec-websocket-version"] !== "13") {
      reject(404, "Not Found");
      return;
    }
    const address = modules.rest;
    if (!address) {
      reject(404, "Not Found");
      return;
    }

    const query = queryIndex < 0 ? "" : rawUrl.slice(queryIndex + 1);
    const params = new URLSearchParams(query);
    params.delete("access_token");
    const safeQuery = params.toString();
    const modulePath = rawPath.slice("/rest".length) + (safeQuery ? `?${safeQuery}` : "");
    const forwarded: Record<string, string> = {
      host: `${address.host}:${address.port}`,
      connection: "Upgrade",
      upgrade: "websocket",
      [RUNTIME_PROJECT_HEADER]: projectId,
    };
    for (const [name, value] of Object.entries(req.headers)) {
      if (WS_FORWARD_HEADERS.has(name.toLowerCase()) && typeof value === "string") {
        forwarded[name.toLowerCase()] = value;
      }
    }

    socket.pause();
    const upstream = connect({ host: address.host, port: address.port });
    upgradedSockets.add(upstream);
    upstream.once("close", () => upgradedSockets.delete(upstream));
    let settled = false;
    let responseBytes = Buffer.alloc(0);
    let handshakeComplete = false;
    const timeout = setTimeout(() => {
      if (!handshakeComplete) {
        settled = true;
        reject(504, "Gateway Timeout");
        upstream.destroy();
      }
    }, WS_HANDSHAKE_TIMEOUT_MS);
    timeout.unref();
    const closeBoth = (): void => {
      clearTimeout(timeout);
      if (!socket.destroyed) { socket.destroy(); }
      if (!upstream.destroyed) { upstream.destroy(); }
    };
    socket.once("error", closeBoth);
    socket.once("close", closeBoth);
    upstream.once("error", (error) => {
      if (!settled && !socket.destroyed) {
        settled = true;
        clearTimeout(timeout);
        reject(502, "Bad Gateway");
      }
      logger.warn("Runtime guard could not reach REST WebSocket module", { error: error.message, path: modulePath });
      closeBoth();
    });
    const onUpstreamData = (chunk: Buffer): void => {
      if (handshakeComplete) { return; }
      responseBytes = Buffer.concat([responseBytes, chunk]);
      const headerEnd = responseBytes.indexOf("\r\n\r\n");
      if (headerEnd < 0) {
        if (responseBytes.byteLength > MAX_WS_HANDSHAKE_BYTES) {
          settled = true;
          clearTimeout(timeout);
          upstream.destroy();
          reject(502, "Bad Gateway");
        }
        return;
      }
      if (headerEnd > MAX_WS_HANDSHAKE_BYTES) {
        settled = true;
        clearTimeout(timeout);
        upstream.destroy();
        reject(502, "Bad Gateway");
        return;
      }
      settled = true;
      handshakeComplete = true;
      clearTimeout(timeout);
      upstream.off("data", onUpstreamData);
      const statusLine = responseBytes.subarray(0, headerEnd).toString("latin1").split("\r\n", 1)[0] ?? "";
      if (!/^HTTP\/1\.[01] 101(?: |$)/.test(statusLine)) {
        upstream.destroy();
        socket.end(responseBytes);
        return;
      }
      socket.write(responseBytes);
      if (head.length > 0) { upstream.write(head); }
      socket.pipe(upstream);
      upstream.pipe(socket);
      socket.resume();
    };
    upstream.on("data", onUpstreamData);
    upstream.once("connect", () => {
      const requestHeaders = Object.entries(forwarded)
        .map(([name, value]) => `${name}: ${value}`)
        .join("\r\n");
      upstream.write(`GET ${modulePath} HTTP/1.1\r\n${requestHeaders}\r\n\r\n`);
    });
    upstream.once("close", () => {
      if (!handshakeComplete && !settled && !socket.destroyed) {
        settled = true;
        clearTimeout(timeout);
        reject(502, "Bad Gateway");
      }
    });
  });

  return {
    listen: (address) =>
      new Promise<{ host: string; port: number }>((resolve, reject) => {
        server.once("error", reject);
        server.listen(address.port, address.host, () => {
          server.off("error", reject);
          const boundAddress = server.address();
          if (!boundAddress || typeof boundAddress === "string") {
            reject(new Error("The project runtime guard did not bind a TCP address."));
            return;
          }
          resolve({ host: boundAddress.address, port: boundAddress.port });
        });
      }),
    close: () =>
      new Promise((resolve) => {
        for (const socket of upgradedSockets) { socket.destroy(); }
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
