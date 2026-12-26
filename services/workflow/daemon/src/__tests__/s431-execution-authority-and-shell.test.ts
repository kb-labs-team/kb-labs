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

describe("ADR-0069 ExecutionAuthority continuity, builtin:shell containment, and automation approval continuation", () => {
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

  // case: S-431.3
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

  // case: S-431.4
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

    // 2. With explicit sandbox shell allowlist -> permits exact and safe prefixed commands, denies others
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

    const allowedRun = await engine.runFromInline(shellSpec("pnpm test"), {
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

    const allowedPrefixRun = await engine.runFromInline(shellSpec("pnpm test --filter @acme/pkg"), {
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
      const deniedCmdRun = await engine.runFromInline(shellSpec(disallowedCmd), {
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

  // case: S-432.5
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

  // case: S-431.4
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

    // Local mode WITH rbac AND explicit sandbox shell grant -> allowed with sandboxRequired: true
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
    const allowedLocal = await engine.runFromInline(shellSpec("pnpm test"), {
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
    });
    const finishedAllowedLocal = await waitForTerminalRun(engine, allowedLocal.id);
    expect(finishedAllowedLocal.status).toBe("success");
    expect(finishedAllowedLocal.jobs[0]?.steps[0]?.metadata?.sandboxRequired).toBe(true);
    expect(executedRequests).toHaveLength(1);
    expect(
      (executedRequests[0]?.input as { env?: Record<string, string> } | undefined)?.env
        ?.KB_SANDBOX_REQUIRED,
    ).toBe("true");
  });

  // case: S-431.3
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
        await settleWaitEventStep({
          engine,
          runId: item.runId,
          stepId: item.stepId,
          output: item.output,
        });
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

  // case: S-431.6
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
        await settleWaitEventStep({
          engine,
          runId: item.runId,
          stepId: item.stepId,
          output: item.output,
        });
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
    } finally {
      await server.close();
    }
  });
});
