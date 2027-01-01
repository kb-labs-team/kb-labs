/**
 * @module @kb-labs/host-app/project-runtime/launcher
 *
 * Starts a project runtime as a child process of the host.
 *
* - Address: the runtime binds an ephemeral loopback port and publishes the
 *   result over child IPC; no port is reserved here and no `KB_NET_OFFSET` is involved.
 * - Secret: a fresh random token per process, passed through a private pipe
 *   (never argv or the initial process environment) and demanded by the runtime on
 *   every request.
 * - No orphans: the child leads its own process group, and `stop()` signals
 *   the whole group (a taskkill tree on Windows), so processes the runtime
 *   spawned go with it. The runtime also watches the host pid and exits when
 *   the host is killed without a chance to stop it.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { request as httpRequest } from "node:http";
import { performance } from "node:perf_hooks";
import { LOOPBACK_HOST } from "@kb-labs/shared-daemon";
import { PROJECT_RUNTIME_REGISTRATION_ENV } from "@kb-labs/core-project-registry";
import { redactSecretsOneWay, type IContextLogger } from "@kb-labs/core-platform";
import type { PlatformComponent } from "@kb-labs/core-contracts";
import { hasValidRuntimeAddress } from "./address.js";
import {
  RUNTIME_ARGS,
  RUNTIME_HEALTH_PATH,
  RUNTIME_TOKEN_ENV,
  RUNTIME_TOKEN_HEADER,
  type RuntimeReadyMessage,
} from "@kb-labs/project-runtime-app/protocol";
import type {
  RuntimeExit,
  RuntimeLauncher,
  RuntimeProbeOutcome,
  RuntimeProcess,
  RuntimeProject,
} from "./manager.js";

const OUTPUT_TAIL_BYTES = 256 * 1024;
const HEALTH_STATUS_BYTES = 4 * 1024;
const MAX_FORWARDED_LINE_BYTES = 8 * 1024;
const PLAIN_ERROR_LINE_PATTERN =
  /\b(?:error|exception|uncaught|unhandled|fatal|typeerror|referenceerror|syntaxerror|rangeerror)\b|^\s+at\s+/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function classifyJsonLogLevel(level: unknown): "error" | "warn" | undefined {
  if (typeof level === "number") {
    if (level >= 50) {
      return "error";
    }
    if (level >= 40) {
      return "warn";
    }
    return undefined;
  }
  if (typeof level === "string") {
    const normalized = level.toLowerCase();
    if (normalized === "error" || normalized === "fatal") {
      return "error";
    }
    if (normalized === "warn" || normalized === "warning") {
      return "warn";
    }
  }
  return undefined;
}

function forwardChildLogLine(
  logger: IContextLogger,
  projectId: string,
  childPid: number | undefined,
  stream: "stdout" | "stderr",
  rawLine: string,
): void {
  const trimmed = rawLine.trim();
  if (!trimmed) {
    return;
  }
  const bounded = trimmed.slice(0, MAX_FORWARDED_LINE_BYTES);
  if (bounded.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(bounded);
      if (isRecord(parsed)) {
        const level = classifyJsonLogLevel(parsed.level);
        if (!level) {
          return;
        }
        const safeRawMessage =
          typeof parsed.msg === "string"
            ? parsed.msg
            : typeof parsed.message === "string"
              ? parsed.message
              : "Project runtime error";
        const message = redactSecretsOneWay(
          String(logger.redactSensitiveValues(safeRawMessage)),
        );
        const producerStack =
          typeof parsed.producerStack === "string"
            ? redactSecretsOneWay(String(logger.redactSensitiveValues(parsed.producerStack)))
            : undefined;
        const errField = parsed.err ?? parsed.error;
        let errorObj: Error | undefined;
        if (isRecord(errField) && typeof errField.message === "string") {
          errorObj = new Error(
            redactSecretsOneWay(String(logger.redactSensitiveValues(errField.message))),
          );
          if (typeof errField.stack === "string") {
            errorObj.stack = redactSecretsOneWay(
              String(logger.redactSensitiveValues(errField.stack)),
            );
          }
        } else if (producerStack) {
          errorObj = new Error(message);
          errorObj.stack = producerStack;
        }
        const meta: Record<string, unknown> = {
          projectId,
          childPid,
          stream,
          ...(parsed.errorCode !== undefined ? { errorCode: parsed.errorCode } : {}),
          ...(parsed.statusCode !== undefined ? { statusCode: parsed.statusCode } : {}),
          ...(parsed.correlationId !== undefined ? { correlationId: parsed.correlationId } : {}),
          ...(parsed.operation !== undefined ? { childOperation: parsed.operation } : {}),
          ...(producerStack ? { producerStack } : {}),
        };
        const safeMeta = logger.redactSensitiveValues(meta);
        if (level === "error") {
          logger.error(`[project-runtime] ${message}`, errorObj, safeMeta);
        } else {
          logger.warn(`[project-runtime] ${message}`, safeMeta);
        }
        return;
      }
    } catch {
      // Fall through to plain-text stderr handling below.
    }
  }
  if (stream !== "stderr") {
    return;
  }
  const safeLine = redactSecretsOneWay(String(logger.redactSensitiveValues(bounded)));
  const meta = logger.redactSensitiveValues({ projectId, childPid, stream });
  if (PLAIN_ERROR_LINE_PATTERN.test(bounded)) {
    logger.error(`[project-runtime] ${safeLine}`, undefined, meta);
  } else {
    logger.warn(`[project-runtime] ${safeLine}`, meta);
  }
}

/**
 * Variables that would make a runtime bind or resolve something the host owns
 * or another project owns.
 */
