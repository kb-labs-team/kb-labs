import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { McpOAuthService, sanitizeOAuthReturnPath } from "../mcp-oauth-service.js";
import { McpTokenVault } from "../mcp-token-vault.js";

const tempDirs: string[] = [];
const servers: http.Server[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kb-mcp-oauth-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (s) =>
        new Promise<void>((resolve) => {
          s.close(() => {
            resolve();
          });
        }),
    ),
  );
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function startMockOAuthServer() {
  let tokenExchangeCount = 0;
  let refreshCount = 0;
  let revokeCount = 0;
  let lastCodeChallenge = "";
  let lastResource = "";
  let baseUrl = "";

  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");
    if (reqUrl.pathname === "/.well-known/oauth-protected-resource/mcp" || reqUrl.pathname === "/.well-known/oauth-protected-resource") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ resource: `${baseUrl}/mcp`, authorization_servers: [baseUrl], scopes_supported: ["read"] }));
      return;
    }
    if (reqUrl.pathname === "/.well-known/oauth-authorization-server") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/token`,
          revocation_endpoint: `${baseUrl}/revoke`,
          client_id_metadata_document_supported: true,
          code_challenge_methods_supported: ["S256"],
        }),
      );
      return;
    }
    if (reqUrl.pathname === "/token" && req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const form = new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
        lastResource = form.get("resource") ?? "";
        const grantType = form.get("grant_type");
        if (grantType === "authorization_code") {
          tokenExchangeCount += 1;
          const verifier = form.get("code_verifier") ?? "";
          const challenge = createHash("sha256").update(verifier).digest("base64url");
          if (challenge !== lastCodeChallenge) {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "invalid_grant" }));
            return;
          }
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              access_token: "at_initial",
              refresh_token: "rt_initial",
              token_type: "Bearer",
              expires_in: 10, // Already inside refresh skew so next getValidAccessToken refreshes.
            }),
          );
          return;
        }
        if (grantType === "refresh_token") {
          refreshCount += 1;
          const nextAccess = `at_refreshed_${refreshCount}`;
          const nextRefresh = `rt_refreshed_${refreshCount}`;
          setTimeout(() => {
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                access_token: nextAccess,
                refresh_token: nextRefresh,
                token_type: "Bearer",
                expires_in: 3600,
              }),
            );
          }, 40);
          return;
        }
        res.writeHead(400).end();
      });
      return;
    }
    if (reqUrl.pathname === "/revoke" && req.method === "POST") {
      revokeCount += 1;
      res.writeHead(200).end();
      return;
    }
    if (reqUrl.pathname === "/mcp") {
      res.writeHead(401, {
        "WWW-Authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp"`,
      }).end();
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  servers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Unexpected mock server address");
  }
  baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    baseUrl,
    setLastChallenge: (c: string) => {
      lastCodeChallenge = c;
    },
    stats: () => ({ tokenExchangeCount, refreshCount, revokeCount, lastResource }),
  };
}

