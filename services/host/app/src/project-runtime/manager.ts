/**
 * @module @kb-labs/host-app/project-runtime/manager
 *
 * Supervises project runtimes (ADR-0043, model B): one process per active
 * project, started lazily on the first request for it.
 *
 * - `acquire` starts the runtime on demand, reuses a running one, and counts
 *   the request as in flight until its lease is released.
 * - A runtime with no request in flight for `idleTimeoutMs` is stopped.
 * - At most `maxActiveProjects` runtimes are active. A new project evicts the
 *   least recently used idle runtime; when every runtime is busy the request
 *   fails with `KB_PROJECT_RUNTIME_LIMIT`.
 * - A runtime that dies or stops answering health checks is restarted with
 *   exponential backoff; after `maxAttempts` consecutive failures it is given
 *   up until the next request asks for it again.
 * - `stopAll` stops every runtime and waits for the processes to be gone.
 *
 * The manager knows nothing about how a runtime is started (see
 * {@link RuntimeLauncher}) or about the registry; it deals in project ids and
 * roots.
 */

import { timingSafeEqual } from "node:crypto";
import type { IContextLogger } from "@kb-labs/core-platform";
import type { ProjectRegistry } from "@kb-labs/core-project-registry";
import type { ActiveWorkItem } from "@kb-labs/shared-daemon";
import {
  RUNTIME_ACTIVE_WORK_PATH,
  RUNTIME_TOKEN_HEADER,
} from "@kb-labs/project-runtime-app/protocol";
import {
  runtimeLimitReached,
  runtimeReloadFailed,
  runtimeStartFailed,
} from "./errors.js";
import { hasValidRuntimeAddress } from "./address.js";

export interface RuntimeProject {
  id: string;
  /** Canonical absolute project root. */
  root: string;
  registrationId?: string;
  /** Enabled workflow cron triggers that require this runtime to stay warm. */
  keptRunningSchedules?: number;
  /** Execution residency lock propagated to the child runtime environment. */
  executionResidency?: string;
}

export interface RuntimeAddress {
  host: string;
  port: number;
}

export interface RuntimeExit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

/** A started runtime process, as far as the manager is concerned. */
export interface RuntimeProcess {
  pid: number | undefined;
  address: RuntimeAddress;
  /** Shared secret the runtime demands on every request. */
  token: string;
  /** Resolves once, when the process is gone. Never rejects. */
  exited: Promise<RuntimeExit>;
  /** Stops the process and everything it spawned; resolves when it is gone. */
  stop(): Promise<void>;
  /** Last output of the process, for the cause of a failed start. */
  outputTail(): string;
  /** Latest failed readiness response, when the launcher can capture it. */
  lastHealthStatus?(): string;
  /** Records a readiness response so startup failure logs can identify modules. */
  recordHealthStatus?(statusCode: number, body: string): void;
}

export type RuntimeProbeStatus =
  | "healthy"
  | "observer_stalled"
  | "dependency_degraded"
  | "runtime_unresponsive"
  | "process_exited";

export interface RuntimeProbeOutcome {
  status: RuntimeProbeStatus;
  statusCode?: number;
  durationMs?: number;
  observerLagMs?: number;
  detail?: string;
}

export interface RuntimeLauncher {
  /** Spawns the runtime. Does not wait for it to become healthy. */
  launch(
    project: RuntimeProject,
    previousExitCause?: string,
  ): Promise<RuntimeProcess>;
  /** True when the runtime answers its health check. */
  probe(runtime: RuntimeProcess): Promise<boolean>;
  /** Optional classified health check used to distinguish host stalls from runtime hangs. */
  probeDetailed?(runtime: RuntimeProcess): Promise<RuntimeProbeOutcome>;
}

export interface RestartPolicy {
  baseDelayMs: number;
  maxDelayMs: number;
  /** Consecutive failed restarts before the runtime is given up. */
  maxAttempts: number;
  /** A runtime that stayed up this long starts over with a fresh attempt count. */
  resetAfterMs: number;
}

export type RuntimeState =
  | "starting"
  | "ready"
  | "restarting"
  | "reloading"
  | "stopping";

export interface RuntimeLease {
  projectId: string;
  address: RuntimeAddress;
  token: string;
  /** Aborted when the runtime begins reloading or stopping so lingering leases can close cleanly. */
  signal?: AbortSignal;
  /** Ends the request; idempotent. */
  release(): void;
}

export interface RuntimeSnapshot {
  projectId: string;
  /** `failed` is reported for a project whose runtime was given up. */
  state: RuntimeState | "failed";
  lastUsedAt: string;
  inflight: number;
  restarts: number;
  keptRunningSchedules: number;
  pid?: number;
  address?: RuntimeAddress;
  /** Cause of the last failure, for logs and diagnostics (may contain paths). */
  lastError?: string;
}

export interface ManagerSnapshot {
  limit: number;
  /** Runtimes that are starting, running or restarting. */
  active: number;
  /** Total health probes deferred because the host event loop stalled during the probe window. */
  observerStallDeferrals?: number;
  runtimes: RuntimeSnapshot[];
}

