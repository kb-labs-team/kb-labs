import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PERMISSIONS,
  WILDCARD_PERMISSION,
  type IComposableAuthAdapter,
  type ICredentialsIdentityProvider,
  type IRequestIdentityProvider,
} from "@kb-labs/core-contracts";
import { PlatformAuditStore } from "@kb-labs/core-platform";
import {
  InMemoryCache,
  InMemoryEventBus,
  createInMemoryDocumentDatabase,
  createInMemoryKVStore,
} from "@kb-labs/core-platform/inmemory";
import { NoOpLogger } from "@kb-labs/core-platform/noop";
import { readForwardedIdentity } from "@kb-labs/gateway-contracts";
import type { ManifestV3 } from "@kb-labs/plugin-contracts";
import {
  AccountResolver,
  ApiTokensStore,
  AuthProviderInstancesStore,
  AuthTransactionStore,
  AutomationGrantsStore,
  BUILTIN_ROLE_IDS,
  CredentialsStore,
  IdpGroupMappingsStore,
  InvitesStore,
  KvAssertionReplayGuard,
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
  createRateLimiter,
  createTenantResolver,
  createUserAuthService,
  ensureBootstrapAdmin,
} from "@kb-labs/gateway-auth";
import { mockServiceTransport } from "@kb-labs/shared-testing";
import { globalDispatcher } from "../hosts/dispatcher.js";
import { parseRecoverArgs, runRecover } from "../recover.js";
import { createServer, type UserAuthServerDeps } from "../server.js";

const JWT_SECRET = "adr0062-gateway-jwt-secret-at-least-32-chars!";
const INTERNAL_SECRET = "adr0062-gateway-internal-secret-value";
const TENANT_ID = "default";

const demoPluginManifest: ManifestV3 = {
  schema: "kb.plugin/3",
  id: "@acme/release-pro",
  version: "1.0.0",
  display: { name: "Release Pro" },
  rbac: {
    permissions: [
      { id: "deploy", title: "Deploy Release", defaultGrant: "none" },
      { id: "inspect", title: "Inspect Release", defaultGrant: "developer" },
    ],
  },
  cli: {
    commands: [
      {
        path: "release deploy",
        describe: "Deploy a release",
        handler: "./dist/commands/deploy.js",
        requiredPermissions: ["deploy"],
      },
      {
        path: "release inspect",
        describe: "Inspect a release",
        handler: "./dist/commands/inspect.js",
        requiredPermissions: ["inspect"],
      },
    ],
  },
};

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

