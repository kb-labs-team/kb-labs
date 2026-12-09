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
import { startHostActiveWorkControl } from "../active-work-control.js";
import { silentLogger } from "./testkit.js";

describe("host active-work control", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  // case: S-226.4
  it("waits for a starting runtime address before returning its active work", async () => {
    let releaseProbe!: () => void;
    let releaseLaunch!: () => void;
    let launched!: () => void;
    const launchGate = new Promise<void>((resolve) => {
      releaseLaunch = resolve;
    });
    const probeGate = new Promise<void>((resolve) => {
      releaseProbe = resolve;
    });
    const launchedGate = new Promise<void>((resolve) => {
      launched = resolve;
    });
    let requests = 0;
    let receivedToken: string | undefined;
    const server = createServer((request, response) => {
      requests += 1;
      receivedToken = request.headers[RUNTIME_TOKEN_HEADER] as string | undefined;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify([
        { kind: "workflow", id: "project-run-1", owningService: "workflow" },
      ]));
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
          address: { host: "127.0.0.1", port: 0 },
          token: "runtime-token",
          exited: new Promise(() => {}),
          async stop() {},
          outputTail: () => "",
        };
      },
      async probe() {
        await probeGate;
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
    const acquire = manager.acquire({
      id: "project-starting",
      root: "/workspace/project-starting",
    });
    await launchedGate;
    let listed = false;
    const listing = manager.listActiveWork().then((items) => {
      listed = true;
      return items;
    });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(listed).toBe(false);
    expect(requests).toBe(0);
    const entries = (
      manager as unknown as {
        entries: Map<
          string,
          { process?: { address: { host: string; port: number } } }
        >;
      }
    ).entries;
    releaseLaunch();
    let runtime = entries.get("project-starting")!.process;
    for (let attempt = 0; !runtime && attempt < 20; attempt += 1) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 1);
      });
      runtime = entries.get("project-starting")!.process;
    }
    if (!runtime) {
      throw new Error("runtime process was not published after launch");
    }
    runtime.address.port = bound.port;
    releaseProbe();
    (await acquire).release();
    expect(await listing).toEqual([
      {
        kind: "workflow",
        id: "project-run-1",
        owningService: "project:project-starting/workflow",
      },
    ]);
    expect(requests).toBe(1);
    expect(receivedToken).toBe("runtime-token");
  });

  // case: S-226.4
  it("waits for the replacement runtime to become ready before querying active work", async () => {
    let resolveFirstExit!: (exit: RuntimeExit) => void;
    let releaseReplacementLaunch!: () => void;
    let releaseReplacementProbe!: () => void;
    let replacementLaunchStarted!: () => void;
    let listingStarted!: () => void;
    let publishReplacementRuntime!: (runtime: RuntimeProcess) => void;
    const firstExit = new Promise<RuntimeExit>((resolve) => {
      resolveFirstExit = resolve;
    });
    const replacementLaunchGate = new Promise<void>((resolve) => {
      releaseReplacementLaunch = resolve;
    });
    const replacementProbeGate = new Promise<void>((resolve) => {
      releaseReplacementProbe = resolve;
    });
    const replacementLaunchStartedGate = new Promise<void>((resolve) => {
      replacementLaunchStarted = resolve;
    });
    const listingStartedGate = new Promise<void>((resolve) => {
      listingStarted = resolve;
    });
    const replacementRuntimePublished = new Promise<RuntimeProcess>((resolve) => {
      publishReplacementRuntime = resolve;
    });
    let activeWorkRequests = 0;
    const server = createServer((request, response) => {
      activeWorkRequests += 1;
      expect(request.url).toBe("/__runtime/active-work");
      expect(request.headers[RUNTIME_TOKEN_HEADER]).toBe("replacement-token");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify([
          { kind: "workflow", id: "replacement-run", owningService: "workflow" },
        ]),
      );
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
        const runtime: RuntimeProcess = {
          pid: 2,
          address: { host: "127.0.0.1", port: 0 },
          token: "replacement-token",
          exited: new Promise<RuntimeExit>(() => {}),
          async stop() {},
          outputTail: () => "",
        };
        publishReplacementRuntime(runtime);
        return runtime;
      },
      async probe(runtime) {
        if (runtime.pid === 2) {
          await replacementProbeGate;
        }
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
    const originalListActiveWork = manager.listActiveWork.bind(manager);
    vi.spyOn(manager, "listActiveWork").mockImplementation(() => {
      listingStarted();
      return originalListActiveWork();
    });
    cleanups.push(() => manager.stopAll());
    const lease = await manager.acquire({
      id: "project-restarting",
      root: "/workspace/project-restarting",
    });
    lease.release();
    const control = await startHostActiveWorkControl(
      "host-control-secret-which-is-long-enough",
      new ActiveWorkRegistry(),
      manager,
    );
    cleanups.push(() => control.close());

    resolveFirstExit({ code: 1, signal: null });
    await replacementLaunchStartedGate;
    const listing = fetch(`${control.address}/v1/active-work`, {
      headers: {
        Authorization: "Bearer host-control-secret-which-is-long-enough",
      },
    });
    await listingStartedGate;
    expect(activeWorkRequests).toBe(0);

    releaseReplacementLaunch();
    const replacementRuntime = await replacementRuntimePublished;
    replacementRuntime.address.port = bound.port;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10);
    });
    expect(activeWorkRequests).toBe(0);

    releaseReplacementProbe();
    const response = await listing;
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        kind: "workflow",
        id: "replacement-run",
        owningService: "project:project-restarting/workflow",
      },
    ]);
    expect(activeWorkRequests).toBe(1);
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
      "host-control-secret-which-is-long-enough",
      providers,
      manager,
    );
    cleanups.push(() => control.close());

    const response = await fetch(`${control.address}/v1/active-work`, {
      headers: {
        Authorization: "Bearer host-control-secret-which-is-long-enough",
      },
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

  // case: S-226.4
  it("returns the unavailable response when a starting runtime never becomes ready", async () => {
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
    let listingStarted!: () => void;
    const listingStartedGate = new Promise<void>((resolve) => {
      listingStarted = resolve;
    });
    const listActiveWork = manager.listActiveWork.bind(manager);
    vi.spyOn(manager, "listActiveWork").mockImplementation(() => {
      listingStarted();
      return listActiveWork();
    });
    const acquire = manager
      .acquire({ id: "project-failing", root: "/workspace/project-failing" })
      .then(() => {
        throw new Error("a runtime with no published address must not become ready");
      }, () => undefined);
    await launchedGate;

    const control = await startHostActiveWorkControl(
      "host-control-secret-which-is-long-enough",
      new ActiveWorkRegistry(),
      manager,
    );
    cleanups.push(() => control.close());
    const responsePromise = fetch(`${control.address}/v1/active-work`, {
      headers: {
        Authorization: "Bearer host-control-secret-which-is-long-enough",
      },
    });
    await listingStartedGate;
    releaseLaunch();

    const response = await responsePromise;
    expect(response.status).toBe(503);
    expect(probes).toBe(0);
    await acquire;
  });

  // case: S-226.4
  it("returns the unavailable response when runtime startup fails", async () => {
    let releaseLaunch!: () => void;
    let launched!: () => void;
    let listingStarted!: () => void;
    const launchGate = new Promise<void>((resolve) => {
      releaseLaunch = resolve;
    });
    const launchedGate = new Promise<void>((resolve) => {
      launched = resolve;
    });
    const listingStartedGate = new Promise<void>((resolve) => {
      listingStarted = resolve;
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
    const originalListActiveWork = manager.listActiveWork.bind(manager);
    vi.spyOn(manager, "listActiveWork").mockImplementation(() => {
      listingStarted();
      return originalListActiveWork();
    });
    const acquire = manager
      .acquire({
        id: "project-startup-failed",
        root: "/workspace/project-startup-failed",
      })
      .then(() => undefined, () => undefined);
    await launchedGate;

    const control = await startHostActiveWorkControl(
      "host-control-secret-which-is-long-enough",
      new ActiveWorkRegistry(),
      manager,
    );
    cleanups.push(() => control.close());
    const responsePromise = fetch(`${control.address}/v1/active-work`, {
      headers: {
        Authorization: "Bearer host-control-secret-which-is-long-enough",
      },
    });
    await listingStartedGate;
    releaseLaunch();

    const response = await responsePromise;
    expect(response.status).toBe(503);
    await acquire;
  });
});
