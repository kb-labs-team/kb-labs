/**
 * @module @kb-labs/host-app/mcp-discovery-client
 *
 * Pure TypeScript JSON-RPC 2.0 discovery client for outbound MCP servers
 * (ADR-0067). Used by Host `/api/v1/platform/mcp/test` without adding
 * `@modelcontextprotocol/sdk` to `@kb-labs/host-app`.
 *
 * Security invariants:
 *   - Enforces canonical `@kb-labs/core-config` SSRF & transport policy before
 *     connecting (`securedMode` forbids `stdio`, non-HTTPS non-builtin URLs,
 *     and loopback/private/link-local/NAT64/metadata IPs).
 *   - Pins validated DNS addresses directly on Node `http.request`/`https.request`
 *     to prevent DNS rebinding races.
 *   - Rejects HTTP redirects (`3xx`).
 *   - Validates SSE server-supplied `endpoint` events for same-origin + SSRF.
 *   - Local `stdio` runs with `buildSanitizedStdioEnv()` (never full Host env).
 *   - Supports bounded `tools/list` cursor pagination (`MAX_PAGES = 20`, `MAX_TOOLS = 2000`).
 */

import { spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
import {
  assertSafeMcpTarget,
  assertSafeSseEndpoint,
  buildSanitizedStdioEnv,
  resolveAndValidateMcpUrl,
  resolveMcpSecretRefs,
  type McpDiscovery,
  type McpDiscoveryTool,
  type McpServerConfig,
  type ValidatedMcpUrl,
} from "@kb-labs/core-config";

const DISCOVERY_TIMEOUT_MS = 10_000;
const MAX_DISCOVERY_PAGES = 20;
const MAX_DISCOVERY_TOOLS = 2_000;
const MAX_MCP_HTTP_BYTES = 2 * 1024 * 1024;
const MAX_MCP_SSE_FRAME_BYTES = 512 * 1024;
const MAX_MCP_SSE_FRAMES = 2_000;

/** An upstream MCP server rejected authentication or authorization. */
export class McpUpstreamAuthError extends Error {
  constructor(readonly status: 401 | 403) {
    super(`MCP server rejected access (HTTP ${status}).`);
    this.name = "McpUpstreamAuthError";
  }
}

function mcpHttpError(status: number, message: string): Error {
  return status === 401 || status === 403
    ? new McpUpstreamAuthError(status)
    : new Error(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Recursively redact all resolved credential values (any non-empty string,
 * longest-first, including Bearer/Basic token extracts) from both object keys
 * and string values.
 */
export function sanitizeMcpValue(
  value: unknown,
  secrets: readonly string[],
  depth = 0,
): unknown {
  const expanded = new Set<string>();
  for (const raw of secrets) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    expanded.add(trimmed);
    const schemeMatch = /^(?:bearer|basic)\s+(.+)$/i.exec(trimmed);
    if (schemeMatch?.[1]) {
      expanded.add(schemeMatch[1].trim());
    }
  }
  const ordered = [...expanded].sort((a, b) => b.length - a.length);
  const redactString = (input: string): string => {
    let out = input;
    for (const secret of ordered) {
      if (secret && out.includes(secret)) {
        out = out.split(secret).join("[REDACTED]");
      }
    }
    return out;
  };
  const walk = (node: unknown, level: number): unknown => {
    if (level > 16) {
      return "[TRUNCATED]";
    }
    if (typeof node === "string") {
      return redactString(node);
    }
    if (Array.isArray(node)) {
      return node.map((item) => walk(item, level + 1));
    }
    if (isRecord(node)) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(node)) {
        out[redactString(k)] = walk(v, level + 1);
      }
      return out;
    }
    return node;
  };
  return walk(value, depth);
}

function makePinnedLookup(
  pinned: ValidatedMcpUrl["pinnedAddresses"],
): http.RequestOptions["lookup"] | undefined {
  if (pinned.length === 0) {
    return undefined;
  }
  const first = pinned[0]!;
  return ((_hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    const wantsAll = typeof options === "object" && options !== null && "all" in options && Boolean((options as { all?: boolean }).all);
    if (wantsAll) {
      callback(null, pinned.map((entry) => ({ address: entry.address, family: entry.family })));
      return;
    }
    callback(null, first.address, first.family);
  }) as unknown as http.RequestOptions["lookup"];
}

