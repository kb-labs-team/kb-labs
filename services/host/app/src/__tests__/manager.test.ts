import { join } from "node:path";
import { createProjectRegistry } from "@kb-labs/core-project-registry";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PlatformComponent } from "@kb-labs/core-contracts";
import { createChildProcessLauncher } from "../project-runtime/launcher.js";
import { ProjectRuntimeError, runtimeStartFailed } from "../project-runtime/errors.js";
import {
  ProjectRuntimeManager,
  type ProjectRuntimeManagerOptions,
  type RuntimeLauncher,
  type RuntimeProject,
} from "../project-runtime/manager.js";
import {
  callRuntime,
  FAKE_RUNTIME_ENTRY,
  isAlive,
  makeProject,
  silentLogger,
  waitFor,
  type FakeRuntimeReply,
  type TestProject,
} from "./testkit.js";

/** The real child-process launcher, counting how often it is asked to launch. */
function countingLauncher(components?: readonly PlatformComponent[]): RuntimeLauncher & { launches: number; previousExitCauses: Array<string | undefined> } {
  const inner = createChildProcessLauncher({
    entry: FAKE_RUNTIME_ENTRY,
    stopTimeoutMs: 1500,
    ...(components !== undefined ? { components } : {}),
  });
  const counted = {
    launches: 0,
    previousExitCauses: [] as Array<string | undefined>,
    launch(project: RuntimeProject, previousExitCause?: string) {
      counted.launches += 1;
      counted.previousExitCauses.push(previousExitCause);
      return inner.launch(project);
    },
    probe: inner.probe,
  };
  return counted;
}

async function expectRuntimeError(
  promise: Promise<unknown>,
  code: string,
): Promise<ProjectRuntimeError> {
  const error = await promise.then(
    () => undefined,
    (thrown: unknown) => thrown,
  );
  expect(error).toBeInstanceOf(ProjectRuntimeError);
  const runtimeError = error as ProjectRuntimeError;
  expect(runtimeError.envelope.code).toBe(code);
  return runtimeError;
}

