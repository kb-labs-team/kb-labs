/**
 * Test harness: starts the real host (real `launchPlatform`, in-memory adapter
 * fallbacks) in a temp project on random high ports, then stops it through the
 * signal path it owns. Never touches the real HOME or the default ports.
 */

import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { createServer, connect, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "vitest";
import { platform, resetPlatformRuntime } from "@kb-labs/core-runtime";
import type { IServiceTransport } from "@kb-labs/core-platform";
import { runHost } from "@kb-labs/shared-daemon";
import { createHostConfig, type HostOptions } from "../host.js";

export interface HostFixtureConfig {
  /** `host` section of the KB config. */
  host?: Record<string, unknown>;
  /** Extra `gateway` keys; `port` defaults to a reserved random port. */
  gateway?: Record<string, unknown>;
  /** Leave gateway.port absent and use the Gateway service's default port. */
  defaultGatewayPort?: boolean;
  /** Extra `platform` keys (adapters, adapterOptions). */
  platform?: Record<string, unknown>;
}

export interface RunningHost {
  gatewayPort: number;
  projectRoot: string;
  /** Loopback base URL of a host-internal module, as the gateway routes to it. */
  internalUrl(serviceId: string): string | undefined;
  fetchGateway(path: string, init?: RequestInit): Promise<Response>;
  /** Sends the host's own SIGTERM handler and waits for `process.exit`. */
  stop(): Promise<number>;
}

export async function finishHostStop(
  startShutdown: () => readonly Promise<unknown>[],
  processExited: Promise<number>,
  cleanup: () => Promise<void>,
  timeoutMs = 15_000,
): Promise<number> {
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<undefined>((resolve) => {
    stopTimer = setTimeout(() => resolve(undefined), timeoutMs);
  });
  try {
    const handlerCompletions = Promise.all(startShutdown());
    const shutdownComplete = Promise.all([processExited, handlerCompletions])
      .then(([exitCode]) => exitCode);
    const exitCode = await Promise.race([shutdownComplete, timedOut]);
    if (exitCode === undefined) {
      throw new Error("host did not exit after SIGTERM");
    }
    return exitCode;
  } finally {
    if (stopTimer) {clearTimeout(stopTimer);}
    await cleanup();
  }
}

export async function isPortListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ port, host: "127.0.0.1" });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

export interface HeldLoopbackPort {
  port: number;
  release(): Promise<void>;
}

/** Reserve a gateway port until the caller hands it to the host listener. */
export async function reserveGatewayPort(): Promise<HeldLoopbackPort> {
  const reservation = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => reject(error);
    reservation.once("error", onError);
    reservation.listen(0, "127.0.0.1", () => {
      reservation.removeListener("error", onError);
      resolve();
    });
  }).catch(async (error: unknown) => {
    await closeServer(reservation);
    throw error;
  });
  const address = reservation.address();
  if (!address || typeof address === "string") {
    await closeServer(reservation);
    throw new Error("Could not reserve a loopback gateway port");
  }

  let releasePromise: Promise<void> | undefined;
  return {
    port: address.port,
    release() {
      releasePromise ??= closeServer(reservation);
      return releasePromise;
    },
  };
}

function closeServer(server: Server): Promise<void> {
  if (!server.listening) {return Promise.resolve();}
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

async function rethrowAfterCleanup(
  error: unknown,
  cleanup: () => Promise<void>,
  context: string,
): Promise<never> {
  try {
    await cleanup();
  } catch (cleanupError) {
    throw new AggregateError([error, cleanupError], `${context}; cleanup also failed`);
  }
  throw error;
}

/** True when a bind on the loopback port succeeds, i.e. nothing holds it. */
export async function canBind(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once("error", () => resolve(false));
    probe.listen(port, "127.0.0.1", () => probe.close(() => resolve(true)));
  });
}