function requestPinned(
  target: ValidatedMcpUrl,
  init: {
    method: "GET" | "POST";
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
  },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: http.IncomingMessage }> {
  return new Promise((resolve, reject) => {
    const isHttps = target.url.protocol === "https:";
    const transport = isHttps ? https : http;
    const req = transport.request(
      target.url,
      {
        method: init.method,
        headers: init.headers,
        lookup: makePinnedLookup(target.pinnedAddresses),
        ...(isHttps ? { servername: target.url.hostname } : {}),
        signal: init.signal,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.destroy();
          req.destroy();
          reject(new Error(`MCP server redirect (HTTP ${status}) rejected.`));
          return;
        }
        resolve({ status, headers: res.headers, body: res });
      },
    );
    req.on("error", reject);
    if (init.body !== undefined) {
      req.write(init.body);
    }
    req.end();
  });
}

async function readStreamText(
  stream: http.IncomingMessage,
  maxBytes = MAX_MCP_HTTP_BYTES,
): Promise<string> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let ended = false;
  stream.once("end", () => {
    ended = true;
  });
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    totalBytes += buf.length;
    if (totalBytes > maxBytes) {
      stream.destroy();
      throw new Error("MCP HTTP response exceeded maximum allowed size.");
    }
    chunks.push(buf);
  }
  if (!ended && !stream.readableEnded) {
    throw new Error("MCP HTTP response closed prematurely.");
  }
  return Buffer.concat(chunks).toString("utf8");
}

function headerValue(headers: http.IncomingHttpHeaders, name: string): string | undefined {
  const raw = headers[name.toLowerCase()];
  if (Array.isArray(raw)) {
    return raw[0];
  }
  return raw;
}

function appendDiscoveryTools(
  target: McpDiscoveryTool[],
  rawTools: unknown,
  seenNames: Set<string>,
): void {
  if (!Array.isArray(rawTools)) {
    return;
  }
  for (const entry of rawTools) {
    if (target.length >= MAX_DISCOVERY_TOOLS) {
      break;
    }
    if (!isRecord(entry) || typeof entry.name !== "string" || seenNames.has(entry.name)) {
      continue;
    }
    seenNames.add(entry.name);
    const inputSchema = isRecord(entry.inputSchema) ? entry.inputSchema : {};
    const def = {
      name: entry.name,
      ...(typeof entry.description === "string" ? { description: entry.description } : {}),
      parameters: inputSchema,
    };
    target.push({
      name: entry.name,
      ...(typeof entry.description === "string" ? { description: entry.description } : {}),
      inputSchema,
      definitionTokens: Math.ceil(JSON.stringify(def).length / 4),
    });
  }
}

function finalizeDiscovery(serverId: string, tools: McpDiscoveryTool[]): McpDiscovery {
  return {
    serverId,
    tools,
    definitionTokens: tools.reduce((sum, tool) => sum + tool.definitionTokens, 0),
  };
}

function parseJsonRpcResponseBody(text: string, contentType: string): Record<string, unknown> {
  if (contentType.includes("text/event-stream")) {
    const lines = text.split(/\r?\n/);
    let lastJson: Record<string, unknown> | undefined;
    for (const line of lines) {
      if (!line.startsWith("data:")) {
        continue;
      }
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") {
        continue;
      }
      try {
        const parsed = JSON.parse(payload) as unknown;
        if (isRecord(parsed) && ("result" in parsed || "error" in parsed)) {
          lastJson = parsed;
        }
      } catch {
        // Ignore non-JSON SSE keepalives.
      }
    }
    if (lastJson) {
      return lastJson;
    }
    throw new Error("MCP server returned an empty event stream.");
  }
  const parsed = JSON.parse(text) as unknown;
  if (!isRecord(parsed)) {
    throw new Error("MCP server returned a non-object JSON-RPC response.");
  }
  return parsed;
}

