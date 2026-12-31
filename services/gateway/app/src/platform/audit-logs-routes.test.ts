import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import {
  PERMISSIONS,
  type AuthorizationDecision,
  type AuthorizationRequest,
  type IPolicyDecisionPoint,
  type Identity,
  type PolicyDecision,
} from "@kb-labs/core-contracts";
import { createInMemoryDocumentDatabase } from "@kb-labs/core-platform/inmemory";
import type { IDocumentDatabase } from "@kb-labs/core-platform/adapters";
import type { AuthContext } from "@kb-labs/gateway-contracts";
import { registerAuditLogsRoutes } from "./audit-logs-routes.js";

function createTestPdp(
  grants: { org?: readonly string[]; projects?: Record<string, readonly string[]> },
): IPolicyDecisionPoint {
  const allows = (action: string, projectId?: string): boolean => {
    if (grants.org?.includes(action)) {
      return true;
    }
    if (projectId && grants.projects?.[projectId]?.includes(action)) {
      return true;
    }
    return false;
  };
  return {
    async check(_identity: Identity, action: string): Promise<PolicyDecision> {
      return allows(action) ? { allow: true } : { allow: false, reason: "permission_denied" };
    },
    async enumeratePermissions(): Promise<string[]> {
      return [...(grants.org ?? [])];
    },
    async authorize(req: AuthorizationRequest): Promise<AuthorizationDecision> {
      const projectId = req.resource?.scope === "project" ? req.resource.projectId : undefined;
      const allow = allows(req.action, projectId);
      return {
        allow,
        reason: allow ? "granted" : "permission_denied",
        policyRevision: 1,
        effectivePermissions: allow ? [req.action] : [],
      };
    },
  };
}

async function seedLog(
  docs: IDocumentDatabase,
  entry: {
    logId: string;
    timestamp: number;
    level?: string;
    message?: string;
    source?: string;
    fields?: Record<string, unknown>;
  },
): Promise<void> {
  await docs.insertOne("logs", {
    logId: entry.logId,
    timestamp: entry.timestamp,
    level: entry.level ?? "info",
    message: entry.message ?? entry.logId,
    source: entry.source ?? "gateway",
    fields: entry.fields ?? {},
  });
}

async function buildApp(options: {
  docs?: IDocumentDatabase;
  authEnabled: boolean;
  auth?: AuthContext;
  pdp?: IPolicyDecisionPoint;
}) {
  const app = Fastify();
  app.addHook("onRequest", async (request) => {
    request.authContext = options.auth;
  });
  registerAuditLogsRoutes(app, {
    docs: options.docs,
    authEnabled: options.authEnabled,
    pdp: options.pdp,
  });
  await app.ready();
  return app;
}

const tenantAUser: AuthContext = {
  type: "user",
  userId: "usr-1",
  namespaceId: "tenant-a",
  tier: "pro",
  permissions: [],
};