async function writeProject(
  config: HostFixtureConfig,
  gatewayPort: number,
): Promise<string> {
  const projectRoot = await mkdtemp(join(tmpdir(), "kb-host-test-"));
  try {
    await mkdir(join(projectRoot, ".kb"), { recursive: true });
    await mkdir(join(projectRoot, ".kb", "v2"), { recursive: true });
    await mkdir(join(projectRoot, ".kb", "data"), { recursive: true });
    const layoutPath = join(projectRoot, ".kb", "v2", "platform-layout.json");
    const layoutSource = join(process.cwd(), "../../../tools/kb-create/v2/contracts/platform-layout.json");
    await writeFile(layoutPath, await readFile(layoutSource, "utf8"));
    const releaseDefaultsPath = join(projectRoot, "release-defaults.json");
    execFileSync(process.execPath, [
      join(process.cwd(), "../../../tools/release/generate-platform-image-default.mjs"),
      releaseDefaultsPath,
    ], { cwd: process.cwd() });
    const releaseDefaults = JSON.parse(await readFile(releaseDefaultsPath, "utf8")) as {
      marketplace: { sources: unknown[] };
    };
    await rm(releaseDefaultsPath);
    await writeFile(
      join(projectRoot, ".kb", "kb.config.json"),
      JSON.stringify({
        platform: {
          ...config.platform,
          deployment: config.platform?.deployment ?? { topology: "local" },
        },
        gateway: {
          studio: { enabled: false },
          ...(!config.defaultGatewayPort ? { port: gatewayPort } : {}),
          host: "127.0.0.1",
          ...config.gateway,
        },
        marketplace: { sources: releaseDefaults.marketplace.sources },
        ...(config.host ? { host: config.host } : {}),
      }),
    );
    return projectRoot;
  } catch (error) {
    return rethrowAfterCleanup(
      error,
      () => rm(projectRoot, { recursive: true, force: true }),
      "Could not prepare host fixture project",
    );
  }
}

/**
 * Environment the host reads: a throw-away HOME and no inherited network shift
 * or socket path. Returns the restore function.
 */