async function paginateToolsList(
  rpc: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
  serverId: string,
): Promise<McpDiscovery> {
  const tools: McpDiscoveryTool[] = [];
  const seenNames = new Set<string>();
  const seenCursors = new Set<string>();
  let cursor: string | undefined;

  for (let page = 0; page < MAX_DISCOVERY_PAGES; page++) {
    const params = cursor ? { cursor } : {};
    const result = await rpc("tools/list", params);
    if (isRecord(result)) {
      appendDiscoveryTools(tools, result.tools, seenNames);
    }
    if (tools.length >= MAX_DISCOVERY_TOOLS) {
      break;
    }
    const nextCursor =
      isRecord(result) && typeof result.nextCursor === "string" && result.nextCursor.length > 0
        ? result.nextCursor
        : undefined;
    if (!nextCursor || seenCursors.has(nextCursor)) {
      break;
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return finalizeDiscovery(serverId, tools);
}

async function discoverHttpMcp(
  config: McpServerConfig,
  headers: Record<string, string>,
  policyOpts: { securedMode: boolean; trustedBuiltinUrl?: string },
): Promise<McpDiscovery> {
  const validated = await resolveAndValidateMcpUrl(config.url!, policyOpts);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("MCP discovery timed out.")), DISCOVERY_TIMEOUT_MS);
  try {
    let sessionId: string | undefined;
    let nextId = 1;
    const rpc = async (id: number | null, method: string, params?: Record<string, unknown>) => {
      const bodyStr = JSON.stringify(
        id === null
          ? { jsonrpc: "2.0", method, ...(params ? { params } : {}) }
          : { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) },
      );
      const reqHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(bodyStr)),
        Accept: "application/json, text/event-stream",
        ...headers,
        ...(sessionId ? { "mcp-session-id": sessionId } : {}),
      };
      const res = await requestPinned(validated, {
        method: "POST",
        headers: reqHeaders,
        body: bodyStr,
        signal: controller.signal,
      });
      const returnedSession = headerValue(res.headers, "mcp-session-id");
      if (returnedSession) {
        sessionId = returnedSession;
      }
      if (id === null) {
        res.body.destroy();
        return undefined;
      }
      if (res.status < 200 || res.status >= 300) {
        res.body.destroy();
        throw mcpHttpError(res.status, `MCP server responded with HTTP ${res.status}.`);
      }
      const text = await readStreamText(res.body);
      const parsed = parseJsonRpcResponseBody(text, headerValue(res.headers, "content-type") ?? "");
      if (isRecord(parsed.error)) {
        const msg = typeof parsed.error.message === "string" ? parsed.error.message : "JSON-RPC error";
        throw new Error(msg);
      }
      return parsed.result;
    };

    await rpc(nextId++, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "kb-labs-platform", version: "1.0.0" },
    });
    await rpc(null, "notifications/initialized").catch(() => undefined);
    return await paginateToolsList((method, params) => rpc(nextId++, method, params), config.id);
  } finally {
    controller.abort();
    clearTimeout(timer);
  }
}

