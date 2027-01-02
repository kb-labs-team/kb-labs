import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PERMISSIONS } from "@kb-labs/core-contracts";
import { BUILTIN_ROLE_IDS } from "@kb-labs/gateway-auth";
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
import { WorkflowEngine, WorkflowService, createDefaultSecretProvider } from "@kb-labs/workflow-engine";
import { JobBroker } from "../job-broker.js";
import {
  createWorkflowDaemonRbacDeps,
  syncWorkflowRbacPluginCatalog,
  type WorkflowDaemonRbacDeps,
} from "../rbac-deps.js";
import { createServer } from "../server.js";
import { createWorkflowWorker, type WorkflowWorker } from "../worker.js";

const INTERNAL_SECRET = "adr0062-workflow-internal-secret";
const TENANT_ID = "tenant-wf";
const PROJECT_ID = "proj-wf-alpha";
const PLUGIN_ID = "@acme/release-pro";

const workflowHandlers: Array<WorkflowHandlerDecl & { requiredPermissions?: readonly string[] }> = [
  {
    id: "deploy-step",
    handler: "./dist/workflows/deploy.js",
    requiredPermissions: ["deploy"],
  },
  {
    id: "inspect-step",
    handler: "./dist/workflows/inspect.js",
    requiredPermissions: ["inspect"],
  },
];

