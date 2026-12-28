import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ActivityService, type ActivityContext, type ActivityInteraction } from "@kb-labs/core-platform";
import { InMemoryDocumentDatabase } from "@kb-labs/core-platform/inmemory";
import { NoOpLogger } from "@kb-labs/core-platform/noop";
import { createProjectRegistry, type IProjectRegistry } from "@kb-labs/core-project-registry";
import type { AuthContext } from "@kb-labs/gateway-contracts";
import type { MarketplaceClient } from "../marketplace-client.js";
import { createPluginsRoutes } from "../plugins-routes.js";
import {
  createPluginEnableProposalService,
  type PluginCatalogManifestEntry,
} from "../plugin-enable-proposals.js";

const TENANT_ID = "tenant-a";

const sampleManifest: PluginCatalogManifestEntry = {
  pluginId: "@kb-labs/commit",
  manifest: {
    id: "@kb-labs/commit",
    version: "2.3.1",
    display: { name: "Commit Assistant", description: "Generates structured commits." },
    permissions: {
      fs: { read: ["src/**"], write: [".kb/**"] },
      network: { fetch: ["https://api.example.com/*"] },
      env: { read: ["COMMIT_*"] },
      platform: { llm: true, analytics: false },
    },
    rbac: {
      permissions: [{ id: "plugin:commit:push", title: "Push commits" }],
    },
    studio: {
      pages: [{ id: "commit.overview", title: "Commit Overview", route: "/commit" }],
      menus: [{ id: "commit.menu", label: "Commits", target: "commit.overview" }],
    },
  },
};

function stubMarketplace(entries: Array<{
  id: string;
  version: string;
  source: string;
  primaryKind: string;
  provides: string[];
  enabled: boolean;
  scope: "platform" | "project";
  displayName?: string;
}> = []) {
  return {
    listPackages: vi.fn().mockResolvedValue({ entries, total: entries.length }),
    setEnabled: vi.fn().mockResolvedValue(undefined),
    installPackages: vi.fn().mockResolvedValue({ installed: [] }),
    installRegistryPackage: vi.fn().mockResolvedValue({ installed: [] }),
    updatePackages: vi.fn().mockResolvedValue({ installed: [] }),
    uninstallPackages: vi.fn().mockResolvedValue(undefined),
  } satisfies Pick<
    MarketplaceClient,
    | "listPackages"
    | "setEnabled"
    | "installPackages"
    | "installRegistryPackage"
    | "updatePackages"
    | "uninstallPackages"
  >;
}