export interface ProjectRuntimeManagerOptions {
  launcher: RuntimeLauncher;
  logger: IContextLogger;
  maxActiveProjects: number;
  /** A runtime without requests in flight this long is stopped; 0 disables it. */
  idleTimeoutMs: number;
  /** How long a runtime may take to become healthy. */
  startTimeoutMs: number;
  /** Poll interval while waiting for a runtime to become healthy. */
  startPollMs?: number;
  /** Interval between health checks of a running runtime. */
  healthIntervalMs?: number;
  /** Consecutive failed health checks after which a runtime is killed and restarted. */
  healthFailureThreshold?: number;
  /** Maximum consecutive observer-stalled probes deferred before counting as failures. Default: 6. */
  maxConsecutiveStalledProbes?: number;
  /** Interval of the idle sweep. */
  sweepIntervalMs?: number;
  /** Maximum time reload() waits for active leases to drain before forcing restart. */
  reloadDrainTimeoutMs?: number;
  restart?: Partial<RestartPolicy>;
  /** Called once each time a runtime became ready for a project. */
  onStarted?: (project: RuntimeProject) => void;
  /** Fingerprints every input that determines the project's discovered plugin set. */
  getPluginSetDigest?: (project: RuntimeProject) => Promise<string>;
  bindRegistration?: ProjectRegistry["openRegistration"];
  withActiveRegistration?: ProjectRegistry["withActiveRegistration"];
  /** Clock, injectable for tests. */
  now?: () => number;
}

const ACTIVE_WORK_KINDS = [
  "workflow",
  "job",
  "service-job",
  "long-command",
  "project-runtime-indeterminate",
  "project-runtime-startup",
  "project-runtime-reload",
  "project-runtime-draining",
  "project-runtime-cleanup",
] as const;

export type HostActiveWorkKind = (typeof ACTIVE_WORK_KINDS)[number];

export interface HostActiveWorkItem {
  kind: HostActiveWorkKind;
  id: string;
  owningService: string;
}

function isActiveWorkItem(value: unknown): value is ActiveWorkItem | HostActiveWorkItem {
  if (
    typeof value !== "object" ||
    value === null ||
    !("kind" in value) ||
    !("id" in value) ||
    !("owningService" in value)
  ) {
    return false;
  }
  return (
    typeof value.kind === "string" &&
    (ACTIVE_WORK_KINDS as readonly string[]).includes(value.kind) &&
    typeof value.id === "string" &&
    typeof value.owningService === "string"
  );
}

const READY_WAIT_SLACK_MS = 5000;
const DEFAULT_RELOAD_DRAIN_TIMEOUT_MS = 5_000;

const DEFAULT_RESTART: RestartPolicy = {
  baseDelayMs: 250,
  maxDelayMs: 10_000,
  maxAttempts: 5,
  resetAfterMs: 60_000,
};

interface Deferred {
  promise: Promise<void>;
  resolve(): void;
  reject(error: unknown): void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // Waiters attach their own handlers; an unobserved rejection must not crash the host.
  promise.catch(() => undefined);
  return { promise, resolve, reject };
}

interface Entry {
  project: RuntimeProject;
  state: RuntimeState;
  process?: RuntimeProcess;
  lastUsed: number;
  readySince?: number;
  inflight: number;
  /** Consecutive failed (re)starts. */
  restarts: number;
  lastError?: string;
  /** Settles when the runtime is ready (resolve) or was given up (reject). */
  ready: Deferred;
  /** The running start/restart procedure; never rejects. */
  task: Promise<void>;
  stopped?: Promise<void>;
  healthTimer?: NodeJS.Timeout;
  healthFailures: number;
  stalledProbes: number;
  pluginSetDigest?: string;
  reloadTask?: Promise<void>;
  drained?: Deferred;
  drainPromise?: Promise<void>;
  revokeController?: AbortController;
  /** Wakes a backoff sleep when the entry is being stopped. */
  wake?: () => void;
}

interface FailureRecord {
  at: number;
  error: string;
  restarts: number;
  process: RuntimeProcess | null;
  cleanupCompleted: boolean;
}

function sleep(ms: number, entry: Entry): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      entry.wake = undefined;
      resolve();
    }
    entry.wake = done;
  });
}

