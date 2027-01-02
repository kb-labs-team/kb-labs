/**
 * @module @kb-labs/core-runtime/adapters/mcp-client-adapter
 *
 * First-party governed outbound MCP client (`PlatformMcpClient`, ADR-0068 / S-428).
 *
 * Reuses `@kb-labs/core-config` registry, additive layering (`platform → project
 * + additive user`), `mcp-target-policy.ts` (SSRF, NAT64, DNS pinning, sanitized
 * `stdio` env, no redirects), and pure-TS JSON-RPC 2.0 calls so zero plugins or
 * services need `@modelcontextprotocol/sdk` for outbound tool calls.
 *
 * Security invariants:
 *   - Rechecks server enabled state and `allowedTools` immediately before EVERY
 *     `callTool()` so disabling/revoking a server takes effect on the next call.
 *   - Never leaks resolved `${KB_MCP_*}` secret values, URLs, or file paths.
 *   - Personal `user` servers are included only for non-delegated human callers
 *     when `mcpPolicy.allowUserMcpServers` permits.
 */

import { spawn } from "node:child_process";
import http from "node:http";
import https from "node:https";
import {
  assertSafeMcpTarget,
  assertSafeSseEndpoint,
  buildSanitizedStdioEnv,
  mergeEffectiveMcpServers,
  readMcpPolicy,
  readMcpServersFile,
  readPlatformMcpServers,
  resolveAndValidateMcpUrl,
  resolveMcpSecretRefs,
  userMcpServersPath,
  type EffectiveMcpServerConfig,
  type McpServerConfig,
  type ValidatedMcpUrl,
} from "@kb-labs/core-config";
import type {
  IMcpClient,
  McpChangeProposalInput,
  McpProposalReceipt,
  McpRunnerLeaseInput,
  McpRunnerLeaseReceipt,
  McpRunnerLeaseRevokeOptions,
  McpServerSummary,
  McpToolCallInput,
  McpToolCallResult,
  McpToolInfo,
  McpToolPage,
  McpToolSearchInput,
} from "@kb-labs/core-platform";
import type { NodeRoutedMcpGuard } from "./node-routed-mcp-guard.js";

const RPC_TIMEOUT_MS = 10_000;
const MAX_PAGES = 20;
const MAX_TOOLS = 2_000;
const DISCOVERY_TOOL_SENTINEL = "__discover__";

function qualifyToolName(serverId: string, toolName: string): string {
  return toolName.includes(":") ? toolName : `${serverId}:${toolName}`;
}

function isToolAuthorizedByGrant(
  serverId: string,
  grantAllowedTools: readonly string[],
  qualifiedToolName: string,
): boolean {
  const serverWildcard = `${serverId}:*`;
  return grantAllowedTools.some(
    (entry) => entry === serverWildcard || entry === qualifiedToolName,
  );
}

export interface PlatformMcpClientAutomationContext {
  readonly projectId: string;
  readonly assignedNodeId: string;
  readonly leaseEpoch: number;
  readonly grantId: string;
  readonly grantAllowedTools: readonly string[];
}