async function discoverSseMcp(
  config: McpServerConfig,
  headers: Record<string, string>,
  policyOpts: { securedMode: boolean; trustedBuiltinUrl?: string },
): Promise<McpDiscovery> {
  const validated = await resolveAndValidateMcpUrl(config.url!, policyOpts);
  const controller = new AbortController();
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

  const rejectAllPending = (err: Error) => {
    for (const waiter of pending.values()) {
      waiter.reject(err);
    }
    pending.clear();
  };

  const timer = setTimeout(() => {
    const err = new Error("SSE MCP discovery timed out.");
    rejectAllPending(err);
    controller.abort(err);
  }, DISCOVERY_TIMEOUT_MS);

  let pump: Promise<void> | undefined;
  try {
    const res = await requestPinned(validated, {
      method: "GET",
      headers: { Accept: "text/event-stream", ...headers },
      signal: controller.signal,
    });
    if (res.status < 200 || res.status >= 300) {
      res.body.destroy();
      throw mcpHttpError(res.status, `SSE MCP server responded with HTTP ${res.status}.`);
    }

    let buffer = "";
    let rawEndpointData: string | undefined;
    let streamClosed = false;
    let streamError: Error | undefined;

    const handleFrame = (frame: string) => {
      let event = "message";
      const dataLines: string[] = [];
      for (const line of frame.split(/\r?\n/)) {
        if (line.startsWith("event:")) {
          event = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trim());
        }
      }
      const data = dataLines.join("\n");
      if (!data) {
        return;
      }
      if (event === "endpoint" && !rawEndpointData) {
        rawEndpointData = data;
        return;
      }
      if (event === "message") {
        try {
          const parsed = JSON.parse(data) as Record<string, unknown>;
          if (typeof parsed.id === "number" && pending.has(parsed.id)) {
            const waiter = pending.get(parsed.id)!;
            pending.delete(parsed.id);
            if (isRecord(parsed.error)) {
              waiter.reject(new Error(typeof parsed.error.message === "string" ? parsed.error.message : "JSON-RPC error"));
            } else {
              waiter.resolve(parsed.result);
            }
          }
        } catch {
          // Ignore malformed keepalive.
        }
      }
    };

    pump = (async () => {
      try {
        let totalBytes = 0;
        let frameCount = 0;
        res.body.setEncoding("utf8");
        for await (const chunk of res.body) {
          const textChunk = String(chunk);
          totalBytes += Buffer.byteLength(textChunk);
          if (totalBytes > MAX_MCP_HTTP_BYTES) {
            res.body.destroy();
            throw new Error("SSE MCP stream exceeded maximum allowed size.");
          }
          buffer += textChunk;
          if (Buffer.byteLength(buffer) > MAX_MCP_SSE_FRAME_BYTES) {
            res.body.destroy();
            throw new Error("SSE MCP frame exceeded maximum allowed size.");
          }
          let idx = buffer.indexOf("\n\n");
          while (idx >= 0) {
            frameCount += 1;
            if (frameCount > MAX_MCP_SSE_FRAMES) {
              res.body.destroy();
              throw new Error("SSE MCP stream exceeded maximum allowed frames.");
            }
            handleFrame(buffer.slice(0, idx));
            buffer = buffer.slice(idx + 2);
            idx = buffer.indexOf("\n\n");
          }
        }
        streamClosed = true;
        rejectAllPending(new Error("SSE MCP stream closed before response arrived."));
      } catch (err) {
        streamClosed = true;
        const normalized = err instanceof Error ? err : new Error(String(err));
        streamError = normalized;
        rejectAllPending(normalized);
      }
    })();

    const waitStart = Date.now();
    while (!rawEndpointData && !streamClosed && Date.now() - waitStart < 5_000) {
      await new Promise<void>((r) => {
        setTimeout(r, 25);
      });
    }
    if (!rawEndpointData) {
      throw streamError ?? new Error("SSE MCP server did not provide an endpoint event.");
    }

    // Validate the server-supplied SSE endpoint before forwarding any headers or POST body.
    const messageUrlHref = await assertSafeSseEndpoint(config.url!, rawEndpointData, policyOpts);
    const messageTarget = await resolveAndValidateMcpUrl(messageUrlHref, policyOpts);

    let nextId = 1;
    const postRpc = async (id: number | null, method: string, params?: Record<string, unknown>) => {
      const responsePromise = id === null
        ? Promise.resolve(undefined)
        : new Promise<unknown>((resolve, reject) => {
            if (streamClosed) {
              reject(streamError ?? new Error("SSE MCP stream is closed."));
              return;
            }
            pending.set(id, { resolve, reject });
          });
      responsePromise.catch(() => undefined);
      const bodyStr = JSON.stringify(
        id === null
          ? { jsonrpc: "2.0", method, ...(params ? { params } : {}) }
          : { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) },
      );
      let postRes: { status: number; headers: http.IncomingHttpHeaders; body: http.IncomingMessage };
      try {
        postRes = await requestPinned(messageTarget, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(bodyStr)),
            ...headers,
          },
          body: bodyStr,
          signal: controller.signal,
        });
      } catch (err) {
        if (id !== null) {
          pending.delete(id);
        }
        throw err;
      }
      postRes.body.destroy();
      if (postRes.status < 200 || postRes.status >= 300) {
        if (id !== null) {
          pending.delete(id);
        }
        throw mcpHttpError(postRes.status, `SSE MCP POST failed with HTTP ${postRes.status}.`);
      }
      return responsePromise;
    };

    await postRpc(nextId++, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "kb-labs-platform", version: "1.0.0" },
    });
    await postRpc(null, "notifications/initialized").catch(() => undefined);
    return await paginateToolsList(
      (method, params) => postRpc(nextId++, method, params),
      config.id,
    );
  } finally {
    clearTimeout(timer);
    rejectAllPending(new Error("SSE MCP discovery ended."));
    controller.abort();
    await pump?.catch(() => undefined);
  }
}