const releaseProManifest: ManifestV3 = {
  schema: "kb.plugin/3",
  id: PLUGIN_ID,
  version: "1.0.0",
  display: { name: "Release Pro" },
  rbac: {
    permissions: [
      { id: "deploy", title: "Deploy Release", defaultGrant: "none" },
      { id: "inspect", title: "Inspect Release", defaultGrant: "developer" },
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
        manifest: releaseProManifest,
        pluginRoot: "/plugins/release-pro",
        source: { kind: "local" as const, path: "/plugins/release-pro" },
        discoveredAt: new Date().toISOString(),
      },
    ],
    diagnostics: [],
  };
  return {
    snapshot: () => snapshot as unknown as ReturnType<IEntityRegistry["snapshot"]>,
    listPlugins: async () => [{ id: PLUGIN_ID, version: "1.0.0" }] as Awaited<ReturnType<IEntityRegistry["listPlugins"]>>,
    refresh: async () => undefined,
    onChange: () => () => undefined,
    discoveryObservationFingerprinter: () => () => "fp-1",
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

describe("ADR-0063 Workflow Daemon RBAC guards, InitiatingPrincipalRef continuity, and AutomationGrant", () => {
  let workspaceRoot: string;
  let rbac: WorkflowDaemonRbacDeps;
  let engine: WorkflowEngine;
  let worker: WorkflowWorker | undefined;
  let executedRequests: ExecutionRequest[];
  let ownerUserId: string;
  let projectAdminUserId: string;
  let viewerUserId: string;

  beforeEach(async () => {
    vi.stubEnv("GATEWAY_INTERNAL_SECRET", INTERNAL_SECRET);
    vi.stubEnv("KB_SECURED_MODE", "true");

    workspaceRoot = await mkdtemp(join(tmpdir(), "kb-wf-adr0062-"));
    const docs = createInMemoryDocumentDatabase();
    const eventBus = new InMemoryEventBus();
    const cache = new InMemoryCache();
    const storage = new InMemoryStorage();
    const logger = new NoOpLogger();

    rbac = createWorkflowDaemonRbacDeps(docs, eventBus, {
      defaultTenantId: TENANT_ID,
      localMode: false,
    });
    const cliApi = createStubEntityRegistry();
    await rbac.policyRevisions.initializeForNewTenant(TENANT_ID);
    await rbac.roles.ensureBuiltInRoles(TENANT_ID);
    await syncWorkflowRbacPluginCatalog(rbac, cliApi, TENANT_ID);

    const owner = await rbac.users.create({
      userId: "usr-wf-owner",
      tenantId: TENANT_ID,
      email: "owner@corp.test",
      status: "active",
      isOwner: true,
    });
    ownerUserId = owner.userId;
    await rbac.roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: "organization",
      userId: ownerUserId,
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
      originType: "system",
      originRef: "bootstrap",
      grantedBy: "system",
    });

    const padmin = await rbac.users.create({
      userId: "usr-wf-padmin",
      tenantId: TENANT_ID,
      email: "padmin@corp.test",
      status: "active",
    });
    projectAdminUserId = padmin.userId;
    await rbac.projectMemberships.setMembership({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      userId: projectAdminUserId,
      mode: "explicit",
      updatedBy: ownerUserId,
    });
    await rbac.roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: "project",
      projectId: PROJECT_ID,
      userId: projectAdminUserId,
      roleId: BUILTIN_ROLE_IDS.PROJECT_ADMIN,
      originType: "manual",
      grantedBy: ownerUserId,
    });

    const viewer = await rbac.users.create({
      userId: "usr-wf-viewer",
      tenantId: TENANT_ID,
      email: "viewer@corp.test",
      status: "active",
    });
    viewerUserId = viewer.userId;
    await rbac.projectMemberships.setMembership({
      tenantId: TENANT_ID,
      projectId: PROJECT_ID,
      userId: viewerUserId,
      mode: "explicit",
      updatedBy: ownerUserId,
    });
    await rbac.roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: "project",
      projectId: PROJECT_ID,
      userId: viewerUserId,
      roleId: BUILTIN_ROLE_IDS.VIEWER,
      originType: "manual",
      grantedBy: ownerUserId,
    });

    executedRequests = [];
    const executionBackend: ExecutionBackend = {
      executionMode: "in-process",
      execute: vi.fn(async (req: ExecutionRequest) => {
        executedRequests.push(req);
        return {
          ok: true,
          data: { callerPermissions: req.descriptor.caller?.permissions ?? [] },
          executionTimeMs: 2,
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
      logger,
      platform: {
        executionBackend,
        hasExecutionBackend: true,
        getAdapter: () => undefined,
      },
      workspaceRoot,
      projectRoot: workspaceRoot,
      projectId: PROJECT_ID,
      concurrency: 1,
      rbac,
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

  // Covers S-401.4, S-401.6, S-400.6, S-403.7
  it("enforces workflows:read/write on API routes, blocks recovery-session approvals, and preserves constrained PAT InitiatingPrincipalRef across async execution & revocation", async () => {
    const logger = new NoOpLogger();
    const cliApi = createStubEntityRegistry();
    const workflowService = new WorkflowService({
      cliApi,
      platform: { getAdapter: () => undefined } as never,
      workspaceRoot,
    });
    vi.spyOn(workflowService, "get").mockImplementation(async (id: string) => {
      if (id === "wf-inspect") {
        return {
          id: "wf-inspect",
          name: "Inspect Release",
          version: "1.0.0",
          source: "standalone",
          status: "active",
          input: {
            name: "Inspect Release",
            version: "1.0.0",
            on: { manual: true },
            jobs: {
              main: {
                runsOn: "local",
                steps: [{ id: "s1", name: "Inspect", uses: `plugin:${PLUGIN_ID}/inspect-step` }],
              },
            },
          },
        } as never;
      }
      if (id === "wf-deploy") {
        return {
          id: "wf-deploy",
          name: "Deploy Release",
          version: "1.0.0",
          source: "standalone",
          status: "active",
          input: {
            name: "Deploy Release",
            version: "1.0.0",
            on: { manual: true },
            jobs: {
              main: {
                runsOn: "local",
                steps: [{ id: "s1", name: "Deploy", uses: `plugin:${PLUGIN_ID}/deploy-step` }],
              },
            },
          },
        } as never;
      }
      return null;
    });

    const jobBroker = new JobBroker(engine, logger, {} as never);
    const server = await createServer({
      projectId: PROJECT_ID,
      engine,
      jobBroker,
      workflowService,
      logger,
      rbac,
    });

    try {
      // 1. Viewer with workflows:read can GET /api/v1/runs but CANNOT POST /api/v1/workflows/wf-inspect/runs (S-401.4)
      const viewerHeaders = forwardedIdentityHeaders(
        {
          type: "user",
          source: "browser-session",
          assurance: "browser-operator",
          userId: viewerUserId,
          namespaceId: TENANT_ID,
          projectId: PROJECT_ID,
          tier: "free",
          permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.WORKFLOWS_READ],
        },
        INTERNAL_SECRET,
      );
      const viewerGetRuns = await server.inject({
        method: "GET",
        url: "/api/v1/runs",
        headers: viewerHeaders,
      });
      expect(viewerGetRuns.statusCode).toBe(200);

      const viewerPostRun = await server.inject({
        method: "POST",
        url: "/api/v1/workflows/wf-inspect/runs",
        headers: viewerHeaders,
        payload: {},
      });
      expect(viewerPostRun.statusCode).toBe(403);
      expect(viewerPostRun.json().error.code).toBe("KB_AUTH_FORBIDDEN");

      // 2. Break-glass recovery-session is rejected on operational workflow approval resolution (S-400.6)
      const recoveryHeaders = forwardedIdentityHeaders(
        {
          type: "user",
          source: "recovery-session",
          assurance: "owner-reauthenticated",
          userId: ownerUserId,
          namespaceId: TENANT_ID,
          projectId: PROJECT_ID,
          tier: "pro",
          permissions: ["*"],
        },
        INTERNAL_SECRET,
      );
      const recoveryApprove = await server.inject({
        method: "POST",
        url: "/api/v1/runs/nonexistent/approvals/resolve",
        headers: recoveryHeaders,
        payload: { jobId: "j1", stepId: "s1", action: "approve" },
      });
      expect(recoveryApprove.statusCode).toBe(403);
      expect(recoveryApprove.json().error.code).toBe("KB_AUTH_FORBIDDEN");

      // 3. Mint a constrained PAT owned by Owner (`*`), restricted ONLY to `inspect` (NOT `deploy`) (`S-401.6`, `S-403.7`)
      const pat = await rbac.apiTokens.create({
        userId: ownerUserId,
        tenantId: TENANT_ID,
        name: "scoped-ci-pat",
        allowedProjectIds: [PROJECT_ID],
        allowedPermissions: [
          PERMISSIONS.PROJECTS_READ,
          PERMISSIONS.WORKFLOWS_READ,
          PERMISSIONS.WORKFLOWS_WRITE,
          `plugin:${PLUGIN_ID}:access`,
          `plugin:${PLUGIN_ID}:inspect`,
        ],
      });

      const patHeaders = forwardedIdentityHeaders(
        {
          type: "user",
          source: "api-token",
          assurance: "none",
          userId: ownerUserId,
          tokenId: pat.record.tokenId,
          namespaceId: TENANT_ID,
          projectId: PROJECT_ID,
          tier: "pro",
          permissions: pat.record.allowedPermissions!,
          patAllowedProjectIds: [PROJECT_ID],
          patAllowedPermissions: pat.record.allowedPermissions!,
        },
        INTERNAL_SECRET,
      );

      // Submitting `wf-inspect` succeeds, persists sanitized InitiatingPrincipalRef (never raw pat.token!), and passes PAT caller descriptor
      const inspectStart = await server.inject({
        method: "POST",
        url: "/api/v1/workflows/wf-inspect/runs",
        headers: patHeaders,
        payload: {},
      });
      expect(inspectStart.statusCode).toBe(200);
      const inspectRunId = inspectStart.json().data.runId as string;
      const finishedInspect = await waitForTerminalRun(engine, inspectRunId);
      expect(finishedInspect.status).toBe("success");
      expect(JSON.stringify(finishedInspect)).not.toContain(pat.token);
      expect(finishedInspect.metadata?.initiatingPrincipal).toMatchObject({
        tenantId: TENANT_ID,
        projectId: PROJECT_ID,
        principalKind: "pat",
        credentialId: pat.record.tokenId,
        initiatorUserId: ownerUserId,
      });
      expect(executedRequests).toHaveLength(1);
      expect(executedRequests[0]?.descriptor.caller).toMatchObject({
        authenticated: true,
        principalType: "pat",
        principalId: pat.record.tokenId,
        projectId: PROJECT_ID,
      });
      expect(executedRequests[0]?.descriptor.caller?.permissions).not.toContain("*");
      expect(executedRequests[0]?.descriptor.caller?.permissions).not.toContain(
        `plugin:${PLUGIN_ID}:deploy`,
      );

      // Submitting `wf-deploy` with that same constrained PAT fails at step check with KB_AUTH_FORBIDDEN WITHOUT calling backend!
      const deployStart = await server.inject({
        method: "POST",
        url: "/api/v1/workflows/wf-deploy/runs",
        headers: patHeaders,
        payload: {},
      });
      expect(deployStart.statusCode).toBe(200);
      const finishedDeploy = await waitForTerminalRun(engine, deployStart.json().data.runId);
      expect(finishedDeploy.status).toBe("failed");
      expect(finishedDeploy.jobs[0]?.steps[0]?.error?.code).toBe("KB_AUTH_FORBIDDEN");
      expect(executedRequests).toHaveLength(1); // Backend NOT called for unauthorized step!

      // Revoking the PAT blocks any queued/subsequent step execution even for `wf-inspect` (S-403.7)
      await rbac.apiTokens.revokeByUser(pat.record.tokenId, ownerUserId);
      const revokedStart = await server.inject({
        method: "POST",
        url: "/api/v1/workflows/wf-inspect/runs",
        headers: patHeaders,
        payload: {},
      });
      const finishedRevoked = await waitForTerminalRun(engine, revokedStart.json().data.runId);
      expect(finishedRevoked.status).toBe("failed");
      expect(finishedRevoked.jobs[0]?.steps[0]?.error?.code).toBe("KB_AUTH_FORBIDDEN");
      expect(executedRequests).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  // Covers S-402.7, S-400.11
  it("denies scheduled cron plugin steps without an AutomationGrant and executes once a ceiling-validated AutomationGrant is configured", async () => {
    const cronSpec = {
      name: "Nightly Deploy",
      version: "1.0.0",
      on: { manual: true as const },
      jobs: {
        main: {
          runsOn: "local" as const,
          steps: [{ id: "s1", name: "Deploy", uses: `plugin:${PLUGIN_ID}/deploy-step` }],
        },
      },
    };

    // 1. Scheduled cron run WITHOUT AutomationGrant -> denied (`_system` NEVER grants `*`)!
    const ungrantedRun = await engine.runFromInline(cronSpec, {
      activityTenantId: TENANT_ID,
      trigger: { type: "schedule", payload: { cronJobId: "nightly-deploy" } },
      metadata: {
        workflowId: "wf-nightly-deploy",
        cronId: "nightly-deploy",
        scheduledBy: "cron",
      },
    });
    const finishedUngranted = await waitForTerminalRun(engine, ungrantedRun.id);
    expect(finishedUngranted.status).toBe("failed");
    expect(finishedUngranted.jobs[0]?.steps[0]?.error?.code).toBe("KB_AUTH_FORBIDDEN");
    expect(executedRequests).toHaveLength(0);

    // 2. Configure AutomationGrant via PUT /api/v1/automations/grants
    const logger = new NoOpLogger();
    const jobBroker = new JobBroker(engine, logger, {} as never);
    const server = await createServer({
      projectId: PROJECT_ID,
      engine,
      jobBroker,
      logger,
      rbac,
    });

    try {
      // Project Admin lacks `plugin:@acme/release-pro:deploy` -> ceiling blocks grant creation (403 KB_AUTH_PRIVILEGE_ESCALATION)
      const padminSession = await rbac.sessions.createSession({
        userId: projectAdminUserId,
        tenantId: TENANT_ID,
        deviceCtx: { ip: "127.0.0.1", userAgent: "test" },
      });
      const padminHeaders = forwardedIdentityHeaders(
        {
          type: "user",
          source: "browser-session",
          assurance: "browser-operator",
          userId: projectAdminUserId,
          tokenId: padminSession.familyId,
          namespaceId: TENANT_ID,
          projectId: PROJECT_ID,
          tier: "pro",
          permissions: [PERMISSIONS.PROJECT_AUTOMATIONS_MANAGE],
        },
        INTERNAL_SECRET,
      );
      const deniedGrant = await server.inject({
        method: "PUT",
        url: "/api/v1/automations/grants",
        headers: padminHeaders,
        payload: {
          automationId: "nightly-deploy",
          trigger: "cron",
          allowedPluginIds: [PLUGIN_ID],
          allowedPermissions: [`plugin:${PLUGIN_ID}:deploy`],
        },
      });
      expect(deniedGrant.statusCode).toBe(403);
      expect(deniedGrant.json().error.code).toBe("KB_AUTH_PRIVILEGE_ESCALATION");

      // Owner configures the AutomationGrant -> succeeds
      const ownerSession = await rbac.sessions.createSession({
        userId: ownerUserId,
        tenantId: TENANT_ID,
        deviceCtx: { ip: "127.0.0.1", userAgent: "test" },
      });
      const ownerHeaders = forwardedIdentityHeaders(
        {
          type: "user",
          source: "browser-session",
          assurance: "owner-reauthenticated",
          userId: ownerUserId,
          tokenId: ownerSession.familyId,
          namespaceId: TENANT_ID,
          projectId: PROJECT_ID,
          tier: "pro",
          permissions: ["*"],
        },
        INTERNAL_SECRET,
      );
      const okGrant = await server.inject({
        method: "PUT",
        url: "/api/v1/automations/grants",
        headers: ownerHeaders,
        payload: {
          automationId: "nightly-deploy",
          trigger: "cron",
          allowedPluginIds: [PLUGIN_ID],
          allowedPermissions: [`plugin:${PLUGIN_ID}:deploy`],
        },
      });
      expect(okGrant.statusCode).toBe(200);

      // R2-H4: Passing a mismatched grantId for the same (projectId, automationId, trigger) rejects with 409
      const mismatchGrant = await server.inject({
        method: "PUT",
        url: "/api/v1/automations/grants",
        headers: ownerHeaders,
        payload: {
          grantId: "wrong-grant-id",
          automationId: "nightly-deploy",
          trigger: "cron",
          allowedPluginIds: [PLUGIN_ID],
          allowedPermissions: [],
        },
      });
      expect(mismatchGrant.statusCode).toBe(409);

      // 3. Scheduled cron run now succeeds with `principalType: 'automation'` and ONLY granted permissions!
      const grantedRun = await engine.runFromInline(cronSpec, {
        activityTenantId: TENANT_ID,
        trigger: { type: "schedule", payload: { cronJobId: "nightly-deploy" } },
        metadata: {
          workflowId: "wf-nightly-deploy",
          cronId: "nightly-deploy",
          scheduledBy: "cron",
        },
      });
      const finishedGranted = await waitForTerminalRun(engine, grantedRun.id);
      expect(finishedGranted.status).toBe("success");
      expect(executedRequests).toHaveLength(1);
      expect(executedRequests[0]?.descriptor.caller).toMatchObject({
        authenticated: true,
        principalType: "automation",
        principalId: `automation:${PROJECT_ID}:nightly-deploy`,
        projectId: PROJECT_ID,
        permissions: expect.arrayContaining([
          `plugin:${PLUGIN_ID}:access`,
          `plugin:${PLUGIN_ID}:deploy`,
        ]),
      });
      expect(executedRequests[0]?.descriptor.caller?.permissions).not.toContain("*");
    } finally {
      await server.close();
    }
  });
});
