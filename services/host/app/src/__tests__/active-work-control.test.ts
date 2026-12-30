import { createServer } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ActiveWorkRegistry } from "@kb-labs/shared-daemon";
import { RUNTIME_TOKEN_HEADER } from "@kb-labs/project-runtime-app/protocol";
import {
  ProjectRuntimeManager,
  type RuntimeExit,
  type RuntimeLauncher,
  type RuntimeProcess,
} from "../project-runtime/manager.js";
import { shouldRejectWhileDraining, startHostActiveWorkControl } from "../active-work-control.js";
import { silentLogger } from "./testkit.js";

const CONTROL_SECRET = "host-control-secret-which-is-long-enough";
const AUTH_HEADER = { Authorization: `Bearer ${CONTROL_SECRET}` };

describe("host active-work control", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  // case: S-226.4, S-468.7
  it("reports a starting runtime immediately without awaiting readiness", async () => {
    let releaseLaunch!: () => void;
    let launched!: () => void;
    const launchGate = new Promise<void>((resolve) => {
      releaseLaunch = resolve;
    });
    const launchedGate = new Promise<void>((resolve) => {
      launched = resolve;
    });
    let requests = 0;
    const server = createServer((_request, response) => {
      requests += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end("[]");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const bound = server.address();
    if (!bound || typeof bound === "string") {
      throw new Error("runtime fixture did not bind");
    }
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    );

    const launcher: RuntimeLauncher = {
      async launch() {
        launched();
        await launchGate;
        return {
          pid: 1,
          address: { host: "127.0.0.1", port: bound.port },
          token: "runtime-token",
          exited: new Promise(() => {}),
          async stop() {},
          outputTail: () => "",
        };
      },
      async probe() {
        return true;
      },
    };
    const manager = new ProjectRuntimeManager({
      launcher,
      logger: silentLogger(),
      maxActiveProjects: 2,
      idleTimeoutMs: 0,
      startTimeoutMs: 1000,
      startPollMs: 1,
    });
    cleanups.push(() => manager.stopAll());
    cleanups.push(async () => releaseLaunch());
    const acquire = manager.acquire({
      id: "project-starting",
      root: "/workspace/project-starting",
    });
    await launchedGate;

    expect(await manager.listActiveWork()).toEqual([
      {
        kind: "project-runtime-startup",
        id: "project-starting",
        owningService: "host",
      },
    ]);
    expect(requests).toBe(0);

    releaseLaunch();
    (await acquire).release();
  });

  // case: S-226.4, S-468.7
  it("reports a restarting runtime immediately without awaiting replacement readiness", async () => {
    let resolveFirstExit!: (exit: RuntimeExit) => void;
    let releaseReplacementLaunch!: () => void;
    let replacementLaunchStarted!: () => void;
    const firstExit = new Promise<RuntimeExit>((resolve) => {
      resolveFirstExit = resolve;
    });
    const replacementLaunchGate = new Promise<void>((resolve) => {
      releaseReplacementLaunch = resolve;
    });
    const replacementLaunchStartedGate = new Promise<void>((resolve) => {
      replacementLaunchStarted = resolve;
    });
    let activeWorkRequests = 0;
    const server = createServer((_request, response) => {
      activeWorkRequests += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end("[]");
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const bound = server.address();
    if (!bound || typeof bound === "string") {
      throw new Error("runtime fixture did not bind");
    }
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
        }),
    );

    let launches = 0;
    const launcher: RuntimeLauncher = {
      async launch() {
        launches += 1;
        if (launches === 1) {
          return {
            pid: 1,
            address: { host: "127.0.0.1", port: bound.port },
            token: "initial-token",
            exited: firstExit,
            async stop() {},
            outputTail: () => "",
          };
        }
        replacementLaunchStarted();
        await replacementLaunchGate;
        return {
          pid: 2,
          address: { host: "127.0.0.1", port: bound.port },
          token: "replacement-token",
          exited: new Promise<RuntimeExit>(() => {}),
          async stop() {},
          outputTail: () => "",
        };
      },
      async probe() {
        return true;
      },
    };
    const manager = new ProjectRuntimeManager({
      launcher,
      logger: silentLogger(),
      maxActiveProjects: 2,
      idleTimeoutMs: 0,
      startTimeoutMs: 1000,
      startPollMs: 1,
      restart: { baseDelayMs: 1, maxDelayMs: 1 },
    });
    cleanups.push(() => manager.stopAll());
    cleanups.push(async () => releaseReplacementLaunch());
    const lease = await manager.acquire({
      id: "project-restarting",
      root: "/workspace/project-restarting",
    });
    lease.release();
    const control = await startHostActiveWorkControl(
      CONTROL_SECRET,
      new ActiveWorkRegistry(),
      manager,
    );
    cleanups.push(() => control.close());

    resolveFirstExit({ code: 1, signal: null });
    await replacementLaunchStartedGate;

    const response = await fetch(`${control.address}/v1/active-work`, {
      headers: AUTH_HEADER,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        kind: "project-runtime-startup",
        id: "project-restarting",
        owningService: "host",
      },
    ]);
    expect(activeWorkRequests).toBe(0);
    releaseReplacementLaunch();
  });

  // case: S-226.4
  it("aggregates registered host providers and authenticated project runtimes", async () => {
    const runtimeToken = "runtime-control-secret";
    const runtimeServer = createServer((request, response) => {
      if (
        request.url !== "/__runtime/active-work" ||
        request.headers[RUNTIME_TOKEN_HEADER] !== runtimeToken
      ) {
        response.writeHead(403).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify([
          { kind: "workflow", id: "project-run-1", owningService: "workflow" },
        ]),
      );
    });
    await new Promise<void>((resolve) => {
      runtimeServer.listen(0, "127.0.0.1", resolve);
    });
    const runtimeAddress = runtimeServer.address();
    if (!runtimeAddress || typeof runtimeAddress === "string") {
      throw new Error("runtime fixture did not bind");
    }
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          runtimeServer.close((error) => (error ? reject(error) : resolve()));
        }),
    );

    const launcher: RuntimeLauncher = {
      async launch() {
        return {
          pid: 1,
          address: { host: "127.0.0.1", port: runtimeAddress.port },
          token: runtimeToken,
          exited: new Promise(() => {}),
          async stop() {},
          outputTail: () => "",
        };
      },
      async probe() {
        return true;
      },
    };
    const manager = new ProjectRuntimeManager({
      launcher,
      logger: silentLogger(),
      maxActiveProjects: 2,
      idleTimeoutMs: 0,
      startTimeoutMs: 1000,
    });
    await manager.acquire({ id: "project-a", root: "/workspace/project-a" });
    cleanups.push(() => manager.stopAll());

    const providers = new ActiveWorkRegistry();
    providers.register("workflow", async () => [
      { kind: "workflow", id: "platform-run-2" },
    ]);
    const control = await startHostActiveWorkControl(
      CONTROL_SECRET,
      providers,
      manager,
    );
    cleanups.push(() => control.close());

    const response = await fetch(`${control.address}/v1/active-work`, {
      headers: AUTH_HEADER,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        kind: "workflow",
        id: "project-run-1",
        owningService: "project:project-a/workflow",
      },
      { kind: "workflow", id: "platform-run-2", owningService: "workflow" },
    ]);
    expect((await fetch(`${control.address}/v1/active-work`)).status).toBe(403);
  });

  // case: S-226.4, S-468.7
  it("reports project-runtime-startup with HTTP 200 when a starting runtime never becomes ready", async () => {
    let releaseLaunch!: () => void;
    let launched!: () => void;
    const launchGate = new Promise<void>((resolve) => {
      releaseLaunch = resolve;
    });
    const launchedGate = new Promise<void>((resolve) => {
      launched = resolve;
    });
    let probes = 0;
    const launcher: RuntimeLauncher = {
      async launch() {
        launched();
        await launchGate;
        return {
          pid: 1,
          address: { host: "127.0.0.1", port: 0 },
          token: "runtime-token",
          exited: new Promise(() => {}),
          async stop() {},
          outputTail: () => "",
        };
      },
      async probe() {
        probes += 1;
        return false;
      },
    };
    const manager = new ProjectRuntimeManager({
      launcher,
      logger: silentLogger(),
      maxActiveProjects: 2,
      idleTimeoutMs: 0,
      startTimeoutMs: 100,
      startPollMs: 1,
    });
    cleanups.push(() => manager.stopAll());
    cleanups.push(async () => releaseLaunch());
    const acquire = manager
      .acquire({ id: "project-failing", root: "/workspace/project-failing" })
      .then(() => {
        throw new Error("a runtime with no published address must not become ready");
      }, () => undefined);
    await launchedGate;

    const control = await startHostActiveWorkControl(
      CONTROL_SECRET,
      new ActiveWorkRegistry(),
      manager,
    );
    cleanups.push(() => control.close());

    const response = await fetch(`${control.address}/v1/active-work`, {
      headers: AUTH_HEADER,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        kind: "project-runtime-startup",
        id: "project-failing",
        owningService: "host",
      },
    ]);
    expect(probes).toBe(0);
    releaseLaunch();
    await acquire;
  });

  // case: S-226.4, S-468.7
  it("reports project-runtime-startup immediately while a failing launch is still pending", async () => {
    let releaseLaunch!: () => void;
    let launched!: () => void;
    const launchGate = new Promise<void>((resolve) => {
      releaseLaunch = resolve;
    });
    const launchedGate = new Promise<void>((resolve) => {
      launched = resolve;
    });
    const launcher: RuntimeLauncher = {
      async launch() {
        launched();
        await launchGate;
        throw new Error("runtime process exited before readiness");
      },
      async probe() {
        throw new Error("a runtime without a process cannot be probed");
      },
    };
    const manager = new ProjectRuntimeManager({
      launcher,
      logger: silentLogger(),
      maxActiveProjects: 2,
      idleTimeoutMs: 0,
      startTimeoutMs: 1000,
      startPollMs: 1,
    });
    cleanups.push(() => manager.stopAll());
    cleanups.push(async () => releaseLaunch());
    const acquire = manager
      .acquire({
        id: "project-startup-failed",
        root: "/workspace/project-startup-failed",
      })
      .then(() => undefined, () => undefined);
    await launchedGate;

    const control = await startHostActiveWorkControl(
      CONTROL_SECRET,
      new ActiveWorkRegistry(),
      manager,
    );
    cleanups.push(() => control.close());

    const response = await fetch(`${control.address}/v1/active-work`, {
      headers: AUTH_HEADER,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        kind: "project-runtime-startup",
        id: "project-startup-failed",
        owningService: "host",
      },
    ]);
    releaseLaunch();
    await acquire;
  });

  // case: S-468.7
  it("enforces single-owner drain lease, idempotent refresh, concurrent 409, and undrain", async () => {
    const manager = new ProjectRuntimeManager({
      launcher: {
        async launch() {
          throw new Error("should not launch while draining");
        },
        async probe() {
          return false;
        },
      },
      logger: silentLogger(),
      maxActiveProjects: 2,
      idleTimeoutMs: 0,
      startTimeoutMs: 500,
    });
    cleanups.push(() => manager.stopAll());
    const control = await startHostActiveWorkControl(
      CONTROL_SECRET,
      new ActiveWorkRegistry(),
      manager,
      { drainLeaseTtlMs: 500 },
    );
    cleanups.push(() => control.close());

    const missingToken = await fetch(`${control.address}/v1/drain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(missingToken.status).toBe(400);

    const acquired = await fetch(`${control.address}/v1/drain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "owner-1" }),
    });
    expect(acquired.status).toBe(200);
    expect(manager.isDraining()).toBe(true);

    const refreshed = await fetch(`${control.address}/v1/drain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "owner-1" }),
    });
    expect(refreshed.status).toBe(200);

    const conflict = await fetch(`${control.address}/v1/drain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "owner-2" }),
    });
    expect(conflict.status).toBe(409);

    const badUndrain = await fetch(`${control.address}/v1/undrain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "owner-2" }),
    });
    expect(badUndrain.status).toBe(409);
    expect(manager.isDraining()).toBe(true);

    const badShutdown = await fetch(`${control.address}/v1/shutdown`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "owner-2" }),
    });
    expect(badShutdown.status).toBe(409);

    const undrained = await fetch(`${control.address}/v1/undrain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "owner-1" }),
    });
    expect(undrained.status).toBe(200);
    expect(manager.isDraining()).toBe(false);

    // P2-1: Duplicate undrain by the last released owner is idempotent (200 OK).
    const duplicateUndrain = await fetch(`${control.address}/v1/undrain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "owner-1" }),
    });
    expect(duplicateUndrain.status).toBe(200);

    // Once a new lease supersedes it, the old token must return 409 Conflict.
    const nextOwner = await fetch(`${control.address}/v1/drain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "owner-2" }),
    });
    expect(nextOwner.status).toBe(200);
    const supersededUndrain = await fetch(`${control.address}/v1/undrain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "owner-1" }),
    });
    expect(supersededUndrain.status).toBe(409);
  });

  // case: S-468.7
  it("reports pre-drain in-flight runtime leases while draining even if runtime active-work is empty", async () => {
    const runtimeServer = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end("[]");
    });
    await new Promise<void>((resolve) => {
      runtimeServer.listen(0, "127.0.0.1", resolve);
    });
    const bound = runtimeServer.address();
    if (!bound || typeof bound === "string") {
      throw new Error("runtime fixture did not bind");
    }
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          runtimeServer.close((error) => (error ? reject(error) : resolve()));
        }),
    );

    const manager = new ProjectRuntimeManager({
      launcher: {
        async launch() {
          return {
            pid: 55,
            address: { host: "127.0.0.1", port: bound.port },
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
      logger: silentLogger(),
      maxActiveProjects: 2,
      idleTimeoutMs: 0,
      startTimeoutMs: 500,
    });
    cleanups.push(() => manager.stopAll());
    const lease = await manager.acquire({ id: "proj-inflight", root: "/workspace/proj-inflight" });
    const control = await startHostActiveWorkControl(
      CONTROL_SECRET,
      new ActiveWorkRegistry(),
      manager,
    );
    cleanups.push(() => control.close());

    expect((await fetch(`${control.address}/v1/drain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "drain-owner" }),
    })).status).toBe(200);

    const drainingResponse = await fetch(`${control.address}/v1/active-work`, {
      headers: AUTH_HEADER,
    });
    expect(drainingResponse.status).toBe(200);
    expect(await drainingResponse.json()).toEqual([
      { kind: "project-runtime-draining", id: "proj-inflight:inflight", owningService: "host" },
    ]);

    lease.release();
    const emptyResponse = await fetch(`${control.address}/v1/active-work`, {
      headers: AUTH_HEADER,
    });
    expect(emptyResponse.status).toBe(200);
    expect(await emptyResponse.json()).toEqual([]);
  });

  // case: S-468.7
  it("auto-undrains on TTL expiration and rejects expired owner shutdown", async () => {
    const onShutdown = vi.fn();
    const manager = new ProjectRuntimeManager({
      launcher: {
        async launch() {
          throw new Error("unused");
        },
        async probe() {
          return false;
        },
      },
      logger: silentLogger(),
      maxActiveProjects: 2,
      idleTimeoutMs: 0,
      startTimeoutMs: 500,
    });
    cleanups.push(() => manager.stopAll());
    const control = await startHostActiveWorkControl(
      CONTROL_SECRET,
      new ActiveWorkRegistry(),
      manager,
      { drainLeaseTtlMs: 40, onShutdown },
    );
    cleanups.push(() => control.close());

    const acquired = await fetch(`${control.address}/v1/drain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "expiring-owner" }),
    });
    expect(acquired.status).toBe(200);
    expect(manager.isDraining()).toBe(true);

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 80);
    });
    expect(manager.isDraining()).toBe(false);

    const expiredShutdown = await fetch(`${control.address}/v1/shutdown`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "expiring-owner" }),
    });
    expect(expiredShutdown.status).toBe(409);
    expect(onShutdown).not.toHaveBeenCalled();

    const newOwner = await fetch(`${control.address}/v1/drain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "new-owner" }),
    });
    expect(newOwner.status).toBe(200);
  });

  // case: S-468.7
  it("transitions draining to shutting-down, cancels TTL timer, and keeps intake closed", async () => {
    let shutdownCalls = 0;
    let shutdownResolve!: () => void;
    const shutdownCalled = new Promise<void>((resolve) => {
      shutdownResolve = resolve;
    });
    const manager = new ProjectRuntimeManager({
      launcher: {
        async launch() {
          throw new Error("unused");
        },
        async probe() {
          return false;
        },
      },
      logger: silentLogger(),
      maxActiveProjects: 2,
      idleTimeoutMs: 0,
      startTimeoutMs: 500,
    });
    cleanups.push(() => manager.stopAll());
    const control = await startHostActiveWorkControl(
      CONTROL_SECRET,
      new ActiveWorkRegistry(),
      manager,
      {
        drainLeaseTtlMs: 50,
        onShutdown: () => {
          shutdownCalls += 1;
          shutdownResolve();
        },
      },
    );
    cleanups.push(() => control.close());

    expect((await fetch(`${control.address}/v1/drain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "shutdown-owner" }),
    })).status).toBe(200);

    const shutdown = await fetch(`${control.address}/v1/shutdown`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "shutdown-owner" }),
    });
    expect(shutdown.status).toBe(200);
    await shutdownCalled;
    expect(shutdownCalls).toBe(1);

    await new Promise<void>((resolve) => {
      setTimeout(resolve, 80);
    });
    // TTL timer was cancelled: intake remains permanently closed.
    expect(manager.isDraining()).toBe(true);
    expect((await fetch(`${control.address}/v1/undrain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "shutdown-owner" }),
    })).status).toBe(409);
    expect((await fetch(`${control.address}/v1/drain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "shutdown-owner" }),
    })).status).toBe(409);
    expect((await fetch(`${control.address}/v1/shutdown`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "shutdown-owner" }),
    })).status).toBe(409);
  });

  // case: S-468.7
  it("completes within a single global deadline across hanging providers and runtimes", async () => {
    const hangingServer = createServer((_request, _response) => {
      // Intentionally never respond.
    });
    await new Promise<void>((resolve) => {
      hangingServer.listen(0, "127.0.0.1", resolve);
    });
    const bound = hangingServer.address();
    if (!bound || typeof bound === "string") {
      throw new Error("hanging server did not bind");
    }
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          hangingServer.close(() => resolve());
          hangingServer.closeAllConnections?.();
        }),
    );

    const manager = new ProjectRuntimeManager({
      launcher: {
        async launch(project) {
          return {
            pid: project.id === "rt-a" ? 11 : 12,
            address: { host: "127.0.0.1", port: bound.port },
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
      logger: silentLogger(),
      maxActiveProjects: 4,
      idleTimeoutMs: 0,
      startTimeoutMs: 500,
    });
    cleanups.push(() => manager.stopAll());
    (await manager.acquire({ id: "rt-b", root: "/workspace/rt-b" })).release();
    (await manager.acquire({ id: "rt-a", root: "/workspace/rt-a" })).release();

    const providers = new ActiveWorkRegistry();
    providers.register("slow", () => new Promise(() => {}));

    const control = await startHostActiveWorkControl(
      CONTROL_SECRET,
      providers,
      manager,
      { activeWorkTimeoutMs: 120 },
    );
    cleanups.push(() => control.close());

    const started = Date.now();
    const response = await fetch(`${control.address}/v1/active-work`, {
      headers: AUTH_HEADER,
    });
    const elapsed = Date.now() - started;

    expect(response.status).toBe(200);
    expect(elapsed).toBeLessThan(800);
    expect(await response.json()).toEqual([
      { kind: "project-runtime-indeterminate", id: "host-providers", owningService: "host" },
      { kind: "project-runtime-indeterminate", id: "rt-a", owningService: "host" },
      { kind: "project-runtime-indeterminate", id: "rt-b", owningService: "host" },
    ]);
  });

  // case: S-468.7
  it("reports simultaneous reloading, stopping, and failed cleanup runtimes deterministically", async () => {
    const manager = new ProjectRuntimeManager({
      launcher: {
        async launch() {
          throw new Error("unused");
        },
        async probe() {
          return false;
        },
      },
      logger: silentLogger(),
      maxActiveProjects: 4,
      idleTimeoutMs: 0,
      startTimeoutMs: 500,
    });
    cleanups.push(() => manager.stopAll());

    const internals = manager as unknown as {
      entries: Map<
        string,
        {
          project: { id: string; root: string };
          state: string;
          process?: RuntimeProcess;
          ready: { promise: Promise<void>; resolve(): void; reject(err: unknown): void };
          task: Promise<void>;
        }
      >;
      failures: Map<string, { at: number; error: string; restarts: number; process: RuntimeProcess | null; cleanupCompleted: boolean }>;
    };
    const stubReady = () => ({ promise: Promise.resolve(), resolve() {}, reject() {} });
    const stubProc: RuntimeProcess = {
      pid: 99,
      address: { host: "127.0.0.1", port: 0 },
      token: "t",
      exited: new Promise(() => {}),
      async stop() {},
      outputTail: () => "",
    };
    internals.entries.set("proj-reload", { project: { id: "proj-reload", root: "/r" }, state: "reloading", ready: stubReady(), task: Promise.resolve() });
    internals.entries.set("proj-stop", { project: { id: "proj-stop", root: "/s" }, state: "stopping", process: stubProc, ready: stubReady(), task: Promise.resolve() });
    internals.failures.set("proj-dirty-fail", { at: 1, error: "boom", restarts: 1, process: stubProc, cleanupCompleted: false });
    internals.failures.set("proj-clean-fail", { at: 2, error: "done", restarts: 1, process: null, cleanupCompleted: true });

    const control = await startHostActiveWorkControl(
      CONTROL_SECRET,
      new ActiveWorkRegistry(),
      manager,
    );
    cleanups.push(() => control.close());

    const response = await fetch(`${control.address}/v1/active-work`, {
      headers: AUTH_HEADER,
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      { kind: "project-runtime-cleanup", id: "proj-dirty-fail", owningService: "host" },
      { kind: "project-runtime-draining", id: "proj-stop", owningService: "host" },
      { kind: "project-runtime-reload", id: "proj-reload", owningService: "host" },
    ]);
    expect(internals.failures.has("proj-clean-fail")).toBe(false);
    expect(internals.failures.has("proj-dirty-fail")).toBe(true);
  });

  // case: S-468.7
  it("gates mutating host routes while draining and preserves health/control endpoints", async () => {
    expect(shouldRejectWhileDraining("POST", "/api/v1/projects/p1/workflows/run")).toBe(true);
    expect(shouldRejectWhileDraining("DELETE", "/api/v1/projects/p1")).toBe(true);
    expect(shouldRejectWhileDraining("GET", "/api/v1/projects")).toBe(false);
    for (const path of ["/health", "/health/live", "/health/ready", "/health/adapters", "/v1/drain", "/v1/active-work", "/v1/undrain", "/v1/shutdown"]) {
      expect(shouldRejectWhileDraining("POST", path)).toBe(false);
    }
    const manager = new ProjectRuntimeManager({
      launcher: {
        async launch() {
          throw new Error("unused");
        },
        async probe() {
          return false;
        },
      },
      logger: silentLogger(),
      maxActiveProjects: 2,
      idleTimeoutMs: 0,
      startTimeoutMs: 500,
    });
    cleanups.push(() => manager.stopAll());
    const control = await startHostActiveWorkControl(
      CONTROL_SECRET,
      new ActiveWorkRegistry(),
      manager,
    );
    cleanups.push(() => control.close());
    expect(control.isDraining()).toBe(false);
    expect((await fetch(`${control.address}/v1/drain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "gate-owner" }),
    })).status).toBe(200);
    expect(control.isDraining()).toBe(true);
    expect((await fetch(`${control.address}/v1/undrain`, {
      method: "POST",
      headers: { ...AUTH_HEADER, "content-type": "application/json" },
      body: JSON.stringify({ drainToken: "gate-owner" }),
    })).status).toBe(200);
    expect(control.isDraining()).toBe(false);
  });
});