const STRIPPED_ENV = [
  "KB_NET_OFFSET",
  "KB_SOCKET_PATH",
  "KB_SOCKET_HASH",
  "REST_API_HOST",
  "REST_API_PORT",
  "WORKFLOW_HOST",
  "WORKFLOW_PORT",
  "KB_PROJECT_ROOT",
  "KB_HOST_CONTROL_TOKEN",
  "GATEWAY_INTERNAL_SECRET",
  "KB_SECURED_MODE",
  "GATEWAY_JWT_SECRET",
  "GATEWAY_BOOTSTRAP_ADMIN_PASSWORD",
  "KB_AUTH_SECRET",
  "KB_INTERNAL_SECRET",
  "KB_STATE_DAEMON_SECRET",
  "KB_PLATFORM_SOCKET_TOKEN",
  "KB_PLATFORM_SOCKET_PATH",
  "KB_PROJECT_RUNTIME_TOKEN",
  "KB_RUNTIME_TOKEN",
  "KB_REGISTRY_SIGNING_KEY",
  "KB_MCP_VAULT_KEY",
  "KB_MCP_VAULT_KEY_ID",
  "KB_MCP_VAULT_KEY_PREVIOUS",
  "KB_MCP_OAUTH_CLIENTS_JSON",
  "NODE_OPTIONS",
  "NODE_REPL_EXTERNAL_MODULE",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "BASH_ENV",
  "ENV",
  "PROMPT_COMMAND",
] as const;

const STRIPPED_ENV_SET = new Set(STRIPPED_ENV.map((name) => name.toUpperCase()));

/**
 * Host-only secrets that must never be forwarded into a project runtime even
 * if a caller passes them through `options.env`.
 */
const NEVER_FORWARD_ENV = [
  "KB_HOST_CONTROL_TOKEN",
  "GATEWAY_JWT_SECRET",
  "GATEWAY_BOOTSTRAP_ADMIN_PASSWORD",
  "KB_AUTH_SECRET",
  "KB_INTERNAL_SECRET",
  "KB_PLATFORM_SOCKET_TOKEN",
  "KB_PLATFORM_SOCKET_PATH",
  "KB_PROJECT_RUNTIME_TOKEN",
  "KB_RUNTIME_TOKEN",
  "KB_REGISTRY_SIGNING_KEY",
  "KB_MCP_VAULT_KEY",
  "KB_MCP_VAULT_KEY_ID",
  "KB_MCP_VAULT_KEY_PREVIOUS",
  "KB_MCP_OAUTH_CLIENTS_JSON",
] as const;

const NEVER_FORWARD_ENV_SET = new Set(NEVER_FORWARD_ENV.map((name) => name.toUpperCase()));

