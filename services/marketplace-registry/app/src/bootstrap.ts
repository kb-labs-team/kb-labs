#!/usr/bin/env node
import { makeAssemblyHook } from "@kb-labs/plugin-runtime";
import { requireEnvironmentSecret, runService } from "@kb-labs/shared-daemon";
import { getListenOptions } from "@kb-labs/shared-http";
import { RegistryService } from "@kb-labs/marketplace-registry-core";
import { createRegistryServer } from "@kb-labs/marketplace-registry-api";

const SAFE_ERROR_TYPES = new Set([
  "AbortError", "AggregateError", "Error", "FastifyError", "RangeError", "ReferenceError",
  "SyntaxError", "TimeoutError", "TypeError",
]);
const SAFE_RUNTIME_CODES = new Set([
  "EACCES", "EADDRINUSE", "ECONNREFUSED", "ECONNRESET", "EPIPE", "ENOTFOUND", "ETIMEDOUT",
  "ERR_INVALID_ARG_TYPE", "ERR_INVALID_URL", "ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND",
  "KB_CONFIG_SECRET_MISSING", "KB_CONFIG_REQUIRED", "KB_RUNTIME_UNEXPECTED",
]);
const SAFE_STACK_FILES = new Set([
  "bootstrap.js", "daemon.js", "index.js", "main.js", "platform-launch.js", "registry-service.js",
  "server.js",
]);

type SafeStackFrame = { file: string; line: number; column: number };

function errorRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
}

function errorName(value: unknown, record: Record<string, unknown> | undefined): string | undefined {
  return value instanceof Error ? value.name : typeof record?.name === "string" ? record.name : typeof record?.type === "string" ? record.type : undefined;
}

function errorMessage(value: unknown, record: Record<string, unknown> | undefined): string | undefined {
  return value instanceof Error ? value.message : typeof record?.message === "string" ? record.message : undefined;
}

function errorStack(value: unknown, record: Record<string, unknown> | undefined): string | undefined {
  return value instanceof Error ? value.stack : typeof record?.stack === "string" ? record.stack : undefined;
}

function errorCause(value: unknown, record: Record<string, unknown> | undefined): unknown {
  return value instanceof Error ? value.cause : record?.cause;
}

function appendSafeFrames(stack: string, frames: SafeStackFrame[]): void {
  const framePattern = /\bat\s+(?:[^\n(]+\s+\()?(?:[^\s()]*\/)?([^/\s()]+):(\d+):(\d+)\)?/g;
  for (const match of stack.slice(0, 12000).matchAll(framePattern)) {
    const [, file, rawLine, rawColumn] = match;
    const line = Number(rawLine);
    const column = Number(rawColumn);
    if (typeof file !== "string" || !SAFE_STACK_FILES.has(file) || !Number.isSafeInteger(line) || line < 1 || line > 1_000_000 || !Number.isSafeInteger(column) || column < 1 || column > 1_000_000) {
      continue;
    }
    if (!frames.some((existing) => existing.file === file && existing.line === line && existing.column === column)) {
      frames.push({ file, line, column });
    }
    if (frames.length >= 5) { return; }
  }
}

function errorCategory(message: string, code: unknown): string {
  if (["EACCES", "EADDRINUSE"].includes(String(code))) { return "listen-failure"; }
  if (["ECONNREFUSED", "ECONNRESET", "EPIPE", "ENOTFOUND", "ETIMEDOUT"].includes(String(code))) { return "transport"; }
  if (["ERR_MODULE_NOT_FOUND", "MODULE_NOT_FOUND"].includes(String(code))) { return "module-resolution"; }
  if (message.includes("cannot read") || message.includes("undefined is not") || message.includes("cannot destructure")) { return "undefined-value"; }
  if (message.includes("gateway_internal_secret") && /missing|required|undefined|not set/.test(message)) { return "missing-required-secret"; }
  return "startup-error";
}

function safeBootstrapFailure(error: unknown): Record<string, unknown> {
  const result: Record<string, unknown> = {
    event: "marketplace_registry.bootstrap_failure",
    errorType: "Error",
  };
  const seen = new Set<unknown>();
  const frames: SafeStackFrame[] = [];
  let current: unknown = error;
  let depth = 0;
  let rootMessage = "";

  while (current !== undefined && current !== null && depth < 5 && !seen.has(current)) {
    seen.add(current);
    const record = errorRecord(current);
    const message = errorMessage(current, record);
    const code = record?.code;

    if (depth === 0 && typeof message === "string") {
      rootMessage = message.toLowerCase();
      const name = errorName(current, record);
      if (typeof name === "string" && SAFE_ERROR_TYPES.has(name)) { result.errorType = name; }
    }
    if (typeof code === "string" && SAFE_RUNTIME_CODES.has(code) && !("causeCode" in result)) {
      result.causeCode = code;
    }
    const stack = errorStack(current, record);
    if (stack) { appendSafeFrames(stack, frames); }
    current = errorCause(current, record);
    depth += 1;
  }

  result.category = errorCategory(rootMessage, result.causeCode);
  if (frames.length > 0) { result.stackFrames = frames; }
  return result;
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
      void logger;
      void platformRoot; // reserved for future per-project scoping

      const service = new RegistryService({
        storage: platform.storage,
        cache: platform.cache,
        logger: platform.logger,
        baseUrl: process.env.KB_REGISTRY_URL ?? `http://localhost:${port}`,
        signingPrivateKey: process.env.KB_REGISTRY_SIGNING_KEY,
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

      // Note: actual binding may be via Unix socket (KB_SOCKET_PATH) — see getListenOptions()

      return async () => {
        await server.close();
      };
    },
  });
}

main().catch((err) => {
  process.stderr.write(`${JSON.stringify(safeBootstrapFailure(err))}\n`);
  process.exitCode = 1;
});
