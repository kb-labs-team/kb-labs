/**
 * `kb-gateway-recover`: offline admin account recovery bundled with
 * `@kb-labs/gateway-app` for Docker Compose / VPS deployments.
 *
 * Uses the real `@kb-labs/gateway-auth` stores and bcrypt password hashing over
 * an in-memory document database; the running-gateway port guard is exercised
 * against a real listening TCP socket.
 */

import { createServer, connect, type Server } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createInMemoryDocumentDatabase } from "@kb-labs/core-platform/inmemory";
import {
  CredentialsStore,
  MembershipsStore,
  UsersStore,
  createEmailPasswordProvider,
} from "@kb-labs/gateway-auth";
import {
  DEFAULT_TENANT,
  RECOVERY_ERROR_CODE,
  RecoverUsageError,
  parseRecoverArgs,
  runRecover,
  type GatewayAuthSlice,
  type RecoverArgs,
  type RecoverContext,
  type RecoverResult,
} from "../recover.js";

const EMAIL = "admin@kblabs.ru";
const TENANT = "kblabs-cloud";

const BASE_ARGS: RecoverArgs = {
  email: EMAIL,
  tenant: TENANT,
  skipPortCheck: false,
  passwordStdin: false,
  generate: false,
  yes: false,
  json: true,
};

interface Captured {
  json: RecoverResult[];
  text: string[];
  errors: string[];
}

let docs: ReturnType<typeof createInMemoryDocumentDatabase>;
let users: UsersStore;
let credentials: CredentialsStore;
let memberships: MembershipsStore;
let gateway: GatewayAuthSlice;
let env: NodeJS.ProcessEnv;
let stdin: string;
let persistent: boolean;
let configuredDbPath: string | undefined;

beforeEach(() => {
  docs = createInMemoryDocumentDatabase();
  users = new UsersStore(docs);
  credentials = new CredentialsStore(docs);
  memberships = new MembershipsStore(docs);
  // Port 1 is never listening; port-guard tests override it with a real listener.
  gateway = {
    host: "127.0.0.1",
    port: 1,
    auth: { bcryptCost: 4, passwordPolicy: { hibpEnabled: false } },
  };
  env = {};
  stdin = "";
  persistent = true;
  configuredDbPath = "/app/.kb/data/database/kb.sqlite";
});

function probe(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });
}

async function run(overrides: Partial<RecoverArgs> = {}) {
  const captured: Captured = { json: [], text: [], errors: [] };
  const context: RecoverContext = {
    gateway,
    documentDatabase: persistent ? docs : undefined,
    configuredDbPath,
    env,
    readStdin: async () => stdin,
    isPortListening: probe,
    logger: { info: () => undefined, warn: () => undefined },
    out: {
      write: (text) => captured.text.push(text),
      error: (text) => captured.errors.push(text),
      json: (value) => captured.json.push(value as RecoverResult),
    },
  };
  const exitCode = await runRecover({ ...BASE_ARGS, ...overrides }, context);
  return { exitCode, captured };
}

async function canLogin(email: string, password: string, tenantId = TENANT): Promise<boolean> {
  const provider = createEmailPasswordProvider({
    users,
    credentials,
    tenantId,
    bcryptCost: 4,
  });
  return (await provider.authenticate({ email, password })).ok;
}

