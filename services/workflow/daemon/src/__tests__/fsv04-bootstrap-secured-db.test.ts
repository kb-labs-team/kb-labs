import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@kb-labs/workflow-engine', () => ({
  DAEMON_LEASE_HEARTBEAT_INTERVAL_MS: 60_000,
  createDefaultSecretProvider: () => ({}),
  requireWorkflowProjectId: (id: string) => id,
  WorkflowRuntimeLeaseLostError: class extends Error {},
  WorkflowEngine: class {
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

vi.mock('@kb-labs/core-runtime', () => ({
  requireProjectContext: (path: string) => path,
}));
vi.mock('@kb-labs/plugin-runtime', () => ({ makeAssemblyHook: () => ({}) }));
vi.mock('@kb-labs/shared-http', () => ({
  getListenOptions: () => ({}),
  publishTcpListenAddress: async () => {},
}));
vi.mock('@kb-labs/shared-daemon', () => ({ runService: vi.fn() }));
vi.mock('../project-workflow-admission.js', () => ({
  createProjectWorkflowAdmission: async () => ({ registrationId: 'fixture-registration' }),
}));
vi.mock('../worker.js', () => ({
  createWorkflowWorker: async () => ({ start: async () => {}, stop: async () => {}, waitForDrain: async () => {} }),
}));
vi.mock('../job-broker.js', () => ({ JobBroker: class {} }));
vi.mock('../cron-scheduler.js', () => ({
  CronScheduler: class {
    async start() {}
    async stop() {}
  },
}));
vi.mock('../cron-discovery.js', () => ({
  CronDiscovery: class {
    async discoverAll() { return {}; }
  },
}));
vi.mock('../file-watcher.js', () => ({
  WorkflowFileWatcher: class {
    start() {}
    close() {}
  },
}));
vi.mock('../server.js', () => ({
  createServer: async () => ({
    listen: async () => {},
    close: async () => {},
    server: {
      address: () => ({ address: '127.0.0.1', family: 'IPv4', port: 7778 }),
    },
  }),
}));

import { setup } from '../bootstrap.js';

describe('F-SV-04: workflow daemon bootstrap secured-mode DB fail-closed', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('throws on startup in secured mode when platform.documentDatabase is unavailable', async () => {
    vi.stubEnv('KB_SECURED_MODE', 'true');
    const logger = {
      info: vi.fn(), warn: vi.fn(), error: vi.fn(),
      forComponent() { return this; },
      forOperation() { return this; },
      with() { return this; },
    };
    const platform = {
      isConfigured: () => true,
      cache: {},
      storage: {},
      documentDatabase: undefined,
      eventBus: {},
      analytics: { track: vi.fn(async () => {}) },
      snapshotManager: {},
    };

    await expect(
      setup({
        platform,
        runtime: {
          catalog: { listPlugins: async () => [] },
          platformConfig: {},
          roots: { platformRoot: '/platform', sameLocation: true },
          startupReport: {
            applicationId: 'workflow',
            kind: 'service',
            status: 'ready',
            durationMs: 0,
            configFound: false,
            sources: {},
            adapters: [],
          },
        },
        port: 7778,
        host: '127.0.0.1',
        projectRoot: '/registered/project',
        projectId: 'prj_1234567890123456',
        platformRoot: '/platform',
        activeWork: { register: () => () => {} },
        logger,
      } as never),
    ).rejects.toThrow(/documentDatabase/i);
  });
});