export interface ChildProcessLauncherOptions {
  /** The runtime script to run with node (the `kb-project-runtime` bin). */
  entry: string;
  /** Extra environment for the runtime, e.g. `KB_PLATFORM_ROOT`. */
  env?: NodeJS.ProcessEnv;
  /** Platform-wide optional component snapshot; omission preserves legacy behavior. */
  components?: readonly PlatformComponent[];
  /** Base environment; defaults to the host's. */
  baseEnv?: NodeJS.ProcessEnv;
  execPath?: string;
  execArgv?: readonly string[];
  /** Pid the runtime watches; defaults to this process. */
  hostPid?: number;
  /** SIGTERM grace period before SIGKILL. */
  stopTimeoutMs?: number;
  /** Optional host logger to forward redacted child error/warn lines immediately. */
  logger?: IContextLogger;
}

function isWindows(): boolean {
  return process.platform === "win32";
}

class ChildRuntime implements RuntimeProcess {
  readonly exited: Promise<RuntimeExit>;
  private output = "";
  private healthStatus = "";
  private done = false;
  private stopping: Promise<void> | undefined;
  private currentAddress: { host: string; port: number };

  constructor(
    private readonly child: ChildProcess,
    address: { host: string; port: number },
    readonly token: string,
    private readonly stopTimeoutMs: number,
    projectId: string,
    logger?: IContextLogger,
  ) {
    this.currentAddress = address;
    const makeCollector = (stream: "stdout" | "stderr") => {
      let lineRemainder = "";
      return {
        onData: (chunk: Buffer): void => {
          const text = chunk.toString("utf8");
          this.output = (this.output + text).slice(-OUTPUT_TAIL_BYTES);
          if (!logger) {
            return;
          }
          const combined = lineRemainder + text;
          const lines = combined.split(/\r?\n/);
          lineRemainder = lines.pop() ?? "";
          if (lineRemainder.length > MAX_FORWARDED_LINE_BYTES) {
            forwardChildLogLine(logger, projectId, child.pid, stream, lineRemainder);
            lineRemainder = "";
          }
          for (const line of lines) {
            forwardChildLogLine(logger, projectId, child.pid, stream, line);
          }
        },
        flush: (): void => {
          if (logger && lineRemainder) {
            forwardChildLogLine(logger, projectId, child.pid, stream, lineRemainder);
            lineRemainder = "";
          }
        },
      };
    };
    const stdoutCollector = makeCollector("stdout");
    const stderrCollector = makeCollector("stderr");
    child.stdout?.on("data", stdoutCollector.onData);
    child.stderr?.on("data", stderrCollector.onData);
    this.exited = new Promise<RuntimeExit>((resolve) => {
      child.once("exit", (code, signal) => {
        this.done = true;
        stdoutCollector.flush();
        stderrCollector.flush();
        // Processes the runtime spawned may outlive it (a crash, a SIGKILL of
        // the leader): end the group right away, while its id cannot have been
        // recycled. During an orderly stop, terminate() owns the process-tree
        // grace period and will kill only descendants that remain afterward.
        if (!this.stopping) {
          this.reapGroup();
        }
        resolve({ code, signal });
      });
    });
  }

  get address(): { host: string; port: number } {
    return this.currentAddress;
  }

