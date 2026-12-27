import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  engineOptions: undefined as Record<string, unknown> | undefined,
}));

vi.mock("@kb-labs/workflow-engine", () => ({
  DAEMON_LEASE_HEARTBEAT_INTERVAL_MS: 60_000,
  createDefaultSecretProvider: () => ({}),
  requireWorkflowProjectId: (id: string) => id,
  WorkflowRuntimeLeaseLostError: class extends Error {},
  WorkflowEngine: class {
    constructor(options: Record<string, unknown>) {
      mocks.engineOptions = options;
    }
    getStateStore() { return {}; }
    async recoverActivityApprovals() {}
    async deliverActivityApprovals() {}
    async dispose() {}
    async cleanupStaleRuns() {}
    async resumeInterruptedJobs() {}
    async reconcileChildInvocations() { return 0; }
    async renewDaemonLease() {}
    async reconcileAbandonedRuns() {}
  },
  WorkflowService: class {
    async listAll() { return []; }
  },
  WaitEventStore: class {},
}));

vi.mock("@kb-labs/core-runtime", () => ({
  requireProjectContext: (path: string) => path,
}));
vi.mock("@kb-labs/plugin-runtime", () => ({ makeAssemblyHook: () => ({}) }));
vi.mock("@kb-labs/shared-http", () => ({
  getListenOptions: () => ({}),
  publishTcpListenAddress: async () => {},
}));
vi.mock("@kb-labs/shared-daemon", () => ({ runService: vi.fn() }));
vi.mock("../project-workflow-admission.js", () => ({
  createProjectWorkflowAdmission: async () => ({ registrationId: "fixture-registration" }),
}));
vi.mock("../worker.js", () => ({
  createWorkflowWorker: async () => ({ start: async () => {}, stop: async () => {}, waitForDrain: async () => {} }),
}));
vi.mock("../job-broker.js", () => ({ JobBroker: class {} }));
vi.mock("../cron-scheduler.js", () => ({
  CronScheduler: class {
    async start() {}
    async stop() {}
  },
}));
vi.mock("../cron-discovery.js", () => ({
  CronDiscovery: class {
    async discoverAll() { return {}; }
  },
}));
vi.mock("../file-watcher.js", () => ({
  WorkflowFileWatcher: class {
    start() {}
    close() {}
  },
}));
vi.mock("../server.js", () => ({
  createServer: async () => ({
    listen: async () => {},
    close: async () => {},
    server: {
      address: () => ({ address: "127.0.0.1", family: "IPv4", port: 7778 }),
    },
  }),
}));

import { setup } from "../bootstrap.js";

describe("workflow analytics adapter wiring", () => {
  afterEach(() => {
    mocks.engineOptions = undefined;
  });

  // case: S-254.1, S-254.2
  it("provides platform analytics to the engine that emits run lifecycle events", async () => {
    const analytics = { track: vi.fn(async () => {}) };
    const logger = {
      info: vi.fn(), warn: vi.fn(), error: vi.fn(),
      forComponent() { return this; },
      forOperation() { return this; },
      with() { return this; },
    };
    const documentDatabase = {};
    const platform = {
      isConfigured: () => true,
      cache: {}, storage: {}, documentDatabase, eventBus: {}, analytics, snapshotManager: {},
    };
    const stop = await setup({
      platform,
      runtime: {
        catalog: { listPlugins: async () => [] },
        platformConfig: {},
        roots: { platformRoot: "/platform", sameLocation: true },
        startupReport: {
          applicationId: "workflow",
          kind: "service",
          status: "ready",
          durationMs: 0,
          configFound: false,
          sources: {},
          adapters: [],
        },
      },
      port: 7778,
      host: "127.0.0.1",
      projectRoot: "/registered/project",
      projectId: "prj_1234567890123456",
      platformRoot: "/platform",
      activeWork: { register: () => () => {} },
      logger,
    } as never);

    expect(mocks.engineOptions?.analytics).toBe(analytics);
    expect(mocks.engineOptions?.documentDatabase).toBe(documentDatabase);
    await stop();
  });
});
