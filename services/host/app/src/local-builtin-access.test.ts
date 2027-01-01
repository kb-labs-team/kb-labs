import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpServerConfig } from "@kb-labs/core-config";
import type { AuthenticatedPrincipal } from "@kb-labs/core-contracts";
import { LocalBuiltinAccess } from "./local-builtin-access.js";
import { McpTokenVault } from "./mcp-token-vault.js";

const tempDirs: string[] = [];

async function makeVault(): Promise<McpTokenVault> {
  const root = await mkdtemp(path.join(os.tmpdir(), "kb-local-builtin-"));
  tempDirs.push(root);
  return new McpTokenVault({
    platformRoot: root,
    securedMode: true,
    env: {
      KB_MCP_VAULT_KEY: randomBytes(32).toString("base64"),
      KB_MCP_VAULT_KEY_ID: "v1",
    },
  });
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const PROJECT_ID = "prj/alpha";
const LOCAL_ORIGIN = "http://127.0.0.1:4000";

function builtinServer(origin = LOCAL_ORIGIN, overrides: Partial<McpServerConfig> = {}): McpServerConfig {
  return {
    id: "kb-labs",
    name: "KB Labs",
    transport: "http",
    url: `${origin}/api/v1/projects/${encodeURIComponent(PROJECT_ID)}/mcp`,
    enabled: true,
    allowedTools: [],
    ...overrides,
  };
}

const localAdmin: AuthenticatedPrincipal = {
  kind: "local",
  principalId: "local-admin",
  tenantId: "local",
  userId: "local-admin",
};

describe("LocalBuiltinAccess", () => {
  it("binds a token for a matching loopback built-in server and revokes the previous token on re-bind", async () => {
    const vault = await makeVault();
    const revoke = vi.fn(async () => undefined);
    const server = builtinServer();
    const access = new LocalBuiltinAccess(
      vault,
      () => LOCAL_ORIGIN,
      async () => [server],
      revoke,
    );

    const expiresAt = Date.now() + 60_000;
    await access.bind({ projectId: PROJECT_ID, tokenId: "tok-1", token: "secret-1", expiresAt });
    expect(revoke).not.toHaveBeenCalled();
    expect(await access.token(localAdmin, PROJECT_ID, server)).toBe("secret-1");

    await access.bind({ projectId: PROJECT_ID, tokenId: "tok-2", token: "secret-2", expiresAt });
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith("tok-1");
    expect(await access.token(localAdmin, PROJECT_ID, server)).toBe("secret-2");
  });

  it("supports localhost and IPv6 loopback origins", async () => {
    for (const origin of ["http://localhost:4000", "http://[::1]:4000"]) {
      const vault = await makeVault();
      const server = builtinServer(origin);
      const access = new LocalBuiltinAccess(
        vault,
        () => origin,
        async () => [server],
        async () => undefined,
      );

      await access.bind({
        projectId: PROJECT_ID,
        tokenId: "tok-loopback",
        token: "secret-loopback",
        expiresAt: Date.now() + 60_000,
      });

      expect(await access.token(localAdmin, PROJECT_ID, server)).toBe("secret-loopback");
    }
  });

  it("rejects bind when no matching enabled loopback built-in server exists", async () => {
    const vault = await makeVault();
    const cases: Array<{ origin: string; servers: McpServerConfig[] }> = [
      { origin: "https://remote.example.com", servers: [builtinServer("https://remote.example.com")] },
      { origin: LOCAL_ORIGIN, servers: [builtinServer(LOCAL_ORIGIN, { enabled: false })] },
      { origin: LOCAL_ORIGIN, servers: [builtinServer(LOCAL_ORIGIN, { id: "other" })] },
      { origin: LOCAL_ORIGIN, servers: [builtinServer(LOCAL_ORIGIN, { transport: "sse" })] },
      { origin: LOCAL_ORIGIN, servers: [builtinServer(LOCAL_ORIGIN, { auth: { type: "oauth" } })] },
      { origin: LOCAL_ORIGIN, servers: [builtinServer(LOCAL_ORIGIN, { headerRefs: { Authorization: "ENV" } })] },
      { origin: LOCAL_ORIGIN, servers: [builtinServer(LOCAL_ORIGIN, { envRefs: { TOKEN: "ENV" } })] },
      { origin: LOCAL_ORIGIN, servers: [builtinServer(LOCAL_ORIGIN, { command: "node" })] },
      { origin: LOCAL_ORIGIN, servers: [builtinServer(LOCAL_ORIGIN, { args: ["--mcp"] })] },
      { origin: LOCAL_ORIGIN, servers: [builtinServer(LOCAL_ORIGIN, { url: `${LOCAL_ORIGIN}/api/v1/other` })] },
    ];

    for (const testCase of cases) {
      const access = new LocalBuiltinAccess(
        vault,
        () => testCase.origin,
        async () => testCase.servers,
        async () => undefined,
      );
      await expect(
        access.bind({
          projectId: PROJECT_ID,
          tokenId: "tok-x",
          token: "secret-x",
          expiresAt: Date.now() + 60_000,
        }),
      ).rejects.toThrow("Enable the local built-in MCP endpoint first.");
    }
  });

  it("returns null for non-local principals, drifted config, missing grants, or expired tokens", async () => {
    const vault = await makeVault();
    let currentServer = builtinServer();
    const access = new LocalBuiltinAccess(
      vault,
      () => LOCAL_ORIGIN,
      async () => [currentServer],
      async () => undefined,
    );

    expect(await access.token(localAdmin, PROJECT_ID, currentServer)).toBeNull();

    await access.bind({
      projectId: PROJECT_ID,
      tokenId: "tok-1",
      token: "secret-1",
      expiresAt: Date.now() + 60_000,
    });

    const otherPrincipals: AuthenticatedPrincipal[] = [
      { kind: "local", principalId: "other", tenantId: "tenant-2", userId: "local-admin" },
      { kind: "local", principalId: "other", tenantId: "local", userId: "someone-else" },
      { kind: "human", userId: "local-admin", tenantId: "local", assurance: "human-session" },
    ];
    for (const principal of otherPrincipals) {
      expect(await access.token(principal, PROJECT_ID, currentServer)).toBeNull();
    }

    expect(await access.token(localAdmin, PROJECT_ID, builtinServer(LOCAL_ORIGIN, { enabled: false }))).toBeNull();

    currentServer = builtinServer(LOCAL_ORIGIN, { auth: { type: "none" } });
    expect(await access.token(localAdmin, PROJECT_ID, builtinServer())).toBeNull();

    currentServer = builtinServer();
    await access.bind({
      projectId: PROJECT_ID,
      tokenId: "tok-expired",
      token: "secret-expired",
      expiresAt: Date.now() - 1_000,
    });
    expect(await access.token(localAdmin, PROJECT_ID, currentServer)).toBeNull();
  });

  it("disconnect deletes the stored grant and revokes the token when present", async () => {
    const vault = await makeVault();
    const revoke = vi.fn(async () => undefined);
    const server = builtinServer();
    const access = new LocalBuiltinAccess(
      vault,
      () => LOCAL_ORIGIN,
      async () => [server],
      revoke,
    );

    await access.disconnect(PROJECT_ID);
    expect(revoke).not.toHaveBeenCalled();

    await access.bind({
      projectId: PROJECT_ID,
      tokenId: "tok-disconnect",
      token: "secret-disconnect",
      expiresAt: Date.now() + 60_000,
    });

    await access.disconnect(PROJECT_ID);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith("tok-disconnect");
    expect(await access.token(localAdmin, PROJECT_ID, server)).toBeNull();
  });
});