describe("kb-gateway-recover", () => {
  it("is a dry run without --yes: reports the plan and mutates nothing", async () => {
    const { exitCode, captured } = await run();

    expect(exitCode).toBe(0);
    expect(captured.json[0]).toMatchObject({
      ok: true,
      dryRun: true,
      email: EMAIL,
      tenantId: TENANT,
      outcome: "created",
      repairs: ["user-created", "credential-set", "membership-created"],
    });
    expect(await users.findByEmailTenant(EMAIL, TENANT)).toBeNull();
  });

  it("creates an admin with --generate --yes and prints a working password once", async () => {
    const { exitCode, captured } = await run({ generate: true, yes: true });

    expect(exitCode).toBe(0);
    const out = captured.json[0]!;
    expect(out).toMatchObject({ ok: true, dryRun: false, outcome: "created" });
    expect(out.generatedPassword).toMatch(/^[A-Za-z0-9_-]{24}$/);
    const user = await users.findByEmailTenant(EMAIL, TENANT);
    expect(user).not.toBeNull();
    expect(await canLogin(EMAIL, out.generatedPassword!)).toBe(true);
    expect((await memberships.listByUser(user!.userId))[0]?.groupId).toBe("tenant-admin");
  });

  it("resets an existing disabled admin using --password-stdin --yes", async () => {
    await users.create({ userId: "u1", tenantId: TENANT, email: EMAIL, status: "disabled" });
    stdin = "a-strong-stdin-password";

    const { exitCode, captured } = await run({ passwordStdin: true, yes: true });

    expect(exitCode).toBe(0);
    expect(captured.json[0]).toMatchObject({
      ok: true,
      dryRun: false,
      outcome: "reset",
      userId: "u1",
    });
    expect(captured.json[0]!.generatedPassword).toBeUndefined();
    expect((await users.getById("u1"))?.status).toBe("active");
    expect(await canLogin(EMAIL, "a-strong-stdin-password")).toBe(true);
  });

  it("auto-selects the sole tenant-admin when --email is omitted", async () => {
    await users.create({ userId: "sole-admin", tenantId: TENANT, email: "owner@kblabs.ru", status: "active" });
    await memberships.addMembership({ userId: "sole-admin", tenantId: TENANT, groupId: "tenant-admin" });
    await users.create({ userId: "member-1", tenantId: TENANT, email: "member@kblabs.ru", status: "active" });
    await memberships.addMembership({ userId: "member-1", tenantId: TENANT, groupId: "tenant-member" });

    const { exitCode, captured } = await run({ email: undefined, generate: true, yes: true });

    expect(exitCode).toBe(0);
    expect(captured.json[0]).toMatchObject({
      ok: true,
      outcome: "reset",
      email: "owner@kblabs.ru",
      userId: "sole-admin",
    });
    expect(await canLogin("owner@kblabs.ru", captured.json[0]!.generatedPassword!)).toBe(true);
  });

  it("fails closed listing candidate emails and statuses when >=2 admins exist and --email is omitted", async () => {
    await users.create({ userId: "a1", tenantId: TENANT, email: "beta@kblabs.ru", status: "disabled" });
    await memberships.addMembership({ userId: "a1", tenantId: TENANT, groupId: "tenant-admin" });
    await users.create({ userId: "a2", tenantId: TENANT, email: "alpha@kblabs.ru", status: "active" });
    await memberships.addMembership({ userId: "a2", tenantId: TENANT, groupId: "tenant-admin" });

    const { exitCode, captured } = await run({ email: undefined, generate: true, yes: true });

    expect(exitCode).toBe(1);
    const err = captured.json[0]!.error!;
    expect(err.code).toBe(RECOVERY_ERROR_CODE);
    expect(err.message).toContain("alpha@kblabs.ru (status=active)");
    expect(err.message).toContain("beta@kblabs.ru (status=disabled)");
    expect(err.candidates).toEqual([
      { email: "alpha@kblabs.ru", status: "active", userId: "a2" },
      { email: "beta@kblabs.ru", status: "disabled", userId: "a1" },
    ]);
  });

  it("fails closed when 0 admins exist and no --email or bootstrap email is set", async () => {
    await users.create({ userId: "m1", tenantId: TENANT, email: "member@kblabs.ru", status: "active" });
    await memberships.addMembership({ userId: "m1", tenantId: TENANT, groupId: "tenant-member" });

    const { exitCode, captured } = await run({ email: undefined, generate: true, yes: true });

    expect(exitCode).toBe(1);
    expect(captured.json[0]!.error).toMatchObject({
      code: RECOVERY_ERROR_CODE,
      message: expect.stringContaining("No admin user found"),
      candidates: [{ email: "member@kblabs.ru", status: "active", userId: "m1" }],
    });
  });

  it("rejects short/weak passwords and leaves the database untouched", async () => {
    stdin = "short";

    const { exitCode, captured } = await run({ passwordStdin: true, yes: true });

    expect(exitCode).toBe(1);
    expect(captured.json[0]).toMatchObject({ ok: false, error: { code: RECOVERY_ERROR_CODE } });
    expect(await users.findByEmailTenant(EMAIL, TENANT)).toBeNull();
  });

  it("resolves tenant using config, GATEWAY_BOOTSTRAP_TENANT_ID, KB_AUTH_BOOTSTRAP_TENANT_ID, then default", async () => {
    expect(DEFAULT_TENANT).toBe("kblabs-cloud");

    env = { KB_AUTH_BOOTSTRAP_TENANT_ID: "kb-env-tenant" };
    expect((await run({ tenant: undefined })).captured.json[0]?.tenantId).toBe("kb-env-tenant");

    env = { GATEWAY_BOOTSTRAP_TENANT_ID: "gw-env-tenant", KB_AUTH_BOOTSTRAP_TENANT_ID: "kb-env-tenant" };
    expect((await run({ tenant: undefined })).captured.json[0]?.tenantId).toBe("gw-env-tenant");

    gateway = { ...gateway, auth: { ...gateway.auth, bootstrap: { tenantId: "config-tenant" } } };
    expect((await run({ tenant: undefined })).captured.json[0]?.tenantId).toBe("config-tenant");

    expect((await run({ tenant: "flag-tenant" })).captured.json[0]?.tenantId).toBe("flag-tenant");
  });

  it("refuses --skip-port-check without an explicit isolated --db path", async () => {
    const withoutDb = await run({ skipPortCheck: true, generate: true, yes: true });
    expect(withoutDb.exitCode).toBe(1);
    expect(withoutDb.captured.json[0]!.error?.message).toContain("--skip-port-check requires an explicit --db");

    const sameDb = await run({
      skipPortCheck: true,
      db: configuredDbPath,
      generate: true,
      yes: true,
    });
    expect(sameDb.exitCode).toBe(1);
    expect(sameDb.captured.json[0]!.error?.message).toContain("live configured database path");
  });

  it("refuses when no persistent documentDatabase is configured", async () => {
    persistent = false;

    const { exitCode, captured } = await run({ generate: true, yes: true });

    expect(exitCode).toBe(1);
    expect(captured.json[0]!.error?.code).toBe(RECOVERY_ERROR_CODE);
    expect(captured.json[0]!.error?.message).toContain("documentDatabase");
  });

  describe("running-gateway port guard", () => {
    let server: Server;

    beforeEach(async () => {
      server = createServer();
      await new Promise<void>((resolve) => {
        server.listen(0, "127.0.0.1", () => resolve());
      });
      gateway = { ...gateway, port: (server.address() as { port: number }).port };
    });

    afterEach(
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );

    it("refuses to run while something listens on the gateway port", async () => {
      const { exitCode, captured } = await run({ generate: true, yes: true });

      expect(exitCode).toBe(1);
      expect(captured.json[0]!.error).toMatchObject({
        code: RECOVERY_ERROR_CODE,
        message: expect.stringContaining("listening on"),
      });
      expect(await users.findByEmailTenant(EMAIL, TENANT)).toBeNull();
    });

    it("allows --skip-port-check when --db points to an isolated copy", async () => {
      const { exitCode, captured } = await run({
        db: "/tmp/isolated-recovery-copy.sqlite",
        skipPortCheck: true,
        generate: true,
        yes: true,
      });

      expect(exitCode).toBe(0);
      expect(captured.json[0]).toMatchObject({ ok: true, outcome: "created" });
    });
  });
});