function formatCookieHeader(cookies: Record<string, string>): string {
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

describe("ADR-0063 Gateway Auth Adapters, Transactions, Proxy SSO, Recovery, Scoped PATs, and Project RBAC", () => {
  let tempRoot: string;
  let docs: ReturnType<typeof createInMemoryDocumentDatabase>;
  let kv: ReturnType<typeof createInMemoryKVStore>;
  let cache: InMemoryCache;
  let eventBus: InMemoryEventBus;
  let userAuth: UserAuthServerDeps;
  let localPdp: ReturnType<typeof createPolicyPDP>;
  let ownerUserId: string;
  let ownerPassword: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), "kb-gw-adr0062-"));
    docs = createInMemoryDocumentDatabase();
    kv = createInMemoryKVStore();
    cache = new InMemoryCache();
    eventBus = new InMemoryEventBus();

    const policyRevisions = new PolicyRevisionsStore(docs, { eventBus, kv });
    const securityAudit = new SecurityAuditStore(docs);
    const users = new UsersStore(docs);
    const credentials = new CredentialsStore(docs);
    const memberships = new MembershipsStore(docs);
    const sessions = new SessionsStore(docs, {
      refreshTtlMs: 3_600_000,
      graceWindowMs: 30_000,
    });
    const apiTokens = new ApiTokensStore(docs);
    const platformApps = new PlatformAppsStore(docs);
    const invites = new InvitesStore(docs);
    const authAudit = new PlatformAuditStore(docs);
    const roles = new RolesStore(docs, { policyRevisions });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, {
      policyRevisions,
      legacyMemberships: memberships,
    });
    const idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
    const automationGrants = new AutomationGrantsStore(docs, { policyRevisions });
    const rbacPluginCatalog = new RbacPluginCatalogStore(docs, { roles, policyRevisions });
    const authProviderInstances = new AuthProviderInstancesStore(docs, {
      audit: securityAudit,
      policyRevisions,
    });
    const userIdentities = new UserIdentitiesStore(docs);
    const replayGuard = new KvAssertionReplayGuard(kv);
    const authTransactions = new AuthTransactionStore(kv);
    const recoveryTokens = new RecoveryTokensStore(docs);

    await policyRevisions.initializeForNewTenant(TENANT_ID);
    await roles.ensureBuiltInRoles(TENANT_ID);
    await rbacPluginCatalog.syncInstalledPlugins(TENANT_ID, [
      {
        pluginId: "@acme/release-pro",
        title: "Release Pro",
        version: "1.0.0",
        rbacPermissions: [
          { id: "deploy", title: "Deploy Release", defaultGrant: "none" },
          { id: "inspect", title: "Inspect Release", defaultGrant: "developer" },
        ],
      },
    ]);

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
    localPdp = createPolicyPDP({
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
      localMode: true,
    });

    const accountResolver = new AccountResolver({
      docs,
      users,
      userIdentities,
      authProviderInstances,
      invites,
      roles,
      roleBindings,
      projectMemberships,
      idpGroupMappings,
      policyRevisions,
      pdp,
      audit: securityAudit,
    });

    const corpLdapAdapter: ICredentialsIdentityProvider = {
      id: "corp-ldap",
      kind: "credentials",
      label: "Corporate LDAP",
      fields: [
        { name: "username", label: "Username", type: "text", required: true, secret: false, maxLength: 64 },
        { name: "passcode", label: "Passcode", type: "password", required: true, secret: true, maxLength: 64 },
      ],
      getOperationalState: async () => ({ state: "operational", checkedAt: Date.now() }),
      authenticate: async (input) => {
        if (input.credentials.username === "jdoe" && input.credentials.passcode === "ldap-pass-42") {
          return {
            ok: true,
            identity: {
              externalId: "ldap-uid-jdoe",
              username: "jdoe",
              email: "jdoe@corp.test",
              emailVerified: true,
              displayName: "Jane Doe",
              groups: ["eng-devs"],
              groupsComplete: true,
            },
          };
        }
        return { ok: false, reason: "invalid" };
      },
    };

    const corpSamlAdapter: IComposableAuthAdapter = {
      id: "corp-saml",
      label: "Corporate SAML",
      getOperationalState: async () => ({ state: "operational", checkedAt: Date.now() }),
      flows: {
        redirect: {
          expectedCallbackMethod: "POST",
          supportsCliLoopback: true,
          supportsCliDevice: true,
          startAuthorization: async ({ state }) => ({
            redirectUrl: `https://idp.example.test/saml/sso?RelayState=${encodeURIComponent(state)}`,
            expectedCallbackMethod: "POST",
          }),
          authenticateCallback: async (payload) => {
            const rawResp = payload.form?.SAMLResponse;
            const samlResponse = typeof rawResp === "string" ? rawResp : "";
            if (!samlResponse.startsWith("valid-assertion:")) {
              return { ok: false, reason: "invalid" };
            }
            const assertionId = samlResponse.slice("valid-assertion:".length);
            const fresh = await replayGuard.consumeOnce(
              `${payload.tenantId ?? TENANT_ID}:corp-saml`,
              assertionId,
              Date.now() + 300_000,
            );
            if (!fresh) {
              return { ok: false, reason: "replayed" };
            }
            return {
              ok: true,
              identity: {
                externalId: "saml-sub-alice",
                email: "saml-alice@corp.test",
                emailVerified: true,
                displayName: "SAML Alice",
              },
            };
          },
        },
      },
    };

    const corpProxyAdapter: IRequestIdentityProvider = {
      id: "corp-proxy",
      kind: "request",
      label: "OAuth2 Proxy",
      identityHeaderNames: ["x-auth-request-user", "x-auth-request-email"],
      upstreamLogoutUrl: "https://sso.corp.test/oauth2/sign_out",
      getOperationalState: async () => ({ state: "operational", checkedAt: Date.now() }),
      authenticateRequest: async (req) => {
        const uid = req.headers["x-auth-request-user"];
        const email = req.headers["x-auth-request-email"];
        if (typeof uid !== "string" || !uid) {
          return { ok: false, reason: "invalid" };
        }
        return {
          ok: true,
          identity: {
            externalId: uid,
            ...(typeof email === "string" ? { email, emailVerified: true } : {}),
          },
        };
      },
    };

    const emailProvider = createEmailPasswordProvider({
      users,
      credentials,
      tenantId: TENANT_ID,
      bcryptCost: 4,
    });
    let providerRegistry = new ProviderRegistry();
    providerRegistry.register(emailProvider);
    providerRegistry.register(corpLdapAdapter);
    providerRegistry.register(corpSamlAdapter);
    providerRegistry.register(corpProxyAdapter);

    await authProviderInstances.registerOrVerifyInstance({
      tenantId: TENANT_ID,
      providerId: "corp-ldap",
      adapterPackageId: "@corp/ldap",
      issuerOrDirectoryId: "ldaps://ldap.corp.test",
      actorId: "bootstrap",
    });
    await authProviderInstances.registerOrVerifyInstance({
      tenantId: TENANT_ID,
      providerId: "corp-saml",
      adapterPackageId: "@corp/saml",
      issuerOrDirectoryId: "https://idp.example.test/saml",
      actorId: "bootstrap",
    });
    await authProviderInstances.registerOrVerifyInstance({
      tenantId: TENANT_ID,
      providerId: "corp-proxy",
      adapterPackageId: "@corp/proxy",
      issuerOrDirectoryId: "https://sso.corp.test",
      actorId: "bootstrap",
    });

    const passwordResets = new PasswordResetStore(docs);
    const passwordPolicy = createPasswordPolicy({
      minLength: 8,
      maxLength: 256,
      hibpEnabled: false,
    });
    const userAuthService = createUserAuthService({
      users,
      credentials,
      memberships,
      sessions,
      invites,
      passwordResets,
      providers: providerRegistry,
      passwordPolicy,
      jwtConfig: { secret: JWT_SECRET },
      accessTtlSec: 900,
      refreshTtlSec: 3600,
      bcryptCost: 4,
    });

    ownerPassword = "OwnerStrongPassword!2026";
    await ensureBootstrapAdmin({
      bootstrap: {
        adminEmail: "owner@corp.test",
        adminPassword: ownerPassword,
        tenantId: TENANT_ID,
      },
      users,
      credentials,
      memberships,
      providers: await providerRegistry.operationalList(),
      bcryptCost: 4,
      logger: new NoOpLogger(),
    });
    const seededOwner = (await users.findByEmailTenant("owner@corp.test", TENANT_ID))!;
    ownerUserId = seededOwner.userId;
    await users.setOwner(TENANT_ID, ownerUserId);
    await roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: "organization",
      userId: ownerUserId,
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
      originType: "system",
      originRef: "bootstrap",
      grantedBy: "system",
    });

    userAuth = {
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
      tenantResolver: createTenantResolver({ pattern: "{tenant}.kblabs.ru" }),
      bootstrapTenantId: TENANT_ID,
      cookieSecure: true,
      accessTtlSec: 900,
      refreshTtlSec: 3600,
      inviteTtlMs: 86_400_000,
      rateLimiter: createRateLimiter(kv),
      docs,
      kv,
      eventBus,
      platformRoot: tempRoot,
      roles,
      roleBindings,
      projectMemberships,
      idpGroupMappings,
      automationGrants,
      rbacPluginCatalog,
      policyRevisions,
      securityAudit,
      authProviderInstances,
      userIdentities,
      accountResolver,
      authTransactions,
      recoveryTokens,
      provisioning: { mode: "jit" },
      trustedProxyCidrs: [],
    };
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(tempRoot, { recursive: true, force: true });
  });

  // Covers S-398.1, S-398.2, S-398.3, S-398.4, S-398.7, S-398.8, S-398.9, S-398.11, S-398.12, S-398.16, S-398.17
  it("supports zero-secret provider discovery, custom credentials login, cross-site POST SAML AuthTransaction + replay block, RFC 8252 CLI loopback SSO, and RFC 8628 device flow", async () => {
    const app = await createServer(
      { port: 0, access: { mode: "secured" }, upstreams: {}, staticTokens: {} },
      cache,
      new NoOpLogger(),
      { secret: JWT_SECRET },
      undefined,
      mockServiceTransport(),
      userAuth,
    );
    await app.ready();

    try {
      // 1. GET /auth/providers returns public descriptors with zero secrets (S-398.1)
      const providersRes = await app.inject({ method: "GET", url: "/auth/providers" });
      expect(providersRes.statusCode).toBe(200);
      const providersData = unwrapData<{ providers: Array<{ id: string }> }>(providersRes.json());
      expect(providersData.providers.map((p) => p.id)).toEqual(
        expect.arrayContaining(["email-password", "corp-ldap", "corp-saml", "corp-proxy"]),
      );

      // 2. Credential schema validation rejects unknown fields with 400 KB_RUNTIME_INPUT_INVALID (S-398.16)
      const invalidCredRes = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: {
          providerId: "corp-ldap",
          credentials: { username: "jdoe", passcode: "ldap-pass-42", rogueField: "boom" },
        },
      });
      expect(invalidCredRes.statusCode).toBe(400);
      expect(invalidCredRes.json().error.code).toBe("KB_RUNTIME_INPUT_INVALID");

      // 3. Valid custom `credentials` login via corp-ldap provisions user through AccountResolver (S-398.2, S-398.17)
      const ldapLoginRes = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: {
          providerId: "corp-ldap",
          credentials: { username: "jdoe", passcode: "ldap-pass-42" },
        },
      });
      expect(ldapLoginRes.statusCode).toBe(200);
      expect(String(ldapLoginRes.headers["set-cookie"])).toContain("SameSite=Strict");
      const ldapCookies = parseCookies(ldapLoginRes.headers["set-cookie"]);
      const ldapMeRes = await app.inject({
        method: "GET",
        url: "/auth/me",
        headers: { cookie: formatCookieHeader({ kb_access: ldapCookies.kb_access! }) },
      });
      expect(ldapMeRes.statusCode).toBe(200);
      expect(unwrapData<{ email: string }>(ldapMeRes.json()).email).toBe("jdoe@corp.test");

      // 4. Cross-site form POST SAML flow with kb_auth_tx_post + replay protection + 64 KiB cap (S-398.3, S-398.7, S-398.8, S-398.9)
      const samlStart = await app.inject({
        method: "GET",
        url: "/auth/oauth/corp-saml/start?returnTo=%2Fprojects",
      });
      expect(samlStart.statusCode).toBe(302);
      const relayState = new URL(String(samlStart.headers.location)).searchParams.get("RelayState")!;
      const samlTxCookies = parseCookies(samlStart.headers["set-cookie"]);
      expect(samlTxCookies.kb_auth_tx_post).toBeTruthy();
      expect(String(samlStart.headers["set-cookie"])).toContain("SameSite=None");

      // Oversized >64 KiB form POST is rejected with 413
      const hugeForm = `RelayState=${encodeURIComponent(relayState)}&SAMLResponse=${"A".repeat(70_000)}`;
      const oversizedPost = await app.inject({
        method: "POST",
        url: "/auth/oauth/corp-saml/callback",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: formatCookieHeader(samlTxCookies),
        },
        payload: hugeForm,
      });
      expect(oversizedPost.statusCode).toBe(413);

      // Valid cross-site SAML POST mints SameSite=Strict session and redirects to /projects
      const samlForm = `RelayState=${encodeURIComponent(relayState)}&SAMLResponse=${encodeURIComponent("valid-assertion:assert-1")}`;
      const samlCb = await app.inject({
        method: "POST",
        url: "/auth/oauth/corp-saml/callback",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: formatCookieHeader(samlTxCookies),
        },
        payload: samlForm,
      });
      expect(samlCb.statusCode).toBe(302);
      expect(samlCb.headers.location).toBe("/projects");
      const samlSessionCookies = parseCookies(samlCb.headers["set-cookie"]);
      expect(samlSessionCookies.kb_access).toBeTruthy();

      // Replaying the same SAML assertion on a fresh transaction is blocked by KvAssertionReplayGuard!
      const samlStart2 = await app.inject({ method: "GET", url: "/auth/oauth/corp-saml/start" });
      const relay2 = new URL(String(samlStart2.headers.location)).searchParams.get("RelayState")!;
      const txCookies2 = parseCookies(samlStart2.headers["set-cookie"]);
      const replayCb = await app.inject({
        method: "POST",
        url: "/auth/oauth/corp-saml/callback",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          cookie: formatCookieHeader(txCookies2),
        },
        payload: `RelayState=${encodeURIComponent(relay2)}&SAMLResponse=${encodeURIComponent("valid-assertion:assert-1")}`,
      });
      expect(replayCb.statusCode).toBe(302);
      expect(String(replayCb.headers.location)).toContain("/login?error=");

      // 5. RFC 8252 CLI Loopback SSO start -> non-loopback rejection -> consent -> PKCE exchange (S-398.4, S-398.11)
      const verifier = randomBytes(32).toString("base64url");
      const challenge = createHash("sha256").update(verifier).digest("base64url");

      const badRedirect = await app.inject({
        method: "POST",
        url: "/auth/cli/sso/start",
        payload: {
          providerId: "corp-saml",
          redirectUri: "http://evil.example:9999/cb",
          codeChallenge: challenge,
          codeChallengeMethod: "S256",
          cliState: "cli-state-12345678",
        },
      });
      expect(badRedirect.statusCode).toBe(400);

      const cliSsoStart = await app.inject({
        method: "POST",
        url: "/auth/cli/sso/start",
        payload: {
          providerId: "corp-saml",
          redirectUri: "http://127.0.0.1:54321/callback",
          codeChallenge: challenge,
          codeChallengeMethod: "S256",
          cliState: "cli-state-12345678",
          clientName: "kb-cli-dev",
        },
      });
      expect(cliSsoStart.statusCode).toBe(200);
      const cliStartData = unwrapData<{ txId: string; authorizeUrl: string }>(cliSsoStart.json());
      expect(cliStartData.txId).toBeTruthy();

      const completeCliIdpRoundtrip = async (authorizeUrl: string, assertionTag: string) => {
        const authPath = new URL(authorizeUrl).pathname + new URL(authorizeUrl).search;
        const browserStart = await app.inject({ method: "GET", url: authPath });
        expect(browserStart.statusCode).toBe(302);
        const cliRelay = new URL(String(browserStart.headers.location)).searchParams.get("RelayState")!;
        const cliTxCookies = parseCookies(browserStart.headers["set-cookie"]);
        const idpCb = await app.inject({
          method: "POST",
          url: "/auth/oauth/corp-saml/callback",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            cookie: formatCookieHeader(cliTxCookies),
          },
          payload: `RelayState=${encodeURIComponent(cliRelay)}&SAMLResponse=${encodeURIComponent(`valid-assertion:${assertionTag}`)}`,
        });
        expect(idpCb.statusCode).toBe(302);
        const consentLoc = String(idpCb.headers.location);
        expect(consentLoc).toContain("/auth/cli/sso/consent?consentId=");
        const consentId = new URL(consentLoc, "http://localhost").searchParams.get("consentId")!;
        const cbCookies = parseCookies(idpCb.headers["set-cookie"]);
        return { consentId, cbCookies };
      };

      const { consentId, cbCookies } = await completeCliIdpRoundtrip(
        cliStartData.authorizeUrl,
        "assert-cli-1",
      );

      // Explicit browser consent screen renders user & CLI session label
      const consentPage = await app.inject({
        method: "GET",
        url: `/auth/cli/sso/consent?consentId=${encodeURIComponent(consentId)}`,
        headers: {
          cookie: formatCookieHeader({
            kb_access: cbCookies.kb_access!,
            kb_cli_consent: cbCookies.kb_cli_consent!,
          }),
        },
      });
      expect(consentPage.statusCode).toBe(200);
      expect(consentPage.body).toContain("kb-cli-dev");

      const consentApprove = await app.inject({
        method: "POST",
        url: "/auth/cli/sso/consent",
        headers: {
          "sec-fetch-site": "same-origin",
          cookie: formatCookieHeader({
            kb_access: cbCookies.kb_access!,
            kb_csrf: cbCookies.kb_csrf!,
            kb_cli_consent: cbCookies.kb_cli_consent!,
          }),
          "x-csrf-token": cbCookies.kb_csrf!,
        },
        payload: { consentId, decision: "approve" },
      });
      expect(consentApprove.statusCode).toBe(200);
      const redirectWithCode = new URL(
        unwrapData<{ redirectTo: string }>(consentApprove.json()).redirectTo,
      );
      const oneTimeCode = redirectWithCode.searchParams.get("code")!;
      expect(redirectWithCode.searchParams.get("state")).toBe("cli-state-12345678");

      const wrongVerifier = await app.inject({
        method: "POST",
        url: "/auth/cli/sso/exchange",
        payload: {
          txId: cliStartData.txId,
          code: oneTimeCode,
          codeVerifier: "wrong-pkce-verifier-value-that-does-not-match",
          redirectUri: "http://127.0.0.1:54321/callback",
          cliState: "cli-state-12345678",
        },
      });
      expect(wrongVerifier.statusCode).toBe(401);

      const cliSsoStart2 = await app.inject({
        method: "POST",
        url: "/auth/cli/sso/start",
        payload: {
          providerId: "corp-saml",
          redirectUri: "http://127.0.0.1:54321/callback",
          codeChallenge: challenge,
          codeChallengeMethod: "S256",
          cliState: "cli-state-87654321",
        },
      });
      const cliStartData2 = unwrapData<{ txId: string; authorizeUrl: string }>(cliSsoStart2.json());
      const { consentId: consentId2, cbCookies: cbCookies2 } = await completeCliIdpRoundtrip(
        cliStartData2.authorizeUrl,
        "assert-cli-2",
      );
      const consentApprove2 = await app.inject({
        method: "POST",
        url: "/auth/cli/sso/consent",
        headers: {
          "sec-fetch-site": "same-origin",
          cookie: formatCookieHeader({
            kb_access: cbCookies2.kb_access!,
            kb_csrf: cbCookies2.kb_csrf!,
            kb_cli_consent: cbCookies2.kb_cli_consent!,
          }),
          "x-csrf-token": cbCookies2.kb_csrf!,
        },
        payload: { consentId: consentId2, decision: "approve" },
      });
      const code2 = new URL(
        unwrapData<{ redirectTo: string }>(consentApprove2.json()).redirectTo,
      ).searchParams.get("code")!;

      const validExchange = await app.inject({
        method: "POST",
        url: "/auth/cli/sso/exchange",
        payload: {
          txId: cliStartData2.txId,
          code: code2,
          codeVerifier: verifier,
          redirectUri: "http://127.0.0.1:54321/callback",
          cliState: "cli-state-87654321",
        },
      });
      expect(validExchange.statusCode).toBe(200);
      expect(unwrapData<{ accessToken: string }>(validExchange.json()).accessToken).toBeTruthy();

      // 6. RFC 8628 Device Flow start -> authorization_pending -> browser approve -> JWT issue (S-398.12)
      const devStart = await app.inject({ method: "POST", url: "/auth/device/start", payload: {} });
      expect(devStart.statusCode).toBe(200);
      const devData = unwrapData<{ device_code: string; user_code: string }>(devStart.json());

      const pendingPoll = await app.inject({
        method: "POST",
        url: "/auth/device/poll",
        payload: { deviceCode: devData.device_code },
      });
      expect(pendingPoll.statusCode).toBe(202);
      expect(unwrapData<{ error: string }>(pendingPoll.json()).error).toBe("authorization_pending");

      const devStart2 = await app.inject({ method: "POST", url: "/auth/device/start", payload: {} });
      const devData2 = unwrapData<{ device_code: string; user_code: string }>(devStart2.json());
      const approveDev2 = await app.inject({
        method: "POST",
        url: "/auth/device/approve",
        headers: {
          "sec-fetch-site": "same-origin",
          cookie: formatCookieHeader({
            kb_access: samlSessionCookies.kb_access!,
            kb_csrf: samlSessionCookies.kb_csrf!,
          }),
          "x-csrf-token": samlSessionCookies.kb_csrf!,
        },
        payload: { userCode: devData2.user_code, decision: "approve" },
      });
      expect(approveDev2.statusCode).toBe(200);

      const issuedPoll = await app.inject({
        method: "POST",
        url: "/auth/device/poll",
        payload: { deviceCode: devData2.device_code },
      });
      expect(issuedPoll.statusCode).toBe(200);
      expect(unwrapData<{ accessToken: string }>(issuedPoll.json()).accessToken).toBeTruthy();
    } finally {
      await app.close();
    }
  });

  // Covers S-398.6, S-398.13, S-398.14, S-398.15
  it("enforces socket-CIDR trusted proxy request auth, rejects untrusted spoofing & dual-principal conflict, enforces proxy CSRF, and returns upstreamLogoutUrl", async () => {
    const untrustedApp = await createServer(
      { port: 0, access: { mode: "secured" }, upstreams: {}, staticTokens: {} },
      cache,
      new NoOpLogger(),
      { secret: JWT_SECRET },
      undefined,
      mockServiceTransport(),
      { ...userAuth, trustedProxyCidrs: [] },
    );
    await untrustedApp.ready();
    try {
      const spoofed = await untrustedApp.inject({
        method: "GET",
        url: "/auth/me",
        headers: {
          "x-auth-request-user": "proxy-bob",
          "x-auth-request-email": "proxy-bob@corp.test",
          "x-forwarded-for": "10.0.0.1",
        },
      });
      expect(spoofed.statusCode).toBe(401);
    } finally {
      await untrustedApp.close();
    }

    const trustedApp = await createServer(
      { port: 0, access: { mode: "secured" }, upstreams: {}, staticTokens: {} },
      cache,
      new NoOpLogger(),
      { secret: JWT_SECRET },
      undefined,
      mockServiceTransport(),
      { ...userAuth, trustedProxyCidrs: ["127.0.0.1/32"] },
    );
    await trustedApp.ready();
    try {
      const proxyMe = await trustedApp.inject({
        method: "GET",
        url: "/auth/me",
        remoteAddress: "127.0.0.1",
        headers: {
          "x-auth-request-user": "proxy-bob",
          "x-auth-request-email": "proxy-bob@corp.test",
        },
      });
      expect(proxyMe.statusCode).toBe(200);
      expect(unwrapData<{ email: string }>(proxyMe.json()).email).toBe(
        "proxy-bob@corp.test",
      );
      const proxyCookies = parseCookies(proxyMe.headers["set-cookie"]);
      expect(proxyCookies.kb_csrf).toBeTruthy();

      const noCsrfLogout = await trustedApp.inject({
        method: "POST",
        url: "/auth/logout",
        remoteAddress: "127.0.0.1",
        headers: {
          "x-auth-request-user": "proxy-bob",
          "x-auth-request-email": "proxy-bob@corp.test",
        },
      });
      expect(noCsrfLogout.statusCode).toBe(403);

      const proxyLogout = await trustedApp.inject({
        method: "POST",
        url: "/auth/logout",
        remoteAddress: "127.0.0.1",
        headers: {
          host: "localhost",
          origin: "http://localhost",
          cookie: formatCookieHeader({ kb_csrf: proxyCookies.kb_csrf! }),
          "x-csrf-token": proxyCookies.kb_csrf!,
          "x-auth-request-user": "proxy-bob",
          "x-auth-request-email": "proxy-bob@corp.test",
        },
      });
      expect(proxyLogout.statusCode).toBe(200);
      expect(
        unwrapData<{ proxyManaged: boolean; upstreamLogoutUrl: string }>(proxyLogout.json()),
      ).toMatchObject({
        proxyManaged: true,
        upstreamLogoutUrl: "https://sso.corp.test/oauth2/sign_out",
      });

      const ownerCliLogin = await trustedApp.inject({
        method: "POST",
        url: "/auth/login/cli",
        payload: { email: "owner@corp.test", password: ownerPassword },
      });
      const ownerJwt = unwrapData<{ accessToken: string }>(ownerCliLogin.json()).accessToken;

      const dualConflict = await trustedApp.inject({
        method: "GET",
        url: "/auth/me",
        remoteAddress: "127.0.0.1",
        headers: {
          authorization: `Bearer ${ownerJwt}`,
          "x-auth-request-user": "proxy-bob",
          "x-auth-request-email": "proxy-bob@corp.test",
        },
      });
      expect(dualConflict.statusCode).toBe(401);
    } finally {
      await trustedApp.close();
    }
  });

  // Covers S-400.5, S-400.6, S-400.7, S-400.13, S-400.17
  it("delivers 0600-only Owner recovery code with zero stdout leak and exchanges single-use code on POST /auth/recover", async () => {
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const jsonChunks: string[] = [];

    const parsedArgs = parseRecoverArgs([
      "--owner-code",
      "--platform-root",
      tempRoot,
      "--tenant",
      TENANT_ID,
      "--yes",
      "--json",
    ]);
    const exitCode = await runRecover(parsedArgs, {
      gateway: {},
      documentDatabase: docs,
      platformRoot: tempRoot,
      env: {},
      readStdin: async () => "",
      isPortListening: async () => false,
      logger: { info: () => {}, warn: () => {} },
      out: {
        write: (text: string) => stdoutChunks.push(text),
        error: (text: string) => stderrChunks.push(text),
        json: (val: unknown) => jsonChunks.push(JSON.stringify(val)),
      },
    });
    expect(exitCode).toBe(0);

    const codeFile = join(tempRoot, ".kb", "recovery", "owner-recovery.code");
    const rawCode = (await readFile(codeFile, "utf8")).trim();
    expect(rawCode.length).toBeGreaterThanOrEqual(32);

    const fileStats = await stat(codeFile);
    expect(fileStats.mode & 0o777).toBe(0o600);

    // INV-08: zero secret bytes in stdout, stderr, or JSON output!
    expect(stdoutChunks.join("\n")).not.toContain(rawCode);
    expect(stderrChunks.join("\n")).not.toContain(rawCode);
    expect(jsonChunks.join("\n")).not.toContain(rawCode);

    const app = await createServer(
      { port: 0, access: { mode: "secured" }, upstreams: {}, staticTokens: {} },
      cache,
      new NoOpLogger(),
      { secret: JWT_SECRET },
      undefined,
      mockServiceTransport(),
      userAuth,
    );
    await app.ready();

    try {
      const exchangeRes = await app.inject({
        method: "POST",
        url: "/auth/recover",
        payload: { code: rawCode, tenantId: TENANT_ID },
      });
      expect(exchangeRes.statusCode).toBe(200);
      expect(unwrapData<{ recoverySession: boolean }>(exchangeRes.json()).recoverySession).toBe(
        true,
      );

      // Single-use: second exchange with the same code is rejected with 401 KB_AUTH_RECOVERY_INVALID
      const replayExchange = await app.inject({
        method: "POST",
        url: "/auth/recover",
        payload: { code: rawCode, tenantId: TENANT_ID },
      });
      expect(replayExchange.statusCode).toBe(401);
      expect(replayExchange.json().error.code).toBe("KB_AUTH_RECOVERY_INVALID");
    } finally {
      await app.close();
    }
  });

  // Covers S-401.4, S-401.6, S-401.8, S-402.6, S-402.9, S-403.5
  it("enforces project-scoped PAT constraints, project-routed forwarding, project-bound /api/v1/execute surface checks, secured widget gating, and localSimulatePermissions", async () => {
    vi.stubEnv("GATEWAY_INTERNAL_SECRET", INTERNAL_SECRET);

    const projectTransport = {
      resolveProjectService: vi.fn(async () => ({
        baseUrl: "http://127.0.0.1:19999",
        headers: {},
        release: () => {},
      })),
    };

    const app = await createServer(
      {
        port: 0,
        access: { mode: "secured" },
        upstreams: {
          plugins: { serviceId: "rest", prefix: "/plugins" },
        },
        staticTokens: {},
      },
      cache,
      new NoOpLogger(),
      { secret: JWT_SECRET },
      undefined,
      {
        ...mockServiceTransport(),
        connectionInfo: (id: string) =>
          id === "rest" ? { baseUrl: "http://127.0.0.1:19998" } : undefined,
      },
      userAuth,
      [{ pluginId: "@acme/release-pro", manifest: demoPluginManifest, pluginRoot: "/plugins/release-pro" }],
      undefined,
      undefined,
      undefined,
      undefined,
      [{ serviceId: "workflow", rewritePrefix: "/api/v1", healthCheck: "/health" }],
      projectTransport,
    );
    await app.ready();

    try {
      // 1. Secured mode denies unauthenticated GET/HEAD on /plugins/*/widgets/*.js (S-402.9)
      const anonWidget = await app.inject({
        method: "GET",
        url: "/plugins/@acme/release-pro/widgets/remoteEntry.js",
      });
      expect(anonWidget.statusCode).toBe(401);

      // 2. Owner mints a project-constrained PAT scoped ONLY to `proj-alpha` and `inspect` (NO `deploy`, NO org-admin!) (S-401.6, S-401.8)
      const ownerLogin = await app.inject({
        method: "POST",
        url: "/auth/login",
        payload: { email: "owner@corp.test", password: ownerPassword },
      });
      const ownerCookies = parseCookies(ownerLogin.headers["set-cookie"]);

      const mintPatRes = await app.inject({
        method: "POST",
        url: "/auth/tokens",
        headers: {
          cookie: formatCookieHeader({
            kb_access: ownerCookies.kb_access!,
            kb_csrf: ownerCookies.kb_csrf!,
          }),
          "x-csrf-token": ownerCookies.kb_csrf!,
        },
        payload: {
          name: "alpha-inspect-pat",
          allowedProjectIds: ["proj-alpha"],
          allowedPermissions: [
            PERMISSIONS.PROJECTS_READ,
            PERMISSIONS.WORKFLOWS_READ,
            "plugin:@acme/release-pro:access",
            "plugin:@acme/release-pro:inspect",
          ],
        },
      });
      expect(mintPatRes.statusCode).toBe(201);
      const patToken = unwrapData<{ token: string }>(mintPatRes.json()).token;

      // Org-level GET /auth/permissions for project-constrained PAT returns ZERO org-admin permissions (S-401.6)!
      const orgPermsRes = await app.inject({
        method: "GET",
        url: "/auth/permissions",
        headers: { authorization: `Bearer ${patToken}` },
      });
      expect(orgPermsRes.statusCode).toBe(200);
      expect(unwrapData<{ permissions: string[] }>(orgPermsRes.json()).permissions).toEqual([]);

      // Project-level GET /auth/permissions?projectId=proj-alpha returns ONLY the constrained PAT permissions!
      const alphaPermsRes = await app.inject({
        method: "GET",
        url: "/auth/permissions?projectId=proj-alpha",
        headers: { authorization: `Bearer ${patToken}` },
      });
      expect(unwrapData<{ permissions: string[] }>(alphaPermsRes.json()).permissions).toEqual(
        expect.arrayContaining([
          PERMISSIONS.PROJECTS_READ,
          "plugin:@acme/release-pro:access",
          "plugin:@acme/release-pro:inspect",
        ]),
      );

      // Out-of-scope project routing (/api/v1/projects/proj-beta/workflow/runs) is denied 403 BEFORE resolving project runtime!
      const betaProxy = await app.inject({
        method: "GET",
        url: "/api/v1/projects/proj-beta/workflow/runs",
        headers: { authorization: `Bearer ${patToken}` },
      });
      expect(betaProxy.statusCode).toBe(403);
      expect(betaProxy.json().error.code).toBe("KB_AUTH_FORBIDDEN");
      expect(projectTransport.resolveProjectService).not.toHaveBeenCalled();

      // 3. Generic POST /api/v1/execute requires projectId (400 KB_AUTH_PROJECT_SCOPE_REQUIRED) and checks surface requiredPermissions BEFORE 200 NDJSON flush (S-402.6)
      const execNoProj = await app.inject({
        method: "POST",
        url: "/api/v1/execute",
        headers: { authorization: `Bearer ${patToken}` },
        payload: {
          pluginId: "@acme/release-pro",
          handlerRef: "./dist/commands/inspect.js",
          input: {},
        },
      });
      expect(execNoProj.statusCode).toBe(400);
      expect(execNoProj.json().error.code).toBe("KB_AUTH_PROJECT_SCOPE_REQUIRED");

      const execBadHandler = await app.inject({
        method: "POST",
        url: "/api/v1/execute",
        headers: { authorization: `Bearer ${patToken}` },
        payload: {
          projectId: "proj-alpha",
          pluginId: "@acme/release-pro",
          handlerRef: "./dist/internal/backdoor.js",
          input: {},
        },
      });
      expect(execBadHandler.statusCode).toBe(403);
      expect(execBadHandler.json().error.code).toBe("KB_AUTH_FORBIDDEN");

      const dispatcherSpy = vi.spyOn(globalDispatcher, "firstHostWithCapability");
      const execDenied = await app.inject({
        method: "POST",
        url: "/api/v1/execute",
        headers: { authorization: `Bearer ${patToken}` },
        payload: {
          projectId: "proj-alpha",
          pluginId: "@acme/release-pro",
          handlerRef: "./dist/commands/deploy.js",
          input: {},
        },
      });
      expect(execDenied.statusCode).toBe(403);
      expect(execDenied.json().error.code).toBe("KB_AUTH_FORBIDDEN");
      expect(dispatcherSpy).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }

    // 4. Local mode includes WILDCARD_PERMISSION '*' by default and honors policy.localSimulatePermissions override (S-403.5)
    const localUserAuth = { ...userAuth, pdp: localPdp };
    const localDefaultApp = await createServer(
      { port: 0, access: { mode: "local" }, upstreams: {}, staticTokens: {} },
      cache,
      new NoOpLogger(),
      { secret: JWT_SECRET },
      undefined,
      mockServiceTransport(),
      localUserAuth,
    );
    await localDefaultApp.ready();
    try {
      const defPerms = await localDefaultApp.inject({ method: "GET", url: "/auth/permissions" });
      expect(defPerms.statusCode).toBe(200);
      expect(unwrapData<{ permissions: string[] }>(defPerms.json()).permissions).toContain(
        WILDCARD_PERMISSION,
      );
      expect(readForwardedIdentity({}, undefined).kind).toBe("rejected");
    } finally {
      await localDefaultApp.close();
    }

    const localSimApp = await createServer(
      {
        port: 0,
        access: { mode: "local" },
        policy: { localSimulatePermissions: [PERMISSIONS.PROJECTS_READ] },
        upstreams: {},
        staticTokens: {},
      },
      cache,
      new NoOpLogger(),
      { secret: JWT_SECRET },
      undefined,
      mockServiceTransport(),
      localUserAuth,
    );
    await localSimApp.ready();
    try {
      const simPerms = await localSimApp.inject({ method: "GET", url: "/auth/permissions" });
      expect(simPerms.statusCode).toBe(200);
      const list = unwrapData<{ permissions: string[] }>(simPerms.json()).permissions;
      expect(list).toEqual([PERMISSIONS.PROJECTS_READ]);
      expect(list).not.toContain(WILDCARD_PERMISSION);
    } finally {
      await localSimApp.close();
    }
  });
});
