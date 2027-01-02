import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthenticatedPrincipal } from "@kb-labs/core-contracts";
import type { AuthContext } from "@kb-labs/gateway-contracts";
import type { IProjectRegistry } from "@kb-labs/core-project-registry";
import {
  buildExternalMcpEnvVarName,
  buildExternalMcpSlotName,
  parseCodexConfigToml,
  type ManagedExternalMcpClient,
} from "../external-mcp-clients.js";
import { createPlatformMcpRoutes } from "../platform-mcp-routes.js";

const PROJ_ALPHA = "prj_0123456789abcdef";
const PROJ_BETA = "prj_fedcba9876543210";
const PROJ_MISSING = "prj_aaaaaaaaaaaaaaaa";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function writeMockCli(dir: string, client: ManagedExternalMcpClient, logFile: string): string {
  const binPath = path.join(dir, `mock-${client}`);
  const script = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const home = process.env.HOME;
const client = ${JSON.stringify(client)};
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ client, args, envKeys: Object.keys(process.env).sort() }) + '\\n');

function ensureDir(p) { fs.mkdirSync(path.dirname(p), { recursive: true }); }
function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return {}; }
}
function writeJson(p, data) { ensureDir(p); fs.writeFileSync(p, JSON.stringify(data, null, 2)); }

