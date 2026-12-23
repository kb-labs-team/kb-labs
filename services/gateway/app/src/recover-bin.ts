#!/usr/bin/env node
/**
 * `kb-gateway-recover`: offline admin password recovery executable bundled with
 * `@kb-labs/gateway-app` so Docker Compose / VPS deployments can recover admin
 * access without `kb-create` or `@kb-labs/host-app`. See `recover.ts`.
 */

import { connect } from "node:net";
import path from "node:path";
import { resolvePlatformDataPath, resolvePlatformDataRoot } from "@kb-labs/core-project-registry";
import {
  initPlatform,
  isWorkspaceDevelopmentMode,
  loadPlatformConfig,
  platform,
  type PlatformConfig,
} from "@kb-labs/core-runtime";
import { makeAssemblyHook } from "@kb-labs/plugin-runtime";
import {
  RECOVERY_ERROR_CODE,
  RecoverUsageError,
  parseRecoverArgs,
  resolveGuardTarget,
  runRecover,
  validateRecoverFlags,
  type GatewayAuthSlice,
  type RecoverArgs,
} from "./recover.js";

const PROBE_TIMEOUT_MS = 2_000;
const SQLITE_ADAPTER = "@kb-labs/adapters-sqlite";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readGatewaySlice(config: unknown): GatewayAuthSlice {
  if (!isRecord(config) || !isRecord(config.gateway)) {
    return {};
  }
  return config.gateway as GatewayAuthSlice;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf-8").replace(/\r?\n$/, "");
}

function isPortListening(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const done = (listening: boolean): void => {
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

function writeFailure(args: RecoverArgs, message: string, hint: string): number {
  if (args.json) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, error: { code: RECOVERY_ERROR_CODE, message, hint } })}\n`,
    );
  } else {
    process.stderr.write(`${RECOVERY_ERROR_CODE}: ${message}\nNext: ${hint}\n`);
  }
  return 1;
}

async function resolveConfiguredDbPath(
  platformConfig: PlatformConfig,
  platformRoot: string,
  workspaceDevelopment: boolean,
): Promise<string | undefined> {
  const docOptions = platformConfig.adapterOptions?.documentDatabase;
  const rawFilename = isRecord(docOptions) ? docOptions.filename : undefined;
  if (typeof rawFilename !== "string" || rawFilename.length === 0) {
    return undefined;
  }
  if (path.isAbsolute(rawFilename)) {
    return path.resolve(rawFilename);
  }
  try {
    const dataRoot = await resolvePlatformDataRoot(platformRoot, workspaceDevelopment);
    return resolvePlatformDataPath(
      rawFilename,
      { dataRoot },
      "platform.adapterOptions.documentDatabase.filename",
    );
  } catch {
    return path.resolve(platformRoot, rawFilename);
  }
}

function applyDbOverride(platformConfig: PlatformConfig, dbPath: string): PlatformConfig {
  const existingAdapters = platformConfig.adapters ?? {};
  const existingAdapterOptions = platformConfig.adapterOptions ?? {};
  const existingDocOptions = isRecord(existingAdapterOptions.documentDatabase)
    ? existingAdapterOptions.documentDatabase
    : {};
  return {
    ...platformConfig,
    adapters: {
      ...existingAdapters,
      documentDatabase: existingAdapters.documentDatabase ?? SQLITE_ADAPTER,
    },
    adapterOptions: {
      ...existingAdapterOptions,
      documentDatabase: {
        ...existingDocOptions,
        filename: path.resolve(dbPath),
      },
    },
  };
}

async function main(): Promise<number> {
  // Keep adapter chatter out of stdout so `--json` remains a single clean JSON object.
  process.env.KB_LOG_LEVEL ??= "error";
  let args: RecoverArgs;
  try {
    args = parseRecoverArgs(process.argv.slice(2));
  } catch (error) {
    if (error instanceof RecoverUsageError) {
      process.stderr.write(`${error.message}\n`);
      return 2;
    }
    throw error;
  }

  const loaded = await loadPlatformConfig({
    moduleUrl: import.meta.url,
    startDir: args.platformRoot ? path.resolve(args.platformRoot) : process.cwd(),
    loadEnvFile: true,
    projectScope: "platform",
  });
  const effectivePlatformRoot = args.platformRoot
    ? path.resolve(args.platformRoot)
    : loaded.platformRoot;
  const workspaceDevelopment = isWorkspaceDevelopmentMode(loaded);
  const gateway = readGatewaySlice(loaded.effectiveConfig ?? loaded.rawConfig);
  const configuredDbPath = await resolveConfiguredDbPath(
    loaded.platformConfig,
    effectivePlatformRoot,
    workspaceDevelopment,
  );

  // Refuse invalid flags or a live listening gateway BEFORE calling initPlatform
  // so we never open the SQLite file while the gateway is actively serving.
  const flagProblem = validateRecoverFlags(args, configuredDbPath, effectivePlatformRoot);
  if (flagProblem) {
    return writeFailure(args, flagProblem.message, flagProblem.hint);
  }
  if (!args.skipPortCheck) {
    const { host, port } = resolveGuardTarget(args, gateway);
    if (await isPortListening(host, port)) {
      return writeFailure(
        args,
        `Something is listening on ${host}:${port}, so the gateway may be running and writing to the database.`,
        "Stop the gateway container/process first (e.g. docker compose stop gateway), then retry recovery.",
      );
    }
  }

  const envDbPath = process.env.KB_GATEWAY_DB_PATH?.trim();
  const dbOverride = args.db ?? (envDbPath ? envDbPath : undefined);
  const effectivePlatformConfig = dbOverride
    ? applyDbOverride(loaded.platformConfig, dbOverride)
    : loaded.platformConfig;

  await initPlatform(
    effectivePlatformConfig,
    effectivePlatformRoot,
    undefined,
    undefined,
    {
      assemblyHook: makeAssemblyHook(),
      workspaceDevelopment,
      workspaceRoot: process.env.KB_WORKSPACE_ROOT?.trim() || effectivePlatformRoot,
      catalog: loaded.catalog,
    },
  );
  try {
    return await runRecover(args, {
      gateway,
      documentDatabase: platform.isReal("documentDatabase") ? platform.documentDatabase : undefined,
      configuredDbPath,
      platformRoot: effectivePlatformRoot,
      env: process.env,
      readStdin,
      isPortListening,
      logger: {
        info: (message, meta) => platform.logger.info(message, meta),
        warn: (message, meta) => platform.logger.warn(message, meta),
      },
      out: {
        write: (text) => process.stdout.write(text),
        error: (text) => process.stderr.write(`${text}\n`),
        json: (value) => process.stdout.write(`${JSON.stringify(value)}\n`),
      },
    });
  } finally {
    await platform.shutdown();
  }
}

/**
 * One-shot CLI: adapters may retain timers/handles, so exit explicitly after
 * flushing stdout and stderr.
 */
function exitAfterFlush(code: number): void {
  process.stderr.write("", () => {
    process.stdout.write("", () => {
      process.exit(code);
    });
  });
}

main().then(exitAfterFlush, (_error: unknown) => {
  const message = "The gateway recovery tool could not load the platform configuration.";
  const hint = `Verify kb.config.json and database settings in ${process.cwd()}, or pass --db <path>.`;
  if (process.argv.includes("--json")) {
    process.stdout.write(
      `${JSON.stringify({ ok: false, error: { code: RECOVERY_ERROR_CODE, message, hint } })}\n`,
    );
  } else {
    process.stderr.write(`${RECOVERY_ERROR_CODE}: ${message}\nNext: ${hint}\n`);
  }
  exitAfterFlush(1);
});