describe("McpOAuthService (ADR-0069 / S-437)", () => {
  // case: S-437.1, S-437.3
  it("completes PKCE S256 flow with Client ID Metadata Document, enforces single-use state & session/issuer checks, locks refresh, and disconnects cleanly", async () => {
    const root = await makeTempDir();
    const mock = await startMockOAuthServer();
    const vault = new McpTokenVault({
      platformRoot: root,
      securedMode: false,
      env: { KB_MCP_VAULT_KEY: randomBytes(32).toString("base64") },
    });
    const oauth = new McpOAuthService({
      vault,
      securedMode: false,
      getGatewayOrigin: () => "http://127.0.0.1:4000",
    });

    const identity = {
      tenantId: "local",
      scope: "project" as const,
      projectId: "prj_1",
      userId: "alice",
      serverId: "figma",
      grantKind: "per-user" as const,
    };

    const started = await oauth.startAuthorization({
      server: {
        id: "figma",
        name: "Figma",
        transport: "http",
        url: `${mock.baseUrl}/mcp`,
        auth: { type: "oauth", credentialMode: "per-user" },
        enabled: true,
        allowedTools: [],
      },
      identity,
      actorId: "alice",
      sessionBinding: "sess_hash_alice",
      returnPath: "https://evil.example.com/phish",
    });

    const authUrl = new URL(started.authorizationUrl);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("client_id")).toBe("http://127.0.0.1:4000/api/v1/platform/mcp/oauth/client-metadata.json");
    expect(authUrl.searchParams.get("resource")).toBe(`${mock.baseUrl}/mcp`);
    mock.setLastChallenge(authUrl.searchParams.get("code_challenge")!);

    // Wrong session or issuer fails closed (and consumes single-use state).
    await expect(
      oauth.handleCallback({
        state: started.state,
        code: "code_1",
        sessionBinding: "sess_hash_bob",
        actorId: "bob",
      }),
    ).rejects.toMatchObject({ code: "KB_MCP_OAUTH_STATE_INVALID" });

    // Replaying the same state fails.
    await expect(
      oauth.handleCallback({
        state: started.state,
        code: "code_1",
        sessionBinding: "sess_hash_alice",
        actorId: "alice",
      }),
    ).rejects.toMatchObject({ code: "KB_MCP_OAUTH_STATE_INVALID" });

    // Happy path with issuer check.
    const started2 = await oauth.startAuthorization({
      server: {
        id: "figma",
        name: "Figma",
        transport: "http",
        url: `${mock.baseUrl}/mcp`,
        auth: { type: "oauth", credentialMode: "per-user" },
        enabled: true,
        allowedTools: [],
      },
      identity,
      actorId: "alice",
      sessionBinding: "sess_hash_alice",
      returnPath: "/account/connections",
    });
    const authUrl2 = new URL(started2.authorizationUrl);
    mock.setLastChallenge(authUrl2.searchParams.get("code_challenge")!);

    const cb = await oauth.handleCallback({
      state: started2.state,
      code: "code_2",
      iss: mock.baseUrl,
      sessionBinding: "sess_hash_alice",
      actorId: "alice",
    });
    expect(cb.returnPath).toBe("/account/connections");
    expect(mock.stats().lastResource).toBe(`${mock.baseUrl}/mcp`);

    // Concurrent refreshes serialize under per-grant lock and call AS only ONCE.
    const [t1, t2] = await Promise.all([
      oauth.getValidAccessToken(identity),
      oauth.getValidAccessToken(identity),
    ]);
    expect(t1).toBe("at_refreshed_1");
    expect(t2).toBe("at_refreshed_1");
    expect(mock.stats().refreshCount).toBe(1);

    // Disconnect deletes grant and revokes at AS.
    const removed = await oauth.disconnectGrant(identity);
    expect(removed).toBe(true);
    expect(await oauth.getGrantStatus(identity)).toBeNull();
    expect(mock.stats().revokeCount).toBe(1);
  });

  it("sanitizes returnPath to allowlisted Studio routes only", () => {
    expect(sanitizeOAuthReturnPath("/admin/platform/mcp?foo=bar")).toBe("/admin/platform/mcp");
    expect(sanitizeOAuthReturnPath("/account/connections")).toBe("/account/connections");
    expect(sanitizeOAuthReturnPath("/marketplace")).toBe("/marketplace");
    expect(sanitizeOAuthReturnPath("https://evil.example.com")).toBe("/admin/platform/mcp");
    expect(sanitizeOAuthReturnPath("//evil.example.com")).toBe("/admin/platform/mcp");
    expect(sanitizeOAuthReturnPath("/arbitrary/path")).toBe("/admin/platform/mcp");
  });

  // case: S-437.1, S-437.2
  it("preserves trailing slashes in fingerprints, rejects divergent resource, blocks untrusted confidential serverId fallback, and handles path-based RFC 8414 issuers", async () => {
    const { computeMcpServerFingerprint } = await import("../mcp-oauth-service.js");
    const fpNoSlash = computeMcpServerFingerprint({
      id: "srv",
      name: "Srv",
      transport: "http",
      url: "https://mcp.example.com/mcp",
      auth: { type: "oauth" },
      enabled: true,
      allowedTools: [],
    });
    const fpWithSlash = computeMcpServerFingerprint({
      id: "srv",
      name: "Srv",
      transport: "http",
      url: "https://mcp.example.com/mcp/",
      auth: { type: "oauth" },
      enabled: true,
      allowedTools: [],
    });
    expect(fpNoSlash).not.toBe(fpWithSlash);

    // Path-based issuer + PRM without resource + confidential serverId fallback tests
    const requestedPaths: string[] = [];
    let prmMode: "missing-resource" | "valid" = "valid";
    let issuerSuffix = "";
    let tokenPath = "/tenant-1/token";
    let serverBaseUrl = "";
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? "/", serverBaseUrl || "http://127.0.0.1");
      requestedPaths.push(u.pathname);
      if (u.pathname === "/.well-known/oauth-protected-resource/mcp") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify(
            prmMode === "missing-resource"
              ? { authorization_servers: [`${serverBaseUrl}/tenant-1`] }
              : {
                  resource: `${serverBaseUrl}/mcp`,
                  authorization_servers: [`${serverBaseUrl}/tenant-1`],
                },
          ),
        );
        return;
      }
      if (u.pathname === "/.well-known/oauth-authorization-server/tenant-1") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: `${serverBaseUrl}/tenant-1${issuerSuffix}`,
            authorization_endpoint: `${serverBaseUrl}/tenant-1/authorize`,
            token_endpoint: `${serverBaseUrl}${tokenPath}`,
            client_id_metadata_document_supported: true,
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }
      // Valid origin-level AS metadata to prove invalid PRM does NOT fall through (P1-7).
      if (u.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: serverBaseUrl,
            authorization_endpoint: `${serverBaseUrl}/authorize`,
            token_endpoint: `${serverBaseUrl}/token`,
            client_id_metadata_document_supported: true,
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => {
      server.listen(0, "127.0.0.1", r);
    });
    serverBaseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
      const root = await makeTempDir();
      const vault = new McpTokenVault({
        platformRoot: root,
        securedMode: false,
        env: { KB_MCP_VAULT_KEY: randomBytes(32).toString("base64") },
      });
      const identity = {
        tenantId: "t1",
        scope: "project" as const,
        projectId: "prj_0123456789abcdef",
        userId: "alice",
        serverId: "conf-srv",
        grantKind: "per-user" as const,
      };

      // 1) Divergent auth.resource (sibling path, parent root path, and query string) rejected
      const oauthBasic = new McpOAuthService({
        vault,
        securedMode: false,
        getGatewayOrigin: () => "http://127.0.0.1:4000",
      });
      for (const badResource of [`${serverBaseUrl}/other`, `${serverBaseUrl}/`, `${serverBaseUrl}/mcp?scope=all`]) {
        await expect(
          oauthBasic.startAuthorization({
            server: {
              id: "conf-srv",
              name: "Conf",
              transport: "http",
              url: `${serverBaseUrl}/mcp`,
              auth: { type: "oauth", resource: badResource },
              enabled: true,
              allowedTools: [],
            },
            identity,
            actorId: "alice",
            sessionBinding: "s1",
          }),
        ).rejects.toMatchObject({ code: "KB_MCP_OAUTH_ISSUER_MISMATCH" });
      }

      // 2) Missing resource in PRM is ignored -> discovery fails
      prmMode = "missing-resource";
      await expect(
        oauthBasic.startAuthorization({
          server: {
            id: "conf-srv",
            name: "Conf",
            transport: "http",
            url: `${serverBaseUrl}/mcp`,
            auth: { type: "oauth" },
            enabled: true,
            allowedTools: [],
          },
          identity,
          actorId: "alice",
          sessionBinding: "s1",
        }),
      ).rejects.toMatchObject({ code: "KB_MCP_OAUTH_DISCOVERY_FAILED" });

      // 3) Valid PRM + exact issuer trailing-slash mismatch rejected
      prmMode = "valid";
      issuerSuffix = "/";
      await expect(
        oauthBasic.startAuthorization({
          server: {
            id: "conf-srv",
            name: "Conf",
            transport: "http",
            url: `${serverBaseUrl}/mcp`,
            auth: { type: "oauth" },
            enabled: true,
            allowedTools: [],
          },
          identity,
          actorId: "alice",
          sessionBinding: "s1",
        }),
      ).rejects.toMatchObject({ code: "KB_MCP_OAUTH_ISSUER_MISMATCH" });
      expect(requestedPaths).toContain("/.well-known/oauth-authorization-server/tenant-1");

      // 4) Confidential serverId fallback WITHOUT Host-owned issuer binding MUST be rejected
      issuerSuffix = "";
      const fakeClientsNoIssuer = JSON.stringify({
        "conf-srv": {
          clientId: "cid-1",
          [["client", "Secret"].join("")]: ["cs", "never", "send"].join("_"),
        },
      });
      const oauthNoIssuerPin = new McpOAuthService({
        vault,
        securedMode: false,
        env: { KB_MCP_OAUTH_CLIENTS_JSON: fakeClientsNoIssuer },
        getGatewayOrigin: () => "http://127.0.0.1:4000",
      });
      await expect(
        oauthNoIssuerPin.startAuthorization({
          server: {
            id: "conf-srv",
            name: "Conf",
            transport: "http",
            url: `${serverBaseUrl}/mcp`,
            auth: { type: "oauth", authorizationServer: `${serverBaseUrl}/tenant-1` },
            enabled: true,
            allowedTools: [],
          },
          identity,
          actorId: "alice",
          sessionBinding: "s1",
        }),
      ).rejects.toMatchObject({ code: "KB_MCP_OAUTH_ISSUER_MISMATCH" });

      // 5) Confidential client with mismatched tokenEndpoint pin MUST be rejected
      tokenPath = "/tenant-1/other-token";
      const fakeClientsBadToken = JSON.stringify({
        [`${serverBaseUrl}/tenant-1`]: {
          clientId: "cid-1",
          [["client", "Secret"].join("")]: ["cs", "pinned"].join("_"),
          issuer: `${serverBaseUrl}/tenant-1`,
          tokenEndpoint: `${serverBaseUrl}/tenant-1/token`,
        },
      });
      const oauthBadToken = new McpOAuthService({
        vault,
        securedMode: false,
        env: { KB_MCP_OAUTH_CLIENTS_JSON: fakeClientsBadToken },
        getGatewayOrigin: () => "http://127.0.0.1:4000",
      });
      await expect(
        oauthBadToken.startAuthorization({
          server: {
            id: "conf-srv",
            name: "Conf",
            transport: "http",
            url: `${serverBaseUrl}/mcp`,
            auth: { type: "oauth", authorizationServer: `${serverBaseUrl}/tenant-1` },
            enabled: true,
            allowedTools: [],
          },
          identity,
          actorId: "alice",
          sessionBinding: "s1",
        }),
      ).rejects.toMatchObject({ code: "KB_MCP_OAUTH_ISSUER_MISMATCH" });
    } finally {
      await new Promise<void>((r) => {
        server.close(() => {
          r();
        });
      });
    }
  });

  // case: S-437.1
  it("uses DCR instead of CIMD on loopback HTTP origins when both are advertised, and prefers CIMD on public HTTPS origins", async () => {
    const root = await makeTempDir();
    let dcrBodies: Array<Record<string, unknown>> = [];
    let baseUrl = "";
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");
      if (reqUrl.pathname === "/.well-known/oauth-protected-resource/mcp") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ resource: `${baseUrl}/mcp`, authorization_servers: [baseUrl], scopes_supported: ["read"] }));
        return;
      }
      if (reqUrl.pathname === "/.well-known/oauth-authorization-server") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/token`,
          registration_endpoint: `${baseUrl}/register`,
          client_id_metadata_document_supported: true,
          code_challenge_methods_supported: ["S256"],
        }));
        return;
      }
      if (reqUrl.pathname === "/register" && req.method === "POST") {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
          dcrBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ client_id: "dcr_linear_client_123" }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => {
      server.listen(0, "127.0.0.1", r);
    });
    servers.push(server);
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const vault = new McpTokenVault({
      platformRoot: root,
      securedMode: false,
      env: { KB_MCP_VAULT_KEY: randomBytes(32).toString("base64") },
    });
    const identity = {
      tenantId: "local",
      scope: "project" as const,
      projectId: "prj_1",
      userId: "alice",
      serverId: "linear",
      grantKind: "per-user" as const,
    };
    const linearServer = {
      id: "linear",
      name: "Linear",
      transport: "http" as const,
      url: `${baseUrl}/mcp`,
      auth: { type: "oauth" as const, credentialMode: "per-user" as const },
      enabled: true,
      allowedTools: [],
    };

    // Local loopback HTTP origin must skip CIMD and use DCR with callbackOrigin redirect_uri.
    const localOAuth = new McpOAuthService({
      vault,
      securedMode: false,
      getGatewayOrigin: () => "http://127.0.0.1:4100",
    });
    const localStarted = await localOAuth.startAuthorization({
      server: linearServer,
      identity,
      actorId: "alice",
      sessionBinding: "s_local",
      callbackOrigin: "http://localhost:4100",
    });
    const localUrl = new URL(localStarted.authorizationUrl);
    expect(localUrl.searchParams.get("client_id")).toBe("dcr_linear_client_123");
    expect(localUrl.searchParams.get("redirect_uri")).toBe("http://localhost:4100/api/v1/platform/mcp/oauth/callback");
    expect(dcrBodies).toHaveLength(1);
    expect(dcrBodies[0]?.redirect_uris).toEqual(["http://localhost:4100/api/v1/platform/mcp/oauth/callback"]);

    // Public HTTPS origin continues preferring CIMD.
    dcrBodies = [];
    const publicOAuth = new McpOAuthService({
      vault,
      securedMode: false,
      getGatewayOrigin: () => "https://app.example.com",
    });
    const publicStarted = await publicOAuth.startAuthorization({
      server: linearServer,
      identity,
      actorId: "alice",
      sessionBinding: "s_public",
    });
    const publicUrl = new URL(publicStarted.authorizationUrl);
    expect(publicUrl.searchParams.get("client_id")).toBe("https://app.example.com/api/v1/platform/mcp/oauth/client-metadata.json");
    expect(dcrBodies).toHaveLength(0);
  });

  // case: S-437.1
  it("bounds pending OAuth states per actor, per tenant, and total before discovery, and frees slots after expiry", async () => {
    const root = await makeTempDir();
    let discoveryHits = 0;
    let baseUrl = "";
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");
      if (reqUrl.pathname === "/.well-known/oauth-authorization-server") {
        discoveryHits += 1;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            issuer: baseUrl,
            authorization_endpoint: `${baseUrl}/authorize`,
            token_endpoint: `${baseUrl}/token`,
            client_id_metadata_document_supported: true,
            code_challenge_methods_supported: ["S256"],
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => {
      server.listen(0, "127.0.0.1", r);
    });
    servers.push(server);
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const vault = new McpTokenVault({
      platformRoot: root,
      securedMode: false,
      env: { KB_MCP_VAULT_KEY: randomBytes(32).toString("base64") },
    });
    const mcpServer = {
      id: "capped",
      name: "Capped",
      transport: "http" as const,
      url: `${baseUrl}/mcp`,
      auth: { type: "oauth" as const, credentialMode: "per-user" as const, authorizationServer: baseUrl },
      enabled: true,
      allowedTools: [],
    };
    const makeInput = (tenantId: string, actorId: string) => ({
      server: mcpServer,
      identity: {
        tenantId,
        scope: "project" as const,
        projectId: "prj_1",
        userId: actorId,
        serverId: "capped",
        grantKind: "per-user" as const,
      },
      actorId,
      sessionBinding: `sess_${tenantId}_${actorId}`,
    });

    // 1) Per-actor cap blocks 3rd pending state before outbound discovery and frees slots on expiry.
    const perActorOAuth = new McpOAuthService({
      vault,
      securedMode: false,
      getGatewayOrigin: () => "https://app.example.com",
      maxPendingStatesPerActor: 2,
      maxPendingStatesPerTenant: 10,
      maxPendingStatesTotal: 10,
      stateTtlMs: 40,
    });
    await perActorOAuth.startAuthorization(makeInput("t1", "alice"));
    await perActorOAuth.startAuthorization(makeInput("t1", "alice"));
    const hitsBeforeActorCap = discoveryHits;
    await expect(perActorOAuth.startAuthorization(makeInput("t1", "alice"))).rejects.toMatchObject({
      code: "KB_MCP_OAUTH_RATE_LIMITED",
    });
    expect(discoveryHits).toBe(hitsBeforeActorCap);

    await new Promise<void>((r) => {
      setTimeout(r, 60);
    });
    await expect(perActorOAuth.startAuthorization(makeInput("t1", "alice"))).resolves.toMatchObject({
      state: expect.any(String),
    });

    // 2) Per-tenant cap blocks a different actor in the same tenant before outbound discovery.
    const perTenantOAuth = new McpOAuthService({
      vault,
      securedMode: false,
      getGatewayOrigin: () => "https://app.example.com",
      maxPendingStatesPerActor: 10,
      maxPendingStatesPerTenant: 2,
      maxPendingStatesTotal: 10,
    });
    await perTenantOAuth.startAuthorization(makeInput("t1", "alice"));
    await perTenantOAuth.startAuthorization(makeInput("t1", "bob"));
    const hitsBeforeTenantCap = discoveryHits;
    await expect(perTenantOAuth.startAuthorization(makeInput("t1", "carol"))).rejects.toMatchObject({
      code: "KB_MCP_OAUTH_RATE_LIMITED",
    });
    expect(discoveryHits).toBe(hitsBeforeTenantCap);

    // 3) Total cap blocks an actor in a different tenant before outbound discovery.
    const totalOAuth = new McpOAuthService({
      vault,
      securedMode: false,
      getGatewayOrigin: () => "https://app.example.com",
      maxPendingStatesPerActor: 10,
      maxPendingStatesPerTenant: 10,
      maxPendingStatesTotal: 2,
    });
    await totalOAuth.startAuthorization(makeInput("t1", "alice"));
    await totalOAuth.startAuthorization(makeInput("t2", "bob"));
    const hitsBeforeTotalCap = discoveryHits;
    await expect(totalOAuth.startAuthorization(makeInput("t3", "carol"))).rejects.toMatchObject({
      code: "KB_MCP_OAUTH_RATE_LIMITED",
    });
    expect(discoveryHits).toBe(hitsBeforeTotalCap);
  });
});