function oneLine(text: string, max = 400): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}...` : flat;
}

export class ProjectRuntimeManager {
  private readonly entries = new Map<string, Entry>();
  private readonly controls = new Map<string, {
    kind: "start" | "restart";
    registrationId: string | undefined;
    task: Promise<void>;
  }>();
  private readonly failures = new Map<string, FailureRecord>();
  private readonly options: ProjectRuntimeManagerOptions;
  private readonly restartPolicy: RestartPolicy;
  private readonly now: () => number;
  private sweepTimer: NodeJS.Timeout | undefined;
  private observerStallDeferrals = 0;
  private closed = false;
  private draining = false;
  /** Serializes the creation of entries so the limit check cannot race. */
  private creation: Promise<unknown> = Promise.resolve();

  constructor(options: ProjectRuntimeManagerOptions) {
    if (
      !Number.isInteger(options.maxActiveProjects) ||
      options.maxActiveProjects < 1
    ) {
      throw new Error("maxActiveProjects must be an integer >= 1");
    }
    this.options = options;
    this.restartPolicy = { ...DEFAULT_RESTART, ...options.restart };
    this.now = options.now ?? Date.now;
    if (options.idleTimeoutMs > 0) {
      const interval =
        options.sweepIntervalMs ??
        Math.max(250, Math.min(5000, Math.floor(options.idleTimeoutMs / 4)));
      this.sweepTimer = setInterval(() => this.sweepIdle(), interval);
      this.sweepTimer.unref();
    }
  }

  beginDrain(): void {
    this.draining = true;
  }

  endDrain(): void {
    if (!this.closed) {
      this.draining = false;
    }
  }

  isDraining(): boolean {
    return this.draining;
  }

  private intakeClosedReason(projectId: string): Error | undefined {
    if (this.closed) {
      return runtimeStartFailed(projectId, "the host is shutting down");
    }
    if (this.draining) {
      return runtimeStartFailed(projectId, "the host is draining for restart");
    }
    return undefined;
  }

  /**
   * Returns a lease on the runtime of the project, starting it if needed. The
   * request counts as in flight until `release()`.
   */
  async acquire(project: RuntimeProject): Promise<RuntimeLease> {
    const blocked = this.intakeClosedReason(project.id);
    if (blocked) { throw blocked; }
    const bound = await this.bindRegistration(project);
    return this.acquireBound(bound);
  }

  private async bindRegistration(project: RuntimeProject): Promise<RuntimeProject> {
    const blocked = this.intakeClosedReason(project.id);
    if (blocked) { throw blocked; }
    if (project.registrationId !== undefined || !this.options.bindRegistration) { return project; }
    const { registrationId } = await this.options.bindRegistration(project.id, project.root, null);
    return { ...project, registrationId };
  }

  private async authorize<T>(project: RuntimeProject, operation: () => T): Promise<T> {
    const { id, root, registrationId } = project;
    if (!this.options.withActiveRegistration) { return operation(); }
    if (registrationId === undefined) { throw runtimeStartFailed(id, "the project registration is missing"); }
    return this.options.withActiveRegistration({ projectId: id, projectRoot: root, registrationId }, operation);
  }

  private async acquireBound(project: RuntimeProject): Promise<RuntimeLease> {
    for (;;) {
      const blocked = this.intakeClosedReason(project.id);
      if (blocked) {
        throw blocked;
      }
      const existing = this.entries.get(project.id);
      if (!existing) {
        // Wait on the entry this call created: it may already have failed and
        // been forgotten by the time we look again, which must not restart it.
        const created = await this.create(project);
        if (created) {
          await this.awaitReady(created);
        }
        continue;
      }
      const entry = existing;
      if (entry.project.registrationId !== project.registrationId) {
        const retiring = await this.authorize(project, () => ({
          stopped: this.entries.get(project.id) === entry
            ? this.stopEntry(entry, "registration changed", true)
            : undefined,
        }));
        await retiring.stopped;
        continue;
      }
      switch (entry.state) {
        case "ready": {
          let digest: string | undefined;
          try {
            digest = await this.options.getPluginSetDigest?.(project);
          } catch (error) {
            throw runtimeReloadFailed(
              project.id,
              `could not read the plugin-set digest: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          const acquired: { lease?: RuntimeLease } = {};
          const result = await this.authorize(project, () => {
            if (this.entries.get(project.id) !== entry || entry.state !== "ready" || this.closed || this.draining) {
              return undefined;
            }
            if (digest !== undefined && digest !== entry.pluginSetDigest) {
              return { reloading: this.reload(entry, digest) };
            }
            acquired.lease = this.lease(entry);
            return undefined;
          }).catch((error: unknown) => {
            acquired.lease?.release();
            throw error;
          });
          if (acquired.lease) { return acquired.lease; }
          await result?.reloading;
          continue;
        }
        case "starting":
        case "restarting":
          await this.awaitReady(entry);
          continue;
        case "reloading":
          await entry.reloadTask;
          continue;
        case "stopping":
          await entry.stopped;
          continue;
      }
    }
  }

  /** Start scheduled projects and refresh the warm-lease count for every runtime. */
  async syncScheduledProjects(projects: RuntimeProject[]): Promise<void> {
    if (this.closed || this.draining) {
      return;
    }
    const schedules = new Map(projects.map((project) => [project.id, project]));
    for (const entry of this.entries.values()) {
      const scheduled = schedules.get(entry.project.id);
      if (!scheduled || scheduled.registrationId !== entry.project.registrationId) {
        entry.project.keptRunningSchedules = 0;
      }
    }
    await Promise.all(projects.map(async (project) => {
      if (this.closed || this.draining) {
        return;
      }
      const existing = this.entries.get(project.id);
      if (existing && existing.project.registrationId === project.registrationId) {
        await this.authorize(project, () => {
          if (this.entries.get(project.id) === existing) {
            existing.project.keptRunningSchedules = project.keptRunningSchedules ?? 0;
          }
        });
        return;
      }
      const lease = await this.acquire(project);
      lease.release();
    }));
  }

  async listActiveWork(signal?: AbortSignal): Promise<HostActiveWorkItem[]> {
    const entries = [...this.entries.values()];
    const grouped = await Promise.all(
      entries.map(async (entry): Promise<HostActiveWorkItem[]> => {
        if (entry.state === "starting" || entry.state === "restarting") {
          return [
            {
              kind: "project-runtime-startup",
              id: entry.project.id,
              owningService: "host",
            },
          ];
        }
        if (entry.state === "reloading") {
          return [
            {
              kind: "project-runtime-reload",
              id: entry.project.id,
              owningService: "host",
            },
          ];
        }
        if (entry.state === "stopping") {
          return [
            {
              kind: "project-runtime-draining",
              id: entry.project.id,
              owningService: "host",
            },
          ];
        }
        const runtime = entry.process;
        const preDrainInflight: HostActiveWorkItem[] =
          this.draining && entry.inflight > 0
            ? [
                {
                  kind: "project-runtime-draining",
                  id: `${entry.project.id}:inflight`,
                  owningService: "host",
                },
              ]
            : [];
        if (!runtime || !hasValidRuntimeAddress(runtime.address) || signal?.aborted) {
          return [
            ...preDrainInflight,
            {
              kind: "project-runtime-indeterminate",
              id: entry.project.id,
              owningService: "host",
            },
          ];
        }
        try {
          const fetchSignal = signal ?? AbortSignal.timeout(1500);
          const response = await fetch(
            `http://${runtime.address.host}:${runtime.address.port}${RUNTIME_ACTIVE_WORK_PATH}`,
            {
              headers: { [RUNTIME_TOKEN_HEADER]: runtime.token },
              signal: fetchSignal,
            },
          );
          if (!response.ok) {
            return [
              ...preDrainInflight,
              {
                kind: "project-runtime-indeterminate",
                id: entry.project.id,
                owningService: "host",
              },
            ];
          }
          const items: unknown = await response.json();
          if (!Array.isArray(items)) {
            return [
              ...preDrainInflight,
              {
                kind: "project-runtime-indeterminate",
                id: entry.project.id,
                owningService: "host",
              },
            ];
          }
          const normalized: HostActiveWorkItem[] = [...preDrainInflight];
          for (const value of items) {
            if (!isActiveWorkItem(value)) {
              return [
                ...preDrainInflight,
                {
                  kind: "project-runtime-indeterminate",
                  id: entry.project.id,
                  owningService: "host",
                },
              ];
            }
            normalized.push({
              ...value,
              owningService: `project:${entry.project.id}/${value.owningService}`,
            });
          }
          return normalized;
        } catch {
          return [
            ...preDrainInflight,
            {
              kind: "project-runtime-indeterminate",
              id: entry.project.id,
              owningService: "host",
            },
          ];
        }
      }),
    );
    const cleanupItems: HostActiveWorkItem[] = [];
    for (const [projectId, failure] of [...this.failures.entries()]) {
      if (this.entries.has(projectId)) {
        continue;
      }
      if (failure.process === null && failure.cleanupCompleted === true) {
        this.failures.delete(projectId);
        continue;
      }
      cleanupItems.push({
        kind: "project-runtime-cleanup",
        id: projectId,
        owningService: "host",
      });
    }
    return [...grouped.flat(), ...cleanupItems];
  }

  status(): ManagerSnapshot {
    const runtimes: RuntimeSnapshot[] = [];
    for (const entry of this.entries.values()) {
      runtimes.push({
        projectId: entry.project.id,
        state: entry.state,
        lastUsedAt: new Date(entry.lastUsed).toISOString(),
        inflight: entry.inflight,
        restarts: entry.restarts,
        keptRunningSchedules: entry.project.keptRunningSchedules ?? 0,
        ...(entry.process?.pid !== undefined ? { pid: entry.process.pid } : {}),
        ...(entry.process ? { address: entry.process.address } : {}),
        ...(entry.lastError ? { lastError: entry.lastError } : {}),
      });
    }
    for (const [projectId, failure] of this.failures) {
      if (!this.entries.has(projectId)) {
        runtimes.push({
          projectId,
          state: "failed",
          lastUsedAt: new Date(failure.at).toISOString(),
          inflight: 0,
          restarts: failure.restarts,
          keptRunningSchedules: 0,
          lastError: failure.error,
        });
      }
    }
    return {
      limit: this.options.maxActiveProjects,
      active: [...this.entries.values()].filter((e) => e.state !== "stopping")
        .length,
      observerStallDeferrals: this.observerStallDeferrals,
      runtimes,
    };
  }

  /**
   * Passively acquire a lease only if the project's runtime is already ready
   * for the active registration. Never spawns or restarts a runtime.
   */
  async acquireIfReady(
    project: RuntimeProject,
  ): Promise<
    | { status: "ready"; lease: RuntimeLease }
    | { status: "inactive"; runtimeState: RuntimeState | "stopped" | "failed" }
  > {
    if (this.closed || this.draining) {
      return { status: "inactive", runtimeState: "stopped" };
    }
    return this.authorize(project, () => {
      const entry = this.entries.get(project.id);
      if (!entry) {
        return {
          status: "inactive" as const,
          runtimeState: this.failures.has(project.id) ? "failed" as const : "stopped" as const,
        };
      }
      if (entry.project.registrationId !== project.registrationId) {
        return { status: "inactive" as const, runtimeState: "stopped" as const };
      }
      if (entry.state !== "ready" || !entry.process || this.closed || this.draining) {
        return { status: "inactive" as const, runtimeState: entry.state };
      }
      return { status: "ready" as const, lease: this.lease(entry) };
    });
  }

  /** Constant-time verification of a running project's per-runtime credential. */
  verifyRuntimeToken(projectId: string, candidateToken: string): boolean {
    const entry = this.entries.get(projectId);
    if (!entry || entry.state !== "ready" || !entry.process?.token || !candidateToken) {
      return false;
    }
    const expected = Buffer.from(entry.process.token, "utf8");
    const actual = Buffer.from(candidateToken, "utf8");
    if (expected.length !== actual.length) {
      return false;
    }
    return timingSafeEqual(expected, actual);
  }

  /** Stops the runtime of one project, if any. */
  async stopProject(projectId: string): Promise<void> {
    const entry = this.entries.get(projectId);
    if (entry) {
      await this.stopEntry(entry, "requested");
    }
  }

  /** Start a project and wait for its runtime to become ready. */
  startProject(project: RuntimeProject): Promise<void> {
    return this.controlProject(project, "start");
  }

  /** Restart a project and wait for its replacement runtime to become ready. */
  restartProject(project: RuntimeProject): Promise<void> {
    return this.controlProject(project, "restart");
  }

  private async controlProject(project: RuntimeProject, kind: "start" | "restart"): Promise<void> {
    const blocked = this.intakeClosedReason(project.id);
    if (blocked) { throw blocked; }
    const bound = await this.bindRegistration(project);
    const pending = this.controls.get(bound.id);
    if (pending) {
      if (pending.registrationId === bound.registrationId && (pending.kind === kind || kind === "start")) {
        return pending.task;
      }
      await pending.task.catch(() => undefined);
      return this.controlProject(bound, kind);
    }
    const task = Promise.resolve().then(async () => {
      const { scheduled, stopped } = await this.authorize(bound, () => {
        const current = this.entries.get(bound.id);
        const replacing = current && current.project.registrationId !== bound.registrationId;
        const scheduled = bound.keptRunningSchedules ?? (replacing ? undefined : current?.project.keptRunningSchedules);
        const stopped = kind === "restart" && current
          ? this.stopEntry(current, replacing ? "registration changed" : "requested", replacing)
          : undefined;
        return { scheduled, stopped };
      });
      await stopped;
      const lease = await this.acquireBound({ ...bound, keptRunningSchedules: scheduled });
      lease.release();
    }).finally(() => {
      if (this.controls.get(bound.id)?.task === task) {
        this.controls.delete(bound.id);
      }
    });
    this.controls.set(bound.id, { kind, registrationId: bound.registrationId, task });
    return task;
  }

  /** Stops every runtime and waits until all processes are gone. */
  async stopAll(): Promise<void> {
    this.closed = true;
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    await this.creation.catch(() => undefined);
    await Promise.all(
      [...this.entries.values()].map((entry) =>
        this.stopEntry(entry, "host shutdown"),
      ),
    );
    await Promise.all(
      [...this.failures.entries()].map(async ([projectId, failure]) => {
        if (failure.process === null && failure.cleanupCompleted) {
          this.failures.delete(projectId);
          return;
        }
        try {
          await failure.process?.stop();
          failure.process = null;
          failure.cleanupCompleted = true;
          this.failures.delete(projectId);
        } catch (error) {
          this.options.logger.warn("Cleanup of failed project runtime failed during shutdown", {
            projectId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }),
    );
  }

  /**
   * Reads the entry's state fresh. Other code changes it across awaits, which
   * the compiler's narrowing of a plain property read cannot see.
   */
  private isState(entry: Entry, state: RuntimeState): boolean {
    return entry.state === state;
  }

  // ── creation and limit ─────────────────────────────────────────────

  /** Returns the entry it created, or undefined when someone else already did. */
  private create(project: RuntimeProject): Promise<Entry | undefined> {
    const run = this.creation.then(() => this.createLocked(project));
    this.creation = run.catch(() => undefined);
    return run;
  }

  private async createLocked(
    project: RuntimeProject,
  ): Promise<Entry | undefined> {
    if (this.closed || this.draining || this.entries.has(project.id)) {
      return undefined;
    }
    const priorFailure = this.failures.get(project.id);
    if (priorFailure && (priorFailure.process !== null || !priorFailure.cleanupCompleted)) {
      throw runtimeStartFailed(
        project.id,
        "previous runtime process cleanup has not completed",
      );
    }
    while (
      this.entries.size >= this.options.maxActiveProjects &&
      (project.keptRunningSchedules ?? 0) === 0
    ) {
      const { stopped } = await this.authorize(project, () => {
        if (this.closed || this.draining || this.entries.size < this.options.maxActiveProjects) { return { stopped: undefined }; }
        const victim = this.leastRecentlyUsedIdle();
        if (!victim) {
          throw runtimeLimitReached(this.options.maxActiveProjects);
        }
        this.options.logger.info("Evicting idle project runtime to make room", {
          evictedProjectId: victim.project.id,
          forProjectId: project.id,
          limit: this.options.maxActiveProjects,
        });
        return { stopped: this.stopEntry(victim, "evicted") };
      });
      if (this.closed || this.draining) { return undefined; }
      await stopped;
    }
    this.failures.delete(project.id);
    let pluginSetDigest: string | undefined;
    try {
      pluginSetDigest = await this.options.getPluginSetDigest?.(project);
    } catch (error) {
      throw runtimeStartFailed(
        project.id,
        `could not read the plugin-set digest: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const entry: Entry = {
      project,
      state: "starting",
      lastUsed: this.now(),
      inflight: 0,
      restarts: 0,
      ready: deferred(),
      task: Promise.resolve(),
      healthFailures: 0,
      stalledProbes: 0,
      pluginSetDigest,
      revokeController: new AbortController(),
    };
    this.entries.set(project.id, entry);
    entry.task = this.bringUp(entry);
    return entry;
  }

  private leastRecentlyUsedIdle(): Entry | undefined {
    let victim: Entry | undefined;
    for (const entry of this.entries.values()) {
      if (
        !this.isState(entry, "ready") ||
        entry.inflight > 0 ||
        (entry.project.keptRunningSchedules ?? 0) > 0
      ) {
        continue;
      }
      if (!victim || entry.lastUsed < victim.lastUsed) {
        victim = entry;
      }
    }
    return victim;
  }

  // ── leases ─────────────────────────────────────────────────────────

  private lease(entry: Entry): RuntimeLease {
    const runtime = entry.process;
    if (!runtime) {
      throw runtimeStartFailed(entry.project.id, "the runtime has no process");
    }
    const revokeController = (entry.revokeController ??= new AbortController());
    entry.inflight += 1;
    entry.lastUsed = this.now();
    let released = false;
    return {
      projectId: entry.project.id,
      address: runtime.address,
      token: runtime.token,
      signal: revokeController.signal,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        // Ignore late releases from leases orphaned after a timed-out reload drain.
        if (entry.process !== runtime) {
          return;
        }
        entry.inflight = Math.max(0, entry.inflight - 1);
        entry.lastUsed = this.now();
        if (entry.inflight === 0) {
          entry.drained?.resolve();
        }
      },
    };
  }

  private resetGeneration(entry: Entry): void {
    entry.process = undefined;
    entry.inflight = 0;
    if (entry.drained) {
      entry.drained.resolve();
      entry.drained = undefined;
    }
    entry.drainPromise = undefined;
    entry.revokeController = new AbortController();
  }

  private ensureDrain(entry: Entry): Promise<void> {
    if (!entry.drained) {
      const drained = deferred();
      entry.drained = drained;
      entry.drainPromise = this.awaitDrain(entry, drained);
    }
    return entry.drainPromise!;
  }

  private async awaitDrain(entry: Entry, drained: Deferred): Promise<void> {
    const drainTimeoutMs =
      this.options.reloadDrainTimeoutMs ?? DEFAULT_RELOAD_DRAIN_TIMEOUT_MS;
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        resolve();
      }, drainTimeoutMs);
    });
    try {
      await Promise.race([drained.promise, timeout]);
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
    if (timedOut && entry.drained === drained && entry.inflight > 0) {
      this.options.logger.warn(
        "Project runtime drain timed out; forcing transition",
        {
          projectId: entry.project.id,
          state: entry.state,
          inflight: entry.inflight,
          timeoutMs: drainTimeoutMs,
        },
      );
      entry.inflight = 0;
      entry.drained = undefined;
      entry.drainPromise = undefined;
      drained.resolve();
    } else if (entry.drained === drained) {
      entry.drained = undefined;
      entry.drainPromise = undefined;
    }
  }

  /** One reload promise gates acquisitions while leases on the old runtime drain. */
  private reload(entry: Entry, digest: string): Promise<void> {
    if (entry.state === "reloading") {
      return entry.reloadTask ?? Promise.resolve();
    }
    entry.state = "reloading";
    if (entry.inflight > 0) {
      this.ensureDrain(entry);
    }
    // Signal lingering project leases (e.g. persistent WebSockets) to close cleanly.
    entry.revokeController?.abort(new Error("Service Restart"));
    entry.reloadTask = this.reloadProcess(entry, digest);
    return entry.reloadTask;
  }

  private async reloadProcess(entry: Entry, digest: string): Promise<void> {
    const previous = entry.process;
    try {
      if (entry.drainPromise) {
        await entry.drainPromise;
      }
      if (entry.state !== "reloading") {
        return;
      }
      this.clearHealthMonitor(entry);
      await previous?.stop();
      if (entry.state !== "reloading") {
        return;
      }
      this.resetGeneration(entry);
      await this.startOnce(entry);
      if (entry.state === "reloading") {
        entry.pluginSetDigest = digest;
        entry.restarts += 1;
        this.markReady(entry);
      }
    } catch (error) {
      if (entry.state !== "reloading") {
        return;
      }
      const cause = error instanceof Error ? error.message : String(error);
      this.clearHealthMonitor(entry);
      const runtime = entry.process ?? null;
      let cleanupCompleted = true;
      try {
        await runtime?.stop();
      } catch {
        cleanupCompleted = false;
      }
      if (cleanupCompleted) {
        entry.process = undefined;
      }
      entry.state = "stopping";
      this.failures.set(entry.project.id, {
        at: this.now(),
        error: cause,
        restarts: entry.restarts,
        process: entry.process ?? null,
        cleanupCompleted,
      });
      if (this.entries.get(entry.project.id) === entry) {
        this.entries.delete(entry.project.id);
      }
      throw runtimeReloadFailed(entry.project.id, cause);
    }
  }

  /**
   * Waits for a starting or restarting runtime. Its own start is bounded by
   * `startTimeoutMs` and reports the real cause; this timer is only a safety
   * net for a wait that would otherwise never end, so it is longer.
   */
  private async awaitReady(entry: Entry): Promise<void> {
    const limitMs = this.options.startTimeoutMs + READY_WAIT_SLACK_MS;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () =>
          reject(
            runtimeStartFailed(
              entry.project.id,
              `the runtime was not ready within ${limitMs} ms`,
            ),
          ),
        limitMs,
      );
    });
    try {
      await Promise.race([entry.ready.promise, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  // ── start / restart ────────────────────────────────────────────────

  /** Initial start: a failure is reported to the callers and is not retried. */
  private async bringUp(entry: Entry): Promise<void> {
    try {
      await this.startOnce(entry);
    } catch (error) {
      const cause = error instanceof Error ? error.message : String(error);
      await this.giveUp(entry, cause);
      return;
    }
    if (this.isState(entry, "starting")) {
      this.markReady(entry);
    }
  }

  /** Restart after a crash: retried with backoff until the policy is exhausted. */
  private async recover(entry: Entry, reason: string): Promise<void> {
    const policy = this.restartPolicy;
    entry.lastError = reason;
    if (
      entry.readySince !== undefined &&
      this.now() - entry.readySince >= policy.resetAfterMs
    ) {
      entry.restarts = 0;
    }
    entry.readySince = undefined;
    entry.ready = deferred();
    entry.state = "restarting";
    entry.revokeController?.abort(new Error("Service Restart"));
    this.resetGeneration(entry);

    for (;;) {
      entry.restarts += 1;
      if (entry.restarts > policy.maxAttempts) {
        await this.giveUp(
          entry,
          `gave up after ${policy.maxAttempts} restarts: ${entry.lastError}`,
        );
        return;
      }
      const delay = Math.min(
        policy.baseDelayMs * 2 ** (entry.restarts - 1),
        policy.maxDelayMs,
      );
      this.options.logger.warn(
        "Project runtime stopped unexpectedly; restarting",
        {
          projectId: entry.project.id,
          attempt: entry.restarts,
          delayMs: delay,
          reason: entry.lastError,
        },
      );
      await sleep(delay, entry);
      if (!this.isState(entry, "restarting")) {
        return;
      }
      try {
        this.resetGeneration(entry);
        await this.startOnce(entry, entry.lastError);
      } catch (error) {
        entry.lastError =
          error instanceof Error ? error.message : String(error);
        if (!this.isState(entry, "restarting")) {
          return;
        }
        continue;
      }
      if (this.isState(entry, "restarting")) {
        this.markReady(entry);
      }
      return;
    }
  }

  /**
   * Launches the process and waits for it to become healthy. Throws with the
   * cause when it exits first or times out; the process is stopped then.
   * Returns early (without throwing) when the entry is being stopped.
   */
  private async startOnce(
    entry: Entry,
    previousExitCause?: string,
  ): Promise<void> {
    const project = entry.project;
    const starting: { launch?: Promise<RuntimeProcess> } = {};
    let launchBlockedError: Error | undefined;
    await this.authorize(project, () => {
      if (this.isState(entry, "stopping")) { return; }
      const blocked = this.intakeClosedReason(project.id);
      if (blocked) {
        launchBlockedError = blocked;
        return;
      }
      starting.launch = this.options.launcher.launch(project, previousExitCause);
      // Startup can fail before the registry lock finishes releasing.
      void starting.launch.catch(() => undefined);
    }).catch(async (error: unknown) => {
      if (starting.launch) {
        const launched = await starting.launch.catch(() => undefined);
        if (launched) {
          try {
            await launched.stop();
          } catch (stopError) {
            this.failures.set(entry.project.id, {
              at: this.now(),
              error: stopError instanceof Error ? stopError.message : String(stopError),
              restarts: entry.restarts,
              process: launched,
              cleanupCompleted: false,
            });
          }
        }
      }
      throw error;
    });
    if (launchBlockedError) {
      throw launchBlockedError;
    }
    if (!starting.launch) { return; }
    const runtime = await starting.launch;
    entry.process = runtime;
    if (this.isState(entry, "stopping")) {
      return;
    }
    void runtime.exited.then((exit) => this.onExit(entry, runtime, exit));

    const deadline = this.now() + this.options.startTimeoutMs;
    const pollMs = this.options.startPollMs ?? 50;
    let exit: RuntimeExit | undefined;
    void runtime.exited.then((value) => {
      exit = value;
    });
    for (;;) {
      if (this.isState(entry, "stopping")) {
        return;
      }
      if (exit) {
        throw new Error(
          `the runtime exited (code ${exit.code ?? "none"}, signal ${exit.signal ?? "none"}) before it was ready${this.tail(runtime)}`,
        );
      }
      if (
        hasValidRuntimeAddress(runtime.address) &&
        (await this.options.launcher.probe(runtime).catch(() => false))
      ) {
        return;
      }
      if (this.now() >= deadline) {
        let stopError: unknown;
        try {
          await runtime.stop();
          entry.process = undefined;
        } catch (err) {
          stopError = err;
          // Retain entry.process and record unresolved cleanup so stopAll() and
          // listActiveWork() continue tracking it until cleanup actually completes.
          this.failures.set(entry.project.id, {
            at: this.now(),
            error: err instanceof Error ? err.message : String(err),
            restarts: entry.restarts,
            process: runtime,
            cleanupCompleted: false,
          });
        }
        const healthStatus = runtime.lastHealthStatus?.();
        const healthDetail = healthStatus ? `; health: ${healthStatus}` : "";
        const cleanupDetail = stopError
          ? `; cleanup failed: ${stopError instanceof Error ? stopError.message : String(stopError)}`
          : "";
        throw new Error(
          `the runtime was not healthy within ${this.options.startTimeoutMs} ms${healthDetail}${cleanupDetail}${this.tail(runtime)}`,
        );
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, pollMs);
      });
    }
  }

  private tail(runtime: RuntimeProcess): string {
    const output = oneLine(runtime.outputTail());
    return output ? `; output: ${output}` : "";
  }

  private markReady(entry: Entry): void {
    if (!entry.process) {
      throw runtimeStartFailed(entry.project.id, "cannot mark runtime ready without a live process");
    }
    entry.state = "ready";
    entry.readySince = this.now();
    entry.healthFailures = 0;
    entry.stalledProbes = 0;
    entry.lastError = undefined;
    this.startHealthMonitor(entry);
    entry.ready.resolve();
    this.options.logger.info("Project runtime ready", {
      projectId: entry.project.id,
      pid: entry.process?.pid,
    });
    this.options.onStarted?.(entry.project);
  }

  /** The runtime could not be started or kept running: forget it and fail its waiters. */
  private async giveUp(entry: Entry, cause: string): Promise<void> {
    this.options.logger.error(
      "Project runtime could not be started",
      undefined,
      {
        projectId: entry.project.id,
        cause,
        startupOutput: entry.process?.outputTail(),
        healthStatus: entry.process?.lastHealthStatus?.(),
      },
    );
    const runtime = entry.process ?? null;
    this.failures.set(entry.project.id, {
      at: this.now(),
      error: cause,
      restarts: entry.restarts,
      process: runtime,
      cleanupCompleted: false,
    });
    this.clearHealthMonitor(entry);
    entry.state = "stopping";
    // A concurrent stopAll() waits on this: no process may outlive it.
    entry.stopped = (async () => {
      let cleanupCompleted = true;
      try {
        await runtime?.stop();
      } catch {
        cleanupCompleted = false;
      }
      if (cleanupCompleted) {
        entry.process = undefined;
      }
      const record = this.failures.get(entry.project.id);
      if (record) {
        record.process = entry.process ?? null;
        record.cleanupCompleted = cleanupCompleted;
      }
      if (this.entries.get(entry.project.id) === entry) {
        this.entries.delete(entry.project.id);
      }
    })();
    await entry.stopped;
    entry.ready.reject(runtimeStartFailed(entry.project.id, cause));
  }

  private onExit(
    entry: Entry,
    runtime: RuntimeProcess,
    exit: RuntimeExit,
  ): void {
    if (entry.process !== runtime) {
      return;
    }
    this.clearHealthMonitor(entry);
    if (!this.isState(entry, "ready")) {
      // starting/restarting: the start procedure observes the exit itself;
      // stopping: the stop procedure is waiting for it.
      return;
    }
    if (this.closed) {
      return;
    }
    const reason = `exited (code ${exit.code ?? "none"}, signal ${exit.signal ?? "none"})${this.tail(runtime)}`;
    entry.task = this.recover(entry, reason);
  }

  // ── health and idle ────────────────────────────────────────────────

  private startHealthMonitor(entry: Entry): void {
    const interval = this.options.healthIntervalMs ?? 5000;
    const threshold = this.options.healthFailureThreshold ?? 3;
    const maxStalled = this.options.maxConsecutiveStalledProbes ?? 6;
    const runtime = entry.process;
    if (!runtime) {
      return;
    }
    let probeInFlight = false;
    entry.healthTimer = setInterval(() => {
      if (probeInFlight) {
        return;
      }
      probeInFlight = true;
      void (async () => {
        try {
          if (!this.isState(entry, "ready") || entry.process !== runtime) {
            return;
          }
          const outcome: RuntimeProbeOutcome = this.options.launcher.probeDetailed
            ? await this.options.launcher.probeDetailed(runtime).catch(
                (error: unknown): RuntimeProbeOutcome => ({
                  status: "runtime_unresponsive",
                  detail: error instanceof Error ? error.message : String(error),
                }),
              )
            : (await this.options.launcher.probe(runtime).catch(() => false))
              ? { status: "healthy" }
              : { status: "runtime_unresponsive" };
          if (!this.isState(entry, "ready") || entry.process !== runtime) {
            return;
          }
          if (outcome.status === "healthy") {
            entry.healthFailures = 0;
            entry.stalledProbes = 0;
            return;
          }
          if (outcome.status === "observer_stalled") {
            entry.stalledProbes += 1;
            if (entry.stalledProbes <= maxStalled) {
              this.observerStallDeferrals += 1;
              if (entry.stalledProbes === 1) {
                this.options.logger.warn(
                  "Project runtime health check deferred due to host event-loop stall",
                  {
                    projectId: entry.project.id,
                    stalledProbes: entry.stalledProbes,
                    maxConsecutiveStalledProbes: maxStalled,
                    observerLagMs: outcome.observerLagMs,
                    durationMs: outcome.durationMs,
                    inflight: entry.inflight,
                  },
                );
              }
              return;
            }
          } else {
            entry.stalledProbes = 0;
          }
          entry.healthFailures += 1;
          const diagnostics = {
            projectId: entry.project.id,
            failures: entry.healthFailures,
            threshold,
            probeStatus: outcome.status,
            observerLagMs: outcome.observerLagMs,
            inflight: entry.inflight,
            lastHealthStatus: runtime.lastHealthStatus?.(),
          };
          if (entry.healthFailures === 1) {
            this.options.logger.warn(
              "Project runtime health check failed",
              diagnostics,
            );
          }
          if (entry.healthFailures >= threshold) {
            this.clearHealthMonitor(entry);
            this.options.logger.warn(
              "Project runtime failed its health checks; killing it",
              diagnostics,
            );
            // The exit handler takes it from here and restarts it.
            await runtime.stop().catch(() => undefined);
          }
        } finally {
          probeInFlight = false;
        }
      })();
    }, interval);
    entry.healthTimer.unref();
  }

  private clearHealthMonitor(entry: Entry): void {
    if (entry.healthTimer) {
      clearInterval(entry.healthTimer);
      entry.healthTimer = undefined;
    }
  }

  private sweepIdle(): void {
    const cutoff = this.now() - this.options.idleTimeoutMs;
    for (const entry of [...this.entries.values()]) {
      if (
        this.isState(entry, "ready") &&
        entry.inflight === 0 &&
        (entry.project.keptRunningSchedules ?? 0) === 0 &&
        entry.lastUsed <= cutoff
      ) {
        void this.stopEntry(entry, "idle");
      }
    }
  }

  // ── stop ───────────────────────────────────────────────────────────

  private stopEntry(entry: Entry, reason: string, drain = false): Promise<void> {
    if (entry.stopped) {
      if (!drain) { entry.drained?.resolve(); }
      return entry.stopped;
    }
    this.options.logger.info("Stopping project runtime", {
      projectId: entry.project.id,
      reason,
      inflight: entry.inflight,
    });
    const reloading = entry.state === "reloading";
    entry.state = "stopping";
    entry.revokeController?.abort(new Error("Service Restart"));
    this.clearHealthMonitor(entry);
    entry.wake?.();
    if (drain && entry.inflight > 0) {
      if (!reloading || !entry.drainPromise) {
        this.ensureDrain(entry);
      }
    } else {
      entry.drained?.resolve();
      entry.drained = undefined;
      entry.drainPromise = undefined;
    }
    entry.stopped = (async () => {
      try {
        await entry.drainPromise;
        // Let a start/restart in progress notice the state change first.
        await entry.task;
        await entry.reloadTask?.catch(() => undefined);
        await entry.process?.stop();
        entry.process = undefined;
      } catch (error) {
        this.failures.set(entry.project.id, {
          at: this.now(),
          error: error instanceof Error ? error.message : String(error),
          restarts: entry.restarts,
          process: entry.process ?? null,
          cleanupCompleted: false,
        });
        this.options.logger.warn("Stopping a project runtime failed", {
          projectId: entry.project.id,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (this.entries.get(entry.project.id) === entry) {
          this.entries.delete(entry.project.id);
        }
        entry.ready.reject(
          runtimeStartFailed(entry.project.id, `stopped (${reason})`),
        );
      }
    })();
    return entry.stopped;
  }
}