if (client === 'codex') {
  const cfgPath = path.join(home, '.codex', 'config.toml');
  ensureDir(cfgPath);
  let text = '';
  try { text = fs.readFileSync(cfgPath, 'utf8'); } catch {}
  if (args[0] === 'mcp' && args[1] === 'add') {
    const slot = args[2];
    const urlIdx = args.indexOf('--url');
    const url = args[urlIdx + 1];
    const envIdx = args.indexOf('--bearer-token-env-var');
    const envVar = envIdx >= 0 ? args[envIdx + 1] : null;
    const block = ['[mcp_servers.' + slot + ']', 'url = ' + JSON.stringify(url), ...(envVar ? ['bearer_token_env_var = ' + JSON.stringify(envVar)] : [])].join('\\n') + '\\n';
    fs.writeFileSync(cfgPath, text + '\\n' + block);
  } else if (args[0] === 'mcp' && args[1] === 'remove') {
    const slot = args[2];
    const re = new RegExp('\\\\[mcp_servers\\\\.' + slot.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&') + '\\\\][\\\\s\\\\S]*?(?=\\\\n\\\\[|$)', 'g');
    fs.writeFileSync(cfgPath, text.replace(re, '').trim() + '\\n');
  }
  process.exit(0);
}

const rel = client === 'claude'
  ? '.claude.json'
  : client === 'gemini'
    ? path.join('.gemini', 'settings.json')
    : path.join('.gemini', 'config', 'mcp_config.json');
const cfgPath = path.join(home, rel);
const data = readJson(cfgPath);
if (!data.mcpServers) data.mcpServers = {};

if (args[0] === 'mcp' && args[1] === 'add') {
  if (client === 'agy') {
    const headerIdx = args.indexOf('--header');
    const slotIdx = args.length - 2;
    if (headerIdx >= 0 && headerIdx > slotIdx) {
      process.stderr.write('AGY rejects flags after name');
      process.exit(2);
    }
  }
  const url = args[args.length - 1];
  const slot = args[args.length - 2];
  const hIdx = args.findIndex((a) => a === '--header' || a === '-H');
  const headerVal = hIdx >= 0 ? args[hIdx + 1] : null;
  const urlKey = client === 'gemini' ? 'httpUrl' : client === 'agy' ? 'serverUrl' : 'url';
  const entry = { [urlKey]: url };
  if (headerVal) {
    const colon = headerVal.indexOf(':');
    entry.headers = { [headerVal.slice(0, colon).trim()]: headerVal.slice(colon + 1).trim() };
  }
  data.mcpServers[slot] = entry;
  writeJson(cfgPath, data);
} else if (args[0] === 'mcp' && args[1] === 'remove') {
  const slot = args[args.length - 1];
  delete data.mcpServers[slot];
  writeJson(cfgPath, data);
}
`;
  writeFileSync(binPath, script, "utf8");
  chmodSync(binPath, 0o755);
  return binPath;
}

async function createTestServer(opts: {
  authEnabled?: boolean;
  source?: AuthContext["source"];
  authContextOverride?: AuthContext;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  binaryOverrides?: Partial<Record<ManagedExternalMcpClient, string | null>>;
} = {}) {
  const platformRoot = await makeTempDir("kb-mcp-clients-platform-");
  const projARoot = await makeTempDir("kb-mcp-clients-proja-");
  const projBRoot = await makeTempDir("kb-mcp-clients-projb-");
  mkdirSync(path.join(platformRoot, ".kb"), { recursive: true });
  mkdirSync(path.join(projARoot, ".kb"), { recursive: true });
  mkdirSync(path.join(projBRoot, ".kb"), { recursive: true });

  const projects = new Map([
    [PROJ_ALPHA, { id: PROJ_ALPHA, name: "Alpha Service", root: projARoot }],
    [PROJ_BETA, { id: PROJ_BETA, name: "Beta Web App", root: projBRoot }],
  ]);

  const registry = {
    getById: async (id: string) => {
      const p = projects.get(id);
      if (!p) {
        throw new Error(`Project "${id}" not found`);
      }
      return {
        project: { id: p.id, name: p.name, status: "active", path: p.root },
        pathExists: true,
        stateDir: path.join(platformRoot, "state", p.id),
      };
    },
  } as unknown as IProjectRegistry;

  const app = Fastify();
  if (opts.authContextOverride) {
    app.addHook("onRequest", async (request) => {
      (request as typeof request & { authContext?: AuthContext }).authContext = opts.authContextOverride;
    });
  } else if (opts.source) {
    app.addHook("onRequest", async (request) => {
      const authContext: AuthContext = {
        type: "user",
        source: opts.source,
        namespaceId: "default",
        tier: "pro",
        userId: "u-1",
        permissions: ["*"],
      };
      const principal: AuthenticatedPrincipal =
        opts.source === "api-token"
          ? {
              kind: "pat",
              tenantId: "default",
              ownerUserId: "u-1",
              tokenId: "tok-1",
              allowedProjectIds: null,
              allowedPermissions: null,
            }
          : {
              kind: "human",
              tenantId: "default",
              userId: "u-1",
              isOwner: true,
              assurance: "browser-operator",
            };
      (request as typeof request & { authContext?: AuthContext; principal?: AuthenticatedPrincipal }).authContext = authContext;
      (request as typeof request & { principal?: AuthenticatedPrincipal }).principal = principal;
    });
  }

  await app.register(
    createPlatformMcpRoutes({
      platformRoot,
      registry,
      authEnabled: opts.authEnabled ?? false,
      env: opts.env ?? { PATH: "/usr/bin:/bin", KB_MCP_TOKEN: "", GATEWAY_INTERNAL_SECRET: "super-secret" },
      getGatewayOrigin: () => "http://127.0.0.1:4040",
      externalMcpClients: {
        homeDir: opts.homeDir,
        binaryOverrides: opts.binaryOverrides,
      },
    }),
  );

  return { app, platformRoot, projARoot, projBRoot };
}

describe("external MCP CLI clients (S-413.8)", () => {
  // case: S-413.8
  it("computes deterministic bounded slots and env vars for shared vs isolated modes", () => {
    const slotA = buildExternalMcpSlotName(PROJ_ALPHA);
    const slotB = buildExternalMcpSlotName(PROJ_BETA);
    expect(slotA).toMatch(/^kb-[0-9a-f]{6}$/);
    expect(slotA.length).toBe(9);
    expect(slotA).not.toBe(slotB);

    expect(buildExternalMcpEnvVarName(PROJ_ALPHA, "shared")).toBe("KB_MCP_TOKEN");
    const iso = buildExternalMcpEnvVarName(PROJ_ALPHA, "isolated");
    const isoRenamed = buildExternalMcpEnvVarName(PROJ_ALPHA, "isolated");
    expect(iso).toMatch(/^KB_MCP_TOKEN_[0-9A-F]{8}$/);
    expect(iso).toBe(isoRenamed);
    expect(iso.length).toBeLessThanOrEqual(48);
  });

  // case: S-413.8
  it("parses Codex TOML mcp_servers sections with bare, double-quoted, and single-quoted keys", () => {
    const parsed = parseCodexConfigToml(`
# top comment
[features]
multi_agent = true

[mcp_servers.kb-labs-alpha-12345678] # inline comment
url = "http://127.0.0.1:4040/api/v1/projects/${PROJ_ALPHA}/mcp"
bearer_token_env_var = "KB_MCP_TOKEN"

[mcp_servers."quoted-slot"]
url = 'https://example.com/mcp' # comment
bearer_token_env_var = 'MY_TOKEN'

[mcp_servers.'single-slot']
"url" = "https://single.example.com/mcp"
'bearer_token_env_var' = "QUOTED_KEY_TOKEN"

[mcp_servers.kb-labs-alpha-12345678.env]
url = "should-be-ignored"
`);
    expect(parsed.get("kb-labs-alpha-12345678")).toEqual({
      url: `http://127.0.0.1:4040/api/v1/projects/${PROJ_ALPHA}/mcp`,
      envVar: "KB_MCP_TOKEN",
    });
    expect(parsed.get("quoted-slot")).toEqual({
      url: "https://example.com/mcp",
      envVar: "MY_TOKEN",
    });
    expect(parsed.get("single-slot")).toEqual({
      url: "https://single.example.com/mcp",
      envVar: "QUOTED_KEY_TOKEN",
    });
  });

  // case: S-413.8
  it("performs passive zero-spawn GET, exact argv install with clean env, multi-project isolation, drift update, and scoped remove", async () => {
    const homeDir = await makeTempDir("kb-mcp-home-");
    const binDir = await makeTempDir("kb-mcp-bin-");
    const logFile = path.join(binDir, "invocations.jsonl");

    const binaryOverrides: Record<ManagedExternalMcpClient, string> = {
      claude: writeMockCli(binDir, "claude", logFile),
      codex: writeMockCli(binDir, "codex", logFile),
      gemini: writeMockCli(binDir, "gemini", logFile),
      agy: writeMockCli(binDir, "agy", logFile),
    };

    const { app } = await createTestServer({
      homeDir,
      binaryOverrides,
      env: {
        PATH: "/usr/bin:/bin",
        GATEWAY_INTERNAL_SECRET: "do-not-leak",
        KB_MCP_TOKEN: "",
      },
    });

    try {
      // 1. Passive GET spawns zero subprocesses.
      const initial = await app.inject({
        method: "GET",
        url: `/api/v1/platform/mcp/clients?projectId=${PROJ_ALPHA}&tokenMode=shared`,
        headers: { host: "127.0.0.1:4040" },
      });
      expect(initial.statusCode).toBe(200);
      expect(existsSync(logFile)).toBe(false);
      const initBody = initial.json().data;
      expect(initBody.clients).toHaveLength(4);
      expect(initBody.clients.every((c: { status: string; installed: boolean }) => c.installed && c.status === "not_configured")).toBe(true);
      const agyItem = initBody.clients.find((c: { client: string }) => c.client === "agy");
      expect(agyItem.configPathHint).toBe("~/.gemini/config/mcp_config.json");

      // 2. Install all 4 clients for Project A (shared token mode).
      for (const client of ["claude", "codex", "gemini", "agy"] as const) {
        const res = await app.inject({
          method: "POST",
          url: "/api/v1/platform/mcp/clients/install",
          headers: { host: "127.0.0.1:4040", origin: "http://127.0.0.1:4040" },
          payload: {
            projectId: PROJ_ALPHA,
            client,
            tokenMode: "shared",
            // Server must ignore caller-supplied URL/command.
            url: "https://evil.example/mcp",
            command: "rm -rf /",
          },
        });
        expect(res.statusCode, `${client}: ${res.body}`).toBe(200);
        const updated = res.json().data.client;
        expect(updated.status).toBe("configured_needs_token");
        expect(updated.configuredUrl).toBe(`http://127.0.0.1:4040/api/v1/projects/${PROJ_ALPHA}/mcp`);
        expect(updated.configuredEnvVar).toBe("KB_MCP_TOKEN");
      }

      // Verify clean env (no KB_* or GATEWAY_INTERNAL_SECRET) and exact argv order.
      const calls = readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { client: string; args: string[]; envKeys: string[] });
      expect(calls).toHaveLength(4);
      for (const call of calls) {
        expect(call.envKeys).not.toContain("GATEWAY_INTERNAL_SECRET");
        expect(call.envKeys).not.toContain("KB_MCP_TOKEN");
      }
      const agyCall = calls.find((c) => c.client === "agy")!;
      expect(agyCall.args.slice(0, 4)).toEqual(["mcp", "add", "--type", "http"]);
      expect(agyCall.args[4]).toBe("--header");
      const claudeCall = calls.find((c) => c.client === "claude")!;
      expect(claudeCall.args.slice(0, 4)).toEqual(["mcp", "add", "--scope", "user"]);
      const geminiCall = calls.find((c) => c.client === "gemini")!;
      expect(geminiCall.args.slice(0, 4)).toEqual(["mcp", "add", "--scope", "user"]);

      // 3. Install Project B (isolated mode) into Codex without clobbering Project A.
      const installB = await app.inject({
        method: "POST",
        url: "/api/v1/platform/mcp/clients/install",
        headers: { host: "127.0.0.1:4040", origin: "http://127.0.0.1:4040" },
        payload: { projectId: PROJ_BETA, client: "codex", tokenMode: "isolated" },
      });
      expect(installB.statusCode).toBe(200);
      const slotB = buildExternalMcpSlotName(PROJ_BETA);
      const envVarB = buildExternalMcpEnvVarName(PROJ_BETA, "isolated");
      expect(installB.json().data.client.slotName).toBe(slotB);
      expect(installB.json().data.client.configuredEnvVar).toBe(envVarB);

      // Remove Project A from Codex; Project B must stay intact.
      const removeA = await app.inject({
        method: "POST",
        url: "/api/v1/platform/mcp/clients/remove",
        headers: { host: "127.0.0.1:4040", origin: "http://127.0.0.1:4040" },
        payload: { projectId: PROJ_ALPHA, client: "codex", tokenMode: "shared" },
      });
      expect(removeA.statusCode).toBe(200);
      expect(removeA.json().data.removed).toBe(true);
      expect(removeA.json().data.client.status).toBe("not_configured");

      const checkB = await app.inject({
        method: "GET",
        url: `/api/v1/platform/mcp/clients?projectId=${PROJ_BETA}&tokenMode=isolated`,
        headers: { host: "127.0.0.1:4040" },
      });
      const codexB = checkB.json().data.clients.find((c: { client: string }) => c.client === "codex");
      expect(codexB.status).toBe("configured_needs_token");
      expect(codexB.configuredUrl).toBe(`http://127.0.0.1:4040/api/v1/projects/${PROJ_BETA}/mcp`);

      // 4. Drift detection when config URL changes.
      const agyCfgPath = path.join(homeDir, ".gemini", "config", "mcp_config.json");
      const agySlot = buildExternalMcpSlotName(PROJ_ALPHA);
      writeFileSync(
        agyCfgPath,
        JSON.stringify({
          mcpServers: {
            [agySlot]: { serverUrl: "http://127.0.0.1:9999/old", headers: { Authorization: "Bearer ${KB_MCP_TOKEN}" } },
          },
        }),
      );
      const driftCheck = await app.inject({
        method: "GET",
        url: `/api/v1/platform/mcp/clients?projectId=${PROJ_ALPHA}&tokenMode=shared`,
        headers: { host: "127.0.0.1:4040" },
      });
      expect(driftCheck.json().data.clients.find((c: { client: string }) => c.client === "agy").status).toBe("configured_drift");
    } finally {
      await app.close();
    }
  });

  // case: S-413.8
  it("reports configured only when token env var is present in host env", async () => {
    const homeDir = await makeTempDir("kb-mcp-home-tok-");
    const slot = buildExternalMcpSlotName(PROJ_ALPHA);
    mkdirSync(path.join(homeDir, ".gemini", "config"), { recursive: true });
    writeFileSync(
      path.join(homeDir, ".gemini", "config", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          [slot]: {
            serverUrl: `http://127.0.0.1:4040/api/v1/projects/${PROJ_ALPHA}/mcp`,
            headers: { Authorization: "Bearer ${KB_MCP_TOKEN}" },
          },
        },
      }),
    );

    const { app } = await createTestServer({
      homeDir,
      binaryOverrides: { agy: process.execPath, claude: null, codex: null, gemini: null },
      env: { PATH: "/usr/bin:/bin", KB_MCP_TOKEN: "present-value" },
    });
    try {
      const res = await app.inject({
        method: "GET",
        url: `/api/v1/platform/mcp/clients?projectId=${PROJ_ALPHA}&tokenMode=shared`,
        headers: { host: "127.0.0.1:4040" },
      });
      expect(res.statusCode).toBe(200);
      const clients = res.json().data.clients;
      expect(clients.find((c: { client: string }) => c.client === "agy").status).toBe("configured");
      expect(clients.find((c: { client: string }) => c.client === "claude").status).toBe("not_installed");
    } finally {
      await app.close();
    }
  });

  // case: S-413.8
  it("fails closed under secured mode, forwarding headers, non-loopback Host, cross-origin Origin, delegated principal, and invalid client", async () => {
    const secured = await createTestServer({ authEnabled: true, source: "browser-session" });
    const local = await createTestServer({
      authEnabled: false,
      authContextOverride: {
        type: "machine",
        userId: "local-admin",
        namespaceId: "local",
        tier: "enterprise",
        permissions: ["*"],
        assurance: "owner-reauthenticated",
      },
    });
    const localStudio = await createTestServer({
      authEnabled: false,
      authContextOverride: {
        type: "machine",
        source: "local-studio",
        userId: "local-admin",
        namespaceId: "local",
        tier: "enterprise",
        permissions: ["*"],
        assurance: "owner-reauthenticated",
      },
    });
    const otherMachine = await createTestServer({
      authEnabled: false,
      authContextOverride: {
        type: "machine",
        userId: "svc-worker",
        namespaceId: "default",
        tier: "pro",
        permissions: ["*"],
      },
    });
    const delegated = await createTestServer({ authEnabled: false, source: "api-token" });
    try {
      const okLocalAdmin = await local.app.inject({
        method: "GET",
        url: `/api/v1/platform/mcp/clients?projectId=${PROJ_ALPHA}`,
        headers: { host: "127.0.0.1:4040" },
      });
      expect(okLocalAdmin.statusCode).toBe(200);

      const okLocalStudio = await localStudio.app.inject({
        method: "GET",
        url: `/api/v1/platform/mcp/clients?projectId=${PROJ_ALPHA}`,
        headers: { host: "127.0.0.1:4040" },
      });
      expect(okLocalStudio.statusCode).toBe(200);

      for (const req of [
        { method: "GET" as const, url: `/api/v1/platform/mcp/clients?projectId=${PROJ_ALPHA}` },
        { method: "POST" as const, url: "/api/v1/platform/mcp/clients/install", payload: { projectId: PROJ_ALPHA, client: "codex" } },
        { method: "POST" as const, url: "/api/v1/platform/mcp/clients/remove", payload: { projectId: PROJ_ALPHA, client: "codex" } },
      ]) {
        const sRes = await secured.app.inject({ ...req, headers: { host: "127.0.0.1:4040", origin: "http://127.0.0.1:4040" } });
        expect(sRes.statusCode).toBe(403);

        const fwdRes = await local.app.inject({
          ...req,
          headers: { host: "127.0.0.1:4040", origin: "http://127.0.0.1:4040", "x-forwarded-for": "10.0.0.1" },
        });
        expect(fwdRes.statusCode).toBe(403);

        const hostRes = await local.app.inject({
          ...req,
          headers: { host: "evil.example.com", origin: "http://evil.example.com" },
        });
        expect(hostRes.statusCode).toBe(403);

        const machineRes = await otherMachine.app.inject({
          ...req,
          headers: { host: "127.0.0.1:4040", origin: "http://127.0.0.1:4040" },
        });
        expect(machineRes.statusCode).toBe(403);

        const delRes = await delegated.app.inject({
          ...req,
          headers: { host: "127.0.0.1:4040", origin: "http://127.0.0.1:4040" },
        });
        expect(delRes.statusCode).toBe(403);
      }

      const corsRes = await local.app.inject({
        method: "POST",
        url: "/api/v1/platform/mcp/clients/install",
        headers: { host: "127.0.0.1:4040", origin: "https://evil.example" },
        payload: { projectId: PROJ_ALPHA, client: "codex" },
      });
      expect(corsRes.statusCode).toBe(403);

      const cursorRes = await local.app.inject({
        method: "POST",
        url: "/api/v1/platform/mcp/clients/install",
        headers: { host: "127.0.0.1:4040", origin: "http://127.0.0.1:4040" },
        payload: { projectId: PROJ_ALPHA, client: "cursor" },
      });
      expect(cursorRes.statusCode).toBe(400);

      const missingProjRes = await local.app.inject({
        method: "GET",
        url: `/api/v1/platform/mcp/clients?projectId=${PROJ_MISSING}`,
        headers: { host: "127.0.0.1:4040" },
      });
      expect(missingProjRes.statusCode).toBe(404);
    } finally {
      await secured.app.close();
      await local.app.close();
      await localStudio.app.close();
      await otherMachine.app.close();
      await delegated.app.close();
    }
  });

  // case: S-413.8
  it("detects token-mode drift both ways, survives project rename, caps oversized config reads, and rolls back failed reconfigure", async () => {
    const homeDir = await makeTempDir("kb-mcp-home-edge-");
    const binDir = await makeTempDir("kb-mcp-bin-edge-");
    const logFile = path.join(binDir, "edge.jsonl");
    const failOnceMarker = path.join(binDir, "fail-next-add");

    // Mock Codex CLI that can optionally fail the next non-rollback `add` once.
    const codexBin = path.join(binDir, "mock-codex-edge");
    writeFileSync(
      codexBin,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const home = process.env.HOME;
const cfgPath = path.join(home, '.codex', 'config.toml');
fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args }) + '\\n');
let text = '';
try { text = fs.readFileSync(cfgPath, 'utf8'); } catch {}
if (args[0] === 'mcp' && args[1] === 'add') {
  if (fs.existsSync(${JSON.stringify(failOnceMarker)})) {
    fs.unlinkSync(${JSON.stringify(failOnceMarker)});
    process.stderr.write('simulated add failure');
    process.exit(2);
  }
  const slot = args[2];
  const url = args[args.indexOf('--url') + 1];
  const envIdx = args.indexOf('--bearer-token-env-var');
  const envVar = envIdx >= 0 ? args[envIdx + 1] : null;
  const block = ['[mcp_servers.' + slot + ']', 'url = ' + JSON.stringify(url), ...(envVar ? ['bearer_token_env_var = ' + JSON.stringify(envVar)] : [])].join('\\n') + '\\n';
  fs.writeFileSync(cfgPath, text + '\\n' + block);
} else if (args[0] === 'mcp' && args[1] === 'remove') {
  const slot = args[2];
  const re = new RegExp('\\\\[mcp_servers\\\\.' + slot.replace(/[.*+?^$()|[\\]\\\\]/g, '\\\\$&') + '\\\\][\\\\s\\\\S]*?(?=\\\\n\\\\[|$)', 'g');
  fs.writeFileSync(cfgPath, text.replace(re, '').trim() + '\\n');
}
`,
      "utf8",
    );
    chmodSync(codexBin, 0o755);

    const { installExternalMcpClient, inspectSingleExternalMcpClient, removeExternalMcpClient } =
      await import("../external-mcp-clients.js");

    const builtinUrl = `http://127.0.0.1:4040/api/v1/projects/${PROJ_ALPHA}/mcp`;
    const sharedEnv = { PATH: "/usr/bin:/bin", KB_MCP_TOKEN: "present-shared" };
    const options = { homeDir, binaryOverrides: { codex: codexBin, claude: null, gemini: null, agy: null }, env: sharedEnv };

    // 1. Install in shared mode -> configured (KB_MCP_TOKEN is present).
    const installed = await installExternalMcpClient({
      client: "codex",
      projectId: PROJ_ALPHA,
      projectName: "Alpha Original",
      builtinUrl,
      authRequired: true,
      tokenMode: "shared",
      options,
    });
    expect(installed.status).toBe("configured");
    expect(installed.installCommandPreview).toContain("\n");

    // 2. Switch to isolated mode -> MUST report configured_drift (not configured!).
    const isoInspect = await inspectSingleExternalMcpClient({
      client: "codex",
      projectId: PROJ_ALPHA,
      projectName: "Alpha Original",
      builtinUrl,
      authRequired: true,
      tokenMode: "isolated",
      options,
    });
    expect(isoInspect.status).toBe("configured_drift");
    expect(isoInspect.configuredEnvVar).toBe("KB_MCP_TOKEN");
    expect(isoInspect.envVarName).toBe(buildExternalMcpEnvVarName(PROJ_ALPHA, "isolated"));

    // 3. Failed reconfigure MUST restore the previous registration!
    writeFileSync(failOnceMarker, "1", "utf8");
    await expect(
      installExternalMcpClient({
        client: "codex",
        projectId: PROJ_ALPHA,
        projectName: "Alpha Original",
        builtinUrl,
        authRequired: true,
        tokenMode: "isolated",
        options,
      }),
    ).rejects.toThrow(/restored/);

    const afterRollback = await inspectSingleExternalMcpClient({
      client: "codex",
      projectId: PROJ_ALPHA,
      projectName: "Alpha Original",
      builtinUrl,
      authRequired: true,
      tokenMode: "shared",
      options,
    });
    expect(afterRollback.status).toBe("configured");
    expect(afterRollback.configuredEnvVar).toBe("KB_MCP_TOKEN");

    // 4. Rename project: existing compact slot stays matched and removable!
    const renamedInspect = await inspectSingleExternalMcpClient({
      client: "codex",
      projectId: PROJ_ALPHA,
      projectName: "Completely Renamed Project",
      builtinUrl,
      authRequired: true,
      tokenMode: "shared",
      options,
    });
    expect(renamedInspect.status).toBe("configured");
    expect(renamedInspect.matchedSlot).toBe(buildExternalMcpSlotName(PROJ_ALPHA));

    // 4b. Legacy long slot (`kb-labs-*-<hash8>`) is detected as configured_drift so reconnect replaces it cleanly.
    const { createHash } = await import("node:crypto");
    const legacyHash8 = createHash("sha256").update(PROJ_ALPHA, "utf8").digest("hex").slice(0, 8);
    const legacySlot = `kb-labs-alpha-original-${legacyHash8}`;
    const codexCfg = path.join(homeDir, ".codex", "config.toml");
    writeFileSync(
      codexCfg,
      `[mcp_servers.${legacySlot}]\nurl = ${JSON.stringify(builtinUrl)}\nbearer_token_env_var = "KB_MCP_TOKEN"\n`,
      "utf8",
    );
    const legacyInspect = await inspectSingleExternalMcpClient({
      client: "codex",
      projectId: PROJ_ALPHA,
      projectName: "Alpha Original",
      builtinUrl,
      authRequired: true,
      tokenMode: "shared",
      options,
    });
    expect(legacyInspect.status).toBe("configured_drift");
    expect(legacyInspect.matchedSlot).toBe(legacySlot);
    expect(legacyInspect.slotName).toBe(buildExternalMcpSlotName(PROJ_ALPHA));
    // Restore canonical slot before step 5.
    await installExternalMcpClient({
      client: "codex",
      projectId: PROJ_ALPHA,
      projectName: "Completely Renamed Project",
      builtinUrl,
      authRequired: true,
      tokenMode: "shared",
      options,
    });

    // Reconfigure under isolated mode with renamed project, then verify shared->drift too.
    await installExternalMcpClient({
      client: "codex",
      projectId: PROJ_ALPHA,
      projectName: "Completely Renamed Project",
      builtinUrl,
      authRequired: true,
      tokenMode: "isolated",
      options,
    });
    const backToShared = await inspectSingleExternalMcpClient({
      client: "codex",
      projectId: PROJ_ALPHA,
      projectName: "Completely Renamed Project",
      builtinUrl,
      authRequired: true,
      tokenMode: "shared",
      options,
    });
    expect(backToShared.status).toBe("configured_drift");

    const removed = await removeExternalMcpClient({
      client: "codex",
      projectId: PROJ_ALPHA,
      projectName: "Completely Renamed Project",
      builtinUrl,
      authRequired: true,
      tokenMode: "isolated",
      options,
    });
    expect(removed.removed).toBe(true);
    expect(removed.client.status).toBe("not_configured");

    // 5. Oversized (> 1 MB) config file returns configWarning safely via capped read.
    const cfgPath = path.join(homeDir, ".codex", "config.toml");
    writeFileSync(cfgPath, "a".repeat(1_048_576 + 1024), "utf8");
    const oversized = await inspectSingleExternalMcpClient({
      client: "codex",
      projectId: PROJ_ALPHA,
      projectName: "Alpha Original",
      builtinUrl,
      authRequired: true,
      tokenMode: "shared",
      options,
    });
    expect(oversized.configWarning).toMatch(/exceeds 1024 KB/i);

    // 6. Unparseable existing slot (missing URL) refuses to remove before reconfigure so rollback is never skipped.
    const unparseableSlot = buildExternalMcpSlotName(PROJ_ALPHA);
    writeFileSync(cfgPath, `[mcp_servers.${unparseableSlot}]\ncommand = "custom-stdio"\n`, "utf8");
    const callsBefore = readFileSync(logFile, "utf8").trim().split("\n").length;
    await expect(
      installExternalMcpClient({
        client: "codex",
        projectId: PROJ_ALPHA,
        projectName: "Alpha Original",
        builtinUrl,
        authRequired: true,
        tokenMode: "shared",
        options,
      }),
    ).rejects.toThrow(/cannot be safely rolled back/i);
    const callsAfter = readFileSync(logFile, "utf8").trim().split("\n").length;
    expect(callsAfter).toBe(callsBefore);
    expect(readFileSync(cfgPath, "utf8")).toContain('command = "custom-stdio"');
  });
});