export interface PlatformMcpClientOptions {
  readonly platformRoot: string;
  readonly projectStateDir: string;
  readonly cwd: string;
  readonly securedMode: boolean;
  readonly tenantId?: string;
  readonly userId?: string;
  /** True only for verified non-delegated human executions (never PAT/cron/webhook). */
  readonly allowPersonalServers?: boolean;
  /** Optional node-routed MCP governance guard enforced before every tool call. */
  readonly nodeRoutedGuard?: NodeRoutedMcpGuard;
  /** Authoritative resolver for a server's bound `(projectId, assignedNodeId)` route. */
  readonly resolveServerBinding?: (serverId: string) => {
    readonly projectId?: string;
    readonly assignedNodeId?: string;
  } | undefined;
  /** Automation execution context; disables personal user-scoped servers unconditionally. */
  readonly automationContext?: PlatformMcpClientAutomationContext;
  readonly trustedBuiltinUrl?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly proposeHandler?: (input: McpChangeProposalInput) => Promise<McpProposalReceipt>;
  readonly acquireRunnerLeaseHandler?: (input: McpRunnerLeaseInput) => Promise<McpRunnerLeaseReceipt | null>;
  readonly revokeRunnerLeaseHandler?: (leaseId: string, options?: McpRunnerLeaseRevokeOptions) => Promise<void>;
  /**
   * Host-side RPC delegate for the trusted project endpoint and OAuth servers
   * so raw credentials never enter `project-runtime` (ADR-0069 / S-437).
   */
  readonly hostRpcHandler?: (input: {
    serverId: string;
    method: "tools/list" | "tools/call";
    params: Record<string, unknown>;
    signal?: AbortSignal;
  }) => Promise<unknown>;
  readonly onAudit?: (event: {
    serverId: string;
    toolName: string;
    allowed: boolean;
    reason?: string;
  }) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function makePinnedLookup(
  pinned: ValidatedMcpUrl["pinnedAddresses"],
): http.RequestOptions["lookup"] | undefined {
  if (pinned.length === 0) {
    return undefined;
  }
  const first = pinned[0]!;
  return ((_hostname: string, options: unknown, callback: (...args: unknown[]) => void) => {
    const wantsAll =
      typeof options === "object"
      && options !== null
      && "all" in options
      && Boolean((options as { all?: boolean }).all);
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
          res.resume();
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

async function readStreamText(stream: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function headerValue(headers: http.IncomingHttpHeaders, name: string): string | undefined {
  const raw = headers[name.toLowerCase()];
  return Array.isArray(raw) ? raw[0] : raw;
}

function parseJsonRpcBody(text: string, contentType: string): Record<string, unknown> {
  if (contentType.includes("text/event-stream")) {
    let lastJson: Record<string, unknown> | undefined;
    for (const line of text.split(/\r?\n/)) {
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
        // Ignore keepalive frames.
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

function combineSignals(timeoutMs: number, external?: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("MCP request timed out.")), timeoutMs);
  const onAbort = () => controller.abort(external?.reason ?? new Error("MCP request aborted."));
  if (external) {
    if (external.aborted) {
      onAbort();
    } else {
      external.addEventListener("abort", onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onAbort);
      controller.abort();
    },
  };
}

async function runHttpRpcSession<T>(
  config: McpServerConfig,
  headers: Record<string, string>,
  policyOpts: { securedMode: boolean; trustedBuiltinUrl?: string; allowedDomains?: readonly string[] },
  fn: (rpc: (method: string, params?: Record<string, unknown>) => Promise<unknown>) => Promise<T>,
  externalSignal?: AbortSignal,
): Promise<T> {
  const validated = await resolveAndValidateMcpUrl(config.url!, policyOpts);
  const { signal, cleanup } = combineSignals(RPC_TIMEOUT_MS, externalSignal);
  try {
    let sessionId: string | undefined;
    let nextId = 1;
    const send = async (id: number | null, method: string, params?: Record<string, unknown>) => {
      const bodyStr = JSON.stringify(
        id === null
          ? { jsonrpc: "2.0", method, ...(params ? { params } : {}) }
          : { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) },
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
        signal,
      });
      const returnedSession = headerValue(res.headers, "mcp-session-id");
      if (returnedSession) {
        sessionId = returnedSession;
      }
      if (id === null) {
        res.body.resume();
        return undefined;
      }
      if (res.status < 200 || res.status >= 300) {
        res.body.resume();
        throw new Error(`MCP server responded with HTTP ${res.status}.`);
      }
      const text = await readStreamText(res.body);
      const parsed = parseJsonRpcBody(text, headerValue(res.headers, "content-type") ?? "");
      if (isRecord(parsed.error)) {
        throw new Error(typeof parsed.error.message === "string" ? parsed.error.message : "JSON-RPC error");
      }
      return parsed.result;
    };
    await send(nextId++, "initialize", {
      protocolVersion: "2025-03-26",
      capabilities: {},
      clientInfo: { name: "kb-labs-platform-client", version: "1.0.0" },
    });
    await send(null, "notifications/initialized").catch(() => undefined);
    return await fn((method, params) => send(nextId++, method, params));
  } finally {
    cleanup();
  }
}

async function runSseRpcSession<T>(
  config: McpServerConfig,
  headers: Record<string, string>,
  policyOpts: { securedMode: boolean; trustedBuiltinUrl?: string; allowedDomains?: readonly string[] },
  fn: (rpc: (method: string, params?: Record<string, unknown>) => Promise<unknown>) => Promise<T>,
  externalSignal?: AbortSignal,
): Promise<T> {
  const validated = await resolveAndValidateMcpUrl(config.url!, policyOpts);
  const { signal, cleanup } = combineSignals(RPC_TIMEOUT_MS, externalSignal);
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  const rejectAll = (err: Error) => {
    for (const waiter of pending.values()) {
      waiter.reject(err);
    }
    pending.clear();
  };
  let pump: Promise<void> | undefined;
  try {
    const res = await requestPinned(validated, {
      method: "GET",
      headers: { Accept: "text/event-stream", ...headers },
      signal,
    });
    if (res.status < 200 || res.status >= 300) {
      res.body.resume();
      throw new Error(`SSE MCP server responded with HTTP ${res.status}.`);
    }
    let buffer = "";
    let rawEndpointData: string | undefined;
    let closed = false;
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
          // Ignore non-JSON keepalives.
        }
      }
    };
    pump = (async () => {
      try {
        res.body.setEncoding("utf8");
        for await (const chunk of res.body) {
          buffer += String(chunk);
          let idx = buffer.indexOf("\n\n");
          while (idx >= 0) {
            handleFrame(buffer.slice(0, idx));
            buffer = buffer.slice(idx + 2);
            idx = buffer.indexOf("\n\n");
          }
        }
        closed = true;
        rejectAll(new Error("SSE MCP stream closed."));
      } catch (err) {
        closed = true;
        const normalized = err instanceof Error ? err : new Error(String(err));
        streamError = normalized;
        rejectAll(normalized);
      }
    })();

    const waitStart = Date.now();
    while (!rawEndpointData && !closed && Date.now() - waitStart < 5_000) {
      await new Promise<void>((r) => {
        setTimeout(r, 25);
      });
    }
    if (!rawEndpointData) {
      throw streamError ?? new Error("SSE MCP server did not emit an endpoint event.");
    }
    const endpointHref = await assertSafeSseEndpoint(config.url!, rawEndpointData, policyOpts);
    const endpointTarget = await resolveAndValidateMcpUrl(endpointHref, policyOpts);
    let nextId = 1;
    const send = async (id: number | null, method: string, params?: Record<string, unknown>) => {
      const responsePromise = id === null
        ? Promise.resolve(undefined)
        : new Promise<unknown>((resolve, reject) => {
            if (closed) {
              reject(streamError ?? new Error("SSE MCP stream closed."));
              return;
            }
            pending.set(id, { resolve, reject });
          });
      // Prevent unhandledRejection if the SSE stream closes before POST finishes (P1 #12).
      void responsePromise.catch(() => undefined);
      const bodyStr = JSON.stringify(
        id === null
          ? { jsonrpc: "2.0", method, ...(params ? { params } : {}) }
          : { jsonrpc: "2.0", id, method, ...(params ? { params } : {}) },
      );
      let postRes;
      try {
        postRes = await requestPinned(endpointTarget, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(Buffer.byteLength(bodyStr)),
            ...headers,
          },
          body: bodyStr,
          signal,
        });
      } catch (err) {
        if (id !== null) {
          pending.delete(id);
        }
        throw err;
      }
      postRes.body.resume();
      if (postRes.status < 200 || postRes.status >= 300) {
        if (id !== null) {
          pending.delete(id);
        }
        throw new Error(`SSE MCP POST failed with HTTP ${postRes.status}.`);
      }
      return responsePromise;
    };
    await send(nextId++, "initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "kb-labs-platform-client", version: "1.0.0" },
    });
    await send(null, "notifications/initialized").catch(() => undefined);
    return await fn((method, params) => send(nextId++, method, params));
  } finally {
    rejectAll(new Error("SSE MCP session ended."));
    cleanup();
    await pump?.catch(() => undefined);
  }
}