  setAddress(address: { host: string; port: number }): void {
    this.currentAddress = address;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  outputTail(): string {
    return this.output;
  }

  recordHealthStatus(statusCode: number, body: string): void {
    this.healthStatus = `HTTP ${statusCode}: ${body.slice(0, HEALTH_STATUS_BYTES)}`;
  }

  lastHealthStatus(): string {
    return this.healthStatus;
  }

  stop(): Promise<void> {
    this.stopping ??= this.terminate();
    return this.stopping;
  }

  private signalTree(signal: NodeJS.Signals): void {
    const pid = this.child.pid;
    if (pid === undefined) {
      return;
    }
    if (isWindows()) {
      // No process groups: kill the tree, forcefully (there is no SIGTERM).
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      }).on("error", () => this.child.kill(signal));
      return;
    }
    try {
      // Negative pid: the whole group the child leads.
      process.kill(-pid, signal);
    } catch {
      try {
        this.child.kill(signal);
      } catch {
        // already gone
      }
    }
  }

  private async terminate(): Promise<void> {
    const pid = this.child.pid;
    if (pid === undefined) {
      if (!this.done) {
        this.signalTree("SIGTERM");
        await this.exited;
      }
      return;
    }
    if (isWindows()) {
      if (!this.done) {
        this.signalTree("SIGTERM");
        await this.exited;
      }
      return;
    }

    const deadline = Date.now() + this.stopTimeoutMs;
    if (!this.done) {
      this.signalTree("SIGTERM");
    }
    while (!this.done || this.isGroupAlive(pid)) {
      if (Date.now() >= deadline) {
        this.reapGroup();
        const killDeadline = Date.now() + this.stopTimeoutMs;
        while (!this.done || this.isGroupAlive(pid)) {
          if (Date.now() >= killDeadline) {
            throw new Error(
              `Project runtime process group ${pid} did not stop within ${this.stopTimeoutMs} ms after SIGKILL`,
            );
          }
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 10);
          });
        }
        break;
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 10);
      });
    }
    await this.exited;
  }

  private isGroupAlive(pid: number): boolean {
    try {
      process.kill(-pid, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") {
        return false;
      }
      if ((error as NodeJS.ErrnoException).code === "EPERM") {
        return true;
      }
      throw error;
    }
  }

  /** Ends whatever is left of the process group after the leader is gone. */
  private reapGroup(): void {
    if (!isWindows()) {
      this.signalTree("SIGKILL");
    }
  }
}

export interface ProbeRuntimeOptions {
  timeoutMs?: number;
  observerStallThresholdMs?: number;
}

const DEFAULT_PROBE_TIMEOUT_MS = 2000;
const DEFAULT_OBSERVER_STALL_THRESHOLD_MS = 500;
const LAG_SAMPLE_INTERVAL_MS = 50;

/**
 * Classified health probe (`S-480.4`): measures monotonic host event-loop lag
 * strictly within the probe window so transient host stalls are classified as
 * `observer_stalled` instead of falsely killing a healthy runtime.
 */
