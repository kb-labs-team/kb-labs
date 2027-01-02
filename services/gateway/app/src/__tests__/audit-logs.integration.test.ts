/**
 * Integration tests for unified actor-attributed logs and durable audit trail
 * through the real Gateway Fastify server.
 *
 * ZERO hand-rolled logger/cache/transport stubs. Uses real @kb-labs/gateway-auth stores,
 * real createInMemoryDocumentDatabase(), InMemoryCache, NoOpLogger, and mockServiceTransport.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PERMISSIONS } from "@kb-labs/core-contracts";
import { PlatformAuditStore } from "@kb-labs/core-platform";
import {
  InMemoryCache,
  InMemoryEventBus,
  createInMemoryDocumentDatabase,
  createInMemoryKVStore,
} from "@kb-labs/core-platform/inmemory";
import { NoOpLogger } from "@kb-labs/core-platform/noop";
import {
  ApiTokensStore,
  AuthProviderInstancesStore,
  AuthTransactionStore,
  AutomationGrantsStore,
  BUILTIN_ROLE_IDS,
  CredentialsStore,
  IdpGroupMappingsStore,
  InvitesStore,
  MembershipsStore,
  PasswordResetStore,
  PlatformAppsStore,
  PolicyRevisionsStore,
  ProjectMembershipsStore,
  ProviderRegistry,
  RbacPluginCatalogStore,
  RecoveryTokensStore,
  RoleBindingsStore,
  RolesStore,
  SecurityAuditStore,
  SessionsStore,
  UserIdentitiesStore,
  UsersStore,
  createEmailPasswordProvider,
  createPasswordPolicy,
  createPolicyPDP,
  createTenantResolver,
  createUserAuthService,
  ensureBootstrapAdmin,
} from "@kb-labs/gateway-auth";
import { seedGatewayTestPersonas } from "@kb-labs/gateway-auth/testing";
import { mockServiceTransport } from "@kb-labs/shared-testing";
import { createServer, type UserAuthServerDeps } from "../server.js";

const JWT_SECRET = "s474-gateway-audit-jwt-secret-at-least-32-chars!";
const INTERNAL_SECRET = "s474-gateway-audit-internal-secret";
const TENANT_A = "tenant-a";
const TENANT_B = "tenant-b";

function parseCookies(setCookieHeader: string | string[] | undefined): Record<string, string> {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : typeof setCookieHeader === "string"
      ? [setCookieHeader]
      : [];
  const out: Record<string, string> = {};
  for (const raw of list) {
    const first = raw.split(";")[0] ?? "";
    const eq = first.indexOf("=");
    if (eq > 0) {
      out[first.slice(0, eq).trim()] = decodeURIComponent(first.slice(eq + 1).trim());
    }
  }
  return out;
}

function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .map(([k, v]) => `${k}=${encodeURIComponent(v)}`)
    .join("; ");
}

function unwrapData<T>(payload: unknown): T {
  if (
    payload &&
    typeof payload === "object" &&
    "ok" in payload &&
    (payload as { ok?: unknown }).ok === true &&
    "data" in payload
  ) {
    return (payload as { data: T }).data;
  }
  return payload as T;
}

describe("Gateway unified actor-attributed logs and audit API (S-479)", () => {
  let tempRoot: string;
  let docs: ReturnType<typeof createInMemoryDocumentDatabase>;
  let app: Awaited<ReturnType<typeof createServer>>;
  let ownerUserId: string;
  let orgAdminEmail: string;
  let orgAdminPassword: string;
  let usersReadOnlyEmail: string;
  let usersReadOnlyPassword: string;
  let auditReadOnlyEmail: string;
  let auditReadOnlyPassword: string;
  let vasyaUserId: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "kb-gw-s474-"));
    docs = createInMemoryDocumentDatabase();
    const kv = createInMemoryKVStore();
    const cache = new InMemoryCache();
    const eventBus = new InMemoryEventBus();

    const policyRevisions = new PolicyRevisionsStore(docs, { eventBus, kv });
    const securityAudit = new SecurityAuditStore(docs);
    const users = new UsersStore(docs);
    const credentials = new CredentialsStore(docs);
    const memberships = new MembershipsStore(docs);
    const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 30_000 });
    const apiTokens = new ApiTokensStore(docs);
    const platformApps = new PlatformAppsStore(docs);
    const invites = new InvitesStore(docs);
    const authAudit = new PlatformAuditStore(docs);
    const roles = new RolesStore(docs, { policyRevisions });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions, legacyMemberships: memberships });
    const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
    const automationGrants = new AutomationGrantsStore(docs, { policyRevisions });
    const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
    const authProviderInstances = new AuthProviderInstancesStore(docs, { audit: securityAudit, policyRevisions });
    const userIdentities = new UserIdentitiesStore(docs);
    const authTransactions = new AuthTransactionStore(kv);
    const recoveryTokens = new RecoveryTokensStore(docs);

    await policyRevisions.initializeForNewTenant(TENANT_A);
    await policyRevisions.initializeForNewTenant(TENANT_B);
    await roles.ensureBuiltInRoles(TENANT_A);
    await roles.ensureBuiltInRoles(TENANT_B);

    const pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      idpGroupMappings,
      authProviderInstances,
      userIdentities,
      automationGrants,
      pluginCatalog: rbacPluginCatalog,
      apiTokens,
      sessions,
      platformApps,
      localMode: false,
    });

    let providerRegistry = new ProviderRegistry();
    const emailProviderA = createEmailPasswordProvider({ users, credentials, tenantId: TENANT_A, bcryptCost: 4 });
    providerRegistry.register(emailProviderA);

    const userAuthService = createUserAuthService({
      users,
      credentials,
      memberships,
      sessions,
      invites,
      passwordResets: new PasswordResetStore(docs),
      providers: providerRegistry,
      passwordPolicy: createPasswordPolicy({ minLength: 8, maxLength: 256, hibpEnabled: false }),
      jwtConfig: { secret: JWT_SECRET },
      accessTtlSec: 900,
      refreshTtlSec: 3600,
      bcryptCost: 4,
      securityAudit,
    });

    // Seed Owner, secondary org-admin, users:read-only user, and developer vasya
    const ownerPass = "OwnerStrongPassword!2026";
    await ensureBootstrapAdmin({
      bootstrap: { adminEmail: "owner@tenant-a.test", adminPassword: ownerPass, tenantId: TENANT_A },
      users,
      credentials,
      memberships,
      providers: await providerRegistry.operationalList(),
      bcryptCost: 4,
      logger: new NoOpLogger(),
    });
    ownerUserId = (await users.findByEmailTenant("owner@tenant-a.test", TENANT_A))!.userId;
    await users.setOwner(TENANT_A, ownerUserId);
    await roleBindings.addBinding({
      tenantId: TENANT_A,
      scopeType: "organization",
      userId: ownerUserId,
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
      originType: "system",
      originRef: "bootstrap",
      grantedBy: "system",
    });

    const seeded = await seedGatewayTestPersonas(
      { users, credentials, roles, roleBindings, projectMemberships },
      ["orgAdmin", "developer", "usersOnly", "auditOnly"],
      { tenantId: TENANT_A, grantedBy: ownerUserId },
    );
    orgAdminEmail = seeded.orgAdmin.email;
    orgAdminPassword = seeded.orgAdmin.password;
    vasyaUserId = seeded.developer.userId;
    usersReadOnlyEmail = seeded.usersOnly.email;
    usersReadOnlyPassword = seeded.usersOnly.password;
    auditReadOnlyEmail = seeded.auditOnly.email;
    auditReadOnlyPassword = seeded.auditOnly.password;

    const userAuth: UserAuthServerDeps = {
      userAuthService,
      users,
      memberships,
      sessions,
      apiTokens,
      platformApps,
      invites,
      authAudit,
      providers: providerRegistry,
      getProviders: () => providerRegistry,
      setProviders: (next) => {
        providerRegistry = next;
      },
      pdp,
      tenantResolver: createTenantResolver({ pattern: "{tenant}.kblabs.test" }),
      bootstrapTenantId: TENANT_A,
      cookieSecure: false,
      accessTtlSec: 900,
      refreshTtlSec: 3600,
      inviteTtlMs: 3_600_000,
      docs,
      kv,
      eventBus,
      platformRoot: tempRoot,
      policyRevisions,
      securityAudit,
      roles,
      roleBindings,
      projectMemberships,
      idpGroupMappings,
      automationGrants,
      rbacPluginCatalog,
      authProviderInstances,
      userIdentities,
      authTransactions,
      recoveryTokens,
    };

    app = await createServer(
      { port: 0, access: { mode: "secured" }, upstreams: {}, staticTokens: {} },
      cache,
      new NoOpLogger(),
      { secret: JWT_SECRET },
      undefined,
      mockServiceTransport(),
      userAuth,
    );
    await app.ready();
  });

  afterEach(async () => {
    await app?.close();
    await rm(tempRoot, { recursive: true, force: true });
  });

  async function loginAs(email: string, password: string): Promise<{ cookie: string; csrf: string }> {
    const res = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { host: `${TENANT_A}.kblabs.test` },
      payload: { email, password },
    });
    expect(res.statusCode).toBe(200);
    const cookies = parseCookies(res.headers["set-cookie"]);
    const csrfEntry = Object.entries(cookies).find(([k]) => k.toLowerCase().includes("csrf"));
    return { cookie: cookieHeader(cookies), csrf: csrfEntry?.[1] ?? "" };
  }

  // case: S-479.1
  it("records failed login as anonymous denied without password and successful login as user success in logs", async () => {
    const wrongPass = "wrong-password-sentinel-999";
    const failRes = await app.inject({
      method: "POST",
      url: "/auth/login",
      headers: { host: `${TENANT_A}.kblabs.test` },
      payload: { email: orgAdminEmail, password: wrongPass },
    });
    expect(failRes.statusCode).toBe(401);

    const admin = await loginAs(orgAdminEmail, orgAdminPassword);
    const logsRes = await app.inject({
      method: "GET",
      url: "/api/v1/admin/logs?origin=platform&event=auth.login&limit=50",
      headers: { cookie: admin.cookie },
    });
    expect(logsRes.statusCode).toBe(200);
    expect(logsRes.body).not.toContain(wrongPass);

    const payload = unwrapData<{ logs: Array<Record<string, unknown>> }>(logsRes.json());
    expect(payload.logs.some((r) => r.origin === "platform" && r.actorType === "anonymous" && r.outcome === "denied")).toBe(true);
    expect(payload.logs.some((r) => r.origin === "platform" && r.actorType === "user" && r.outcome === "success" && Boolean(r.actorLabel))).toBe(true);
  });

  // case: S-479.2
  it("records confirmed RBAC create, update with compact diff, binding, and delete preserving targetLabel in logs", async () => {
    const admin = await loginAs(orgAdminEmail, orgAdminPassword);
    const csrfHeaders = {
      cookie: admin.cookie,
      host: `${TENANT_A}.kblabs.test`,
      origin: `http://${TENANT_A}.kblabs.test`,
      "sec-fetch-site": "same-origin",
      "x-csrf-token": admin.csrf,
    };

    const createRes = await app.inject({
      method: "POST",
      url: "/auth/roles",
      headers: csrfHeaders,
      payload: {
        slug: "audit-test-role",
        title: "Audit Test Role",
        scope: "organization",
        permissions: [PERMISSIONS.PROJECTS_READ],
      },
    });
    expect(createRes.statusCode).toBe(201);

    const updateRes = await app.inject({
      method: "PUT",
      url: "/auth/roles/audit-test-role",
      headers: csrfHeaders,
      payload: {
        title: "Audit Test Role",
        permissions: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PLUGINS_READ],
      },
    });
    expect(updateRes.statusCode).toBe(200);

    const bindRes = await app.inject({
      method: "PUT",
      url: `/auth/users/${vasyaUserId}/roles`,
      headers: csrfHeaders,
      payload: { roleIds: ["audit-test-role"] },
    });
    expect(bindRes.statusCode).toBe(200);

    const deleteRes = await app.inject({
      method: "DELETE",
      url: "/auth/roles/audit-test-role",
      headers: csrfHeaders,
    });
    expect(deleteRes.statusCode).toBe(200);

    const logsRes = await app.inject({
      method: "GET",
      url: "/api/v1/admin/logs?origin=platform&event=rbac.*&limit=50",
      headers: { cookie: admin.cookie },
    });
    expect(logsRes.statusCode).toBe(200);
    const payload = unwrapData<{ logs: Array<Record<string, unknown>> }>(logsRes.json());
    expect(payload.logs.some((r) => r.targetLabel === "Audit Test Role" && r.outcome === "success")).toBe(true);
    expect(
      payload.logs.some((r) => {
        const diff = (r.details as { diff?: { added?: string[]; removed?: string[] } } | undefined)?.diff;
        return Array.isArray(diff?.added) && diff.added.includes(PERMISSIONS.PLUGINS_READ);
      }),
    ).toBe(true);
  });

  // case: S-479.3
  it("persists durable KB_AUTH_OWNER_PROTECTED denial in logs when secondary org-admin attempts disabling Owner", async () => {
    const admin = await loginAs(orgAdminEmail, orgAdminPassword);
    const disableRes = await app.inject({
      method: "POST",
      url: `/auth/users/${ownerUserId}/disable`,
      headers: {
        cookie: admin.cookie,
        host: `${TENANT_A}.kblabs.test`,
        origin: `http://${TENANT_A}.kblabs.test`,
        "sec-fetch-site": "same-origin",
        "x-csrf-token": admin.csrf,
      },
    });
    expect(disableRes.statusCode).toBe(409);
    expect(disableRes.json()).toMatchObject({ error: { code: "KB_AUTH_OWNER_PROTECTED" } });

    const logsRes = await app.inject({
      method: "GET",
      url: "/api/v1/admin/logs?origin=platform&outcome=denied&limit=50",
      headers: { cookie: admin.cookie },
    });
    expect(logsRes.statusCode).toBe(200);
    const payload = unwrapData<{ logs: Array<Record<string, unknown>> }>(logsRes.json());
    expect(payload.logs.some((r) => r.errorCode === "KB_AUTH_OWNER_PROTECTED" && r.origin === "platform")).toBe(true);
  });

  // case: S-479.7
  // case: S-479.8
  it("enforces audit:read vs users:read and exposes server-side /api/v1/admin/logs/export with truncation metadata", async () => {
    const reader = await loginAs(usersReadOnlyEmail, usersReadOnlyPassword);
    const deniedLogs = await app.inject({
      method: "GET",
      url: "/api/v1/admin/logs",
      headers: { cookie: reader.cookie },
    });
    expect(deniedLogs.statusCode).toBe(403);
    expect(deniedLogs.json()).toMatchObject({ error: { code: "KB_AUTH_FORBIDDEN" } });

    const deniedExport = await app.inject({
      method: "GET",
      url: "/api/v1/admin/logs/export",
      headers: { cookie: reader.cookie },
    });
    expect(deniedExport.statusCode).toBe(403);

    const admin = await loginAs(orgAdminEmail, orgAdminPassword);
    const exportRes = await app.inject({
      method: "GET",
      url: "/api/v1/admin/logs/export?origin=platform",
      headers: { cookie: admin.cookie },
    });
    expect(exportRes.statusCode).toBe(200);
    const exported = unwrapData<{ truncated?: boolean; limit?: number; logs?: unknown[] }>(exportRes.json());
    expect(typeof exported.truncated).toBe("boolean");
    expect(typeof exported.limit).toBe("number");
  });

  // case: S-479.7
  it("scopes audit:read-only callers to origin=platform even when origin param is omitted", async () => {
    await docs.insertOne("logs", {
      logId: "plugin-tech-log-1",
      timestamp: Date.now(),
      level: "info",
      message: "plugin debug chatter",
      source: "plugin",
      fields: { origin: "plugin", tenantId: TENANT_A, pluginId: "demo" },
    });
    await docs.insertOne("logs", {
      logId: "plat-ev-lookup-older",
      timestamp: Date.now() - 5_000,
      level: "info",
      message: "rbac.role.created",
      source: "gateway",
      fields: { origin: "platform", eventId: "plat-ev-lookup-older", tenantId: TENANT_A, event: "rbac.role.created" },
    });
    const auditor = await loginAs(auditReadOnlyEmail, auditReadOnlyPassword);

    const omittedOrigin = await app.inject({
      method: "GET",
      url: "/api/v1/admin/logs?limit=50",
      headers: { cookie: auditor.cookie },
    });
    expect(omittedOrigin.statusCode).toBe(200);
    const payload = unwrapData<{ logs: Array<Record<string, unknown>> }>(omittedOrigin.json());
    expect(payload.logs.length).toBeGreaterThan(0);
    expect(payload.logs.every((r) => r.origin === "platform")).toBe(true);
    expect(payload.logs.some((r) => r.id === "plugin-tech-log-1")).toBe(false);

    const explicitPlugin = await app.inject({
      method: "GET",
      url: "/api/v1/admin/logs?origin=plugin",
      headers: { cookie: auditor.cookie },
    });
    expect(explicitPlugin.statusCode).toBe(403);
    expect(explicitPlugin.json()).toMatchObject({ error: { code: "KB_AUTH_FORBIDDEN" } });

    const explicitPluginExport = await app.inject({
      method: "GET",
      url: "/api/v1/admin/logs/export?origin=plugin",
      headers: { cookie: auditor.cookie },
    });
    expect(explicitPluginExport.statusCode).toBe(403);
    expect(explicitPluginExport.json()).toMatchObject({ error: { code: "KB_AUTH_FORBIDDEN" } });

    const invalidOrigin = await app.inject({
      method: "GET",
      url: "/api/v1/admin/logs?origin=bogus",
      headers: { cookie: auditor.cookie },
    });
    expect(invalidOrigin.statusCode).toBe(400);
    expect(invalidOrigin.json()).toMatchObject({ error: { code: "KB_RUNTIME_INPUT_INVALID" } });

    const invalidOriginExport = await app.inject({
      method: "GET",
      url: "/api/v1/admin/logs/export?origin=bogus",
      headers: { cookie: auditor.cookie },
    });
    expect(invalidOriginExport.statusCode).toBe(400);

    // Exact eventId lookup (P2-07) — pick a non-first record so ignoring the filter fails.
    expect(payload.logs.length).toBeGreaterThanOrEqual(2);
    const targetLog = payload.logs[payload.logs.length - 1]!;
    const targetEventId = String(targetLog.eventId ?? targetLog.id);
    const byIdRes = await app.inject({
      method: "GET",
      url: `/api/v1/admin/logs?origin=platform&eventId=${encodeURIComponent(targetEventId)}&limit=1`,
      headers: { cookie: auditor.cookie },
    });
    expect(byIdRes.statusCode).toBe(200);
    const byIdPayload = unwrapData<{ logs: Array<Record<string, unknown>> }>(byIdRes.json());
    expect(byIdPayload.logs).toHaveLength(1);
    expect(byIdPayload.logs[0]?.eventId ?? byIdPayload.logs[0]?.id).toBe(targetEventId);

    const emptyOrigin = await app.inject({
      method: "GET",
      url: "/api/v1/admin/logs?origin=",
      headers: { cookie: auditor.cookie },
    });
    expect(emptyOrigin.statusCode).toBe(400);
    expect(emptyOrigin.json()).toMatchObject({ error: { code: "KB_RUNTIME_INPUT_INVALID" } });
  });

  // case: S-479.8
  it("denies logs:read-only access to platform target in /related and omits platform records from correlated results", async () => {
    const admin = await loginAs(orgAdminEmail, orgAdminPassword);
    await docs.insertOne("logs", {
      logId: "plat-ev-corr-1",
      timestamp: Date.now(),
      level: "info",
      message: "rbac.role.updated",
      source: "gateway",
      fields: { origin: "platform", tenantId: TENANT_A, requestId: "req-corr-1", event: "rbac.role.updated" },
    });
    await docs.insertOne("logs", {
      logId: "plug-ev-corr-1",
      timestamp: Date.now() + 10,
      level: "info",
      message: "plugin handled request",
      source: "plugin",
      fields: { origin: "plugin", tenantId: TENANT_A, requestId: "req-corr-1" },
    });
    await docs.insertOne("logs", {
      logId: "plug-ev-corr-2",
      timestamp: Date.now() + 20,
      level: "info",
      message: "plugin follow-up log",
      source: "plugin",
      fields: { origin: "plugin", tenantId: TENANT_A, requestId: "req-corr-1" },
    });

    // Give a fresh user logs:read-only via custom role
    const csrfHeaders = {
      cookie: admin.cookie,
      host: `${TENANT_A}.kblabs.test`,
      origin: `http://${TENANT_A}.kblabs.test`,
      "sec-fetch-site": "same-origin",
      "x-csrf-token": admin.csrf,
    };
    const createRoleRes = await app.inject({
      method: "POST",
      url: "/auth/roles",
      headers: csrfHeaders,
      payload: { slug: "logs-only-reader", title: "Logs Only", scope: "organization", permissions: [PERMISSIONS.LOGS_READ] },
    });
    expect(createRoleRes.statusCode).toBe(201);

    // Seed a logs-only user via orgAdmin invite flow
    const invRes = await app.inject({
      method: "POST",
      url: "/auth/invites",
      headers: csrfHeaders,
      payload: { email: "logs-only@tenant-a.test", authMode: "password", orgRoleIds: ["logs-only-reader"] },
    });
    expect(invRes.statusCode).toBe(201);
    const invData = unwrapData<{ activationUrl: string }>(invRes.json());
    const invUrl = new URL(invData.activationUrl);
    const token = decodeURIComponent(invUrl.pathname.split("/").pop()!);
    const actRes = await app.inject({
      method: "POST",
      url: "/auth/activate",
      headers: { host: `${TENANT_A}.kblabs.test` },
      payload: { token, password: "test-logs-only-pass-2026" },
    });
    expect(actRes.statusCode).toBe(200);

    // Ensure logs-only-reader binding is attached (createUserAuthService in this test harness omits roleBindings).
    const usersListRes = await app.inject({
      method: "GET",
      url: "/auth/users",
      headers: { cookie: admin.cookie, host: `${TENANT_A}.kblabs.test` },
    });
    const logsUser = unwrapData<{ users: Array<{ userId: string; email: string }> }>(usersListRes.json()).users.find(
      (u) => u.email === "logs-only@tenant-a.test",
    )!;
    const assignRes = await app.inject({
      method: "PUT",
      url: `/auth/users/${logsUser.userId}/roles`,
      headers: csrfHeaders,
      payload: { roleIds: ["logs-only-reader"] },
    });
    expect(assignRes.statusCode).toBe(200);

    const logsOnly = await loginAs("logs-only@tenant-a.test", "test-logs-only-pass-2026");

    // Platform target -> 403 KB_AUTH_FORBIDDEN
    const deniedPlatformTarget = await app.inject({
      method: "GET",
      url: "/api/v1/admin/logs/plat-ev-corr-1/related",
      headers: { cookie: logsOnly.cookie },
    });
    expect(deniedPlatformTarget.statusCode).toBe(403);
    expect(deniedPlatformTarget.json()).toMatchObject({ error: { code: "KB_AUTH_FORBIDDEN" } });

    // Plugin target -> 200, omits correlated platform record, and keeps correlated plugin record
    const pluginRelated = await app.inject({
      method: "GET",
      url: "/api/v1/admin/logs/plug-ev-corr-1/related",
      headers: { cookie: logsOnly.cookie },
    });
    expect(pluginRelated.statusCode).toBe(200);
    const relatedBody = unwrapData<{ logs: Array<{ id: string }> }>(pluginRelated.json());
    expect(relatedBody.logs.some((r) => r.id === "plat-ev-corr-1")).toBe(false);
    expect(relatedBody.logs.some((r) => r.id === "plug-ev-corr-2")).toBe(true);
  });
});