async function runStdioRpcSession<T>(
  config: McpServerConfig,
  childEnv: Record<string, string>,
  cwd: string,
  fn: (rpc: (method: string, params?: Record<string, unknown>) => Promise<unknown>) => Promise<T>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const child = spawn(config.command!, config.args ?? [], {
      cwd,
      env: childEnv,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "";
    let settled = false;
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();

    const finish = (err?: Error, value?: T) => {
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
        // Ignore exited child.
      }
      if (err) {
        reject(err);
      } else {
        resolve(value!);
      }
    };

    const timer = setTimeout(() => finish(new Error("MCP stdio session timed out.")), RPC_TIMEOUT_MS);
    child.on("error", (err) => finish(err));
    child.on("exit", (code) => {
      if (!settled) {
        finish(new Error(`MCP stdio exited unexpectedly (code ${code ?? "null"}).`));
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
          clientInfo: { name: "kb-labs-platform-client", version: "1.0.0" },
        });
        send(null, "notifications/initialized");
        const out = await fn((method, params) => call(nextId++, method, params));
        finish(undefined, out);
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });
}

export class PlatformMcpClient implements IMcpClient {
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly options: PlatformMcpClientOptions) {
    this.env = options.env ?? process.env;
  }

  private async loadEffectiveServers(): Promise<EffectiveMcpServerConfig[]> {
    const [platformServers, projectServers] = await Promise.all([
      readPlatformMcpServers(this.options.platformRoot),
      readMcpServersFile(`${this.options.projectStateDir}/agents/mcp-servers.json`),
    ]);

    // Automation runs must never reach personal user-scoped MCP servers.
    const allowPersonalServers = this.options.automationContext || this.options.nodeRoutedGuard
      ? false
      : Boolean(this.options.allowPersonalServers);
    let userServers: McpServerConfig[] = [];
    if (
      allowPersonalServers
      && this.options.tenantId
      && this.options.userId
    ) {
      const policy = await readMcpPolicy(this.options.platformRoot, {
        securedMode: this.options.securedMode,
      });
      if (policy.allowUserMcpServers) {
        const rawUserServers = await readMcpServersFile(
          userMcpServersPath(this.options.projectStateDir, this.options.tenantId, this.options.userId),
        );
        // P1 #1: Personal user-scoped MCP servers must NEVER resolve host environment credentials.
        userServers = rawUserServers.filter(
          (server) =>
            !(server.envRefs && Object.keys(server.envRefs).length > 0)
            && !(server.headerRefs && Object.keys(server.headerRefs).length > 0),
        );
      }
    }

    return mergeEffectiveMcpServers(platformServers, projectServers, userServers);
  }

  private pickDiscoveryToolName(server: EffectiveMcpServerConfig): string {
    const ctx = this.options.automationContext;
    if (!ctx) {
      return DISCOVERY_TOOL_SENTINEL;
    }
    const serverPrefix = `${server.id}:`;
    const serverWildcard = `${server.id}:*`;
    const manifestAllowedTools = server.allowedTools.map((entry) =>
      entry === "*" ? entry : qualifyToolName(server.id, entry),
    );

    // Prefer a tool allowed by both manifest and grant so `authorizeToolCall()`
    // enforces binding, lease, revocation, and SSRF checks without rejecting
    // legitimate automation discovery calls.
    for (const entry of manifestAllowedTools) {
      if (entry === "*" || entry === serverWildcard) {
        continue;
      }
      if (isToolAuthorizedByGrant(server.id, ctx.grantAllowedTools, entry)) {
        return entry;
      }
    }

    const manifestHasWildcard =
      manifestAllowedTools.includes("*") || manifestAllowedTools.includes(serverWildcard);
    if (manifestHasWildcard) {
      for (const entry of ctx.grantAllowedTools) {
        if (entry === serverWildcard || entry.startsWith(serverPrefix)) {
          return entry;
        }
      }
    }

    return DISCOVERY_TOOL_SENTINEL;
  }

  private async assertNodeRoutedAuthorized(
    server: EffectiveMcpServerConfig,
    toolName: string,
  ): Promise<void> {
    if (!this.options.nodeRoutedGuard) {
      return;
    }

    const ctx = this.options.automationContext;
    if (!ctx) {
      const reason = "nodeRoutedGuard requires automationContext to authorize MCP tool call.";
      this.options.onAudit?.({
        serverId: server.id,
        toolName,
        allowed: false,
        reason,
      });
      throw Object.assign(new Error(reason), { code: "NODE_ROUTE_BINDING_MISMATCH" });
    }

    if (!ctx.projectId || !ctx.assignedNodeId) {
      const reason = "nodeRoutedGuard requires non-empty automationContext projectId and assignedNodeId.";
      this.options.onAudit?.({
        serverId: server.id,
        toolName,
        allowed: false,
        reason,
      });
      throw Object.assign(new Error(reason), { code: "NODE_ROUTE_BINDING_MISMATCH" });
    }

    const qualifiedToolName = qualifyToolName(server.id, toolName);
    const manifestAllowedTools = server.allowedTools.map((entry) =>
      entry === "*" ? entry : qualifyToolName(server.id, entry),
    );
    const binding = this.options.resolveServerBinding?.(server.id);

    const decision = await this.options.nodeRoutedGuard.authorizeToolCall({
      server: {
        serverId: server.id,
        projectId: binding?.projectId ?? "",
        assignedNodeId: binding?.assignedNodeId ?? "",
        scope: server.source,
        enabled: server.enabled,
        ...(server.url !== undefined ? { targetUrl: server.url } : {}),
        manifestAllowedTools,
      },
      projectId: ctx.projectId,
      assignedNodeId: ctx.assignedNodeId,
      leaseEpoch: ctx.leaseEpoch,
      grantId: ctx.grantId,
      grantAllowedTools: ctx.grantAllowedTools,
      toolName: qualifiedToolName,
      isAutomation: true,
    });

    if (!decision.allowed) {
      this.options.onAudit?.({
        serverId: server.id,
        toolName,
        allowed: false,
        reason: `${decision.code}: ${decision.reason}`,
      });
      throw Object.assign(
        new Error(`MCP tool "${server.id}.${toolName}" blocked by node-routed guard: ${decision.reason}`),
        { code: decision.code },
      );
    }
  }

  private isProjectBuiltin(server: EffectiveMcpServerConfig): boolean {
    return !this.options.securedMode && server.source === "project" && server.id === "kb-labs"
      && server.transport === "http" && Boolean(this.options.trustedBuiltinUrl)
      && server.url === this.options.trustedBuiltinUrl && !server.command && !server.args
      && !server.envRefs && !Object.keys(server.headerRefs ?? {}).length
      && (!server.auth || server.auth.type === "none");
  }

  private async withSession<T>(
    server: EffectiveMcpServerConfig,
    fn: (rpc: (method: string, params?: Record<string, unknown>) => Promise<unknown>) => Promise<T>,
    externalSignal?: AbortSignal,
    options?: { toolName?: string; guardChecked?: boolean },
  ): Promise<T> {
    if (!options?.guardChecked) {
      await this.assertNodeRoutedAuthorized(
        server,
        options?.toolName ?? this.pickDiscoveryToolName(server),
      );
    }
    if (server.auth?.type === "oauth" || this.isProjectBuiltin(server)) {
      if (!this.options.hostRpcHandler) {
        throw new Error(
          `MCP server "${server.id}" requires Host-side ${server.auth?.type === "oauth" ? "OAuth" : "built-in"} execution, which is unavailable in this context.`,
        );
      }
      const handler = this.options.hostRpcHandler;
      return fn((method, params) => {
        if (method !== "tools/list" && method !== "tools/call") {
          throw new Error(`Unsupported Host-side MCP method "${method}".`);
        }
        return handler({
          serverId: server.id,
          method,
          params: params ?? {},
          ...(externalSignal ? { signal: externalSignal } : {}),
        });
      });
    }
    const mcpPolicy = await readMcpPolicy(this.options.platformRoot, {
      securedMode: this.options.securedMode,
    });
    const policyOpts = {
      securedMode: this.options.securedMode,
      ...(mcpPolicy.allowedRemoteDomains.length > 0
        ? { allowedDomains: mcpPolicy.allowedRemoteDomains }
        : {}),
    };
    await assertSafeMcpTarget(server, policyOpts);
    if (server.transport === "stdio") {
      return runStdioRpcSession(server, buildSanitizedStdioEnv(server.envRefs, this.env), this.options.cwd, fn);
    }
    const headers = resolveMcpSecretRefs(server.headerRefs, this.env);
    if (server.transport === "sse") {
      return runSseRpcSession(server, headers, policyOpts, fn, externalSignal);
    }
    return runHttpRpcSession(server, headers, policyOpts, fn, externalSignal);
  }

  async listServers(): Promise<readonly McpServerSummary[]> {
    const servers = await this.loadEffectiveServers();
    return servers.map((server) => ({
      id: server.id,
      name: server.name,
      source: server.source,
      enabled: server.enabled,
      allowedToolCount: server.allowedTools.length,
    }));
  }

  async searchTools(input: McpToolSearchInput = {}): Promise<McpToolPage> {
    if (this.options.nodeRoutedGuard && !this.options.automationContext) {
      const reason = "nodeRoutedGuard requires automationContext to discover MCP tools.";
      this.options.onAudit?.({
        serverId: input.serverId ?? "",
        toolName: DISCOVERY_TOOL_SENTINEL,
        allowed: false,
        reason,
      });
      throw Object.assign(new Error(reason), { code: "NODE_ROUTE_BINDING_MISMATCH" });
    }

    const servers = (await this.loadEffectiveServers()).filter(
      (server) => server.enabled && (!input.serverId || server.id === input.serverId),
    );
    const allTools: McpToolInfo[] = [];
    const queryTerms = input.query?.trim().toLowerCase().split(/\s+/).filter(Boolean) ?? [];

    for (const server of servers) {
      if (input.requireBuiltin && !this.isProjectBuiltin(server)) {
        throw new Error("Expected the approved built-in project MCP endpoint.");
      }
      if (server.allowedTools.length === 0) {
        continue;
      }
      await this.assertNodeRoutedAuthorized(server, this.pickDiscoveryToolName(server));
      const allowedSet = new Set(server.allowedTools);
      const grantAllowedTools = this.options.nodeRoutedGuard
        ? this.options.automationContext?.grantAllowedTools
        : undefined;
      const discovered = await this.withSession(
        server,
        async (rpc) => {
          const list: McpToolInfo[] = [];
          const seenCursors = new Set<string>();
          let cursor: string | undefined;
          for (let page = 0; page < MAX_PAGES; page++) {
            const result = await rpc("tools/list", cursor ? { cursor } : {});
            if (isRecord(result) && Array.isArray(result.tools)) {
              for (const entry of result.tools) {
                if (!isRecord(entry) || typeof entry.name !== "string" || !allowedSet.has(entry.name)) {
                  continue;
                }
                if (
                  grantAllowedTools
                  && !isToolAuthorizedByGrant(
                    server.id,
                    grantAllowedTools,
                    qualifyToolName(server.id, entry.name),
                  )
                ) {
                  continue;
                }
                if (list.length >= MAX_TOOLS) {
                  break;
                }
                list.push({
                  serverId: server.id,
                  name: entry.name,
                  ...(typeof entry.description === "string" ? { description: entry.description } : {}),
                  inputSchema: isRecord(entry.inputSchema) ? entry.inputSchema : {},
                  ...(this.isProjectBuiltin(server) && isRecord(entry.annotations) && entry.annotations.readOnlyHint === true
                    ? { readOnlyHint: true } : {}),
                });
              }
            }
            const nextCursor =
              isRecord(result) && typeof result.nextCursor === "string" && result.nextCursor.length > 0
                ? result.nextCursor
                : undefined;
            if (!nextCursor || seenCursors.has(nextCursor) || list.length >= MAX_TOOLS) {
              break;
            }
            seenCursors.add(nextCursor);
            cursor = nextCursor;
          }
          return list;
        },
        undefined,
        { guardChecked: true },
      );
      for (const tool of discovered) {
        if (queryTerms.length > 0) {
          const haystack = `${tool.serverId} ${tool.name} ${tool.description ?? ""}`.toLowerCase();
          if (!queryTerms.every((term) => haystack.includes(term))) {
            continue;
          }
        }
        allTools.push(tool);
      }
    }

    const offset = input.cursor ? Math.max(0, Number.parseInt(input.cursor, 10) || 0) : 0;
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
    const slice = allTools.slice(offset, offset + limit);
    const nextCursor = offset + limit < allTools.length ? String(offset + limit) : undefined;
    return {
      tools: slice,
      total: allTools.length,
      ...(nextCursor ? { nextCursor } : {}),
    };
  }

  async callTool(input: McpToolCallInput): Promise<McpToolCallResult> {
    // Recheck authoritative enabled state & allowlist immediately before EVERY call.
    const servers = await this.loadEffectiveServers();
    const server = servers.find((entry) => entry.id === input.serverId);
    if (!server || !server.enabled || !server.allowedTools.includes(input.toolName)) {
      this.options.onAudit?.({
        serverId: input.serverId,
        toolName: input.toolName,
        allowed: false,
        reason: "Server disabled or tool not in allowlist",
      });
      throw new Error(`MCP tool "${input.serverId}.${input.toolName}" is not enabled or allowed.`);
    }

    if (input.requireBuiltin && !this.isProjectBuiltin(server)) {
      throw new Error("Expected the approved built-in project MCP endpoint.");
    }
    await this.assertNodeRoutedAuthorized(server, input.toolName);

    this.options.onAudit?.({
      serverId: server.id,
      toolName: input.toolName,
      allowed: true,
    });

    const result = await this.withSession(
      server,
      (rpc) =>
        rpc("tools/call", {
          name: input.toolName,
          arguments: input.arguments,
        }),
      input.signal,
      { guardChecked: true },
    );
    const content = isRecord(result) && Array.isArray(result.content) ? result.content : [];
    const isError = isRecord(result) && result.isError === true ? true : undefined;
    const bounded = (value: unknown): unknown => {
      if (value === undefined) { return undefined; }
      try {
        const serialized = JSON.stringify(value);
        if (!serialized || serialized.length > 65_536) { return undefined; }
        const parsed: unknown = JSON.parse(serialized);
        const withinDepth = (node: unknown, depth: number): boolean => {
          if (depth > 8) { return false; }
          if (Array.isArray(node)) { return node.every((item) => withinDepth(item, depth + 1)); }
          if (node && typeof node === 'object') {
            return Object.values(node as Record<string, unknown>).every((item) => withinDepth(item, depth + 1));
          }
          return true;
        };
        return withinDepth(parsed, 0) ? parsed : undefined;
      } catch {
        return undefined;
      }
    };
    const structuredContent = isRecord(result) ? bounded(result.structuredContent) : undefined;
    const rawMeta = isRecord(result) ? bounded(result._meta) : undefined;
    const meta = isRecord(rawMeta) ? rawMeta : undefined;
    return {
      serverId: server.id,
      toolName: input.toolName,
      content,
      ...(structuredContent !== undefined ? { structuredContent } : {}),
      ...(meta ? { meta } : {}),
      ...(isError ? { isError } : {}),
    };
  }

  async proposeChange(input: McpChangeProposalInput): Promise<McpProposalReceipt> {
    if (!this.options.proposeHandler) {
      throw new Error("MCP proposal submission is unavailable in this execution context.");
    }
    return this.options.proposeHandler(input);
  }

  async acquireRunnerLease(input: McpRunnerLeaseInput): Promise<McpRunnerLeaseReceipt | null> {
    if (this.options.automationContext || this.options.allowPersonalServers !== true) {
      return null;
    }
    if (!this.options.acquireRunnerLeaseHandler) {
      return null;
    }
    return this.options.acquireRunnerLeaseHandler(input);
  }

  async revokeRunnerLease(leaseId: string, options?: McpRunnerLeaseRevokeOptions): Promise<void> {
    if (!this.options.revokeRunnerLeaseHandler) {
      return;
    }
    await this.options.revokeRunnerLeaseHandler(leaseId, options);
  }
}