function isolateEnvironment(home: string): () => void {
  const keys = [
    "HOME",
    "USERPROFILE",
    "KB_NET_OFFSET",
    "KB_SOCKET_PATH",
    "KB_SOCKET_HASH",
    "KB_PROJECT_ROOT",
    "KB_PLATFORM_ROOT",
    "KB_STATE_DAEMON_URL",
    "GATEWAY_PORT",
    "GATEWAY_HOST",
  ] as const;
  const saved = new Map(keys.map((key) => [key, process.env[key]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  for (const key of keys.slice(2)) {
    delete process.env[key];
  }
  // Vitest forks its workers with an IPC channel, which launchPlatform reads
  // as "sandbox child process" and answers with proxy adapters. The host is a
  // top-level process, so hide the channel while it is launched.
  const send = process.send;
  process.send = undefined;
  return () => {
    process.send = send;
    for (const [key, value] of saved) {
      if (value === undefined) {delete process.env[key];}
      else {process.env[key] = value;}
    }
  };
}

const MAX_AUTO_PORT_ATTEMPTS = 3;

function isAddrInUseError(error: unknown): boolean {
  if ((error as NodeJS.ErrnoException | null | undefined)?.code === "EADDRINUSE") {
    return true;
  }
  return error instanceof Error && error.message.includes("EADDRINUSE");
}

function hasExplicitGatewayPort(config: HostFixtureConfig): boolean {
  return Boolean(config.defaultGatewayPort) || config.gateway?.port !== undefined;
}

export async function startTestHost(
  config: HostFixtureConfig = {},
  hostOptions: HostOptions = {},
): Promise<RunningHost> {
  const maxAttempts = hasExplicitGatewayPort(config) ? 1 : MAX_AUTO_PORT_ATTEMPTS;
  for (let attempt = 1; ; attempt++) {
    try {
      return await startTestHostAttempt(config, hostOptions);
    } catch (error) {
      if (attempt >= maxAttempts || !isAddrInUseError(error)) {
        throw error;
      }
    }
  }
}

function removeNewListeners(
  signal: "SIGTERM" | "SIGINT",
  before: ReadonlySet<NodeJS.SignalsListener>,
): void {
  for (const listener of process.listeners(signal)) {
    if (!before.has(listener)) {process.removeListener(signal, listener);}
  }
}

async function startTestHostAttempt(
  config: HostFixtureConfig = {},
  hostOptions: HostOptions = {},
): Promise<RunningHost> {
  const gatewayReservation = await reserveGatewayPort();
  const gatewayPort = gatewayReservation.port;
  let projectRoot: string | undefined;
  let restoreEnv: (() => void) | undefined;
  let restoreExitSpy: (() => void) | undefined;
  const termBefore = new Set(process.listeners("SIGTERM"));
  const intBefore = new Set(process.listeners("SIGINT"));
  let cleaned = false;
  const cleanup = async (): Promise<void> => {
    if (cleaned) {return;}
    cleaned = true;
    let firstError: unknown;
    // runHost registers SIGTERM/SIGINT handlers; drop any added by this attempt.
    removeNewListeners("SIGTERM", termBefore);
    removeNewListeners("SIGINT", intBefore);
    try {resetPlatformRuntime();} catch (error) {firstError ??= error;}
    try {restoreExitSpy?.();} catch (error) {firstError ??= error;}
    try {restoreEnv?.();} catch (error) {firstError ??= error;}
    try {
      if (projectRoot) {await rm(projectRoot, { recursive: true, force: true });}
    } catch (error) {firstError ??= error;}
    try {await gatewayReservation.release();} catch (error) {firstError ??= error;}
    if (firstError) {throw firstError;}
  };

  try {
    projectRoot = await writeProject(config, gatewayPort);
    restoreEnv = isolateEnvironment(projectRoot);
    if (config.defaultGatewayPort) {
      process.env.KB_NET_OFFSET = String(gatewayPort - 4000);
    } else {
      process.env.GATEWAY_PORT = String(gatewayPort);
    }
    // Treat the isolated fixture as the platform root. Host startup is a
    // platform operation and must not resolve a registered project from cwd.
    process.env.KB_PLATFORM_ROOT = projectRoot;

    let resolveProcessExit!: (code: number) => void;
    const processExited = new Promise<number>((resolve) => {
      resolveProcessExit = resolve;
    });
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code) => {
      resolveProcessExit(typeof code === "number" ? code : 0);
      return undefined as never;
    });
    restoreExitSpy = () => exitSpy.mockRestore();

    // launchPlatform is idempotent per process and shutdown does not clear it,
    // so every host starts from a clean process-wide platform.
    resetPlatformRuntime();

    const hostConfig = await createHostConfig({ ...hostOptions, startDir: projectRoot });
    // Keep the Gateway port unavailable while project/config preparation runs.
    // Release it only at the handoff to runHost, which starts the real listener.
    await gatewayReservation.release();
    await runHost(hostConfig);

    const handlers = process
      .listeners("SIGTERM")
      .filter((listener) => !termBefore.has(listener));
    let stopped: Promise<number> | undefined;

    return {
      gatewayPort,
      projectRoot,
      internalUrl(serviceId) {
        return platform
          .getAdapter<IServiceTransport>("serviceTransport")
          ?.connectionInfo(serviceId)?.baseUrl;
      },
      fetchGateway(path, init) {
        return fetch(`http://127.0.0.1:${gatewayPort}${path}`, init);
      },
      stop() {
        stopped ??= finishHostStop(
          () => handlers.map((handler) => {
            process.removeListener("SIGTERM", handler);
            return Promise.resolve(Reflect.apply(handler, process, []));
          }),
          processExited,
          cleanup,
        );
        return stopped;
      },
    };
  } catch (error) {
    return rethrowAfterCleanup(error, cleanup, "Could not start host fixture");
  }
}