async function discoverStdioMcp(
  config: McpServerConfig,
  childEnv: Record<string, string>,
  cwd: string,
): Promise<McpDiscovery> {
  return new Promise<McpDiscovery>((resolve, reject) => {
    const child = spawn(config.command!, config.args ?? [], {
      cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "";
    let settled = false;
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

    const finish = (err?: Error, value?: McpDiscovery) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      for (const waiter of pending.values()) {
        waiter.reject(err ?? new Error("MCP stdio process terminated."));
      }
      pending.clear();
      try {
        child.kill();
      } catch {
        // Ignore already exited child.
      }
      if (err) {
        reject(err);
      } else {
        resolve(value!);
      }
    };

    const timer = setTimeout(() => {
      finish(new Error("MCP server timed out while listing tools."));
    }, DISCOVERY_TIMEOUT_MS);

    child.on("error", (err) => finish(err));
    child.on("exit", (code) => {
      if (!settled) {
        finish(new Error(`MCP server exited unexpectedly (code ${code ?? "null"}).`));
      }
    });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      let nl = buffer.indexOf("\n");
      while (nl >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        nl = buffer.indexOf("\n");
        if (!line) {
          continue;
        }
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (typeof parsed.id === "number" && pending.has(parsed.id)) {
            const waiter = pending.get(parsed.id)!;
            pending.delete(parsed.id);
            if (isRecord(parsed.error)) {
              waiter.reject(new Error(typeof parsed.error.message === "string" ? parsed.error.message : "JSON-RPC error"));
            } else {
              waiter.resolve(parsed.result);
            }
          }
        } catch {
          // Ignore non-JSON log lines.
        }
      }
    });

    const send = (id: number | null, method: string, params?: Record<string, unknown>) => {
      const msg = id === null
        ? { jsonrpc: "2.0", method, ...(params ? { params } : {}) }
        : { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) };
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    const call = (id: number, method: string, params?: Record<string, unknown>) =>
      new Promise<unknown>((res, rej) => {
        pending.set(id, { resolve: res, reject: rej });
        send(id, method, params);
      });

    void (async () => {
      try {
        await call(nextId++, "initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "kb-labs-platform", version: "1.0.0" },
        });
        send(null, "notifications/initialized");
        const discovery = await paginateToolsList(
          (method, params) => call(nextId++, method, params),
          config.id,
        );
        finish(undefined, discovery);
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });
}

export interface DiscoverMcpToolsOptions {
  readonly securedMode: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
  readonly trustedBuiltinUrl?: string;
  readonly extraHeaders?: Record<string, string>;
  readonly allowedDomains?: readonly string[];
}

export async function discoverMcpTools(
  config: McpServerConfig,
  opts: DiscoverMcpToolsOptions,
): Promise<McpDiscovery> {
  const policyOpts = {
    securedMode: opts.securedMode,
    trustedBuiltinUrl: opts.trustedBuiltinUrl,
    ...(opts.allowedDomains && opts.allowedDomains.length > 0 ? { allowedDomains: opts.allowedDomains } : {}),
  };
  await assertSafeMcpTarget(config, policyOpts);
  if (config.transport === "stdio") {
    return discoverStdioMcp(config, buildSanitizedStdioEnv(config.envRefs, opts.env), opts.cwd);
  }
  const headers = {
    ...resolveMcpSecretRefs(config.headerRefs, opts.env),
    ...opts.extraHeaders,
  };
  if (config.transport === "sse") {
    return discoverSseMcp(config, headers, policyOpts);
  }
  return discoverHttpMcp(config, headers, policyOpts);
}

