import { createHash, randomBytes } from "node:crypto";
import http from "node:http";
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
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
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

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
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
});