describe("ProjectRuntimeManager (real child processes, fake runtime script)", () => {
  // case: S-226.2
  it("preserves a typed project identity mismatch for the host response", () => {
    const failure = runtimeStartFailed(
      "prj_1234567890123456",
      "KB_PROJECT_RUNTIME_IDENTITY_MISMATCH: registry path mismatch",
    );

    expect(failure.envelope.code).toBe("KB_PROJECT_RUNTIME_IDENTITY_MISMATCH");
    expect(failure.envelope.hint).toContain("kb project list");
  });

  const projects: TestProject[] = [];
  const managers: ProjectRuntimeManager[] = [];

  async function project(
    behavior: Parameters<typeof makeProject>[0] = {},
  ): Promise<TestProject> {
    const created = await makeProject(behavior);
    projects.push(created);
    return created;
  }

  function manager(
    overrides: Partial<ProjectRuntimeManagerOptions> = {},
    launcher: RuntimeLauncher = countingLauncher(),
  ): ProjectRuntimeManager {
    const created = new ProjectRuntimeManager({
      launcher,
      logger: silentLogger(),
      maxActiveProjects: 4,
      idleTimeoutMs: 0,
      startTimeoutMs: 10_000,
      startPollMs: 20,
      ...overrides,
    });
    managers.push(created);
    return created;
  }

  function pidOf(subject: ProjectRuntimeManager, projectId: string): number {
    const pid = subject
      .status()
      .runtimes.find((runtime) => runtime.projectId === projectId)?.pid;
    if (pid === undefined) {
      throw new Error(`no runtime pid for ${projectId}`);
    }
    return pid;
  }

  afterEach(async () => {
    await Promise.all(managers.splice(0).map((m) => m.stopAll()));
    await Promise.all(projects.splice(0).map((p) => p.cleanup()));
  });

  // case: S-124.17
  it("coalesces concurrent restarts and retains scheduled holds", async () => {
    const a = { ...(await project()), keptRunningSchedules: 2 };
    const launcher = countingLauncher();
    const subject = manager({}, launcher);
    await subject.startProject(a);
    const originalPid = pidOf(subject, a.id);
    await Promise.all([subject.restartProject(a), subject.restartProject(a)]);
    expect(launcher.launches).toBe(2);
    expect(pidOf(subject, a.id)).not.toBe(originalPid);
    expect(subject.status().runtimes).toContainEqual(expect.objectContaining({
      projectId: a.id, state: "ready", keptRunningSchedules: 2,
    }));
  });

  it("starts a runtime lazily on the first request and answers as that project", async () => {
    const a = await project();
    const subject = manager();

    expect(subject.status().runtimes).toEqual([]);

    const lease = await subject.acquire(a);
    const reply = (await (
      await callRuntime(lease, "/rest/hello?x=1")
    ).json()) as FakeRuntimeReply;

    expect(reply.projectRoot).toBe(a.root);
    expect(reply.projectId).toBe(a.id);
    expect(reply.path).toBe("/rest/hello");
    expect(lease.address.host).toBe("127.0.0.1");
    expect(lease.address.port).toBeGreaterThan(1023);
    const [entry] = subject.status().runtimes;
    expect(entry).toMatchObject({ projectId: a.id, state: "ready", inflight: 1 });
    lease.release();
  });

  // case: S-348.4
  it("passes the host component snapshot to the child runtime over argv", async () => {
    const a = await project();
    const subject = manager({}, countingLauncher(["mcp"]));
    const lease = await subject.acquire(a);
    const reply = (await (await callRuntime(lease, "/rest/hello")).json()) as FakeRuntimeReply & {
      components: string[] | null;
    };
    expect(reply.components).toEqual(["mcp"]);
    lease.release();
  });

  it("does not health-probe or report ready until the runtime publishes its ephemeral address", async () => {
    const a = await project({ startDelayMs: 500 });
    const launcher = countingLauncher();
    const probe = vi.spyOn(launcher, "probe");
    const subject = manager({ startPollMs: 10 }, launcher);

    const acquiring = subject.acquire(a);
    await waitFor(() => launcher.launches === 1, "runtime process to launch");
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });

    expect(launcher.probe).not.toHaveBeenCalled();
    expect(subject.status().runtimes[0]?.state).toBe("starting");

    const lease = await acquiring;
    expect(probe).toHaveBeenCalled();
    expect(lease.address.port).toBeGreaterThan(0);
    expect(subject.status().runtimes[0]?.state).toBe("ready");
    lease.release();
  });

  it("reuses a running runtime and starts it once for concurrent first requests", async () => {
    const a = await project();
    const launcher = countingLauncher();
    const subject = manager({}, launcher);

    const leases = await Promise.all([
      subject.acquire(a),
      subject.acquire(a),
      subject.acquire(a),
    ]);
    const later = await subject.acquire(a);

    expect(launcher.launches).toBe(1);
    expect(new Set([...leases, later].map((l) => l.address.port)).size).toBe(1);
    expect(subject.status().runtimes[0]?.inflight).toBe(4);
    for (const lease of [...leases, later]) {
      lease.release();
      lease.release(); // idempotent
    }
    expect(subject.status().runtimes[0]?.inflight).toBe(0);
  });

  // case: S-192.2
  it("keeps the runtime when the discovered plugin-set digest is unchanged", async () => {
    const a = await project();
    const launcher = countingLauncher();
    const subject = manager({ getPluginSetDigest: async () => "lock-a" }, launcher);

    (await subject.acquire(a)).release();
    (await subject.acquire(a)).release();

    expect(launcher.launches).toBe(1);
  });

  // case: S-192.2
  it("reloads once for concurrent requests after the plugin-set digest changes and drains old leases", async () => {
    const a = await project();
    const launcher = countingLauncher();
    let digest = "lock-a";
    const subject = manager({ getPluginSetDigest: async () => digest }, launcher);
    const oldLease = await subject.acquire(a);
    const oldPid = pidOf(subject, a.id);
    const oldRequest = callRuntime(oldLease, "/rest/slow?delay=100");

    digest = "lock-b";
    const next = Promise.all([subject.acquire(a), subject.acquire(a)]);
    await waitFor(() => subject.status().runtimes[0]?.state === "reloading", "runtime reload to begin");
    expect(launcher.launches).toBe(1);
    expect(isAlive(oldPid)).toBe(true);

    expect((await oldRequest).status).toBe(200);
    oldLease.release();
    const leases = await next;
    expect(launcher.launches).toBe(2);
    expect(new Set(leases.map((lease) => lease.address.port)).size).toBe(1);
    expect(isAlive(oldPid)).toBe(false);
    for (const lease of leases) {lease.release();}
  });

  // case: S-426.6
  it("signals lingering leases to close on plugin-set reload and unblocks concurrent acquire calls", async () => {
    const a = await project();
    const launcher = countingLauncher();
    let digest = "lock-a";
    const subject = manager({
      getPluginSetDigest: async () => digest,
      reloadDrainTimeoutMs: 2_000,
    }, launcher);
    const oldLease = await subject.acquire(a);
    const oldPid = pidOf(subject, a.id);
    const revoked = new Promise<void>((resolve) => {
      oldLease.signal?.addEventListener("abort", () => {
        oldLease.release();
        resolve();
      }, { once: true });
    });

    digest = "lock-b";
    const nextAcquire = subject.acquire(a);
    const timeout = new Promise<never>((_resolve, reject) => {
      setTimeout(() => reject(new Error("reload deadlocked waiting for revoked lease")), 1_500);
    });
    await Promise.race([revoked, timeout]);
    const nextLease = await Promise.race([nextAcquire, timeout]);

    expect(oldLease.signal?.aborted).toBe(true);
    expect(nextLease.signal?.aborted).toBe(false);
    expect(launcher.launches).toBe(2);
    expect(isAlive(oldPid)).toBe(false);
    nextLease.release();
  });

  // case: S-426.6
  it("forces reload past reloadDrainTimeoutMs when a lease never releases and ignores late stale release", async () => {
    const a = await project();
    const launcher = countingLauncher();
    let digest = "lock-a";
    const subject = manager({
      getPluginSetDigest: async () => digest,
      reloadDrainTimeoutMs: 120,
    }, launcher);
    const stuckLease = await subject.acquire(a);
    const oldPid = pidOf(subject, a.id);

    digest = "lock-b";
    const startedAt = Date.now();
    const nextLease = await subject.acquire(a);
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(2_000);
    expect(launcher.launches).toBe(2);
    expect(isAlive(oldPid)).toBe(false);
    expect(subject.status().runtimes[0]?.inflight).toBe(1);

    stuckLease.release();
    expect(subject.status().runtimes[0]?.inflight).toBe(1);
    nextLease.release();
    expect(subject.status().runtimes[0]?.inflight).toBe(0);
  });

  // case: S-426.6
  it("resets lease accounting and rotates revokeController across crash recovery so idle eviction works", async () => {
    const a = await project();
    const subject = manager({
      idleTimeoutMs: 250,
      sweepIntervalMs: 50,
      restart: { baseDelayMs: 20, maxDelayMs: 40 },
    });
    const crashedLease = await subject.acquire(a);
    const firstPid = pidOf(subject, a.id);

    await callRuntime(crashedLease, "/rest/api/v1/__crash").catch(() => undefined);
    await waitFor(
      () =>
        subject.status().runtimes[0]?.state === "ready" &&
        subject.status().runtimes[0]?.pid !== firstPid,
      "replacement runtime after crash",
    );

    expect(crashedLease.signal?.aborted).toBe(true);
    expect(subject.status().runtimes[0]?.inflight).toBe(0);

    const replacementLease = await subject.acquire(a);
    expect(replacementLease.signal?.aborted).toBe(false);
    expect(subject.status().runtimes[0]?.inflight).toBe(1);

    // Late release from the dead generation must not decrement replacement inflight.
    crashedLease.release();
    expect(subject.status().runtimes[0]?.inflight).toBe(1);

    const replacementPid = pidOf(subject, a.id);
    replacementLease.release();
    await waitFor(
      () => !isAlive(replacementPid) && subject.status().runtimes.length === 0,
      "replacement runtime to be evicted when idle",
    );
  });

  // case: S-426.6
  it("bounds registration replacement drain when stopEntry takes over an active reload with a stuck lease", async () => {
    const a = await project();
    const registry = createProjectRegistry({ root: join(a.root, ".registry-reload-stop") });
    const { project: first } = await registry.add(a.root);
    const oldProject = { ...a, registrationId: first.registrationId };
    let digest = "lock-a";
    const subject = manager({
      bindRegistration: registry.openRegistration,
      withActiveRegistration: registry.withActiveRegistration,
      getPluginSetDigest: async () => digest,
      reloadDrainTimeoutMs: 120,
    });

    const stuckLease = await subject.acquire(oldProject);
    const oldPid = pidOf(subject, a.id);

    digest = "lock-b";
    const reloadingAcquire = subject.acquire(oldProject).catch(() => undefined);
    await waitFor(() => subject.status().runtimes[0]?.state === "reloading", "reload to begin");

    await registry.remove(a.id);
    const { project: replacement } = await registry.add(a.root);
    const startedAt = Date.now();
    const nextLease = await subject.acquire({ ...a, registrationId: replacement.registrationId });
    const elapsedMs = Date.now() - startedAt;

    await reloadingAcquire;
    expect(elapsedMs).toBeLessThan(2_000);
    expect(isAlive(oldPid)).toBe(false);
    expect(subject.status().runtimes[0]?.inflight).toBe(1);

    stuckLease.release();
    expect(subject.status().runtimes[0]?.inflight).toBe(1);
    nextLease.release();
    expect(subject.status().runtimes[0]?.inflight).toBe(0);
  });

  // case: S-198.11
  it("drains a removed registration and rejects delayed requests before leasing its replacement", async () => {
    const a = await project();
    const registry = createProjectRegistry({ root: join(a.root, ".registry-fixture") });
    const { project: first } = await registry.add(a.root);
    const old = { ...a, registrationId: first.registrationId };
    const launcher = countingLauncher();
    let delayDigest = false;
    let enteredDigest!: () => void;
    let releaseDigest!: () => void;
    const digestEntered = new Promise<void>((resolve) => { enteredDigest = resolve; });
    const digestReleased = new Promise<void>((resolve) => { releaseDigest = resolve; });
    const subject = manager({
      bindRegistration: registry.openRegistration,
      withActiveRegistration: registry.withActiveRegistration,
      async getPluginSetDigest() {
        if (delayDigest) {
          delayDigest = false;
          enteredDigest();
          await digestReleased;
        }
        return "unchanged";
      },
    }, launcher);
    const lease = await subject.acquire(old);
    const oldPid = pidOf(subject, a.id);
    try {
      delayDigest = true;
      const stale = expect(subject.acquire(old)).rejects.toMatchObject({ code: "KB_PROJECT_UNKNOWN" });
      await digestEntered;
      await registry.remove(a.id);
      const { project: replacement } = await registry.add(a.root);
      releaseDigest();
      await stale;
      const next = subject.acquire({ ...a, registrationId: replacement.registrationId });
      await waitFor(() => subject.status().runtimes[0]?.state === "stopping", "old registration to begin draining");
      expect(launcher.launches).toBe(1);
      expect(isAlive(oldPid)).toBe(true);
      expect((await callRuntime(lease, "/rest/whoami")).status).toBe(200);
      lease.release();
      const current = await next;
      current.release();
      await expect(subject.acquire(a)).rejects.toMatchObject({ code: "KB_PROJECT_UNKNOWN" });
      expect(launcher.launches).toBe(2);
      expect(isAlive(oldPid)).toBe(false);
    } finally {
      releaseDigest();
      lease.release();
    }
  });

  // case: S-192.2
  it("reports a typed reload failure and retries the changed digest on the next request", async () => {
    const a = await project();
    const launcher = countingLauncher();
    let digest = "lock-a";
    const subject = manager({ getPluginSetDigest: async () => digest }, launcher);
    (await subject.acquire(a)).release();

    digest = "lock-b";
    await a.behave({ exitBeforeReady: 1 });
    const failed = await expectRuntimeError(subject.acquire(a), "KB_PROJECT_RUNTIME_RELOAD_FAILED");
    expect(failed.envelope.hint).toContain("kb marketplace doctor");

    await a.behave({});
    const retried = await subject.acquire(a);
    expect(launcher.launches).toBe(3);
    retried.release();
  });

  it("rejects a runtime that never speaks the secret protocol", async () => {
    const a = await project();
    const subject = manager();
    const lease = await subject.acquire(a);

    const anonymous = await fetch(
      `http://${lease.address.host}:${lease.address.port}/rest/hello`,
    );
    expect(anonymous.status).toBe(403);
    const wrong = await fetch(
      `http://${lease.address.host}:${lease.address.port}/rest/hello`,
      { headers: { "x-kb-runtime-token": "not-the-secret" } },
    );
    expect(wrong.status).toBe(403);
    lease.release();
  });

  it("stops an idle runtime after the idle timeout but never one with a request in flight", async () => {
    const a = await project();
    const b = await project();
    const subject = manager({ idleTimeoutMs: 400, sweepIntervalMs: 50 });

    const busy = await subject.acquire(a);
    const idle = await subject.acquire(b);
    const idlePid = pidOf(subject, b.id);
    const busyPid = pidOf(subject, a.id);
    idle.release();

    await waitFor(() => {
      const runtimeIds = subject.status().runtimes.map((runtime) => runtime.projectId);
      return !isAlive(idlePid) && runtimeIds.length === 1 && runtimeIds[0] === a.id;
    }, "the idle runtime process group to stop and leave manager status");
    expect(subject.status().runtimes.map((r) => r.projectId)).toEqual([a.id]);
    // The busy one outlived several idle periods.
    expect(isAlive(busyPid)).toBe(true);

    busy.release();
    await waitFor(() => {
      return !isAlive(busyPid) && subject.status().runtimes.length === 0;
    }, "the released runtime PID to exit and leave manager status");
    expect(subject.status().runtimes).toEqual([]);
  });

  it("starts a stopped project again on its next request", async () => {
    const a = await project();
    const subject = manager({ idleTimeoutMs: 200, sweepIntervalMs: 50 });

    const first = await subject.acquire(a);
    const firstPid = pidOf(subject, a.id);
    first.release();
    await waitFor(() => !isAlive(firstPid), "idle stop");

    const second = await subject.acquire(a);
    expect(pidOf(subject, a.id)).not.toBe(firstPid);
    expect(second.address.port).toBeGreaterThan(0);
    second.release();
  });

  it("evicts the least recently used idle runtime when the limit is reached", async () => {
    const [a, b, c] = [await project(), await project(), await project()] as [
      TestProject,
      TestProject,
      TestProject,
    ];
    const subject = manager({ maxActiveProjects: 2 });

    (await subject.acquire(a)).release();
    (await subject.acquire(b)).release();
    const pidA = pidOf(subject, a.id);
    const pidB = pidOf(subject, b.id);
    // Use A again, so B is now the least recently used.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 15);
    });
    (await subject.acquire(a)).release();

    const lease = await subject.acquire(c);

    expect(isAlive(pidB)).toBe(false);
    expect(isAlive(pidA)).toBe(true);
    expect(subject.status().runtimes.map((r) => r.projectId).sort()).toEqual(
      [a.id, c.id].sort(),
    );
    expect(subject.status().active).toBe(2);
    lease.release();
  });

  it("fails with KB_PROJECT_RUNTIME_LIMIT when every runtime is busy", async () => {
    const a = await project();
    const b = await project();
    const subject = manager({ maxActiveProjects: 1 });
    const busy = await subject.acquire(a);
    const pidA = pidOf(subject, a.id);

    const error = await expectRuntimeError(
      subject.acquire(b),
      "KB_PROJECT_RUNTIME_LIMIT",
    );

    expect(error.envelope.details).toEqual({ limit: "1" });
    expect(error.envelope.message).toContain("1");
    expect(isAlive(pidA)).toBe(true);
    expect(subject.status().runtimes).toHaveLength(1);
    busy.release();
    // Now A is idle, so B may take its slot.
    (await subject.acquire(b)).release();
    expect(isAlive(pidA)).toBe(false);
  });

  it("never exceeds the limit when new projects arrive at the same time", async () => {
    const all = await Promise.all([project(), project(), project(), project()]);
    const subject = manager({ maxActiveProjects: 2 });

    const results = await Promise.allSettled(all.map((p) => subject.acquire(p)));

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    expect(fulfilled.length).toBeGreaterThanOrEqual(2);
    expect(subject.status().active).toBeLessThanOrEqual(2);
    for (const result of results) {
      if (result.status === "rejected") {
        expect((result.reason as ProjectRuntimeError).envelope.code).toBe(
          "KB_PROJECT_RUNTIME_LIMIT",
        );
      } else {
        result.value.release();
      }
    }
  });

  // case: S-297.4
  it("hands the supervisor exit cause to the restarted runtime", async () => {
    const a = await project();
    const launcher = countingLauncher();
    const subject = manager({
      restart: { baseDelayMs: 20, maxDelayMs: 100 },
    }, launcher);
    const lease = await subject.acquire(a);
    const firstPid = pidOf(subject, a.id);
    lease.release();

    // The runtime dies while answering this request.
    const held = await subject.acquire(a);
    await callRuntime(held, "/rest/api/v1/__crash").catch(() => undefined);
    held.release();
    await waitFor(() => !isAlive(firstPid), "the crashed runtime to be gone");

    const again = await subject.acquire(a);
    const reply = (await (
      await callRuntime(again, "/rest/hello")
    ).json()) as FakeRuntimeReply;
    expect(reply.projectRoot).toBe(a.root);
    expect(reply.pid).not.toBe(firstPid);
    expect(launcher.previousExitCauses[1]).toContain("signal");
    expect(subject.status().runtimes[0]).toMatchObject({
      state: "ready",
      restarts: 1,
    });
    again.release();
  });

  it("gives up after the restart attempts are used up, then starts fresh on the next request", async () => {
    const a = await project();
    const subject = manager({
      restart: { baseDelayMs: 10, maxDelayMs: 20, maxAttempts: 2 },
    });
    const lease = await subject.acquire(a);
    lease.release();

    // From now on the runtime cannot come back up.
    await a.behave({ exitBeforeReady: 9 });
    const held = await subject.acquire(a);
    await callRuntime(held, "/rest/api/v1/__crash").catch(() => undefined);
    held.release();

    await waitFor(
      () => subject.status().runtimes[0]?.state === "failed",
      "the runtime to be given up",
    );
    const failed = subject.status().runtimes[0];
    expect(failed?.lastError).toContain("gave up after 2 restarts");

    await a.behave({});
    const revived = await subject.acquire(a);
    expect(subject.status().runtimes[0]?.state).toBe("ready");
    revived.release();
  });

  // case: S-226.6
  it("avoids concurrent probes on a busy runtime and still replaces it on persistent failure", async () => {
    const a = await project();
    const launcher = countingLauncher();
    const subject = manager({
      healthIntervalMs: 30, healthFailureThreshold: 2,
      restart: { baseDelayMs: 10, maxDelayMs: 20 },
    }, launcher);
    const lease = await subject.acquire(a);
    const first = pidOf(subject, a.id);
    let active = 0;
    let peak = 0;
    let probes = 0;
    const original = launcher.probe.bind(launcher);
    launcher.probe = async runtime => {
      if (runtime.pid !== first) { return original(runtime); }
      peak = Math.max(peak, ++active);
      await new Promise(resolve => { setTimeout(resolve, 55); });
      active--;
      return ++probes === 2;
    };
    await waitFor(() => probes >= 2 || !isAlive(first), "a failed probe and recovery");
    expect(isAlive(first)).toBe(true);
    expect(peak).toBe(1);
    await waitFor(() => !isAlive(first), "a bounded restart despite an active lease");
    expect(probes).toBe(4);
    lease.release();
    await waitFor(() => subject.status().runtimes[0]?.state === "ready", "replacement");
    expect(launcher.launches).toBe(2);
  });

  it("kills and restarts a runtime that stops answering health checks", async () => {
    const a = await project({ unhealthyAfterMs: 600 });
    const subject = manager({
      healthIntervalMs: 60,
      healthFailureThreshold: 2,
      restart: { baseDelayMs: 10, maxDelayMs: 20 },
    });
    (await subject.acquire(a)).release();
    const firstPid = pidOf(subject, a.id);

    await waitFor(() => !isAlive(firstPid), "the unhealthy runtime to be killed");
    await waitFor(
      () => subject.status().runtimes[0]?.state === "ready" &&
        subject.status().runtimes[0]?.pid !== firstPid,
      "a replacement runtime",
    );
    expect(subject.status().runtimes[0]?.restarts).toBeGreaterThanOrEqual(1);
  });

  it("reports KB_PROJECT_RUNTIME_PROCESS_START_FAILED with the cause when the process exits during start", async () => {
    const a = await project({ exitBeforeReady: 3 });
    const subject = manager();

    const error = await expectRuntimeError(
      subject.acquire(a),
      "KB_PROJECT_RUNTIME_PROCESS_START_FAILED",
    );

    expect(error.envelope.details).toEqual({ projectId: a.id });
    expect(error.envelope.message).toContain(a.id);
    expect(error.envelope.message).not.toMatch(/\{[^}]+\}/);
    expect(error.envelope.hint).toContain("kb logs query");
    expect(error.envelope.hint).not.toMatch(/\{[^}]+\}/);
    expect(error.envelope.cause).toContain("code 3");
    expect(error.envelope.cause).toContain("refusing to start");
    expect(subject.status().runtimes[0]).toMatchObject({ state: "failed" });
    expect(subject.status().active).toBe(0);
    // A failed project does not hold a slot and can be tried again.
    await a.behave({});
    (await subject.acquire(a)).release();
  });

  it("reports a start failure when the runtime is not healthy in time, and leaves no process", async () => {
    const a = await project({
      unhealthyAfterMs: 0,
      healthModules: { rest: "up", workflow: "down", mcp: "up" },
    });
    const subject = manager({ startTimeoutMs: 1500 });

    const error = await expectRuntimeError(
      subject.acquire(a),
      "KB_PROJECT_RUNTIME_PROCESS_START_FAILED",
    );

    expect(error.envelope.cause).toContain("not healthy within 1500 ms");
    expect(error.envelope.cause).toContain('"workflow":"down"');
    expect(subject.status().active).toBe(0);
  });

  it("stops every runtime on shutdown, including processes they spawned", async () => {
    const [a, b] = [await project(), await project()] as [TestProject, TestProject];
    const subject = manager();
    const leaseA = await subject.acquire(a);
    const leaseB = await subject.acquire(b);
    const pids = [pidOf(subject, a.id), pidOf(subject, b.id)];
    const { childPid } = (await (
      await callRuntime(leaseA, "/rest/api/v1/__spawn-child")
    ).json()) as { childPid: number };
    expect(isAlive(childPid)).toBe(true);
    // Requests are still in flight: shutdown does not wait for them.
    expect(leaseB.projectId).toBe(b.id);

    await subject.stopAll();

    for (const pid of [...pids, childPid]) {
      expect(isAlive(pid)).toBe(false);
    }
    expect(subject.status().runtimes).toEqual([]);
    await expectRuntimeError(
      subject.acquire(a),
      "KB_PROJECT_RUNTIME_PROCESS_START_FAILED",
    );
  });

  it("kills a runtime that ignores SIGTERM", async () => {
    const a = await project({ ignoreSigterm: true });
    const subject = manager();
    (await subject.acquire(a)).release();
    const pid = pidOf(subject, a.id);

    await subject.stopAll();

    expect(isAlive(pid)).toBe(false);
  });

  it("stops a runtime that is still starting when the host shuts down", async () => {
    const a = await project({ startDelayMs: 1500 });
    const subject = manager();
    const pending = subject
      .acquire(a)
      .then(() => undefined, (error: unknown) => error);
    await waitFor(
      () => subject.status().runtimes.some((r) => r.state === "starting" && r.pid !== undefined),
      "the runtime process to be spawned",
    );
    const pid = pidOf(subject, a.id);

    await subject.stopAll();

    expect(isAlive(pid)).toBe(false);
    expect(await pending).toBeInstanceOf(ProjectRuntimeError);
  });

  // case: S-468.7
  it("fences new work intake while draining and reopens after endDrain", async () => {
    const a = await project();
    const subject = manager();
    subject.beginDrain();
    expect(subject.isDraining()).toBe(true);

    const err = await expectRuntimeError(
      subject.acquire(a),
      "KB_PROJECT_RUNTIME_PROCESS_START_FAILED",
    );
    expect(err.envelope.cause).toContain("draining");
    expect(await subject.acquireIfReady(a)).toEqual({ status: "inactive", runtimeState: "stopped" });
    await subject.syncScheduledProjects([a]);
    await expectRuntimeError(
      subject.startProject(a),
      "KB_PROJECT_RUNTIME_PROCESS_START_FAILED",
    );
    await expectRuntimeError(
      subject.restartProject(a),
      "KB_PROJECT_RUNTIME_PROCESS_START_FAILED",
    );
    expect(subject.status().runtimes).toEqual([]);

    subject.endDrain();
    expect(subject.isDraining()).toBe(false);
    const lease = await subject.acquire(a);
    lease.release();
    expect(subject.status().active).toBe(1);
  });

  // case: S-468.7
  it("retains failed cleanup record when giveUp stop throws and omits clean failures", async () => {
    const subject = manager(
      { startTimeoutMs: 50, startPollMs: 5 },
      {
        async launch(proj) {
          if (proj.id === "dirty") {
            return {
              pid: 12345,
              address: { host: "127.0.0.1", port: 0 },
              token: "tok",
              exited: new Promise(() => {}),
              async stop() {
                throw new Error("stop failed");
              },
              outputTail: () => "",
            };
          }
          return {
            pid: 12346,
            address: { host: "127.0.0.1", port: 0 },
            token: "tok",
            exited: new Promise(() => {}),
            async stop() {},
            outputTail: () => "",
          };
        },
        async probe() {
          return false;
        },
      },
    );

    await expectRuntimeError(
      subject.acquire({ id: "dirty", root: "/tmp/dirty" }),
      "KB_PROJECT_RUNTIME_PROCESS_START_FAILED",
    );
    await expectRuntimeError(
      subject.acquire({ id: "clean", root: "/tmp/clean" }),
      "KB_PROJECT_RUNTIME_PROCESS_START_FAILED",
    );

    expect(await subject.listActiveWork()).toEqual([
      { kind: "project-runtime-cleanup", id: "dirty", owningService: "host" },
    ]);

    // P1-5: Replacement must be refused while previous cleanup is unresolved.
    await expectRuntimeError(
      subject.acquire({ id: "dirty", root: "/tmp/dirty" }),
      "KB_PROJECT_RUNTIME_PROCESS_START_FAILED",
    );
    expect(await subject.listActiveWork()).toEqual([
      { kind: "project-runtime-cleanup", id: "dirty", owningService: "host" },
    ]);

    // stopAll retries unresolved cleanup records as well.
    let retryStops = 0;
    const internals = subject as unknown as {
      failures: Map<string, { process: { stop(): Promise<void> } | null; cleanupCompleted: boolean }>;
    };
    const dirtyRecord = internals.failures.get("dirty");
    if (!dirtyRecord?.process) {
      throw new Error("expected dirty failure record to keep process handle");
    }
    dirtyRecord.process.stop = async () => {
      retryStops += 1;
    };
    await subject.stopAll();
    expect(retryStops).toBe(1);
    expect(internals.failures.has("dirty")).toBe(false);
  });

  // case: S-468.7
  it("never marks a runtime ready when drain closes intake before launch", async () => {
    let launches = 0;
    const subject = manager(
      { startTimeoutMs: 500, startPollMs: 5 },
      {
        async launch() {
          launches += 1;
          return {
            pid: 99999,
            address: { host: "127.0.0.1", port: 0 },
            token: "tok",
            exited: new Promise(() => {}),
            async stop() {},
            outputTail: () => "",
          };
        },
        async probe() {
          return true;
        },
      },
    );
    subject.beginDrain();
    const internals = subject as unknown as {
      startOnce(entry: {
        project: { id: string; root: string };
        state: string;
        lastUsed: number;
        inflight: number;
        restarts: number;
        ready: { promise: Promise<void>; resolve(): void; reject(e: unknown): void };
        task: Promise<void>;
        healthFailures: number;
      }): Promise<void>;
      markReady(entry: unknown): void;
    };
    const fakeEntry = {
      project: { id: "drained-launch", root: "/tmp/drained" },
      state: "starting",
      lastUsed: Date.now(),
      inflight: 0,
      restarts: 0,
      ready: { promise: Promise.resolve(), resolve() {}, reject() {} },
      task: Promise.resolve(),
      healthFailures: 0,
    };
    await expectRuntimeError(
      internals.startOnce(fakeEntry),
      "KB_PROJECT_RUNTIME_PROCESS_START_FAILED",
    );
    expect(launches).toBe(0);
    expect(() => internals.markReady(fakeEntry)).toThrow(/without a live process/);
  });

  // case: S-468.7
  it("retains process and failure record when startup timeout cleanup throws", async () => {
    let stopCalls = 0;
    let shouldFailStop = true;
    const subject = manager(
      { startTimeoutMs: 30, startPollMs: 5 },
      {
        async launch() {
          return {
            pid: 55555,
            address: { host: "127.0.0.1", port: 0 },
            token: "tok",
            exited: new Promise(() => {}),
            async stop() {
              stopCalls += 1;
              if (shouldFailStop) {
                throw new Error("timeout cleanup failed");
              }
            },
            outputTail: () => "",
          };
        },
        async probe() {
          return false;
        },
      },
    );
    const err = await expectRuntimeError(
      subject.acquire({ id: "timeout-dirty", root: "/tmp/timeout-dirty" }),
      "KB_PROJECT_RUNTIME_PROCESS_START_FAILED",
    );
    expect(err.envelope.cause).toContain("timeout cleanup failed");
    expect(stopCalls).toBeGreaterThanOrEqual(1);
    expect(await subject.listActiveWork()).toEqual([
      { kind: "project-runtime-cleanup", id: "timeout-dirty", owningService: "host" },
    ]);
    await expectRuntimeError(
      subject.acquire({ id: "timeout-dirty", root: "/tmp/timeout-dirty" }),
      "KB_PROJECT_RUNTIME_PROCESS_START_FAILED",
    );

    const beforeRetry = stopCalls;
    shouldFailStop = false;
    await subject.stopAll();
    expect(stopCalls).toBe(beforeRetry + 1);
    expect(await subject.listActiveWork()).toEqual([]);
  });
});