export function probeRuntimeDetailed(
  runtime: RuntimeProcess,
  options?: ProbeRuntimeOptions,
): Promise<RuntimeProbeOutcome> {
  if (!hasValidRuntimeAddress(runtime.address)) {
    return Promise.resolve({ status: "runtime_unresponsive", detail: "invalid_address" });
  }
  const probeTimeoutMs = options?.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const stallThresholdMs = options?.observerStallThresholdMs ?? DEFAULT_OBSERVER_STALL_THRESHOLD_MS;
  if (!Number.isFinite(probeTimeoutMs) || probeTimeoutMs <= 0) {
    return Promise.resolve({ status: "runtime_unresponsive", detail: "invalid_timeout" });
  }
  const startedAt = performance.now();
  let maxObserverLagMs = 0;
  let lastTickAt = startedAt;
  const lagSampler = setInterval(() => {
    const tickAt = performance.now();
    const lag = Math.max(0, tickAt - lastTickAt - LAG_SAMPLE_INTERVAL_MS);
    if (lag > maxObserverLagMs) {
      maxObserverLagMs = lag;
    }
    lastTickAt = tickAt;
  }, LAG_SAMPLE_INTERVAL_MS);
  lagSampler.unref?.();

  return new Promise((resolve) => {
    let settled = false;
    let deadlineTimer: NodeJS.Timeout | undefined;
    const finish = (
      outcome: RuntimeProbeOutcome,
      statusCode?: number,
      body?: string,
    ): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearInterval(lagSampler);
      if (deadlineTimer) {
        clearTimeout(deadlineTimer);
        deadlineTimer = undefined;
      }
      const finalLag = Math.max(0, performance.now() - lastTickAt - LAG_SAMPLE_INTERVAL_MS);
      const observerLagMs = Math.round(Math.max(maxObserverLagMs, finalLag));
      const durationMs = Math.round(performance.now() - startedAt);
      if (
        statusCode !== undefined
        && body !== undefined
        && "recordHealthStatus" in runtime
        && typeof runtime.recordHealthStatus === "function"
      ) {
        runtime.recordHealthStatus(statusCode, body);
      }
      resolve({ ...outcome, durationMs, observerLagMs });
    };
    const classifyFailure = (
      statusCode: number | undefined,
      detail: string,
      isTimeoutOrError: boolean,
    ): RuntimeProbeOutcome => {
      const currentLag = Math.max(
        maxObserverLagMs,
        Math.max(0, performance.now() - lastTickAt - LAG_SAMPLE_INTERVAL_MS),
      );
      if (statusCode === 503) {
        return { status: "dependency_degraded", statusCode, detail };
      }
      if (isTimeoutOrError && currentLag >= stallThresholdMs) {
        return { status: "observer_stalled", statusCode, detail };
      }
      return { status: "runtime_unresponsive", statusCode, detail };
    };
    let req: ReturnType<typeof httpRequest>;
    try {
      req = httpRequest(
        {
          host: runtime.address.host,
          port: runtime.address.port,
          path: RUNTIME_HEALTH_PATH,
          method: "GET",
          headers: { [RUNTIME_TOKEN_HEADER]: runtime.token },
          timeout: probeTimeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let bytes = 0;
          res.on("data", (chunk: Buffer) => {
            if (bytes >= HEALTH_STATUS_BYTES) {
              return;
            }
            const remaining = HEALTH_STATUS_BYTES - bytes;
            const bounded = chunk.subarray(0, remaining);
            chunks.push(bounded);
            bytes += bounded.length;
          });
          res.once("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            const code = res.statusCode ?? 0;
            if (code === 200) {
              finish({ status: "healthy", statusCode: code }, code, body);
              return;
            }
            finish(classifyFailure(code, body, false), code, body);
          });
          res.once("error", (error: NodeJS.ErrnoException) => {
            const durationMs = Math.round(performance.now() - startedAt);
            finish(
              classifyFailure(0, error.message, true),
              0,
              JSON.stringify({
                reason: "error",
                code: error.code,
                message: error.message,
                durationMs,
              }),
            );
          });
          res.once("close", () => {
            if (!res.complete) {
              const durationMs = Math.round(performance.now() - startedAt);
              finish(
                classifyFailure(res.statusCode ?? 0, "interrupted", true),
                0,
                JSON.stringify({
                  reason: "interrupted",
                  statusCode: res.statusCode ?? 0,
                  durationMs,
                }),
              );
            }
          });
        },
      );
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      const durationMs = Math.round(performance.now() - startedAt);
      finish(
        classifyFailure(0, err.message ?? String(error), true),
        0,
        JSON.stringify({
          reason: "error",
          code: err.code,
          message: err.message ?? String(error),
          durationMs,
        }),
      );
      return;
    }
    const onTimeout = (): void => {
      const durationMs = Math.round(performance.now() - startedAt);
      finish(
        classifyFailure(0, "timeout", true),
        0,
        JSON.stringify({
          reason: "timeout",
          durationMs,
          timeoutMs: probeTimeoutMs,
        }),
      );
      req.destroy();
    };
    deadlineTimer = setTimeout(onTimeout, probeTimeoutMs + 100);
    deadlineTimer.unref?.();
    req.once("timeout", onTimeout);
    req.once("error", (error: NodeJS.ErrnoException) => {
      const durationMs = Math.round(performance.now() - startedAt);
      finish(
        classifyFailure(0, error.message, true),
        0,
        JSON.stringify({
          reason: "error",
          code: error.code,
          message: error.message,
          durationMs,
        }),
      );
    });
    req.end();
  });
}

/** True when the runtime answers `GET /__runtime/health` with 200 and its secret is accepted. */
export async function probeRuntime(runtime: RuntimeProcess): Promise<boolean> {
  const outcome = await probeRuntimeDetailed(runtime);
  return outcome.status === "healthy";
}