describe("registerAuditLogsRoutes", () => {
  it("allows local mode without auth and degrades cleanly when docs are absent", async () => {
    const degradedApp = await buildApp({ authEnabled: false });
    const degradedRes = await degradedApp.inject("/api/v1/admin/logs");
    expect(degradedRes.statusCode).toBe(200);
    expect(degradedRes.json()).toMatchObject({
      ok: true,
      data: { logs: [], hasMore: false, mode: "local", degraded: true },
    });

    const degradedExport = await degradedApp.inject("/api/v1/admin/logs/export?maxRecords=5");
    expect(degradedExport.statusCode).toBe(200);
    expect(degradedExport.json()).toMatchObject({
      ok: true,
      data: { logs: [], truncated: false, limit: 5, mode: "local", degraded: true },
    });
    await degradedApp.close();

    const docs = createInMemoryDocumentDatabase();
    await seedLog(docs, {
      logId: "local-1",
      timestamp: 1000,
      fields: { origin: "platform", event: "rbac.role.updated" },
    });
    const localApp = await buildApp({ docs, authEnabled: false });
    const res = await localApp.inject("/api/v1/admin/logs");
    expect(res.statusCode).toBe(200);
    expect(res.json().data.mode).toBe("local");
    expect(res.json().data.degraded).toBe(false);
    expect(res.json().data.logs).toHaveLength(1);
    await localApp.close();
  });

  it("enforces 401/403/400 auth, tenant, permission, and origin boundaries", async () => {
    const docs = createInMemoryDocumentDatabase();

    const unauthApp = await buildApp({
      docs,
      authEnabled: true,
      pdp: createTestPdp({ org: [PERMISSIONS.AUDIT_READ] }),
    });
    expect((await unauthApp.inject("/api/v1/admin/logs")).statusCode).toBe(401);
    expect((await unauthApp.inject("/api/v1/admin/logs/export")).statusCode).toBe(401);
    await unauthApp.close();

    const noTenantApp = await buildApp({
      docs,
      authEnabled: true,
      auth: { ...tenantAUser, namespaceId: "" },
      pdp: createTestPdp({ org: [PERMISSIONS.AUDIT_READ] }),
    });
    expect((await noTenantApp.inject("/api/v1/admin/logs")).statusCode).toBe(403);
    await noTenantApp.close();

    const noPermApp = await buildApp({
      docs,
      authEnabled: true,
      auth: tenantAUser,
      pdp: createTestPdp({ org: [PERMISSIONS.USERS_READ] }),
    });
    expect((await noPermApp.inject("/api/v1/admin/logs")).statusCode).toBe(403);
    expect((await noPermApp.inject("/api/v1/admin/logs/export")).statusCode).toBe(403);
    expect((await noPermApp.inject("/api/v1/admin/logs/log-1/related")).statusCode).toBe(403);
    expect((await noPermApp.inject("/api/v1/admin/logs?origin=invalid")).statusCode).toBe(400);
    await noPermApp.close();

    const auditOnlyApp = await buildApp({
      docs,
      authEnabled: true,
      auth: tenantAUser,
      pdp: createTestPdp({ org: [PERMISSIONS.AUDIT_READ] }),
    });
    expect((await auditOnlyApp.inject("/api/v1/admin/logs?origin=plugin")).statusCode).toBe(403);
    await auditOnlyApp.close();
  });

  it("enforces tenant isolation, audit-only origin filtering, and project-scoped access", async () => {
    const docs = createInMemoryDocumentDatabase();
    await seedLog(docs, {
      logId: "a-platform",
      timestamp: 3000,
      fields: { tenantId: "tenant-a", projectId: "proj-a", origin: "platform", event: "rbac.role.created" },
    });
    await seedLog(docs, {
      logId: "a-plugin",
      timestamp: 2000,
      fields: { tenantId: "tenant-a", projectId: "proj-a", origin: "plugin", event: "plugin.run" },
    });
    await seedLog(docs, {
      logId: "a-other-proj",
      timestamp: 1500,
      fields: { tenantId: "tenant-a", projectId: "proj-b", origin: "platform", event: "rbac.role.deleted" },
    });
    await seedLog(docs, {
      logId: "b-platform",
      timestamp: 4000,
      fields: { tenantId: "tenant-b", projectId: "proj-a", origin: "platform", event: "rbac.role.created" },
    });

    const auditOnlyApp = await buildApp({
      docs,
      authEnabled: true,
      auth: tenantAUser,
      pdp: createTestPdp({ org: [PERMISSIONS.AUDIT_READ] }),
    });
    const auditOnlyRes = await auditOnlyApp.inject("/api/v1/admin/logs");
    expect(auditOnlyRes.statusCode).toBe(200);
    expect(auditOnlyRes.json().data.logs.map((l: { id: string }) => l.id)).toEqual([
      "a-platform",
      "a-other-proj",
    ]);
    await auditOnlyApp.close();

    const fullApp = await buildApp({
      docs,
      authEnabled: true,
      auth: tenantAUser,
      pdp: createTestPdp({ org: [PERMISSIONS.AUDIT_READ, PERMISSIONS.LOGS_READ] }),
    });
    const fullRes = await fullApp.inject("/api/v1/admin/logs?event=rbac.*");
    expect(fullRes.statusCode).toBe(200);
    expect(fullRes.json().data.logs.map((l: { id: string }) => l.id)).toEqual([
      "a-platform",
      "a-other-proj",
    ]);
    await fullApp.close();

    const projScopedApp = await buildApp({
      docs,
      authEnabled: true,
      auth: tenantAUser,
      pdp: createTestPdp({ projects: { "proj-a": [PERMISSIONS.AUDIT_READ] } }),
    });
    expect((await projScopedApp.inject("/api/v1/admin/logs?projectId=proj-a")).statusCode).toBe(200);
    expect((await projScopedApp.inject("/api/v1/admin/logs?projectId=proj-b")).statusCode).toBe(403);
    await projScopedApp.close();
  });

  it("paginates deterministically by (timestamp DESC, logId DESC) and enforces export truncation limits", async () => {
    const docs = createInMemoryDocumentDatabase();
    await seedLog(docs, { logId: "ev-a", timestamp: 2000, fields: { tenantId: "tenant-a", origin: "platform" } });
    await seedLog(docs, { logId: "ev-b", timestamp: 2000, fields: { tenantId: "tenant-a", origin: "platform" } });
    await seedLog(docs, { logId: "ev-c", timestamp: 2000, fields: { tenantId: "tenant-a", origin: "platform" } });
    await seedLog(docs, { logId: "ev-d", timestamp: 1000, fields: { tenantId: "tenant-a", origin: "platform" } });

    const app = await buildApp({
      docs,
      authEnabled: true,
      auth: tenantAUser,
      pdp: createTestPdp({ org: [PERMISSIONS.AUDIT_READ, PERMISSIONS.LOGS_READ] }),
    });

    const p1 = (await app.inject("/api/v1/admin/logs?limit=2")).json().data;
    expect(p1.logs.map((l: { id: string }) => l.id)).toEqual(["ev-c", "ev-b"]);
    expect(p1.hasMore).toBe(true);
    expect(typeof p1.nextCursor).toBe("string");

    const p2 = (await app.inject(`/api/v1/admin/logs?limit=2&cursor=${encodeURIComponent(p1.nextCursor)}`)).json().data;
    expect(p2.logs.map((l: { id: string }) => l.id)).toEqual(["ev-a", "ev-d"]);
    expect(p2.hasMore).toBe(false);

    const badCursor = (await app.inject("/api/v1/admin/logs?limit=2&cursor=not-valid-base64")).json().data;
    expect(badCursor.logs.map((l: { id: string }) => l.id)).toEqual(["ev-c", "ev-b"]);

    const truncatedExport = (await app.inject("/api/v1/admin/logs/export?maxRecords=2")).json().data;
    expect(truncatedExport.logs.map((l: { id: string }) => l.id)).toEqual(["ev-c", "ev-b"]);
    expect(truncatedExport.truncated).toBe(true);
    expect(truncatedExport.limit).toBe(2);

    const fullExport = (await app.inject("/api/v1/admin/logs/export?maxRecords=10")).json().data;
    expect(fullExport.logs).toHaveLength(4);
    expect(fullExport.truncated).toBe(false);
    await app.close();
  });

  it("gates related logs by logs:read, audit:read for platform events, and tenant isolation", async () => {
    const docs = createInMemoryDocumentDatabase();
    await seedLog(docs, {
      logId: "plat-1",
      timestamp: 1000,
      fields: { tenantId: "tenant-a", origin: "platform", traceId: "tr-1" },
    });
    await seedLog(docs, {
      logId: "plug-1",
      timestamp: 1100,
      fields: { tenantId: "tenant-a", origin: "plugin", traceId: "tr-1" },
    });
    await seedLog(docs, {
      logId: "plug-2",
      timestamp: 1200,
      fields: { tenantId: "tenant-a", origin: "plugin", traceId: "tr-1" },
    });
    await seedLog(docs, {
      logId: "plat-other-tenant",
      timestamp: 1150,
      fields: { tenantId: "tenant-b", origin: "plugin", traceId: "tr-1" },
    });
    await seedLog(docs, {
      logId: "no-corr",
      timestamp: 1300,
      fields: { tenantId: "tenant-a", origin: "plugin" },
    });

    const logsOnlyApp = await buildApp({
      docs,
      authEnabled: true,
      auth: tenantAUser,
      pdp: createTestPdp({ org: [PERMISSIONS.LOGS_READ] }),
    });
    expect((await logsOnlyApp.inject("/api/v1/admin/logs/plat-1/related")).statusCode).toBe(403);
    expect((await logsOnlyApp.inject("/api/v1/admin/logs/plat-other-tenant/related")).statusCode).toBe(404);
    const pluginRelated = (await logsOnlyApp.inject("/api/v1/admin/logs/plug-1/related")).json().data;
    expect(pluginRelated.logs.map((l: { id: string }) => l.id)).toEqual(["plug-2"]);
    expect((await logsOnlyApp.inject("/api/v1/admin/logs/no-corr/related")).json().data).toEqual({
      logs: [],
      total: 0,
    });
    await logsOnlyApp.close();

    const bothApp = await buildApp({
      docs,
      authEnabled: true,
      auth: tenantAUser,
      pdp: createTestPdp({ org: [PERMISSIONS.LOGS_READ, PERMISSIONS.AUDIT_READ] }),
    });
    const allRelated = (await bothApp.inject("/api/v1/admin/logs/plat-1/related")).json().data;
    expect(allRelated.logs.map((l: { id: string }) => l.id)).toEqual(["plug-1", "plug-2"]);
    await bothApp.close();
  });
});
