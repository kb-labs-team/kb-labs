import Fastify from "fastify";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSIONS, pluginAccessPermissionId } from "@kb-labs/core-contracts";
import {
  InMemoryCache,
  InMemoryEventBus,
  InMemoryStorage,
  createInMemoryDocumentDatabase,
} from "@kb-labs/core-platform/inmemory";
import { NoOpLogger } from "@kb-labs/core-platform/noop";
import { forwardedIdentityHeaders } from "@kb-labs/gateway-contracts";
import type { IEntityRegistry, ManifestV3, WorkflowHandlerDecl } from "@kb-labs/plugin-contracts";
import type { ExecutionBackend, ExecutionRequest } from "@kb-labs/plugin-execution";
import type { WorkflowRun } from "@kb-labs/workflow-contracts";
import { WorkflowEngine, WaitEventStore, WorkflowService, createDefaultSecretProvider } from "@kb-labs/workflow-engine";
import { registerApprovalsAPI } from "../api/approvals-api.js";
import { registerAutomationsAPI } from "../api/automations-api.js";
import type { WorkflowHostService } from "../host/workflow-host-service.js";
import type { OperationObserver } from "@kb-labs/shared-http";
import {
  createWorkflowDaemonRbacDeps,
  syncWorkflowRbacPluginCatalog,
  type WorkflowDaemonRbacDeps,
} from "../rbac-deps.js";
import { createWorkflowWorker, settleWaitEventStep, type WorkflowWorker } from "../worker.js";

const INTERNAL_SECRET = "s431-workflow-internal-secret";
const TENANT_ID = "tenant-s431";
const PROJECT_ID = "proj-s431-alpha";
const PLUGIN_ID = "@acme/ci-repair";
const NOW = 1_750_000_000_000;

const workflowHandlers: Array<WorkflowHandlerDecl & { requiredPermissions?: readonly string[] }> = [
  {
    id: "repair-step",
    handler: "./dist/workflows/repair.js",
    requiredPermissions: ["repair"],
  },
];

const ciRepairManifest: ManifestV3 = {
  schema: "kb.plugin/3",
  id: PLUGIN_ID,
  version: "1.0.0",
  display: { name: "CI Repair" },
  rbac: {
    permissions: [
      { id: "repair", title: "Repair CI", defaultGrant: "none" },
    ],
  },
  workflows: {
    handlers: workflowHandlers,
  },
};

function createStubEntityRegistry(): IEntityRegistry {
  const snapshot = {
    manifests: [
      {
        pluginId: PLUGIN_ID,
        manifest: ciRepairManifest,
        pluginRoot: "/plugins/ci-repair",
        source: { kind: "local" as const, path: "/plugins/ci-repair" },
        discoveredAt: new Date(NOW).toISOString(),
      },
    ],
    diagnostics: [],
  };
  return {
    snapshot: () => snapshot as unknown as ReturnType<IEntityRegistry["snapshot"]>,
    listPlugins: async () => [{ id: PLUGIN_ID, version: "1.0.0" }] as Awaited<ReturnType<IEntityRegistry["listPlugins"]>>,
    refresh: async () => undefined,
    onChange: () => () => undefined,
    discoveryObservationFingerprinter: () => () => "fp-s431",
  } as unknown as IEntityRegistry;
}