describe("kb-gateway-recover argument parsing", () => {
  it("parses supported flags", () => {
    expect(
      parseRecoverArgs([
        "--email",
        "a@b.c",
        "--tenant",
        "acme",
        "--db",
        "/data/copy.sqlite",
        "--host",
        "127.0.0.1",
        "--port",
        "4001",
        "--skip-port-check",
        "--generate",
        "--yes",
        "--json",
      ]),
    ).toEqual({
      email: "a@b.c",
      tenant: "acme",
      db: "/data/copy.sqlite",
      host: "127.0.0.1",
      port: 4001,
      skipPortCheck: true,
      passwordStdin: false,
      generate: true,
      yes: true,
      json: true,
    });
  });

  it("rejects --password on argv and rejects unknown flags or invalid ports", () => {
    expect(() => parseRecoverArgs(["--password", "secret123"])).toThrow(RecoverUsageError);
    expect(() => parseRecoverArgs(["--password", "secret123"])).toThrow(/never accepted as CLI arguments/i);
    expect(() => parseRecoverArgs(["--force"])).toThrow(RecoverUsageError);
    expect(() => parseRecoverArgs(["--port", "abc"])).toThrow(RecoverUsageError);
    expect(() => parseRecoverArgs(["--port", "70000"])).toThrow(RecoverUsageError);
  });
});