export interface ExecuteHostMcpRpcOptions {
  readonly securedMode: boolean;
  readonly env: NodeJS.ProcessEnv;
  readonly trustedBuiltinUrl?: string;
  readonly extraHeaders?: Record<string, string>;
  readonly allowedDomains?: readonly string[];
}

/**
 * Host-side outbound JSON-RPC call used for OAuth-backed MCP execution so
 * raw tokens never leave the Host process (ADR-0069 / S-437).
 */
export async function executeHostMcpRpc(
  config: McpServerConfig,
  method: "tools/list" | "tools/call",
  params: Record<string, unknown>,
  opts: ExecuteHostMcpRpcOptions,
): Promise<unknown> {
  const policyOpts = {
    securedMode: opts.securedMode,
    trustedBuiltinUrl: opts.trustedBuiltinUrl,
    ...(opts.allowedDomains && opts.allowedDomains.length > 0 ? { allowedDomains: opts.allowedDomains } : {}),
  };
  if (config.transport === "stdio") {
    throw new Error("Host-side OAuth MCP RPC only supports remote HTTP/SSE transports.");
  }
  await assertSafeMcpTarget(config, policyOpts);
  const headers = {
    ...resolveMcpSecretRefs(config.headerRefs, opts.env),
    ...opts.extraHeaders,
  };
  const validated = await resolveAndValidateMcpUrl(config.url!, policyOpts);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("MCP RPC timed out.")), DISCOVERY_TIMEOUT_MS);
  try {
    let sessionId: string | undefined;
    let nextId = 1;
    if (config.transport === "sse") {
      // Reuse SSE discovery setup pattern for single call.
      const sseRes = await requestPinned(validated, {
        method: "GET",
        headers: { Accept: "text/event-stream", ...headers },
        signal: controller.signal,
      });
      if (sseRes.status < 200 || sseRes.status >= 300) {
        sseRes.body.destroy();
        throw mcpHttpError(sseRes.status, `SSE MCP server responded with HTTP ${sseRes.status}.`);
      }
      const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
      let rawEndpointData: string | undefined;
      let streamClosed = false;
      let buffer = "";
      const rejectAll = (err: Error) => {
        for (const w of pending.values()) {
          w.reject(err);
        }
        pending.clear();
      };
      const pump = (async () => {
        try {
          let totalBytes = 0;
          let frameCount = 0;
          sseRes.body.setEncoding("utf8");
          for await (const chunk of sseRes.body) {
            const textChunk = String(chunk);
            totalBytes += Buffer.byteLength(textChunk);
            if (totalBytes > MAX_MCP_HTTP_BYTES) {
              sseRes.body.destroy();
              throw new Error("SSE MCP stream exceeded maximum allowed size.");
            }
            buffer += textChunk;
            if (Buffer.byteLength(buffer) > MAX_MCP_SSE_FRAME_BYTES) {
              sseRes.body.destroy();
              throw new Error("SSE MCP frame exceeded maximum allowed size.");
            }
            let idx = buffer.indexOf("\n\n");
            while (idx >= 0) {
              frameCount += 1;
              if (frameCount > MAX_MCP_SSE_FRAMES) {
                sseRes.body.destroy();
                throw new Error("SSE MCP stream exceeded maximum allowed frames.");
              }
              const frame = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 2);
              let ev = "message";
              const lines: string[] = [];
              for (const line of frame.split(/\r?\n/)) {
                if (line.startsWith("event:")) {
                  ev = line.slice(6).trim();
                } else if (line.startsWith("data:")) {
                  lines.push(line.slice(5).trim());
                }
              }
              const data = lines.join("\n");
              if (ev === "endpoint" && !rawEndpointData && data) {
                rawEndpointData = data;
              } else if (ev === "message" && data) {
                try {
                  const parsed = JSON.parse(data) as Record<string, unknown>;
                  if (typeof parsed.id === "number" && pending.has(parsed.id)) {
                    const waiter = pending.get(parsed.id)!;
                    pending.delete(parsed.id);
                    if (isRecord(parsed.error)) {
                      waiter.reject(new Error(typeof parsed.error.message === "string" ? parsed.error.message : "JSON-RPC error"));
                    } else {
                      waiter.resolve(parsed.result);
                    }
                  }
                } catch {
                  // Ignore keepalive frames.
                }
              }
              idx = buffer.indexOf("\n\n");
            }
          }
          streamClosed = true;
          rejectAll(new Error("SSE MCP stream closed before response arrived."));
        } catch (err) {
          streamClosed = true;
          rejectAll(err instanceof Error ? err : new Error(String(err)));
        }
      })();

      const waitStart = Date.now();
      while (!rawEndpointData && !streamClosed && Date.now() - waitStart < 5_000) {
        await new Promise<void>((r) => {
          setTimeout(r, 25);
        });
      }
      if (!rawEndpointData) {
        throw new Error("SSE MCP server did not provide an endpoint event.");
      }
      const messageUrlHref = await assertSafeSseEndpoint(config.url!, rawEndpointData, policyOpts);
      const messageTarget = await resolveAndValidateMcpUrl(messageUrlHref, policyOpts);
      const postRpc = async (id: number | null, m: string, p?: Record<string, unknown>) => {
        const promise = id === null
          ? Promise.resolve(undefined)
          : new Promise<unknown>((resolve, reject) => {
              if (streamClosed) {
                reject(new Error("SSE MCP stream is closed."));
                return;
              }
              pending.set(id, { resolve, reject });
            });
        promise.catch(() => undefined);
        const bodyStr = JSON.stringify(
          id === null ? { jsonrpc: "2.0", method: m, ...(p ? { params: p } : {}) } : { jsonrpc: "2.0", id, method: m, ...(p ? { params: p } : {}) },
        );
        let postRes: { status: number; headers: http.IncomingHttpHeaders; body: http.IncomingMessage };
        try {
          postRes = await requestPinned(messageTarget, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Content-Length": String(Buffer.byteLength(bodyStr)),
              ...headers,
            },
            body: bodyStr,
            signal: controller.signal,
          });
        } catch (err) {
          if (id !== null) {
            pending.delete(id);
          }
          throw err;
        }
        postRes.body.destroy();
        if (postRes.status < 200 || postRes.status >= 300) {
          if (id !== null) {
            pending.delete(id);
          }
          throw mcpHttpError(postRes.status, `SSE MCP POST failed with HTTP ${postRes.status}.`);
        }
        return promise;
      };
      try {
        await postRpc(nextId++, "initialize", {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "kb-labs-platform", version: "1.0.0" },
        });
        await postRpc(null, "notifications/initialized").catch(() => undefined);
        return await postRpc(nextId++, method, params);
      } finally {
        rejectAll(new Error("SSE MCP RPC ended."));
        controller.abort();
        await pump.catch(() => undefined);
      }
    }

    const rpc = async (id: number | null, m: string, p?: Record<string, unknown>) => {
      const bodyStr = JSON.stringify(
        id === null ? { jsonrpc: "2.0", method: m, ...(p ? { params: p } : {}) } : { jsonrpc: "2.0", id, method: m, ...(p ? { params: p } : {}) },
      );
      const res = await requestPinned(validated, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(bodyStr)),
          Accept: "application/json, text/event-stream",
          ...headers,
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        },
        body: bodyStr,
        signal: controller.signal,
      });
      const returnedSession = headerValue(res.headers, "mcp-session-id");
      if (returnedSession) {
        sessionId = returnedSession;
      }
      if (id === null) {
        res.body.destroy();
        return undefined;
      }
      if (res.status < 200 || res.status >= 300) {
        res.body.destroy();
        throw mcpHttpError(res.status, `MCP server responded with HTTP ${res.status}.`);
      }
      const text = await readStreamText(res.body);
      const parsed = parseJsonRpcResponseBody(text, headerValue(res.headers, "content-type") ?? "");
      if (isRecord(parsed.error)) {
        throw new Error(typeof parsed.error.message === "string" ? parsed.error.message : "JSON-RPC error");
      }
      return parsed.result;
    };

    await rpc(nextId++, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "kb-labs-platform", version: "1.0.0" },
    });
    await rpc(null, "notifications/initialized").catch(() => undefined);
    return await rpc(nextId++, method, params);
  } finally {
    controller.abort();
    clearTimeout(timer);
  }
}
