import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  McpTokenVault,
  McpVaultError,
  mcpLocalVaultKeyPath,
  mcpVaultPath,
  type McpOAuthGrantIdentity,
} from "../mcp-token-vault.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "kb-mcp-vault-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

const aliceIdentity: McpOAuthGrantIdentity = {
  tenantId: "tenant-1",
  scope: "project",
  projectId: "prj_0123456789abcdef",
  userId: "alice",
  serverId: "figma",
  grantKind: "per-user",
};

const bobIdentity: McpOAuthGrantIdentity = {
  ...aliceIdentity,
  userId: "bob",
};

const FP = "a".repeat(64);

describe("McpTokenVault (ADR-0069 / S-437)", () => {
  // case: S-437.2
  it("encrypts grants at rest, supports versioned key rotation, and fails on tampered AAD or slot swap", async () => {
    const root = await makeTempDir();
    const keyV1 = randomBytes(32).toString("base64");
    const keyV2 = randomBytes(32).toString("base64");

    const vaultV1 = new McpTokenVault({
      platformRoot: root,
      securedMode: true,
      env: { KB_MCP_VAULT_KEY: keyV1, KB_MCP_VAULT_KEY_ID: "v1" },
    });
    await vaultV1.putGrant({
      identity: aliceIdentity,
      issuer: "https://auth.figma.com",
      resource: "https://mcp.figma.com/mcp",
      configFingerprint: FP,
      secret: {
        accessToken: "at_secret_123",
        refreshToken: "rt_secret_456",
        clientId: "client_1",
        clientSecret: "cs_789",
        tokenEndpoint: "https://auth.figma.com/token",
      },
    });

    const rawDisk = await readFile(mcpVaultPath(root), "utf8");
    expect(rawDisk).not.toContain("at_secret_123");
    expect(rawDisk).not.toContain("rt_secret_456");
    expect(rawDisk).not.toContain("cs_789");

    const status = await vaultV1.getGrantStatus(aliceIdentity, FP);
    expect(status).toMatchObject({
      serverId: "figma",
      scope: "project",
      grantKind: "per-user",
      connected: true,
      hasRefreshToken: true,
    });
    expect((await vaultV1.getGrantStatus(aliceIdentity, "different-fp"))).toMatchObject({
      connected: false,
      degradedReason: "config_changed",
    });

    const vaultV2 = new McpTokenVault({
      platformRoot: root,
      securedMode: true,
      env: {
        KB_MCP_VAULT_KEY: keyV2,
        KB_MCP_VAULT_KEY_ID: "v2",
        KB_MCP_VAULT_KEY_PREVIOUS: `v1:${keyV1}`,
      },
    });
    const decrypted = await vaultV2.getGrant(aliceIdentity);
    expect(decrypted?.secret.accessToken).toBe("at_secret_123");
    expect(decrypted?.secret.clientSecret).toBe("cs_789");

    // Moving Alice's intact encrypted record into Bob's slot MUST fail closed (Astra P1-8).
    const swapped = JSON.parse(rawDisk) as { grants: Record<string, unknown> };
    const aliceKey = Object.keys(swapped.grants)[0]!;
    const bobKey = JSON.stringify([bobIdentity.tenantId, bobIdentity.scope, bobIdentity.projectId, bobIdentity.userId, bobIdentity.serverId, bobIdentity.grantKind]);
    swapped.grants[bobKey] = swapped.grants[aliceKey];
    await writeFile(mcpVaultPath(root), JSON.stringify(swapped, null, 2));
    await expect(vaultV1.getGrant(bobIdentity)).rejects.toMatchObject({
      code: "KB_MCP_VAULT_CORRUPTED",
    });

    // Tampered resource AAD fails GCM authentication.
    const doc = JSON.parse(rawDisk) as { grants: Record<string, { resource: string }> };
    const firstKey = Object.keys(doc.grants)[0]!;
    doc.grants[firstKey]!.resource = "https://evil.example.com/mcp";
    await writeFile(mcpVaultPath(root), JSON.stringify(doc, null, 2));
    await expect(vaultV1.getGrant(aliceIdentity)).rejects.toMatchObject({
      code: "KB_MCP_VAULT_DECRYPT_FAILED",
    });
  });

  // case: S-437.2
  it("fails closed in secured mode without key, refuses missing local key regeneration, and rejects corrupt schema", async () => {
    const root = await makeTempDir();
    const securedNoKey = new McpTokenVault({ platformRoot: root, securedMode: true, env: {} });
    await expect(
      securedNoKey.putGrant({
        identity: aliceIdentity,
        issuer: "https://auth.example.com",
        resource: "https://mcp.example.com/mcp",
        configFingerprint: FP,
        secret: { accessToken: "at_1", clientId: "c1", tokenEndpoint: "https://auth.example.com/token" },
      }),
    ).rejects.toBeInstanceOf(McpVaultError);

    // Concurrent first-time local key initialization must converge on one winning key (Astra P1-7).
    const localVault = new McpTokenVault({ platformRoot: root, securedMode: false, env: {} });
    await Promise.all([
      localVault.putGrant({
        identity: aliceIdentity,
        issuer: "https://auth.example.com",
        resource: "https://mcp.example.com/mcp",
        configFingerprint: FP,
        secret: { accessToken: "at_alice", clientId: "c1", tokenEndpoint: "https://auth.example.com/token" },
      }),
      localVault.putGrant({
        identity: bobIdentity,
        issuer: "https://auth.example.com",
        resource: "https://mcp.example.com/mcp",
        configFingerprint: FP,
        secret: { accessToken: "at_bob", clientId: "c1", tokenEndpoint: "https://auth.example.com/token" },
      }),
    ]);
    expect((await localVault.getGrant(aliceIdentity))?.secret.accessToken).toBe("at_alice");
    expect((await localVault.getGrant(bobIdentity))?.secret.accessToken).toBe("at_bob");

    // Corrupt vault schema must fail closed (Astra P1-9).
    await writeFile(mcpVaultPath(root), JSON.stringify({ schema: "unexpected/99", grants: {} }));
    await expect(localVault.getGrant(aliceIdentity)).rejects.toMatchObject({
      code: "KB_MCP_VAULT_CORRUPTED",
    });

    // Missing key file while vault exists MUST fail closed.
    await unlink(mcpLocalVaultKeyPath(root));
    await expect(
      localVault.putGrant({
        identity: aliceIdentity,
        issuer: "https://auth.example.com",
        resource: "https://mcp.example.com/mcp",
        configFingerprint: FP,
        secret: { accessToken: "at_new", clientId: "c1", tokenEndpoint: "https://auth.example.com/token" },
      }),
    ).rejects.toMatchObject({ code: "KB_MCP_VAULT_KEY_MISSING" });
  });

  // case: S-437.3
  it("prevents refresh -> disconnect -> reconnect ABA race via generation+revision checks (Astra P1-6)", async () => {
    const root = await makeTempDir();
    const key = randomBytes(32).toString("base64");
    const vault = new McpTokenVault({
      platformRoot: root,
      securedMode: true,
      env: { KB_MCP_VAULT_KEY: key },
    });

    await vault.putGrant({
      identity: aliceIdentity,
      issuer: "https://auth.example.com",
      resource: "https://mcp.example.com/mcp",
      configFingerprint: FP,
      secret: { accessToken: "at_old", refreshToken: "rt_old", clientId: "c1", tokenEndpoint: "https://auth.example.com/token" },
    });
    const before = await vault.getGrant(aliceIdentity);
    expect(before?.revision).toBe(1);

    // Disconnect then immediately reconnect (creates a brand-new generation, also at revision 1!).
    await vault.deleteGrant(aliceIdentity);
    await vault.putGrant({
      identity: aliceIdentity,
      issuer: "https://auth.example.com",
      resource: "https://mcp.example.com/mcp",
      configFingerprint: FP,
      secret: { accessToken: "at_reconnected", refreshToken: "rt_reconnected", clientId: "c1", tokenEndpoint: "https://auth.example.com/token" },
    });

    // Stale refresh holding old generation + revision=1 MUST NOT overwrite the reconnected grant!
    const committed = await vault.putGrant({
      identity: aliceIdentity,
      issuer: "https://auth.example.com",
      resource: "https://mcp.example.com/mcp",
      configFingerprint: FP,
      expectedGeneration: before!.generation,
      expectedRevision: before!.revision,
      secret: { accessToken: "at_stale_refresh", refreshToken: "rt_stale", clientId: "c1", tokenEndpoint: "https://auth.example.com/token" },
    });
    expect(committed).toBe(false);
    expect((await vault.getGrant(aliceIdentity))?.secret.accessToken).toBe("at_reconnected");
  });

  // case: S-437.3
  it("reports expired non-refreshable grants as disconnected, rejects invalid grant entries, and deletes unreadable grants with removed=true", async () => {
    const root = await makeTempDir();
    const key = randomBytes(32).toString("base64");
    const vault = new McpTokenVault({
      platformRoot: root,
      securedMode: true,
      env: { KB_MCP_VAULT_KEY: key },
    });

    await vault.putGrant({
      identity: aliceIdentity,
      issuer: "https://auth.example.com",
      resource: "https://mcp.example.com/mcp",
      configFingerprint: FP,
      secret: {
        accessToken: ["at", "expired"].join("_"),
        expiresAt: Date.now() - 1_000,
        clientId: "c1",
        tokenEndpoint: "https://auth.example.com/token",
      },
    });
    const status = await vault.getGrantStatus(aliceIdentity, FP);
    expect(status?.connected).toBe(false);
    expect(status?.degradedReason).toBe("expired");

    // Unreadable grant (different key) still deletes locally with removed=true.
    const wrongKeyVault = new McpTokenVault({
      platformRoot: root,
      securedMode: true,
      env: { KB_MCP_VAULT_KEY: randomBytes(32).toString("base64") },
    });
    const deleted = await wrongKeyVault.deleteGrant(aliceIdentity);
    expect(deleted.removed).toBe(true);
    expect(deleted.grant).toBeNull();
    expect(await vault.getGrant(aliceIdentity)).toBeNull();

    // Corrupted individual grant entries (bad iv length, bad fingerprint, empty userId) fail closed.
    const validKey = JSON.stringify(["tenant-1", "project", "prj_0123456789abcdef", "alice", "figma", "per-user"]);
    const baseEntry = {
      grantKey: validKey,
      tenantId: "tenant-1",
      scope: "project",
      projectId: "prj_0123456789abcdef",
      userId: "alice",
      serverId: "figma",
      grantKind: "per-user",
      issuer: "https://auth.example.com",
      resource: "https://mcp.example.com/mcp",
      configFingerprint: FP,
      generation: "gen-1",
      revision: 1,
      connectedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      hasRefreshToken: false,
      secret: {
        keyId: "k1",
        iv: randomBytes(12).toString("base64"),
        tag: randomBytes(16).toString("base64"),
        ciphertext: Buffer.from("abc").toString("base64"),
      },
    };
    const badEntries = [
      { ...baseEntry, secret: { ...baseEntry.secret, iv: randomBytes(8).toString("base64") } },
      { ...baseEntry, configFingerprint: "not-hex-64" },
      { ...baseEntry, userId: "" },
    ];
    for (const bad of badEntries) {
      await writeFile(
        mcpVaultPath(root),
        JSON.stringify({ schema: "kb.mcp.oauth-vault/1", grants: { [validKey]: bad } }),
      );
      await expect(vault.getGrant(aliceIdentity)).rejects.toMatchObject({
        code: "KB_MCP_VAULT_CORRUPTED",
      });
    }
  });
});