export function createChildProcessLauncher(
  options: ChildProcessLauncherOptions,
): RuntimeLauncher {
  const stopTimeoutMs = options.stopTimeoutMs ?? 10_000;
  return {
    async launch(project: RuntimeProject, previousExitCause?: string): Promise<RuntimeProcess> {
      const token = randomBytes(32).toString("hex");
      const env: NodeJS.ProcessEnv = { ...(options.baseEnv ?? process.env) };
      for (const key of Object.keys(env)) {
        const upper = key.toUpperCase();
        if (
          STRIPPED_ENV_SET.has(upper)
          || upper.startsWith("SOPS_AGE_KEY")
          || upper.startsWith("KB_MCP_VAULT_")
          || upper.startsWith("KB_MCP_OAUTH_")
        ) {
          delete env[key];
        }
      }
      // Old launchers or caller-provided base environments must never place
      // the guard credential in the child's initial environment (visible via
      // /proc/<pid>/environ on Linux).
      delete env[RUNTIME_TOKEN_ENV];
      Object.assign(env, options.env, {
        KB_PROJECT_ROOT: project.root,
        KB_PROJECT_ID: project.id,
        KB_LOG_RETENTION_OWNER: "false",
        ...(previousExitCause ? { KB_RUNTIME_PREVIOUS_EXIT_CAUSE: previousExitCause } : {}),
      });
      // Apply the final secret/control denylist AFTER merging options.env so
      // caller overrides can never reintroduce Host-only secrets (Astra P1-10),
      // while preserving intentionally forwarded runtime settings such as
      // KB_PROJECT_ROOT, GATEWAY_INTERNAL_SECRET, KB_STATE_DAEMON_SECRET, and
      // KB_SECURED_MODE.
      for (const key of Object.keys(env)) {
        const upper = key.toUpperCase();
        if (
          NEVER_FORWARD_ENV_SET.has(upper)
          || upper.startsWith("SOPS_AGE_KEY")
          || upper.startsWith("KB_MCP_VAULT_")
          || upper.startsWith("KB_MCP_OAUTH_")
        ) {
          delete env[key];
        }
      }
      delete env[RUNTIME_TOKEN_ENV];
      delete env[PROJECT_RUNTIME_REGISTRATION_ENV];
      if (project.registrationId !== undefined) {
        env[PROJECT_RUNTIME_REGISTRATION_ENV] = project.registrationId;
      }
      delete env.KB_PROJECT_EXECUTION_RESIDENCY;
      if (project.executionResidency !== undefined) {
        env.KB_PROJECT_EXECUTION_RESIDENCY = project.executionResidency;
      }

      const child = spawn(
        options.execPath ?? process.execPath,
        [
          ...(options.execArgv ?? []),
          options.entry,
          RUNTIME_ARGS.projectRoot,
          project.root,
          RUNTIME_ARGS.projectId,
          project.id,
          RUNTIME_ARGS.listen,
          `${LOOPBACK_HOST}:0`,
          RUNTIME_ARGS.parentPid,
          String(options.hostPid ?? process.pid),
          ...(options.components !== undefined
            ? [RUNTIME_ARGS.components, JSON.stringify(options.components)]
            : []),
        ],
        {
          cwd: project.root,
          env,
          stdio: ["ignore", "pipe", "pipe", "pipe", "ipc"],
          detached: !isWindows(),
          windowsHide: true,
        },
      );
      await new Promise<void>((resolve, reject) => {
        child.once("spawn", () => resolve());
        child.once("error", reject);
      });
      // FD 3 is a one-shot credential channel. The runtime reads until EOF,
      // closes it, and never exposes the token through process.env or argv.
      const credentialPipe = child.stdio[3];
      if (!credentialPipe || typeof credentialPipe === "number" || !("end" in credentialPipe) || typeof credentialPipe.end !== "function") {
        child.kill();
        throw new Error("Project runtime credential pipe was not created");
      }
      credentialPipe.on("error", () => undefined);
      credentialPipe.end(`${token}\n`);
      // After a successful spawn, later errors (a failed kill) are not fatal.
      child.on("error", () => undefined);
      const runtime = new ChildRuntime(
        child,
        { host: LOOPBACK_HOST, port: 0 },
        token,
        stopTimeoutMs,
        project.id,
        options.logger,
      );
      child.once("message", (message: RuntimeReadyMessage) => {
        if (
          message?.type !== "kb-project-runtime-ready" ||
          message.address?.host !== LOOPBACK_HOST ||
          !Number.isInteger(message.address.port) ||
          message.address.port < 1 ||
          message.address.port > 65535
        ) {
          child.kill("SIGTERM");
          return;
        }
        runtime.setAddress(message.address);
      });
      return runtime;
    },
    probe: probeRuntime,
    probeDetailed: probeRuntimeDetailed,
  };
}