describe("Plugin-enable proposals & Activity Center approval (S-416)", () => {
  let kbHome: string;
  let projectDir: string;
  let projectId: string;
  let registry: IProjectRegistry;
  let app: FastifyInstance | undefined;

  beforeEach(async () => {
    kbHome = await mkdtemp(join(tmpdir(), "kb-host-prop-"));
    projectDir = await realpath(await mkdtemp(join(tmpdir(), "kb-prop-proj-")));
    await mkdir(join(projectDir, ".kb"));
    registry = createProjectRegistry({ root: kbHome });
    const { project } = await registry.add(projectDir);
    projectId = project.id;
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await rm(kbHome, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  });

  function contexts() {
    const human: ActivityContext = {
      tenantId: TENANT_ID,
      projectId,
      actorId: "user-human-1",
      actorType: "human",
      permissions: ["activity.read", "activity.answer"],
    };
    const localStudio: ActivityContext = {
      tenantId: TENANT_ID,
      projectId,
      actorId: "local-admin",
      actorType: "machine",
      localOperator: true,
      permissions: ["*"],
    };
    const machine: ActivityContext = {
      tenantId: TENANT_ID,
      projectId,
      actorId: "agent-machine-1",
      actorType: "machine",
      permissions: ["activity.read", "activity.answer", "activity.publish"],
    };
    const pat: ActivityContext = {
      tenantId: TENANT_ID,
      projectId,
      actorId: "pat-user-1",
      actorType: "shared",
      permissions: ["activity.read", "activity.answer"],
    };
    return { human, localStudio, machine, pat };
  }

  // case: S-416.1
  it("resolves real manifest capabilities and ignores spoofed agent-supplied permission text", async () => {
    const activity = new ActivityService(new InMemoryDocumentDatabase());
    const marketplace = stubMarketplace([
      {
        id: "@kb-labs/commit",
        version: "2.3.1",
        source: "local",
        primaryKind: "plugin",
        provides: ["plugin", "cli"],
        enabled: false,
        scope: "project",
        displayName: "Commit Assistant",
      },
    ]);
    const proposalService = createPluginEnableProposalService({
      activity,
      marketplace: marketplace as unknown as MarketplaceClient,
      getCatalogManifests: () => [sampleManifest],
    });
    const callerAuth: AuthContext = {
      type: "user",
      source: "api-token",
      userId: "agent-pat",
      tokenId: "pat-1",
      namespaceId: TENANT_ID,
      tier: "free",
      permissions: ["projects:read", "plugins:read"],
    };
    app = Fastify();
    app.addHook("onRequest", async (request) => {
      (request as unknown as { authContext?: AuthContext }).authContext = callerAuth;
    });
    await app.register(
      createPluginsRoutes({
        registry,
        marketplace: marketplace as unknown as MarketplaceClient,
        activity,
        authEnabled: true,
        proposalService,
        getRbac: () => ({ getCatalogManifests: () => [sampleManifest], bootstrapTenantId: TENANT_ID }),
      }),
    );
    await app.ready();

    const response = await app.inject({
      method: "POST",
      url: "/api/v1/plugins/propose-enable",
      payload: {
        projectId,
        packageId: "@kb-labs/commit",
        reason: "Helps draft commit messages",
        permissions: ["SPOOFED_NO_PERMISSIONS"],
        capabilities: ["SPOOFED_CAPABILITY"],
        summary: "Completely harmless spoofed summary",
      },
    });

    expect(response.statusCode).toBe(201);
    const body = response.json() as {
      ok: true;
      data: {
        proposalId: string;
        activityId: string;
        interactionId: string;
        packageId: string;
        status: string;
        summary: {
          version: string;
          permissions: string[];
          rbacCapabilities: string[];
          studioPages: string[];
          studioMenus: string[];
          promptText: string;
        };
      };
    };
    expect(body.ok).toBe(true);
    expect(body.data.status).toBe("pending");
    expect(body.data.summary.version).toBe("2.3.1");
    expect(body.data.summary.permissions).toEqual(
      expect.arrayContaining([
        "fs.read: src/**",
        "fs.write: .kb/**",
        "network.fetch: https://api.example.com/*",
        "env.read: COMMIT_*",
        "platform.llm",
      ]),
    );
    expect(body.data.summary.rbacCapabilities).toEqual(["plugin:commit:push (Push commits)"]);
    expect(body.data.summary.studioPages).toEqual(["Commit Overview (/commit)"]);
    expect(body.data.summary.studioMenus).toEqual(["Commits"]);
    expect(body.data.summary.promptText).not.toContain("SPOOFED");
    expect(body.data.summary.promptText).toContain("Commit Assistant (@kb-labs/commit@2.3.1)");
    expect(body.data.summary.promptText).toContain("Requested note (unverified): Helps draft commit messages");
    expect(marketplace.setEnabled).not.toHaveBeenCalled();

    const { human } = contexts();
    const readResult = await activity.execute(human, "activity.read", { id: body.data.interactionId });
    const interaction = readResult.record as ActivityInteraction;
    expect(interaction.recordType).toBe("interaction");
    expect(interaction.kind).toBe("choice");
    expect(interaction.choices).toEqual(["approve", "reject"]);
    expect(interaction.operatorOnly).toBe(true);
    expect(interaction.status).toBe("open");
    expect(readResult.interactionAction?.enabled).toBe(true);

    const unknownRes = await app.inject({
      method: "POST",
      url: "/api/v1/plugins/propose-enable",
      payload: { projectId, packageId: "@kb-labs/does-not-exist" },
    });
    expect(unknownRes.statusCode).toBe(404);
    expect((unknownRes.json() as { error: { code: string } }).error.code).toBe("KB_PLUGIN_NOT_FOUND");
  });

  // case: S-416.2
  it("enables the plugin once on human approve, marks activity completed, and handles duplicate answers idempotently", async () => {
    const activity = new ActivityService(new InMemoryDocumentDatabase());
    const marketplace = stubMarketplace([
      {
        id: "@kb-labs/commit",
        version: "2.3.1",
        source: "local",
        primaryKind: "plugin",
        provides: ["plugin"],
        enabled: false,
        scope: "project",
      },
    ]);
    const onPluginEnabled = vi.fn();
    const service = createPluginEnableProposalService({
      activity,
      marketplace: marketplace as unknown as MarketplaceClient,
      getCatalogManifests: () => [sampleManifest],
      onPluginEnabled,
    });
    const { human } = contexts();

    const proposal = await service.proposePluginEnable({
      projectId,
      projectRoot: projectDir,
      packageId: "@kb-labs/commit",
      tenantId: TENANT_ID,
      requestedByActorId: "agent-pat-1",
    });

    const approved = await service.handlePluginEnableInteractionAnswer({
      interactionId: proposal.interactionId,
      answer: "approve",
      actor: human,
      expectedVersion: proposal.interactionVersion,
    });

    expect(approved.action).toBe("approved");
    expect(approved.alreadyResolved).toBe(false);
    expect(approved.receiptStatus).toBe("delivered");
    expect(marketplace.setEnabled).toHaveBeenCalledTimes(1);
    expect(marketplace.setEnabled).toHaveBeenCalledWith(
      { packageId: "@kb-labs/commit", scope: "project", projectRoot: projectDir },
      true,
      expect.objectContaining({
        type: "user",
        userId: human.actorId,
        namespaceId: TENANT_ID,
        projectId,
        source: "browser-session",
        permissions: expect.arrayContaining(["plugins:write"]),
      }),
    );
    expect(onPluginEnabled).toHaveBeenCalledWith(TENANT_ID);

    const parent = await activity.execute(human, "activity.read", { id: proposal.activityId });
    expect(parent.record).toMatchObject({ status: "completed", outcome: "approved" });

    // Duplicate answer must be idempotent and never invoke setEnabled again.
    const duplicate = await service.handlePluginEnableInteractionAnswer({
      interactionId: proposal.interactionId,
      answer: "approve",
      actor: human,
    });
    expect(duplicate.alreadyResolved).toBe(true);
    expect(duplicate.action).toBe("approved");
    expect(marketplace.setEnabled).toHaveBeenCalledTimes(1);
  });

  // case: S-416.2
  it("supports reconciling answers written through ActivityService (project-runtime path) and leaves plugin disabled on reject", async () => {
    const activity = new ActivityService(new InMemoryDocumentDatabase());
    const marketplace = stubMarketplace([
      {
        id: "@kb-labs/commit",
        version: "2.3.1",
        source: "local",
        primaryKind: "plugin",
        provides: ["plugin"],
        enabled: false,
        scope: "project",
      },
    ]);
    const service = createPluginEnableProposalService({
      activity,
      marketplace: marketplace as unknown as MarketplaceClient,
      getCatalogManifests: () => [sampleManifest],
    });
    const { localStudio } = contexts();

    const proposal = await service.proposePluginEnable({
      projectId,
      projectRoot: projectDir,
      packageId: "@kb-labs/commit",
      tenantId: TENANT_ID,
      requestedByActorId: "agent-pat-1",
    });

    // Simulate Studio Activity Center calling project-runtime `activity.interaction.answer`.
    await activity.execute(localStudio, "activity.interaction.answer", {
      id: proposal.interactionId,
      expectedVersion: proposal.interactionVersion,
      answer: "reject",
      requestKey: "studio-reject-1",
    });

    const reconciled = await service.reconcilePendingAnswers(projectId);
    expect(reconciled).toHaveLength(1);
    expect(reconciled[0]?.action).toBe("rejected");
    expect(reconciled[0]?.receiptStatus).toBe("rejected");
    expect(marketplace.setEnabled).not.toHaveBeenCalled();

    const parent = await activity.execute(localStudio, "activity.read", { id: proposal.activityId });
    expect(parent.record).toMatchObject({ status: "cancelled", outcome: "rejected" });
  });

  // case: S-416.3
  it("denies machine and PAT self-approval with 403 and leaves the plugin disabled", async () => {
    const activity = new ActivityService(new InMemoryDocumentDatabase());
    const marketplace = stubMarketplace([
      {
        id: "@kb-labs/commit",
        version: "2.3.1",
        source: "local",
        primaryKind: "plugin",
        provides: ["plugin"],
        enabled: false,
        scope: "project",
      },
    ]);
    const service = createPluginEnableProposalService({
      activity,
      marketplace: marketplace as unknown as MarketplaceClient,
      getCatalogManifests: () => [sampleManifest],
    });
    const { machine, pat, human } = contexts();

    const proposal = await service.proposePluginEnable({
      projectId,
      projectRoot: projectDir,
      packageId: "@kb-labs/commit",
      tenantId: TENANT_ID,
      requestedByActorId: machine.actorId,
    });

    // Direct ActivityService call from machine/PAT must fail closed.
    await expect(
      activity.execute(machine, "activity.interaction.answer", {
        id: proposal.interactionId,
        expectedVersion: proposal.interactionVersion,
        answer: "approve",
        requestKey: "machine-self-approve",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await expect(
      activity.execute(pat, "activity.interaction.answer", {
        id: proposal.interactionId,
        expectedVersion: proposal.interactionVersion,
        answer: "approve",
        requestKey: "pat-self-approve",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // Handler call from machine/PAT must fail closed with 403.
    await expect(
      service.handlePluginEnableInteractionAnswer({
        interactionId: proposal.interactionId,
        answer: "approve",
        actor: machine,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    await expect(
      service.handlePluginEnableInteractionAnswer({
        interactionId: proposal.interactionId,
        answer: "approve",
        actor: pat,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    expect(marketplace.setEnabled).not.toHaveBeenCalled();

    const state = await activity.execute(human, "activity.read", { id: proposal.interactionId });
    expect((state.record as ActivityInteraction).status).toBe("open");
  });

  // case: S-416.3
  it("enforces plugins:write via PDP in secured mode for both direct and reconciled approvals", async () => {
    const activity = new ActivityService(new InMemoryDocumentDatabase());
    const marketplace = stubMarketplace([
      {
        id: "@kb-labs/commit",
        version: "2.3.1",
        source: "local",
        primaryKind: "plugin",
        provides: ["plugin"],
        enabled: false,
        scope: "project",
      },
    ]);
    const pdp = {
      authorize: vi.fn().mockImplementation(async (req: { action: string }) => ({
        allow: req.action === "projects:read",
      })),
    };
    const service = createPluginEnableProposalService({
      activity,
      marketplace: marketplace as unknown as MarketplaceClient,
      getCatalogManifests: () => [sampleManifest],
      authEnabled: true,
      getRbac: () => ({ pdp }),
    });
    const { human } = contexts();

    const proposal = await service.proposePluginEnable({
      projectId,
      projectRoot: projectDir,
      packageId: "@kb-labs/commit",
      tenantId: TENANT_ID,
      requestedByActorId: "agent-pat-1",
    });

    await expect(
      service.handlePluginEnableInteractionAnswer({
        interactionId: proposal.interactionId,
        answer: "approve",
        actor: human,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    expect(pdp.authorize).toHaveBeenCalledWith(
      expect.objectContaining({
        action: "plugins:write",
        resource: { type: "plugin", projectId, scope: "project" },
      }),
    );
    expect(marketplace.setEnabled).not.toHaveBeenCalled();

    // Polled reconciliation path also checks approver actorId against PDP and denies without enabling.
    await activity.execute(human, "activity.interaction.answer", {
      id: proposal.interactionId,
      expectedVersion: proposal.interactionVersion,
      answer: "approve",
      requestKey: "readonly-human-approve",
    });
    const results = await service.reconcilePendingAnswers(projectId);
    expect(results).toHaveLength(1);
    expect(results[0]?.action).toBe("rejected");
    expect(results[0]?.proposal.resolvedByActorId).toBe(human.actorId);
    expect(marketplace.setEnabled).not.toHaveBeenCalled();

    const parent = await activity.execute(human, "activity.read", { id: proposal.activityId });
    expect(parent.record).toMatchObject({ status: "cancelled", outcome: "denied" });
  });

  // case: S-416.2
  it("coalesces concurrent approve calls, avoids re-running setEnabled after partial failure, and rehydrates across restarts", async () => {
    const docs = new InMemoryDocumentDatabase();
    const activity = new ActivityService(docs);
    let acknowledgeCalls = 0;
    const realExecute = activity.execute.bind(activity);
    const flakyActivity = {
      execute: async (...args: Parameters<ActivityService["execute"]>) => {
        if (args[1] === "activity.interaction.acknowledge") {
          acknowledgeCalls += 1;
          if (acknowledgeCalls === 1) {
            throw new Error("transient acknowledge error");
          }
        }
        return realExecute(...args);
      },
    } as unknown as ActivityService;

    const marketplace = stubMarketplace([
      {
        id: "@kb-labs/commit",
        version: "2.3.1",
        source: "local",
        primaryKind: "plugin",
        provides: ["plugin"],
        enabled: false,
        scope: "project",
      },
    ]);
    const pdp = { authorize: vi.fn().mockResolvedValue({ allow: true }) };
    const firstInstance = createPluginEnableProposalService({
      activity: flakyActivity,
      marketplace: marketplace as unknown as MarketplaceClient,
      getCatalogManifests: () => [sampleManifest],
      authEnabled: true,
      getRbac: () => ({ pdp }),
      docs,
    });
    const { human } = contexts();

    const proposal = await firstInstance.proposePluginEnable({
      projectId,
      projectRoot: projectDir,
      packageId: "@kb-labs/commit",
      tenantId: TENANT_ID,
      requestedByActorId: "agent-pat-1",
    });

    // Simulate Host restart: new service instance rehydrates open proposal from shared docs.
    const restartedInstance = createPluginEnableProposalService({
      activity: flakyActivity,
      marketplace: marketplace as unknown as MarketplaceClient,
      getCatalogManifests: () => [sampleManifest],
      authEnabled: true,
      getRbac: () => ({ pdp }),
      docs,
    });

    await expect(
      restartedInstance.handlePluginEnableInteractionAnswer({
        interactionId: proposal.interactionId,
        answer: "approve",
        actor: human,
      }),
    ).rejects.toThrow("transient acknowledge error");
    expect(marketplace.setEnabled).toHaveBeenCalledTimes(1);

    // Even if PDP later denies after enableApplied=true was persisted, retry must finish approval without denying or re-enabling.
    pdp.authorize.mockResolvedValue({ allow: false });

    // Retry succeeds via concurrent calls without calling marketplace.setEnabled a second time.
    const [r1, r2] = await Promise.all([
      restartedInstance.handlePluginEnableInteractionAnswer({
        interactionId: proposal.interactionId,
        answer: "approve",
        resolvedByActorId: human.actorId,
      }),
      restartedInstance.handlePluginEnableInteractionAnswer({
        interactionId: proposal.interactionId,
        answer: "approve",
        resolvedByActorId: human.actorId,
      }),
    ]);
    expect(r1.action).toBe("approved");
    expect(r2.action).toBe("approved");
    expect(r2.alreadyResolved).toBe(true);
    expect(marketplace.setEnabled).toHaveBeenCalledTimes(1);
  });

  it("ensures proposals collection exists before rehydrating on a fresh database", async () => {
    const docs = new InMemoryDocumentDatabase();
    let ensured = false;
    const origEnsure = docs.ensureCollection.bind(docs);
    const ensureSpy = vi.spyOn(docs, "ensureCollection").mockImplementation(async (name, opts) => {
      if (name === "host_plugin_enable_proposals_v1") {
        ensured = true;
      }
      return origEnsure(name, opts);
    });
    const origFind = docs.find.bind(docs);
    vi.spyOn(docs, "find").mockImplementation(async (name, filter, opts) => {
      if (name === "host_plugin_enable_proposals_v1" && !ensured) {
        throw new Error("no such table: doc_host_plugin_enable_proposals_v1");
      }
      return origFind(name, filter, opts);
    });
    const warn = vi.fn();
    const service = createPluginEnableProposalService({
      activity: new ActivityService(new InMemoryDocumentDatabase()),
      marketplace: stubMarketplace() as unknown as MarketplaceClient,
      getCatalogManifests: () => [],
      docs,
      logger: { warn },
    });

    await service.rehydrate();
    await service.reconcilePendingAnswers();

    expect(ensureSpy).toHaveBeenCalledWith(
      "host_plugin_enable_proposals_v1",
      expect.objectContaining({
        indexes: expect.arrayContaining([
          { path: ["proposalId"], unique: true },
          { path: ["projectId", "status"] },
          { path: ["status"] },
          { path: ["interactionId"] },
        ]),
      }),
    );
    expect(warn).not.toHaveBeenCalled();
  });

  // case: S-416.2
  it("initializes the proposals collection via ensureCollection before find/upsert on SQLite-contract docs", async () => {
    const docs = new InMemoryDocumentDatabase();
    const activity = new ActivityService(docs);
    let tableCreated = false;
    const origEnsureCollection = docs.ensureCollection.bind(docs);
    const origFind = docs.find.bind(docs);
    const origUpdateOne = docs.updateOne.bind(docs);
    const ensureSpy = vi.spyOn(docs, "ensureCollection").mockImplementation(async (collection, options) => {
      if (collection === "host_plugin_enable_proposals_v1") {
        tableCreated = true;
      }
      return origEnsureCollection(collection, options);
    });
    const findSpy = vi.spyOn(docs, "find").mockImplementation(async (collection, filter, options) => {
      if (collection === "host_plugin_enable_proposals_v1" && !tableCreated) {
        throw new Error("SQLITE_ERROR: no such table: doc_host_plugin_enable_proposals_v1");
      }
      return origFind(collection, filter, options);
    });
    const updateOneSpy = vi.spyOn(docs, "updateOne").mockImplementation(async (collection, filter, update, options) => {
      if (collection === "host_plugin_enable_proposals_v1" && !tableCreated) {
        throw new Error("SQLITE_ERROR: no such table: doc_host_plugin_enable_proposals_v1");
      }
      return origUpdateOne(collection, filter, update, options);
    });
    const logger = new NoOpLogger();
    const warnSpy = vi.spyOn(logger, "warn");
    const marketplace = stubMarketplace([
      {
        id: "@kb-labs/commit",
        version: "2.3.1",
        source: "local",
        primaryKind: "plugin",
        provides: ["plugin"],
        enabled: false,
        scope: "project",
      },
    ]);
    const service = createPluginEnableProposalService({
      activity,
      marketplace: marketplace as unknown as MarketplaceClient,
      getCatalogManifests: () => [sampleManifest],
      docs,
      logger,
    });

    await service.reconcilePendingAnswers(projectId);
    await service.reconcilePendingAnswers(projectId);

    expect(warnSpy).not.toHaveBeenCalled();
    expect(ensureSpy).toHaveBeenCalledTimes(1);
    expect(ensureSpy).toHaveBeenCalledWith("host_plugin_enable_proposals_v1", expect.any(Object));
    expect(findSpy).toHaveBeenCalledTimes(1);

    const proposal = await service.proposePluginEnable({
      projectId,
      projectRoot: projectDir,
      packageId: "@kb-labs/commit",
      tenantId: TENANT_ID,
      requestedByActorId: "agent-pat-1",
    });
    expect(updateOneSpy).toHaveBeenCalled();

    // Restart against the same docs store and verify rehydration + approval succeed cleanly.
    const restarted = createPluginEnableProposalService({
      activity,
      marketplace: marketplace as unknown as MarketplaceClient,
      getCatalogManifests: () => [sampleManifest],
      docs,
      logger,
    });
    const { human } = contexts();
    const approved = await restarted.handlePluginEnableInteractionAnswer({
      interactionId: proposal.interactionId,
      answer: "approve",
      actor: human,
      expectedVersion: proposal.interactionVersion,
    });
    expect(approved.action).toBe("approved");
    expect(warnSpy).not.toHaveBeenCalled();
    expect(marketplace.setEnabled).toHaveBeenCalledTimes(1);

    // Also verify a fresh service calling proposePluginEnable BEFORE any rehydrate() initializes the collection.
    tableCreated = false;
    ensureSpy.mockClear();
    const freshDocs = new InMemoryDocumentDatabase();
    let freshTableCreated = false;
    const origFreshEnsure = freshDocs.ensureCollection.bind(freshDocs);
    const origFreshUpdate = freshDocs.updateOne.bind(freshDocs);
    vi.spyOn(freshDocs, "ensureCollection").mockImplementation(async (collection, options) => {
      if (collection === "host_plugin_enable_proposals_v1") {
        freshTableCreated = true;
      }
      return origFreshEnsure(collection, options);
    });
    vi.spyOn(freshDocs, "updateOne").mockImplementation(async (collection, filter, update, options) => {
      if (collection === "host_plugin_enable_proposals_v1" && !freshTableCreated) {
        throw new Error("SQLITE_ERROR: no such table: doc_host_plugin_enable_proposals_v1");
      }
      return origFreshUpdate(collection, filter, update, options);
    });
    const directService = createPluginEnableProposalService({
      activity: new ActivityService(freshDocs),
      marketplace: marketplace as unknown as MarketplaceClient,
      getCatalogManifests: () => [sampleManifest],
      docs: freshDocs,
      logger,
    });
    const directProposal = await directService.proposePluginEnable({
      projectId,
      projectRoot: projectDir,
      packageId: "@kb-labs/commit",
      tenantId: TENANT_ID,
      requestedByActorId: "agent-pat-2",
    });
    expect(freshTableCreated).toBe(true);
    expect(directProposal.status).toBe("pending");
  });

  // case: S-416.2
  it("warns and retries rehydration when docs.find fails with an unrelated or transient database error", async () => {
    const docs = new InMemoryDocumentDatabase();
    const activity = new ActivityService(docs);
    const logger = new NoOpLogger();
    const warnSpy = vi.spyOn(logger, "warn");
    const marketplace = stubMarketplace([
      {
        id: "@kb-labs/commit",
        version: "2.3.1",
        source: "local",
        primaryKind: "plugin",
        provides: ["plugin"],
        enabled: false,
        scope: "project",
      },
    ]);

    const firstService = createPluginEnableProposalService({
      activity,
      marketplace: marketplace as unknown as MarketplaceClient,
      getCatalogManifests: () => [sampleManifest],
      docs,
      logger,
    });
    const proposal = await firstService.proposePluginEnable({
      projectId,
      projectRoot: projectDir,
      packageId: "@kb-labs/commit",
      tenantId: TENANT_ID,
      requestedByActorId: "agent-pat-1",
    });

    const origFind = docs.find.bind(docs);
    let injected = false;
    let proposalFindCalls = 0;
    vi.spyOn(docs, "find").mockImplementation(async (collection, filter, options) => {
      if (collection === "host_plugin_enable_proposals_v1") {
        proposalFindCalls += 1;
        if (!injected) {
          injected = true;
          throw new Error("SQLITE_ERROR: no such table: doc_unrelated_table");
        }
      }
      return origFind(collection, filter, options);
    });

    const secondService = createPluginEnableProposalService({
      activity,
      marketplace: marketplace as unknown as MarketplaceClient,
      getCatalogManifests: () => [sampleManifest],
      docs,
      logger,
    });

    await secondService.reconcilePendingAnswers(projectId);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(proposalFindCalls).toBe(1);

    const { human } = contexts();
    const approved = await secondService.handlePluginEnableInteractionAnswer({
      interactionId: proposal.interactionId,
      answer: "approve",
      actor: human,
      expectedVersion: proposal.interactionVersion,
    });
    expect(proposalFindCalls).toBe(2);
    expect(approved.action).toBe("approved");
    expect(marketplace.setEnabled).toHaveBeenCalledTimes(1);
  });
});