async function waitForTerminalRun(engine: WorkflowEngine, runId: string, timeoutMs = 6000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await engine.getRun(runId);
    if (run && (run.status === "success" || run.status === "failed" || run.status === "cancelled")) {
      return run;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for run ${runId} to reach terminal status`);
}

describe("ADR-0071 ExecutionAuthority continuity, builtin:shell containment, and automation approval continuation", () => {
  let workspaceRoot: string;
  let docs: ReturnType<typeof createInMemoryDocumentDatabase>;
  let rbac: WorkflowDaemonRbacDeps;
  let waitEventStore: WaitEventStore;
  let engine: WorkflowEngine;
  let worker: WorkflowWorker | undefined;
  let executedRequests: ExecutionRequest[];
  let workflowService: WorkflowService;
  let cliApi: IEntityRegistry;
  let executionBackend: ExecutionBackend;

  beforeEach(async () => {
    vi.stubEnv("GATEWAY_INTERNAL_SECRET", INTERNAL_SECRET);
    vi.stubEnv("KB_SECURED_MODE", "true");

    workspaceRoot = await mkdtemp(join(tmpdir(), "kb-wf-s431-"));
    docs = createInMemoryDocumentDatabase();
    const eventBus = new InMemoryEventBus();
    const cache = new InMemoryCache();
    const storage = new InMemoryStorage();
    const logger = new NoOpLogger();

    rbac = createWorkflowDaemonRbacDeps(docs, eventBus, {
      defaultTenantId: TENANT_ID,
      localMode: false,
    });
    waitEventStore = new WaitEventStore(docs);
    cliApi = createStubEntityRegistry();
    await rbac.policyRevisions.initializeForNewTenant(TENANT_ID);
    await rbac.roles.ensureBuiltInRoles(TENANT_ID);
    await syncWorkflowRbacPluginCatalog(rbac, cliApi, TENANT_ID);

    workflowService = new WorkflowService({
      cliApi,
      platform: { getAdapter: () => undefined } as never,
      workspaceRoot,
    });
    vi.spyOn(workflowService, "get").mockImplementation(async (id: string) => {
      if (id === "wf-child-repair") {
        return {
          id: "wf-child-repair",
          name: "Child Repair Workflow",
          version: "1.0.0",
          source: "standalone",
          status: "active",
          input: {
            name: "Child Repair Workflow",
            version: "1.0.0",
            on: { manual: true },
            jobs: {
              repair: {
                runsOn: "local",
                steps: [
                  {
                    id: "s-repair",
                    name: "Run Repair",
                    uses: `plugin:${PLUGIN_ID}/repair-step`,
                  },
                ],
              },
            },
          },
        } as never;
      }
      return null;
    });

    executedRequests = [];
    executionBackend = {
      executionMode: "in-process",
      execute: vi.fn(async (req: ExecutionRequest) => {
        executedRequests.push(req);
        return {
          ok: true,
          data: { ok: true, caller: req.descriptor.caller },
          executionTimeMs: 1,
        };
      }),
    } as unknown as ExecutionBackend;

    engine = new WorkflowEngine({
      cache,
      storage,
      documentDatabase: docs,
      events: eventBus,
      logger,
      secretProvider: createDefaultSecretProvider(),
      workspaceRoot,
      projectId: PROJECT_ID,
    });

    worker = await createWorkflowWorker({
      engine,
      secretProvider: createDefaultSecretProvider(),
      cliApi,
      workflowService,
      logger,
      platform: {
        executionBackend,
        hasExecutionBackend: true,
        documentDatabase: docs,
        getAdapter: () => undefined,
      },
      workspaceRoot,
      projectRoot: workspaceRoot,
      projectId: PROJECT_ID,
      concurrency: 1,
      rbac,
      waitEventStore,
    });
    void worker.start();
  });

  afterEach(async () => {
    if (worker) {
      await worker.stop();
      await worker.waitForDrain();
      worker = undefined;
    }
    if (engine) {
      await engine.dispose();
    }
    vi.unstubAllEnvs();
    await rm(workspaceRoot, { recursive: true, force: true });
  });

  // case: S-440.3
  it("propagates ExecutionAuthority and correlationId from webhook- and event-originated parent runs to child workflows", async () => {
    for (const trigger of ["webhook", "event"] as const) {
      executedRequests = [];
      const automationId = `auto-${trigger}-repair`;
      const grant = await rbac.automationGrants.upsertGrant({
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        automationId,
        trigger,
        allowedPluginIds: [PLUGIN_ID],
        allowedPermissions: [
          pluginAccessPermissionId(PLUGIN_ID),
          `plugin:${PLUGIN_ID}:repair`,
        ],
        configuredByUserId: "usr-admin",
      });

      const correlationId = `corr-${trigger}-123`;
      const eventId = `evt-${trigger}-456`;
      const deliveryId = `dlv-${trigger}-789`;

      const parentSpec = {
        name: `Parent ${trigger} workflow`,
        version: "1.0.0",
        on: { manual: true as const },
        jobs: {
          dispatch: {
            runsOn: "local" as const,
            steps: [
              {
                id: "call-child",
                name: "Invoke Child",
                uses: "workflow:workspace:wf-child-repair",
              },
            ],
          },
        },
      };

      const parentRun = await engine.runFromInline(parentSpec, {
        activityTenantId: TENANT_ID,
        trigger: { type: trigger },
        metadata: {
          workflowId: `wf-parent-${trigger}`,
          executionAuthority: {
            kind: "automation",
            grantId: grant.grantId,
            automationId,
            trigger,
          },
          correlationId,
          eventId,
          deliveryId,
        },
      });

      const finishedParent = await waitForTerminalRun(engine, parentRun.id);
      expect(finishedParent.status).toBe("success");

      const childRunId = finishedParent.jobs[0]?.steps[0]?.metadata?.childRunId as string | undefined;
      expect(childRunId).toBeTruthy();

      const childRun = await engine.getRun(childRunId!);
      expect(childRun?.status).toBe("success");
      expect(childRun?.metadata).toMatchObject({
        executionAuthority: {
          kind: "automation",
          grantId: grant.grantId,
          automationId,
          trigger,
        },
        correlationId,
        eventId,
        deliveryId,
      });

      expect(executedRequests).toHaveLength(1);
      expect(executedRequests[0]?.descriptor).toMatchObject({
        requestId: correlationId,
        traceId: correlationId,
      });
      expect(executedRequests[0]?.descriptor.caller).toMatchObject({
        authenticated: true,
        principalType: "automation",
        principalId: `automation:${PROJECT_ID}:${automationId}`,
        projectId: PROJECT_ID,
      });
    }
  });

  // case: S-440.4
  it("enforces deny-by-default builtin:shell containment for automation runs", async () => {
    const noShellGrant = await rbac.automationGrants.upsertGrant({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      automationId: "auto-no-shell",
      trigger: "webhook",
      allowedPluginIds: [PLUGIN_ID],
      allowedPermissions: [pluginAccessPermissionId(PLUGIN_ID)],
      configuredByUserId: "usr-admin",
    });

    const shellSpec = (command: string) => ({
      name: "Shell Containment Check",
      version: "1.0.0",
      on: { manual: true as const },
      jobs: {
        main: {
          runsOn: "local" as const,
          steps: [
            {
              id: "sh-1",
              name: "Run Shell",
              uses: "builtin:shell" as const,
              with: { command },
            },
          ],
        },
      },
    });

    // 1. Without explicit shell grant -> fails closed with KB_AUTH_FORBIDDEN
    const deniedNoGrant = await engine.runFromInline(shellSpec("pnpm test"), {
      activityTenantId: TENANT_ID,
      trigger: { type: "webhook" },
      metadata: {
        workflowId: "wf-shell-denied",
        executionAuthority: {
          kind: "automation",
          grantId: noShellGrant.grantId,
          automationId: "auto-no-shell",
          trigger: "webhook",
        },
      },
    });
    const finishedNoGrant = await waitForTerminalRun(engine, deniedNoGrant.id);
    expect(finishedNoGrant.status).toBe("failed");
    expect(finishedNoGrant.jobs[0]?.steps[0]?.error?.code).toBe("KB_AUTH_FORBIDDEN");
    expect(executedRequests).toHaveLength(0);

    // 2. With explicit sandbox shell allowlist on an in-process daemon -> fails closed with WORKFLOW_SHELL_SANDBOX_REQUIRED
    const shellGrant = await rbac.automationGrants.upsertGrant({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      automationId: "auto-sandbox-shell",
      trigger: "event",
      allowedPluginIds: [],
      allowedPermissions: [],
      shell: { allow: ["pnpm test"], runtime: "sandbox" },
      configuredByUserId: "usr-admin",
    });

    const hostBlockedRun = await engine.runFromInline(shellSpec("pnpm test"), {
      activityTenantId: TENANT_ID,
      trigger: { type: "event" },
      metadata: {
        workflowId: "wf-shell-host-blocked",
        correlationId: "corr-shell-blocked",
        executionAuthority: {
          kind: "automation",
          grantId: shellGrant.grantId,
          automationId: "auto-sandbox-shell",
          trigger: "event",
        },
      },
    });
    const finishedHostBlocked = await waitForTerminalRun(engine, hostBlockedRun.id);
    expect(finishedHostBlocked.status).toBe("failed");
    expect(finishedHostBlocked.jobs[0]?.steps[0]?.error?.code).toBe("WORKFLOW_SHELL_SANDBOX_REQUIRED");
    expect(executedRequests).toHaveLength(0);

    // 3. With explicit sandbox shell allowlist AND isolated sandbox target environment -> allowed
    const isolatedShellSpec = (command: string) => ({
      name: "Isolated Shell Containment Check",
      version: "1.0.0",
      on: { manual: true as const },
      jobs: {
        main: {
          runsOn: "sandbox" as const,
          target: { environmentId: "env-sandbox-1" },
          steps: [
            {
              id: "sh-1",
              name: "Run Shell",
              uses: "builtin:shell" as const,
              with: { command },
            },
          ],
        },
      },
    });

    const allowedRun = await engine.runFromInline(isolatedShellSpec("pnpm test"), {
      activityTenantId: TENANT_ID,
      trigger: { type: "event" },
      metadata: {
        workflowId: "wf-shell-allowed",
        correlationId: "corr-shell-1",
        executionAuthority: {
          kind: "automation",
          grantId: shellGrant.grantId,
          automationId: "auto-sandbox-shell",
          trigger: "event",
        },
      },
    });
    const finishedAllowed = await waitForTerminalRun(engine, allowedRun.id);
    expect(finishedAllowed.status).toBe("success");
    expect(executedRequests).toHaveLength(1);
    expect(executedRequests[0]?.descriptor).toMatchObject({
      requestId: "corr-shell-1",
      traceId: "corr-shell-1",
    });

    const allowedPrefixRun = await engine.runFromInline(isolatedShellSpec("pnpm test --filter @acme/pkg"), {
      activityTenantId: TENANT_ID,
      trigger: { type: "event" },
      metadata: {
        workflowId: "wf-shell-allowed-prefix",
        executionAuthority: {
          kind: "automation",
          grantId: shellGrant.grantId,
          automationId: "auto-sandbox-shell",
          trigger: "event",
        },
      },
    });
    const finishedAllowedPrefix = await waitForTerminalRun(engine, allowedPrefixRun.id);
    expect(finishedAllowedPrefix.status).toBe("success");
    expect(executedRequests).toHaveLength(2);

    for (const disallowedCmd of ["rm -rf /", "pnpm test && rm -rf /"]) {
      const deniedCmdRun = await engine.runFromInline(isolatedShellSpec(disallowedCmd), {
        activityTenantId: TENANT_ID,
        trigger: { type: "event" },
        metadata: {
          workflowId: "wf-shell-disallowed",
          executionAuthority: {
            kind: "automation",
            grantId: shellGrant.grantId,
            automationId: "auto-sandbox-shell",
            trigger: "event",
          },
        },
      });
      const finishedDisallowed = await waitForTerminalRun(engine, deniedCmdRun.id);
      expect(finishedDisallowed.status).toBe("failed");
      expect(finishedDisallowed.jobs[0]?.steps[0]?.error?.code).toBe("KB_AUTH_FORBIDDEN");
    }
    expect(executedRequests).toHaveLength(2);
  });

  // case: S-441.5
  it("revalidates live AutomationGrant for >24h approval continuation and fails closed after revocation", async () => {
    const grant = await rbac.automationGrants.upsertGrant({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      automationId: "auto-marketplace-review",
      trigger: "event",
      allowedPluginIds: [PLUGIN_ID],
      allowedPermissions: [
        PERMISSIONS.WORKFLOWS_WRITE,
        pluginAccessPermissionId(PLUGIN_ID),
        `plugin:${PLUGIN_ID}:repair`,
      ],
      configuredByUserId: "usr-admin",
    });

    let clockNow = NOW;
    const pausedRun = {
      id: "run-s432-5",
      tenantId: TENANT_ID,
      activityTenantId: TENANT_ID,
      status: "waiting_approval",
      trigger: { type: "event" },
      metadata: {
        workflowId: "wf-marketplace-review",
        tenantId: TENANT_ID,
        executionAuthority: {
          kind: "automation",
          grantId: grant.grantId,
          automationId: "auto-marketplace-review",
          trigger: "event",
        },
        requiredPermissions: [`plugin:${PLUGIN_ID}:repair`],
      },
      jobs: [
        {
          id: "run-s432-5:job-review",
          status: "waiting_approval",
          steps: [
            {
              id: "step-approve",
              name: "Approve Promotion",
              status: "waiting_approval",
              startedAt: new Date(NOW).toISOString(),
              spec: {
                id: "approve-promotion",
                uses: "builtin:approval",
                with: { message: "Promote candidate to stable" },
              },
            },
          ],
        },
      ],
    } as unknown as WorkflowRun;

    const mockEngine = {
      getRun: vi.fn(async (id: string) => (id === pausedRun.id ? pausedRun : null)),
      answerActivityApproval: vi.fn(async () => true),
      resolveApproval: vi.fn(async () => {}),
    };
    const mockHostService = {
      getRun: vi.fn(async (id: string) => (id === pausedRun.id ? pausedRun : null)),
    } as unknown as WorkflowHostService;
    const mockObservability = {
      observeOperation: async <T>(_op: string, fn: () => Promise<T>) => fn(),
    } as unknown as OperationObserver;

    const logger = new NoOpLogger();
    const server = Fastify({ logger: false });
    registerApprovalsAPI({
      server,
      hostService: mockHostService,
      engine: mockEngine as unknown as WorkflowEngine,
      logger,
      observability: mockObservability,
      projectId: PROJECT_ID,
      rbac,
      now: () => clockNow,
    });
    await server.ready();

    // Advance controlled clock past 24h long-pause continuation threshold
    clockNow = NOW + 25 * 60 * 60 * 1000;

    const operatorHeaders = forwardedIdentityHeaders(
      {
        type: "user",
        source: "browser-session",
        assurance: "browser-operator",
        userId: "usr-operator",
        namespaceId: TENANT_ID,
        projectId: PROJECT_ID,
        tier: "pro",
        permissions: [PERMISSIONS.WORKFLOWS_READ, PERMISSIONS.WORKFLOWS_WRITE],
      },
      INTERNAL_SECRET,
    );

    try {
      // 1. Live valid AutomationGrant -> approval continuation succeeds
      const okRes = await server.inject({
        method: "POST",
        url: "/api/v1/runs/run-s432-5/approvals/resolve",
        headers: operatorHeaders,
        payload: {
          jobId: "run-s432-5:job-review",
          stepId: "step-approve",
          action: "approve",
        },
      });
      expect(okRes.statusCode).toBe(200);
      expect(mockEngine.answerActivityApproval).toHaveBeenCalledTimes(1);

      // 2. Revoke/delete the AutomationGrant -> fails closed with KB_AUTH_FORBIDDEN
      await rbac.automationGrants.deleteGrant(TENANT_ID, grant.grantId);
      rbac.pdp.clearCaches();

      const revokedRes = await server.inject({
        method: "POST",
        url: "/api/v1/runs/run-s432-5/approvals/resolve",
        headers: operatorHeaders,
        payload: {
          jobId: "run-s432-5:job-review",
          stepId: "step-approve",
          action: "approve",
        },
      });
      expect(revokedRes.statusCode).toBe(403);
      expect(revokedRes.json().error.code).toBe("KB_AUTH_FORBIDDEN");
      expect(mockEngine.answerActivityApproval).toHaveBeenCalledTimes(1);
      expect(mockEngine.resolveApproval).not.toHaveBeenCalled();
    } finally {
      await server.close();
    }
  });

  // case: S-440.4
  it("denies autonomous builtin:shell in local mode (isSecured: false, rbac: undefined) and propagates sandboxRequired when explicitly granted", async () => {
    vi.stubEnv("KB_DEPLOYMENT_MODE", "local");
    vi.stubEnv("KB_SECURED_MODE", "false");
    vi.stubEnv("GATEWAY_INTERNAL_SECRET", "");

    // Swap out the secured worker for a local-mode worker without rbac
    if (worker) {
      await worker.stop();
      await worker.waitForDrain();
      worker = undefined;
    }

    const localNoRbacWorker = await createWorkflowWorker({
      engine,
      secretProvider: createDefaultSecretProvider(),
      cliApi,
      workflowService,
      logger: new NoOpLogger(),
      platform: {
        executionBackend,
        hasExecutionBackend: true,
        documentDatabase: docs,
        getAdapter: () => undefined,
      },
      workspaceRoot,
      projectRoot: workspaceRoot,
      projectId: PROJECT_ID,
      concurrency: 1,
    });
    worker = localNoRbacWorker;
    void worker.start();

    const shellSpec = (command: string) => ({
      name: "Local Mode Shell Check",
      version: "1.0.0",
      on: { manual: true as const },
      jobs: {
        main: {
          runsOn: "local" as const,
          steps: [
            {
              id: "sh-local",
              name: "Run Shell",
              uses: "builtin:shell" as const,
              with: { command },
            },
          ],
        },
      },
    });

    const deniedNoRbac = await engine.runFromInline(shellSpec("pnpm test"), {
      activityTenantId: TENANT_ID,
      trigger: { type: "event" },
      metadata: {
        workflowId: "wf-local-shell-denied",
        executionAuthority: {
          kind: "automation",
          grantId: "grant-missing",
          automationId: "auto-local",
          trigger: "event",
        },
      },
    });
    const finishedDeniedNoRbac = await waitForTerminalRun(engine, deniedNoRbac.id);
    expect(finishedDeniedNoRbac.status).toBe("failed");
    expect(finishedDeniedNoRbac.jobs[0]?.steps[0]?.error?.code).toBe("KB_AUTH_FORBIDDEN");
    expect(executedRequests).toHaveLength(0);

    // Local mode WITH rbac but grant lacks runtime: 'sandbox' -> still denied
    await worker.stop();
    await worker.waitForDrain();
    worker = await createWorkflowWorker({
      engine,
      secretProvider: createDefaultSecretProvider(),
      cliApi,
      workflowService,
      logger: new NoOpLogger(),
      platform: {
        executionBackend,
        hasExecutionBackend: true,
        documentDatabase: docs,
        getAdapter: () => undefined,
      },
      workspaceRoot,
      projectRoot: workspaceRoot,
      projectId: PROJECT_ID,
      concurrency: 1,
      rbac,
    });
    void worker.start();

    const noRuntimeGrant = await rbac.automationGrants.upsertGrant({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      automationId: "auto-local-no-sandbox",
      trigger: "event",
      allowedPluginIds: [],
      allowedPermissions: [],
      shell: { allow: ["pnpm test"] },
      configuredByUserId: "usr-admin",
    });
    const deniedNoRuntime = await engine.runFromInline(shellSpec("pnpm test"), {
      activityTenantId: TENANT_ID,
      trigger: { type: "event" },
      metadata: {
        workflowId: "wf-local-shell-no-runtime",
        executionAuthority: {
          kind: "automation",
          grantId: noRuntimeGrant.grantId,
          automationId: "auto-local-no-sandbox",
          trigger: "event",
        },
      },
    });
    const finishedDeniedNoRuntime = await waitForTerminalRun(engine, deniedNoRuntime.id);
    expect(finishedDeniedNoRuntime.status).toBe("failed");
    expect(finishedDeniedNoRuntime.jobs[0]?.steps[0]?.error?.code).toBe("KB_AUTH_FORBIDDEN");
    expect(executedRequests).toHaveLength(0);

    // Local mode WITH rbac AND explicit sandbox shell grant on in-process daemon -> fails closed with WORKFLOW_SHELL_SANDBOX_REQUIRED
    const sandboxGrant = await rbac.automationGrants.upsertGrant({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      automationId: "auto-local-sandbox",
      trigger: "event",
      allowedPluginIds: [],
      allowedPermissions: [],
      shell: { allow: ["pnpm test"], runtime: "sandbox" },
      configuredByUserId: "usr-admin",
    });
    const blockedLocalHost = await engine.runFromInline(shellSpec("pnpm test"), {
      activityTenantId: TENANT_ID,
      trigger: { type: "event" },
      metadata: {
        workflowId: "wf-local-shell-host-blocked",
        executionAuthority: {
          kind: "automation",
          grantId: sandboxGrant.grantId,
          automationId: "auto-local-sandbox",
          trigger: "event",
        },
      },
    });
    const finishedBlockedLocalHost = await waitForTerminalRun(engine, blockedLocalHost.id);
    expect(finishedBlockedLocalHost.status).toBe("failed");
    expect(finishedBlockedLocalHost.jobs[0]?.steps[0]?.error?.code).toBe("WORKFLOW_SHELL_SANDBOX_REQUIRED");
    expect(executedRequests).toHaveLength(0);

    // Local mode WITH rbac AND explicit sandbox shell grant AND isolated target -> allowed with sandboxRequired: true
    const allowedLocal = await engine.runFromInline(
      {
        name: "Local Mode Isolated Shell Check",
        version: "1.0.0",
        on: { manual: true as const },
        jobs: {
          main: {
            runsOn: "sandbox" as const,
            target: { environmentId: "env-sandbox-local" },
            steps: [
              {
                id: "sh-local",
                name: "Run Shell",
                uses: "builtin:shell" as const,
                with: { command: "pnpm test" },
              },
            ],
          },
        },
      },
      {
        activityTenantId: TENANT_ID,
        trigger: { type: "event" },
        metadata: {
          workflowId: "wf-local-shell-allowed",
          executionAuthority: {
            kind: "automation",
            grantId: sandboxGrant.grantId,
            automationId: "auto-local-sandbox",
            trigger: "event",
          },
        },
      },
    );
    const finishedAllowedLocal = await waitForTerminalRun(engine, allowedLocal.id);
    expect(finishedAllowedLocal.status).toBe("success");
    expect(finishedAllowedLocal.jobs[0]?.steps[0]?.metadata?.sandboxRequired).toBe(true);
    expect(executedRequests).toHaveLength(1);
    expect(
      (executedRequests[0]?.input as { env?: Record<string, string> } | undefined)?.env
        ?.KB_SANDBOX_REQUIRED,
    ).toBe("true");
  });

  // case: S-440.3
  it("POST /api/v1/automations/submit constructs authoritative automation ExecutionAuthority and creates a real run", async () => {
    const grant = await rbac.automationGrants.upsertGrant({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      automationId: "auto-submit-test",
      trigger: "webhook",
      allowedPluginIds: [PLUGIN_ID],
      allowedPermissions: [
        pluginAccessPermissionId(PLUGIN_ID),
        `plugin:${PLUGIN_ID}:repair`,
      ],
      configuredByUserId: "usr-admin",
    });

    const server = Fastify({ logger: false });
    registerAutomationsAPI({
      server,
      projectId: PROJECT_ID,
      rbac,
      engine,
      workflowService,
      waitEventStore,
      onWaitMatched: async (item) => {
        const settled = await settleWaitEventStep({
          engine,
          runId: item.runId,
          stepId: item.stepId,
          waitId: item.waitId,
          output: item.output,
        });
        if (settled) {
          await waitEventStore.confirmSettled(item.waitId, item.revision);
        }
      },
    });
    await server.ready();

    try {
      const submitRes = await server.inject({
        method: "POST",
        url: "/api/v1/automations/submit",
        headers: forwardedIdentityHeaders(undefined, INTERNAL_SECRET),
        payload: {
          workflowId: "wf-child-repair",
          trigger: "webhook",
          grantId: grant.grantId,
          automationId: "auto-submit-test",
          tenantId: TENANT_ID,
          projectId: PROJECT_ID,
          correlationId: "corr-submit-1",
          eventId: "evt-submit-1",
          deliveryId: "dlv-submit-1",
          idempotencyKey: "idem-submit-1",
          inputs: { ref: "main" },
          // Attempt to spoof interactive authority — must be ignored
          executionAuthority: { kind: "interactive" },
        },
      });
      expect(submitRes.statusCode).toBe(201);
      const submitBody = submitRes.json() as {
        ok: boolean;
        runId: string;
        status: string;
        deduplicated?: boolean;
      };
      expect(submitBody.ok).toBe(true);
      expect(submitBody.runId).toBeTruthy();

      const run = await engine.getRun(submitBody.runId);
      expect(run?.metadata).toMatchObject({
        workflowId: "wf-child-repair",
        executionAuthority: {
          kind: "automation",
          grantId: grant.grantId,
          automationId: "auto-submit-test",
          trigger: "webhook",
        },
        correlationId: "corr-submit-1",
        eventId: "evt-submit-1",
        deliveryId: "dlv-submit-1",
      });

      const finished = await waitForTerminalRun(engine, submitBody.runId);
      expect(finished.status).toBe("success");

      // Duplicate submission with same idempotencyKey returns deduplicated runId
      const dupRes = await server.inject({
        method: "POST",
        url: "/api/v1/automations/submit",
        headers: forwardedIdentityHeaders(undefined, INTERNAL_SECRET),
        payload: {
          workflowId: "wf-child-repair",
          trigger: "webhook",
          grantId: grant.grantId,
          automationId: "auto-submit-test",
          tenantId: TENANT_ID,
          projectId: PROJECT_ID,
          idempotencyKey: "idem-submit-1",
        },
      });
      expect(dupRes.statusCode).toBe(201);
      expect(dupRes.json()).toMatchObject({
        ok: true,
        runId: submitBody.runId,
        deduplicated: true,
      });
    } finally {
      await server.close();
    }
  });

  // case: S-440.6
  it("POST /api/v1/events/wait-deliver settles a parked builtin:wait-event step and resumes the workflow run", async () => {
    const server = Fastify({ logger: false });
    registerAutomationsAPI({
      server,
      projectId: PROJECT_ID,
      rbac,
      engine,
      workflowService,
      waitEventStore,
      onWaitMatched: async (item) => {
        const settled = await settleWaitEventStep({
          engine,
          runId: item.runId,
          stepId: item.stepId,
          waitId: item.waitId,
          output: item.output,
        });
        if (settled) {
          await waitEventStore.confirmSettled(item.waitId, item.revision);
        }
      },
    });
    await server.ready();

    try {
      const waitRun = await engine.runFromInline(
        {
          name: "Wait Event Resume Flow",
          version: "1.0.0",
          on: { manual: true as const },
          jobs: {
            wait: {
              runsOn: "local" as const,
              steps: [
                {
                  id: "await-ci",
                  name: "Wait for CI check suite",
                  uses: "builtin:wait-event" as const,
                  with: {
                    event: "ci.check_suite.completed",
                    correlationKey: "sha-abc123",
                    timeoutMs: 60_000,
                    match: { conclusion: "success" },
                  },
                },
              ],
            },
          },
        },
        {
          activityTenantId: TENANT_ID,
          trigger: { type: "event" },
          metadata: { workflowId: "wf-wait-event" },
        },
      );

      // Wait until the worker parks the step in waiting_child and registers the durable wait
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const current = await engine.getRun(waitRun.id);
        const step = current?.jobs[0]?.steps[0];
        if (step?.status === "waiting_child" && step.metadata?.waitId) {
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      const parked = await engine.getRun(waitRun.id);
      expect(parked?.jobs[0]?.steps[0]?.status).toBe("waiting_child");
      expect(parked?.jobs[0]?.steps[0]?.metadata?.waitReason).toBe("wait-event");

      const deliverRes = await server.inject({
        method: "POST",
        url: "/api/v1/events/wait-deliver",
        headers: forwardedIdentityHeaders(undefined, INTERNAL_SECRET),
        payload: {
          tenantId: TENANT_ID,
          projectId: PROJECT_ID,
          eventType: "ci.check_suite.completed",
          correlationKey: "sha-abc123",
          eventId: "evt-ci-done-1",
          payload: { conclusion: "success", suiteId: 42 },
        },
      });
      expect(deliverRes.statusCode).toBe(200);
      expect(deliverRes.json()).toMatchObject({
        ok: true,
        matched: 1,
        resumedRunIds: [waitRun.id],
      });

      const finished = await waitForTerminalRun(engine, waitRun.id);
      expect(finished.status).toBe("success");
      expect(finished.jobs[0]?.steps[0]?.outputs).toMatchObject({
        matched: true,
        timedOut: false,
        eventId: "evt-ci-done-1",
        eventType: "ci.check_suite.completed",
        payload: { conclusion: "success", suiteId: 42 },
      });
      const waitId = finished.jobs[0]?.steps[0]?.metadata?.waitId as string;
      expect((await waitEventStore.getWait(waitId))?.status).toBe("matched");
    } finally {
      await server.close();
    }
  });

  // case: S-442.2
  it("POST /api/v1/automations/submit validates eventData/causation fields and routes concurrency policies through engine.submitAutomation", async () => {
    const grant = await rbac.automationGrants.upsertGrant({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      automationId: "auto-v201",
      trigger: "event",
      allowedPluginIds: [PLUGIN_ID],
      allowedPermissions: [
        pluginAccessPermissionId(PLUGIN_ID),
        `plugin:${PLUGIN_ID}:repair`,
      ],
      configuredByUserId: "usr-admin",
    });

    const server = Fastify({ logger: false });
    registerAutomationsAPI({
      server,
      projectId: PROJECT_ID,
      rbac,
      engine,
      workflowService,
      waitEventStore,
    });
    await server.ready();

    let releaseExecution!: () => void;
    const executionGate = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const origExecute = executionBackend.execute;
    vi.spyOn(executionBackend, "execute").mockImplementationOnce(async (req: ExecutionRequest) => {
      await executionGate;
      return origExecute(req);
    });

    try {
      const headers = forwardedIdentityHeaders(undefined, INTERNAL_SECRET);

      const badEventData = await server.inject({
        method: "POST",
        url: "/api/v1/automations/submit",
        headers,
        payload: {
          workflowId: "wf-child-repair",
          trigger: "event",
          grantId: grant.grantId,
          automationId: "auto-v201",
          eventData: ["not", "an", "object"],
        },
      });
      expect(badEventData.statusCode).toBe(400);

      const badDepth = await server.inject({
        method: "POST",
        url: "/api/v1/automations/submit",
        headers,
        payload: {
          workflowId: "wf-child-repair",
          trigger: "event",
          grantId: grant.grantId,
          automationId: "auto-v201",
          causationDepth: -1,
        },
      });
      expect(badDepth.statusCode).toBe(400);

      const admittedRes = await server.inject({
        method: "POST",
        url: "/api/v1/automations/submit",
        headers,
        payload: {
          workflowId: "wf-child-repair",
          trigger: "event",
          grantId: grant.grantId,
          automationId: "auto-v201",
          eventData: { branch: "main", sha: "deadbeef" },
          causationId: "cause-1",
          causationDepth: 2,
          trustedRef: "refs/heads/main",
          sourceRef: "github:acme/repo",
          idempotencyKey: "v201-idem-1",
          concurrencyKey: "v201-group",
          concurrencyPolicy: "skip",
        },
      });
      expect(admittedRes.statusCode).toBe(201);
      const admittedBody = admittedRes.json() as {
        ok: boolean;
        runId: string;
        status: string;
        deduplicated: boolean;
      };
      expect(admittedBody.status).toBe("admitted");
      expect(admittedBody.deduplicated).toBe(false);

      const run = await engine.getRun(admittedBody.runId);
      expect(run?.trigger.data).toEqual({ branch: "main", sha: "deadbeef" });
      expect(run?.metadata).toMatchObject({
        causationId: "cause-1",
        causationDepth: 2,
        trustedRef: "refs/heads/main",
        sourceRef: "github:acme/repo",
      });

      const suppressedRes = await server.inject({
        method: "POST",
        url: "/api/v1/automations/submit",
        headers,
        payload: {
          workflowId: "wf-child-repair",
          trigger: "event",
          grantId: grant.grantId,
          automationId: "auto-v201",
          idempotencyKey: "v201-idem-2",
          concurrencyKey: "v201-group",
          concurrencyPolicy: "skip",
        },
      });
      expect(suppressedRes.statusCode).toBe(201);
      expect(suppressedRes.json()).toMatchObject({
        ok: true,
        runId: admittedBody.runId,
        status: "suppressed",
        deduplicated: true,
        reason: "concurrency_skip",
      });

      const conflictRes = await server.inject({
        method: "POST",
        url: "/api/v1/automations/submit",
        headers,
        payload: {
          workflowId: "wf-child-repair",
          trigger: "event",
          grantId: grant.grantId,
          automationId: "auto-v201",
          idempotencyKey: "v201-idem-3",
          concurrencyKey: "v201-group",
          concurrencyPolicy: "error",
        },
      });
      expect(conflictRes.statusCode).toBe(409);

      releaseExecution();
      await waitForTerminalRun(engine, admittedBody.runId);
    } finally {
      releaseExecution();
      await server.close();
    }
  });

  // probe: S-442.4, P0-5-A
  it("worker registers builtin:wait-event in waiting state, parks job/step, then fetches pre-arrival events through deliverEvent", async () => {
    const callOrder: string[] = [];
    const origRegister = waitEventStore.registerWait.bind(waitEventStore);
    const origDeliver = waitEventStore.deliverEvent.bind(waitEventStore);
    const origConfirm = waitEventStore.confirmSettled.bind(waitEventStore);

    vi.spyOn(waitEventStore, "registerWait").mockImplementation(async (...args) => {
      callOrder.push("registerWait");
      const res = await origRegister(...args);
      expect(res.record.status).toBe("waiting");
      expect(res.resumedImmediately).toBe(false);
      return res;
    });
    vi.spyOn(waitEventStore, "deliverEvent").mockImplementation(async (...args) => {
      callOrder.push("deliverEvent");
      return origDeliver(...args);
    });
    vi.spyOn(waitEventStore, "confirmSettled").mockImplementation(async (...args) => {
      callOrder.push("confirmSettled");
      return origConfirm(...args);
    });

    const fetchPreArrivalEvents = vi.fn(async () => {
      callOrder.push("fetchPreArrivalEvents");
      const waits = await waitEventStore.listWaiting({ projectId: PROJECT_ID });
      expect(waits).toHaveLength(1);
      const parkedRun = await engine.getRun(waits[0]!.runId);
      expect(parkedRun?.jobs[0]?.status).toBe("waiting_child");
      expect(parkedRun?.jobs[0]?.steps[0]?.status).toBe("waiting_child");
      expect(parkedRun?.jobs[0]?.steps[0]?.metadata?.waitId).toBe(waits[0]!.id);
      return [
        {
          eventId: "evt-pre-1",
          tenantId: TENANT_ID,
          projectId: PROJECT_ID,
          eventType: "ci.check_suite.completed",
          correlationKey: "sha-pre-1",
          payload: { conclusion: "success" },
          receivedAtMs: Date.now() - 1_000,
        },
      ];
    });

    if (worker) {
      await worker.stop();
      await worker.waitForDrain();
    }
    worker = await createWorkflowWorker({
      engine,
      secretProvider: createDefaultSecretProvider(),
      cliApi,
      workflowService,
      logger: new NoOpLogger(),
      platform: {
        executionBackend,
        hasExecutionBackend: true,
        documentDatabase: docs,
        getAdapter: () => undefined,
      },
      workspaceRoot,
      projectRoot: workspaceRoot,
      projectId: PROJECT_ID,
      concurrency: 1,
      rbac,
      waitEventStore,
      fetchPreArrivalEvents,
    });
    void worker.start();

    const run = await engine.runFromInline(
      {
        name: "Pre-Arrival Wait Flow",
        version: "1.0.0",
        on: { manual: true as const },
        jobs: {
          wait: {
            runsOn: "local" as const,
            steps: [
              {
                id: "await-ci",
                name: "Wait CI",
                uses: "builtin:wait-event" as const,
                with: {
                  event: "ci.check_suite.completed",
                  correlationKey: "sha-pre-1",
                  timeoutMs: 60_000,
                  lookbackMs: 30_000,
                },
              },
            ],
          },
        },
      },
      {
        activityTenantId: TENANT_ID,
        trigger: { type: "event" },
        metadata: { workflowId: "wf-pre-arrival" },
      },
    );

    const finished = await waitForTerminalRun(engine, run.id);
    expect(finished.status).toBe("success");
    expect(fetchPreArrivalEvents).toHaveBeenCalledTimes(1);
    expect(fetchPreArrivalEvents).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        eventType: "ci.check_suite.completed",
        correlationKey: "sha-pre-1",
      }),
    );
    expect(callOrder).toEqual([
      "registerWait",
      "fetchPreArrivalEvents",
      "deliverEvent",
      "confirmSettled",
    ]);
    expect(finished.jobs[0]?.steps[0]?.outputs).toMatchObject({
      matched: true,
      timedOut: false,
      eventId: "evt-pre-1",
    });
  });

  // probe: V3-07
  it("wait-event timeout with onTimeout=fail cascades downstream cancellation, fails run, and releases concurrency", async () => {
    if (worker) {
      await worker.stop();
      await worker.waitForDrain();
      worker = undefined;
    }

    const firstAdmission = await engine.submitAutomation({
      projectId: PROJECT_ID,
      subscriptionId: "sub-timeout",
      idempotencyKey: "timeout-1",
      concurrencyGroup: "timeout-grp",
      concurrencyPolicy: "queue",
      trigger: { type: "event" },
      metadata: { workflowId: "wf-timeout-dag" },
      spec: {
        name: "Timeout DAG Flow",
        version: "1.0.0",
        on: { manual: true as const },
        jobs: {
          waitJob: {
            runsOn: "local" as const,
            steps: [
              {
                id: "await-ci",
                name: "Wait CI",
                uses: "builtin:wait-event" as const,
                with: {
                  event: "ci.check_suite.completed",
                  correlationKey: "sha-timeout-1",
                  timeoutMs: 1_000,
                  onTimeout: "fail",
                },
              },
            ],
          },
          downstreamJob: {
            runsOn: "local" as const,
            needs: ["waitJob"],
            steps: [
              {
                id: "after-wait",
                name: "After Wait",
                uses: "builtin:noop" as const,
              },
            ],
          },
        },
      },
    });
    const secondAdmission = await engine.submitAutomation({
      projectId: PROJECT_ID,
      subscriptionId: "sub-timeout",
      idempotencyKey: "timeout-2",
      concurrencyGroup: "timeout-grp",
      concurrencyPolicy: "queue",
      trigger: { type: "event" },
      metadata: { workflowId: "wf-timeout-next" },
      spec: {
        name: "Queued Next Run",
        version: "1.0.0",
        on: { manual: true as const },
        jobs: {
          next: {
            runsOn: "local" as const,
            steps: [{ name: "Next", uses: "builtin:noop" as const }],
          },
        },
      },
    });

    expect(firstAdmission.status).toBe("admitted");
    expect(secondAdmission.status).toBe("queued");
    const run1 = firstAdmission.run!;
    const run2 = secondAdmission.run!;
    const waitJob = run1.jobs.find((j) => j.jobName === "waitJob")!;
    const waitStep = waitJob.steps[0]!;

    const registered = await waitEventStore.registerWait({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      runId: run1.id,
      stepId: waitStep.id,
      eventType: "ci.check_suite.completed",
      correlationKey: "sha-timeout-1",
      timeoutMs: 1_000,
      onTimeout: "fail",
      nowMs: 1_000,
    });

    await engine.getStateStore().updateRunIfRetrying(run1.id, (draft) => {
      const j = draft.jobs.find((c) => c.id === waitJob.id)!;
      const s = j.steps.find((c) => c.id === waitStep.id)!;
      j.status = "waiting_child";
      s.status = "waiting_child";
      s.metadata = { waitId: registered.record.id, waitReason: "wait-event" };
      return true;
    });

    // Drain run1's initial queued job before testing timeout release
    await engine.nextJob(AbortSignal.timeout(100));

    const timedOut = await waitEventStore.sweepTimeouts(2_500);
    expect(timedOut).toHaveLength(1);

    const settled = await settleWaitEventStep({
      engine,
      runId: timedOut[0]!.runId,
      stepId: timedOut[0]!.stepId,
      waitId: timedOut[0]!.waitId,
      output: timedOut[0]!.output,
      onTimeout: timedOut[0]!.onTimeout,
    });
    expect(settled).toBe(true);
    const confirmed = await waitEventStore.confirmSettled(timedOut[0]!.waitId, timedOut[0]!.revision);
    expect(confirmed?.status).toBe("timed_out");

    const finished = await engine.getRun(run1.id);
    expect(finished?.status).toBe("failed");
    expect(finished?.jobs.find((j) => j.jobName === "waitJob")?.status).toBe("failed");
    expect(finished?.jobs.find((j) => j.jobName === "downstreamJob")?.status).toBe("cancelled");

    // Concurrency lock must have transferred to run2 and run2's job scheduled
    const nextDispatched = await engine.nextJob(AbortSignal.timeout(500));
    expect(nextDispatched?.runId).toBe(run2.id);

    await engine.cancelRun(run2.id);
  });

  // probe: P0-5-D
  it("settleWaitEventStep idempotently recovers already-settled steps with matching waitId and rejects mismatched waitId", async () => {
    if (worker) {
      await worker.stop();
      await worker.waitForDrain();
      worker = undefined;
    }

    // Subcase 1: matched step already updated to success & job queued (crash before enqueueJob & confirmSettled)
    const runMatch = await engine.runFromInline(
      {
        name: "Idempotent Match Recovery",
        version: "1.0.0",
        on: { manual: true as const },
        jobs: {
          waitJob: {
            runsOn: "local" as const,
            steps: [
              {
                id: "await-ev",
                name: "Wait Event",
                uses: "builtin:wait-event" as const,
                with: {
                  event: "ci.done",
                  correlationKey: "sha-idem-match",
                  timeoutMs: 60_000,
                },
              },
            ],
          },
        },
      },
      { activityTenantId: TENANT_ID, trigger: { type: "event" }, metadata: { workflowId: "wf-idem-match" } },
    );
    await engine.nextJob(AbortSignal.timeout(100));

    const matchJob = runMatch.jobs[0]!;
    const matchStep = matchJob.steps[0]!;
    const regMatch = await waitEventStore.registerWait({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      runId: runMatch.id,
      stepId: matchStep.id,
      eventType: "ci.done",
      correlationKey: "sha-idem-match",
      timeoutMs: 60_000,
    });
    const delivered = await waitEventStore.deliverEvent({
      eventId: "evt-idem-1",
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      eventType: "ci.done",
      correlationKey: "sha-idem-match",
    });
    expect(delivered).toHaveLength(1);

    await engine.getStateStore().updateRunIfRetrying(runMatch.id, (draft) => {
      const j = draft.jobs[0]!;
      const s = j.steps[0]!;
      j.status = "queued";
      s.status = "success";
      s.metadata = { waitId: regMatch.record.id, waitReason: "wait-event" };
      return true;
    });

    // Wrong waitId must return false and not re-enqueue
    const wrong = await settleWaitEventStep({
      engine,
      runId: runMatch.id,
      stepId: matchStep.id,
      waitId: "wait-wrong-id",
      output: delivered[0]!.output,
    });
    expect(wrong).toBe(false);
    expect(await engine.nextJob(AbortSignal.timeout(50))).toBeNull();

    // Matching waitId returns true, re-enqueues job, and allows confirmSettled
    const recoveredMatch = await settleWaitEventStep({
      engine,
      runId: runMatch.id,
      stepId: matchStep.id,
      waitId: regMatch.record.id,
      output: delivered[0]!.output,
    });
    expect(recoveredMatch).toBe(true);
    const reEnqueued = await engine.nextJob(AbortSignal.timeout(200));
    expect(reEnqueued?.runId).toBe(runMatch.id);
    expect((await waitEventStore.confirmSettled(regMatch.record.id, delivered[0]!.revision))?.status).toBe("matched");
    await engine.cancelRun(runMatch.id);

    // Subcase 2: timeout step already marked failed (crash before cancelDownstreamJobs / checkRunCompletion / confirmSettled)
    const runFail = await engine.submitAutomation({
      projectId: PROJECT_ID,
      subscriptionId: "sub-idem-fail",
      idempotencyKey: "idem-fail-1",
      concurrencyGroup: "idem-fail-grp",
      concurrencyPolicy: "queue",
      trigger: { type: "event" },
      metadata: { workflowId: "wf-idem-fail" },
      spec: {
        name: "Idempotent Fail Recovery",
        version: "1.0.0",
        on: { manual: true as const },
        jobs: {
          waitJob: {
            runsOn: "local" as const,
            steps: [
              {
                id: "await-ev",
                name: "Wait Event",
                uses: "builtin:wait-event" as const,
                with: {
                  event: "ci.done",
                  correlationKey: "sha-idem-fail",
                  timeoutMs: 1_000,
                  onTimeout: "fail",
                },
              },
            ],
          },
          downstreamJob: {
            runsOn: "local" as const,
            needs: ["waitJob"],
            steps: [{ name: "After", uses: "builtin:noop" as const }],
          },
        },
      },
    });
    const runFailNext = await engine.submitAutomation({
      projectId: PROJECT_ID,
      subscriptionId: "sub-idem-fail",
      idempotencyKey: "idem-fail-2",
      concurrencyGroup: "idem-fail-grp",
      concurrencyPolicy: "queue",
      trigger: { type: "event" },
      metadata: { workflowId: "wf-idem-fail-next" },
      spec: {
        name: "Idempotent Fail Next",
        version: "1.0.0",
        on: { manual: true as const },
        jobs: {
          next: {
            runsOn: "local" as const,
            steps: [{ name: "Next", uses: "builtin:noop" as const }],
          },
        },
      },
    });
    await engine.nextJob(AbortSignal.timeout(100));

    const failJob = runFail.run!.jobs.find((j) => j.jobName === "waitJob")!;
    const failStep = failJob.steps[0]!;
    const regFail = await waitEventStore.registerWait({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      runId: runFail.run!.id,
      stepId: failStep.id,
      eventType: "ci.done",
      correlationKey: "sha-idem-fail",
      timeoutMs: 1_000,
      onTimeout: "fail",
      nowMs: 1_000,
    });
    const timedOut = await waitEventStore.sweepTimeouts(2_500);
    expect(timedOut).toHaveLength(1);

    await engine.getStateStore().updateRunIfRetrying(runFail.run!.id, (draft) => {
      const j = draft.jobs.find((c) => c.id === failJob.id)!;
      const s = j.steps.find((c) => c.id === failStep.id)!;
      j.status = "failed";
      j.error = { code: "WAIT_EVENT_TIMEOUT", message: "Wait-event step timed out awaiting event" };
      j.finishedAt = new Date().toISOString();
      s.status = "failed";
      s.error = { code: "WAIT_EVENT_TIMEOUT", message: "Wait-event step timed out awaiting event" };
      s.finishedAt = new Date().toISOString();
      s.metadata = { waitId: regFail.record.id, waitReason: "wait-event" };
      return true;
    });

    const recoveredFail = await settleWaitEventStep({
      engine,
      runId: runFail.run!.id,
      stepId: failStep.id,
      waitId: regFail.record.id,
      output: timedOut[0]!.output,
      onTimeout: "fail",
    });
    expect(recoveredFail).toBe(true);
    expect((await waitEventStore.confirmSettled(regFail.record.id, timedOut[0]!.revision))?.status).toBe("timed_out");

    const finishedFail = await engine.getRun(runFail.run!.id);
    expect(finishedFail?.status).toBe("failed");
    expect(finishedFail?.jobs.find((j) => j.jobName === "downstreamJob")?.status).toBe("cancelled");
    const nextRun = await engine.nextJob(AbortSignal.timeout(500));
    expect(nextRun?.runId).toBe(runFailNext.run!.id);
    await engine.cancelRun(runFailNext.run!.id);
  });

  it("isolates step outputs per job and exposes only needs-declared job outputs to downstream jobs", async () => {
    const grant = await rbac.automationGrants.upsertGrant({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      automationId: "auto-isolation",
      trigger: "event",
      allowedPluginIds: [PLUGIN_ID],
      allowedPermissions: [
        pluginAccessPermissionId(PLUGIN_ID),
        `plugin:${PLUGIN_ID}:repair`,
      ],
      configuredByUserId: "usr-admin",
    });

    const backendMock = executionBackend.execute as ReturnType<typeof vi.fn>;
    let callCount = 0;
    backendMock.mockImplementation(async (req: ExecutionRequest) => {
      executedRequests.push(req);
      callCount += 1;
      return {
        ok: true,
        data: { produced: `from-call-${callCount}`, seen: req.input },
        executionTimeMs: 1,
      };
    });

    const run = await engine.runFromInline(
      {
        name: "Job Output Isolation Flow",
        version: "1.0.0",
        on: { manual: true as const },
        jobs: {
          jobA: {
            runsOn: "local" as const,
            outputs: {
              artifact: "${{ steps.s1.outputs.produced }}",
            },
            steps: [
              {
                id: "s1",
                name: "Step A1",
                uses: `plugin:${PLUGIN_ID}/repair-step`,
              },
            ],
          },
          jobB: {
            runsOn: "local" as const,
            needs: ["jobA"],
            steps: [
              {
                id: "s2",
                name: "Step B1",
                uses: `plugin:${PLUGIN_ID}/repair-step`,
                with: {
                  fromFlatStep: "${{ steps.s1.outputs.produced }}",
                  fromJobOutput: "${{ jobs.jobA.outputs.artifact }}",
                  fromUnlistedJob: "${{ jobs.jobC.outputs.secret }}",
                },
              },
            ],
          },
        },
      },
      {
        activityTenantId: TENANT_ID,
        trigger: { type: "event" },
        metadata: {
          workflowId: "wf-isolation",
          executionAuthority: {
            kind: "automation",
            grantId: grant.grantId,
            automationId: "auto-isolation",
            trigger: "event",
          },
        },
      },
    );

    const finished = await waitForTerminalRun(engine, run.id);
    expect(finished.status).toBe("success");
    const stepB = finished.jobs.find((j) => j.jobName === "jobB")?.steps[0];
    expect(stepB?.resolvedInputs?.fromFlatStep).toBe("");
    expect(stepB?.resolvedInputs?.fromJobOutput).toBe("from-call-1");
    expect(stepB?.resolvedInputs?.fromUnlistedJob).toBe("");
  });

  // probe: V2-06
  it("keeps wait reclaimable in settling and re-enqueues successor when scheduleRun fails during concurrency handoff", async () => {
    if (worker) {
      await worker.stop();
      await worker.waitForDrain();
      worker = undefined;
    }

    const firstAdmission = await engine.submitAutomation({
      projectId: PROJECT_ID,
      subscriptionId: "sub-handoff-fail",
      idempotencyKey: "handoff-fail-1",
      concurrencyGroup: "handoff-fail-grp",
      concurrencyPolicy: "queue",
      trigger: { type: "event" },
      metadata: { workflowId: "wf-handoff-fail-1" },
      spec: {
        name: "Handoff Failure Wait Flow",
        version: "1.0.0",
        on: { manual: true as const },
        jobs: {
          waitJob: {
            runsOn: "local" as const,
            steps: [
              {
                id: "await-ci",
                name: "Wait CI",
                uses: "builtin:wait-event" as const,
                with: {
                  event: "ci.check_suite.completed",
                  correlationKey: "sha-handoff-fail",
                  timeoutMs: 1_000,
                  onTimeout: "fail",
                },
              },
            ],
          },
        },
      },
    });
    const secondAdmission = await engine.submitAutomation({
      projectId: PROJECT_ID,
      subscriptionId: "sub-handoff-fail",
      idempotencyKey: "handoff-fail-2",
      concurrencyGroup: "handoff-fail-grp",
      concurrencyPolicy: "queue",
      trigger: { type: "event" },
      metadata: { workflowId: "wf-handoff-fail-2" },
      spec: {
        name: "Handoff Queued Successor",
        version: "1.0.0",
        on: { manual: true as const },
        jobs: {
          next: {
            runsOn: "local" as const,
            steps: [{ name: "Next", uses: "builtin:noop" as const }],
          },
        },
      },
    });

    expect(firstAdmission.status).toBe("admitted");
    expect(secondAdmission.status).toBe("queued");
    const run1 = firstAdmission.run!;
    const run2 = secondAdmission.run!;
    const waitJob = run1.jobs[0]!;
    const waitStep = waitJob.steps[0]!;

    const registered = await waitEventStore.registerWait({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      runId: run1.id,
      stepId: waitStep.id,
      eventType: "ci.check_suite.completed",
      correlationKey: "sha-handoff-fail",
      timeoutMs: 1_000,
      onTimeout: "fail",
      nowMs: 1_000,
    });

    await engine.getStateStore().updateRunIfRetrying(run1.id, (draft) => {
      draft.status = "running";
      const j = draft.jobs[0]!;
      const s = j.steps[0]!;
      j.status = "waiting_child";
      s.status = "waiting_child";
      s.metadata = { waitId: registered.record.id, waitReason: "wait-event" };
      return true;
    });
    await engine.nextJob(AbortSignal.timeout(100));

    // Inject transient scheduler failure on the first attempt to schedule run2
    const scheduler = engine.getScheduler();
    const originalScheduleRun = scheduler.scheduleRun.bind(scheduler);
    let failOnce = true;
    vi.spyOn(scheduler, "scheduleRun").mockImplementation(async (run) => {
      if (run.id === run2.id && failOnce) {
        failOnce = false;
        throw new Error("transient scheduler outage");
      }
      return originalScheduleRun(run);
    });

    const timedOut = await waitEventStore.sweepTimeouts(2_500, 1_000);
    expect(timedOut).toHaveLength(1);

    // Attempt 1: scheduleRun fails -> settleWaitEventStep MUST return false, wait stays 'settling', run2 stays queued
    const settledFirst = await settleWaitEventStep({
      engine,
      runId: timedOut[0]!.runId,
      stepId: timedOut[0]!.stepId,
      waitId: timedOut[0]!.waitId,
      output: timedOut[0]!.output,
      onTimeout: timedOut[0]!.onTimeout,
    });
    expect(settledFirst).toBe(false);
    expect((await waitEventStore.getWait(registered.record.id))?.status).toBe("settling");
    expect(await engine.nextJob(AbortSignal.timeout(50))).toBeNull();

    // Attempt 2: reclaim after lease expiry -> handoff succeeds, wait confirmed, run2 dispatched
    const reclaimed = await waitEventStore.reclaimStuckSettling(4_000, 1_000);
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0]?.kind).toBe("timed_out");

    const settledRetry = await settleWaitEventStep({
      engine,
      runId: reclaimed[0]!.runId,
      stepId: reclaimed[0]!.stepId,
      waitId: reclaimed[0]!.waitId,
      output: reclaimed[0]!.output,
      onTimeout: reclaimed[0]!.kind === "timed_out" ? reclaimed[0]!.onTimeout : "fail",
    });
    expect(settledRetry).toBe(true);
    const confirmed = await waitEventStore.confirmSettled(reclaimed[0]!.waitId, reclaimed[0]!.revision);
    expect(confirmed?.status).toBe("timed_out");

    const dispatchedRun2 = await engine.nextJob(AbortSignal.timeout(500));
    expect(dispatchedRun2?.runId).toBe(run2.id);

    await engine.cancelRun(run2.id);
  });

  // probe: V2-01-C
  it("settleWaitEventStep re-acquires/refreshes concurrencyGroup lease when a parked waiting_child run resumes", async () => {
    if (worker) {
      await worker.stop();
      await worker.waitForDrain();
      worker = undefined;
    }

    const admission = await engine.submitAutomation({
      projectId: PROJECT_ID,
      subscriptionId: "sub-resume-lease",
      idempotencyKey: "resume-lease-1",
      concurrencyGroup: "resume-lease-grp",
      concurrencyPolicy: "queue",
      trigger: { type: "event" },
      metadata: { workflowId: "wf-resume-lease" },
      spec: {
        name: "Resume Lease Refresh Flow",
        version: "1.0.0",
        on: { manual: true as const },
        jobs: {
          waitJob: {
            runsOn: "local" as const,
            steps: [
              {
                id: "await-ci",
                name: "Wait CI",
                uses: "builtin:wait-event" as const,
                with: {
                  event: "ci.done",
                  correlationKey: "sha-resume-lease",
                  timeoutMs: 60_000,
                },
              },
            ],
          },
        },
      },
    });
    expect(admission.status).toBe("admitted");
    const run = admission.run!;
    const waitJob = run.jobs[0]!;
    const waitStep = waitJob.steps[0]!;
    await engine.nextJob(AbortSignal.timeout(100));

    const registered = await waitEventStore.registerWait({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      runId: run.id,
      stepId: waitStep.id,
      eventType: "ci.done",
      correlationKey: "sha-resume-lease",
      timeoutMs: 60_000,
    });
    await engine.getStateStore().updateRunIfRetrying(run.id, (draft) => {
      draft.status = "running";
      const j = draft.jobs[0]!;
      const s = j.steps[0]!;
      j.status = "waiting_child";
      s.status = "waiting_child";
      s.metadata = { waitId: registered.record.id, waitReason: "wait-event" };
      return true;
    });

    // Simulate concurrency lock expiration while parked in waiting_child
    const engineConcurrency = (
      engine as unknown as {
        concurrency: { release: (g: string, id: string) => Promise<void>; getActiveRun: (g: string) => Promise<string | null> };
      }
    ).concurrency;
    await engineConcurrency.release("resume-lease-grp", run.id);
    expect(await engineConcurrency.getActiveRun("resume-lease-grp")).toBeNull();

    const matched = await waitEventStore.deliverEvent({
      eventId: "evt-resume-lease",
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      eventType: "ci.done",
      correlationKey: "sha-resume-lease",
    });
    expect(matched).toHaveLength(1);

    const settled = await settleWaitEventStep({
      engine,
      runId: matched[0]!.runId,
      stepId: matched[0]!.stepId,
      waitId: matched[0]!.waitId,
      output: matched[0]!.output,
    });
    expect(settled).toBe(true);
    expect(await engineConcurrency.getActiveRun("resume-lease-grp")).toBe(run.id);

    const resumedJob = await engine.nextJob(AbortSignal.timeout(500));
    expect(resumedJob?.runId).toBe(run.id);

    await engine.cancelRun(run.id);
  });

  // probe: V2-01-C
  it("settleWaitEventStep honors boolean false from ensureConcurrencyLease on both initial and replay settlement without enqueueing", async () => {
    if (worker) {
      await worker.stop();
      await worker.waitForDrain();
      worker = undefined;
    }

    const admission = await engine.submitAutomation({
      projectId: PROJECT_ID,
      subscriptionId: "sub-lease-deny",
      idempotencyKey: "lease-deny-1",
      concurrencyGroup: "lease-deny-grp",
      concurrencyPolicy: "queue",
      trigger: { type: "event" },
      metadata: { workflowId: "wf-lease-deny" },
      spec: {
        name: "Lease Deny Flow",
        version: "1.0.0",
        on: { manual: true as const },
        jobs: {
          waitJob: {
            runsOn: "local" as const,
            steps: [
              {
                id: "await-ci",
                name: "Wait CI",
                uses: "builtin:wait-event" as const,
                with: {
                  event: "ci.done",
                  correlationKey: "sha-lease-deny",
                  timeoutMs: 60_000,
                },
              },
            ],
          },
        },
      },
    });
    expect(admission.status).toBe("admitted");
    const run = admission.run!;
    const waitStep = run.jobs[0]!.steps[0]!;
    await engine.nextJob(AbortSignal.timeout(100));

    const registered = await waitEventStore.registerWait({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      runId: run.id,
      stepId: waitStep.id,
      eventType: "ci.done",
      correlationKey: "sha-lease-deny",
      timeoutMs: 60_000,
    });
    await engine.getStateStore().updateRunIfRetrying(run.id, (draft) => {
      draft.status = "running";
      const j = draft.jobs[0]!;
      const s = j.steps[0]!;
      j.status = "waiting_child";
      s.status = "waiting_child";
      s.metadata = { waitId: registered.record.id, waitReason: "wait-event" };
      return true;
    });

    // Another active run takes over the concurrency group so refresh() returns false
    const engineConcurrency = (
      engine as unknown as {
        concurrency: {
          replace: (g: string, expected: string | null, next: string) => Promise<{ replaced: boolean }>;
          release: (g: string, id: string) => Promise<void>;
          getActiveRun: (g: string) => Promise<string | null>;
        };
      }
    ).concurrency;
    const replaced = await engineConcurrency.replace("lease-deny-grp", run.id, "other-owner-run");
    expect(replaced.replaced).toBe(true);

    const matched = await waitEventStore.deliverEvent({
      eventId: "evt-lease-deny",
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      eventType: "ci.done",
      correlationKey: "sha-lease-deny",
    });
    expect(matched).toHaveLength(1);

    const enqueueSpy = vi.spyOn(engine.getScheduler(), "enqueueJob");

    // 1. Initial settlement branch: lease denied -> returns false, enqueueJob called 0 times
    const initialSettled = await settleWaitEventStep({
      engine,
      runId: matched[0]!.runId,
      stepId: matched[0]!.stepId,
      waitId: matched[0]!.waitId,
      output: matched[0]!.output,
    });
    expect(initialSettled).toBe(false);
    expect(enqueueSpy).toHaveBeenCalledTimes(0);

    // 2. Replay settlement branch (step already success, job queued): lease still denied -> returns false, enqueueJob called 0 times
    const replaySettledDenied = await settleWaitEventStep({
      engine,
      runId: matched[0]!.runId,
      stepId: matched[0]!.stepId,
      waitId: matched[0]!.waitId,
      output: matched[0]!.output,
    });
    expect(replaySettledDenied).toBe(false);
    expect(enqueueSpy).toHaveBeenCalledTimes(0);

    // 3. Once other owner releases the lock, replay settlement succeeds and enqueues exactly once
    await engineConcurrency.release("lease-deny-grp", "other-owner-run");
    const replaySettledOk = await settleWaitEventStep({
      engine,
      runId: matched[0]!.runId,
      stepId: matched[0]!.stepId,
      waitId: matched[0]!.waitId,
      output: matched[0]!.output,
    });
    expect(replaySettledOk).toBe(true);
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(await engineConcurrency.getActiveRun("lease-deny-grp")).toBe(run.id);

    enqueueSpy.mockRestore();
    await engine.cancelRun(run.id);
  });

  // probe: P0-5-B
  it("POST /api/v1/events/wait-deliver propagates receivedAtMs so lookback windows are honored", async () => {
    const server = Fastify({ logger: false });
    registerAutomationsAPI({
      server,
      projectId: PROJECT_ID,
      rbac,
      engine,
      workflowService,
      waitEventStore,
    });
    await server.ready();

    try {
      const nowMs = Date.now();
      const waitLong = await waitEventStore.registerWait({
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        runId: "run-lookback-long",
        stepId: "step-lookback-long",
        eventType: "ci.lookback.test",
        correlationKey: "sha-lookback-1",
        timeoutMs: 60_000,
        lookbackMs: 10_000,
        nowMs,
      });
      const waitShort = await waitEventStore.registerWait({
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        runId: "run-lookback-short",
        stepId: "step-lookback-short",
        eventType: "ci.lookback.test",
        correlationKey: "sha-lookback-1",
        timeoutMs: 60_000,
        lookbackMs: 100,
        nowMs,
      });

      const invalidRes = await server.inject({
        method: "POST",
        url: "/api/v1/events/wait-deliver",
        headers: forwardedIdentityHeaders(undefined, INTERNAL_SECRET),
        payload: {
          tenantId: TENANT_ID,
          projectId: PROJECT_ID,
          eventType: "ci.lookback.test",
          correlationKey: "sha-lookback-1",
          eventId: "evt-lookback-invalid",
          receivedAtMs: -5,
        },
      });
      expect(invalidRes.statusCode).toBe(400);

      const deliverRes = await server.inject({
        method: "POST",
        url: "/api/v1/events/wait-deliver",
        headers: forwardedIdentityHeaders(undefined, INTERNAL_SECRET),
        payload: {
          tenantId: TENANT_ID,
          projectId: PROJECT_ID,
          eventType: "ci.lookback.test",
          correlationKey: "sha-lookback-1",
          eventId: "evt-lookback-5s",
          receivedAtMs: nowMs - 5_000,
        },
      });
      expect(deliverRes.statusCode).toBe(200);
      expect(deliverRes.json()).toMatchObject({
        ok: true,
        matched: 1,
        resumedRunIds: ["run-lookback-long"],
      });
      expect((await waitEventStore.getWait(waitLong.record.id))?.status).toBe("settling");
      expect((await waitEventStore.getWait(waitShort.record.id))?.status).toBe("waiting");
    } finally {
      await server.close();
    }
  });
});
