/**
 * Fast, in-process integration smoke test for the machine-level host in
 * `secured` mode (`host.auth = "on"` → `gateway.access.mode = "secured"`).
 *
 * Zero Docker: boots a real `createHostConfig` via `startTestHost` on ephemeral
 * loopback ports with `KB_STATE_DAEMON_SECRET` unset so secret auto-generation
 * and internal propagation (`host` → `state-daemon` → `gateway`) are verified
 * end-to-end across all five perimeter areas.
 */

import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startTestHost, type RunningHost } from "./harness.js";
import { readUxSuccessResult } from "./testkit.js";

const ENV_KEYS = [
  "GATEWAY_JWT_SECRET",
  "GATEWAY_INTERNAL_SECRET",
  "GATEWAY_BOOTSTRAP_ADMIN_EMAIL",
  "GATEWAY_BOOTSTRAP_ADMIN_PASSWORD",
  "GATEWAY_BOOTSTRAP_TENANT_ID",
  "KB_STATE_DAEMON_SECRET",
  "KB_SECURED_MODE",
  "KB_REQUIRE_HOST_ENROLLMENT",
] as const;

const ADMIN_EMAIL = "smoke-admin@example.test";
const ADMIN_PASSWORD = "SmokeTestPassword!123";
const TENANT_ID = "tenant-smoke";

const HOST_REGISTRATION_BODY = {
  name: "smoke-host",
  namespaceId: TENANT_ID,
  capabilities: ["execution"],
  workspacePaths: ["/tmp/smoke-workspace"],
} as const;

interface HealthBody {
  upstreams: Record<string, { status: string }>;
}

interface ReadyBody {
  ready: boolean;
  components: Record<string, { ready: boolean; status?: string }>;
}

interface TokenBody {
  accessToken: string;
}

interface MachineRegisterBody {
  clientId: string;
  clientSecret: string;
}

interface EnrollmentBody {
  token: string;
  namespaceId: string;
  expiresAt: number;
}

interface HostRegisterBody {
  hostId: string;
  machineToken: string;
  status: string;
}

describe("kb-host secured-mode perimeter smoke (in-process, zero Docker)", () => {
  const savedEnv = new Map<string, string | undefined>();
  let running: RunningHost;
  let adminToken: string;
  let lowPrivToken: string;

  beforeAll(async () => {
    for (const key of ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
    }
    process.env.GATEWAY_JWT_SECRET =
      "smoke-secured-jwt-secret-with-at-least-32-characters";
    process.env.GATEWAY_INTERNAL_SECRET =
      "smoke-internal-channel-secret-for-secured-host";
    process.env.GATEWAY_BOOTSTRAP_ADMIN_EMAIL = ADMIN_EMAIL;
    process.env.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD = ADMIN_PASSWORD;
    process.env.GATEWAY_BOOTSTRAP_TENANT_ID = TENANT_ID;
    // Leave KB_STATE_DAEMON_SECRET unset so host auto-generates and propagates it.
    delete process.env.KB_STATE_DAEMON_SECRET;
    delete process.env.KB_SECURED_MODE;
    delete process.env.KB_REQUIRE_HOST_ENROLLMENT;

    running = await startTestHost({
      host: { auth: "on" },
      gateway: {
        auth: {
          bootstrap: { adminEmail: ADMIN_EMAIL, tenantId: TENANT_ID },
          bcryptCost: 4,
          cookieSecure: false,
          passwordPolicy: { hibpEnabled: false },
        },
      },
    });
  }, 30_000);

  afterAll(async () => {
    try {
      await running?.stop();
    } finally {
      for (const [key, value] of savedEnv) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
    }
  });

  // case: S-381.1
  it("reports healthy and ready with marketplace and state upstreams up", async () => {
    const healthRes = await running.fetchGateway("/health");
    expect(healthRes.status).toBe(200);
    const health = await readUxSuccessResult<HealthBody>(healthRes);
    expect(health.upstreams.marketplace?.status).toBe("up");
    expect(health.upstreams.state?.status).toBe("up");

    const readyRes = await running.fetchGateway("/ready");
    expect(readyRes.status).toBe(200);
    const ready = await readUxSuccessResult<ReadyBody>(readyRes);
    expect(ready.ready).toBe(true);
    expect(ready.components["upstream:marketplace"]?.ready).toBe(true);
    expect(ready.components["upstream:state"]?.ready).toBe(true);
  });

  // case: S-381.4
  it("bootstraps admin login and mints a low-privilege machine token", async () => {
    const loginRes = await running.fetchGateway("/auth/login/cli", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
    });
    expect(loginRes.status).toBe(200);
    const session = await readUxSuccessResult<TokenBody>(loginRes);
    expect(session.accessToken).toBeTruthy();
    adminToken = session.accessToken;

    const regRes = await running.fetchGateway("/auth/register", {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ name: "smoke-machine", capabilities: [] }),
    });
    expect(regRes.status).toBe(200);
    const machine = await readUxSuccessResult<MachineRegisterBody>(regRes);
    expect(machine.clientId).toBeTruthy();
    expect(machine.clientSecret).toBeTruthy();

    const tokenRes = await running.fetchGateway("/auth/token", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        clientId: machine.clientId,
        clientSecret: machine.clientSecret,
      }),
    });
    expect(tokenRes.status).toBe(200);
    const machineTokens = await readUxSuccessResult<TokenBody>(tokenRes);
    expect(machineTokens.accessToken).toBeTruthy();
    lowPrivToken = machineTokens.accessToken;
  });

  // case: S-381.1
  it("enforces the /api/v1/state proxy perimeter using the auto-generated state-daemon secret", async () => {
    expect(process.env.KB_STATE_DAEMON_SECRET).toBeUndefined();
    const stateUrl = running.internalUrl("state-daemon");
    expect(stateUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    // Direct access without secret proves state-daemon enforces the auto-generated secret.
    expect((await fetch(`${stateUrl}/stats`)).status).toBe(401);

    const key = "secured-smoke-key";
    const keyPath = `/api/v1/state/state/${key}`;
    const statsPath = "/api/v1/state/stats";
    const payload = { ok: true, step: "secured" };

    // Unauthenticated requests are rejected even with a spoofed x-state-secret.
    const spoofedHeaders = {
      "content-type": "application/json",
      "x-state-secret": "forged-state-secret",
    };
    expect(
      (
        await running.fetchGateway(keyPath, {
          method: "PUT",
          headers: spoofedHeaders,
          body: JSON.stringify({ value: payload }),
        })
      ).status,
    ).toBe(401);
    expect(
      (await running.fetchGateway(keyPath, { headers: spoofedHeaders })).status,
    ).toBe(401);
    expect(
      (await running.fetchGateway(statsPath, { headers: spoofedHeaders })).status,
    ).toBe(401);

    // Low-privilege machine token (no PLATFORM_SETTINGS_READ/WRITE) is rejected
    // even with a spoofed x-state-secret because the proxy strips client headers
    // and only attaches the host-managed secret for authorized callers.
    const lowPrivHeaders = {
      ...spoofedHeaders,
      authorization: `Bearer ${lowPrivToken}`,
    };
    expect(
      (
        await running.fetchGateway(keyPath, {
          method: "PUT",
          headers: lowPrivHeaders,
          body: JSON.stringify({ value: payload }),
        })
      ).status,
    ).toBe(401);
    expect(
      (await running.fetchGateway(keyPath, { headers: lowPrivHeaders })).status,
    ).toBe(401);
    expect(
      (await running.fetchGateway(statsPath, { headers: lowPrivHeaders })).status,
    ).toBe(401);

    // Authenticated admin succeeds end-to-end across PUT / GET / stats / DELETE / 404.
    const adminHeaders = {
      authorization: `Bearer ${adminToken}`,
      "content-type": "application/json",
    };
    expect(
      (
        await running.fetchGateway(keyPath, {
          method: "PUT",
          headers: adminHeaders,
          body: JSON.stringify({ value: payload }),
        })
      ).status,
    ).toBe(204);

    const getRes = await running.fetchGateway(keyPath, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(getRes.status).toBe(200);
    expect(JSON.parse(await getRes.text())).toEqual(payload);

    const statsRes = await running.fetchGateway(statsPath, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(statsRes.status).toBe(200);

    expect(
      (
        await running.fetchGateway(keyPath, {
          method: "DELETE",
          headers: { authorization: `Bearer ${adminToken}` },
        })
      ).status,
    ).toBe(204);

    expect(
      (
        await running.fetchGateway(keyPath, {
          headers: { authorization: `Bearer ${adminToken}` },
        })
      ).status,
    ).toBe(404);
  });

  // case: S-381.4
  it("enforces single-use enrollment tokens and rejects non-local unauthenticated /hosts/register", async () => {
    const enrollRes = await running.fetchGateway("/hosts/enrollments", {
      method: "POST",
      headers: {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ namespaceId: TENANT_ID }),
    });
    expect(enrollRes.status).toBe(201);
    const enrollment = await readUxSuccessResult<EnrollmentBody>(enrollRes);
    expect(enrollment.token).toMatch(/^kbl_enroll_/);
    expect(enrollment.namespaceId).toBe(TENANT_ID);

    const registerRes = await running.fetchGateway("/hosts/register", {
      method: "POST",
      headers: {
        authorization: `Bearer ${enrollment.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(HOST_REGISTRATION_BODY),
    });
    expect(registerRes.status).toBe(201);
    const registered = await readUxSuccessResult<HostRegisterBody>(registerRes);
    expect(registered.hostId).toBeTruthy();
    expect(registered.machineToken).toMatch(/^kbl_host_/);

    // Replaying a consumed single-use enrollment token must be rejected.
    const replayRes = await running.fetchGateway("/hosts/register", {
      method: "POST",
      headers: {
        authorization: `Bearer ${enrollment.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(HOST_REGISTRATION_BODY),
    });
    expect(replayRes.status).toBe(401);

    // In secured mode, unauthenticated POST /hosts/register allows only a direct
    // local-operator request without forwarding/browser headers unless
    // KB_REQUIRE_HOST_ENROLLMENT=true. Proxied, browser-origin, and
    // enrollment-required unauthenticated requests must all return 401.
    const proxiedRes = await running.fetchGateway("/hosts/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": "203.0.113.10",
      },
      body: JSON.stringify(HOST_REGISTRATION_BODY),
    });
    expect(proxiedRes.status).toBe(401);

    const browserOriginRes = await running.fetchGateway("/hosts/register", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: JSON.stringify(HOST_REGISTRATION_BODY),
    });
    expect(browserOriginRes.status).toBe(401);

    const previousRequire = process.env.KB_REQUIRE_HOST_ENROLLMENT;
    process.env.KB_REQUIRE_HOST_ENROLLMENT = "true";
    try {
      const enrollmentRequiredRes = await running.fetchGateway("/hosts/register", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(HOST_REGISTRATION_BODY),
      });
      expect(enrollmentRequiredRes.status).toBe(401);
    } finally {
      if (previousRequire === undefined) {
        delete process.env.KB_REQUIRE_HOST_ENROLLMENT;
      } else {
        process.env.KB_REQUIRE_HOST_ENROLLMENT = previousRequire;
      }
    }
  });

  // case: S-381.4
  it("protects /metrics and /openapi-merged.json behind PLATFORM_SETTINGS_READ", async () => {
    expect((await running.fetchGateway("/metrics")).status).toBe(401);
    expect((await running.fetchGateway("/openapi-merged.json")).status).toBe(401);

    const lowPrivAuth = { authorization: `Bearer ${lowPrivToken}` };
    expect(
      (await running.fetchGateway("/metrics", { headers: lowPrivAuth })).status,
    ).toBe(403);
    expect(
      (
        await running.fetchGateway("/openapi-merged.json", {
          headers: lowPrivAuth,
        })
      ).status,
    ).toBe(403);

    const adminAuth = { authorization: `Bearer ${adminToken}` };
    const metricsRes = await running.fetchGateway("/metrics", {
      headers: adminAuth,
    });
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers.get("content-type")).toContain("text/plain");

    const openApiRes = await running.fetchGateway("/openapi-merged.json", {
      headers: adminAuth,
    });
    expect(openApiRes.status).toBe(200);
    const openApiDoc = (await openApiRes.json()) as {
      paths?: Record<string, unknown>;
    };
    expect(openApiDoc.paths).toBeTypeOf("object");
    expect(openApiDoc.paths).not.toBeNull();
  });

  // case: S-251.1, S-381.2
  it("lists project plugins through Gateway -> Marketplace in secured mode with and without a lockfile", async () => {
    const projectWithoutLock = await mkdtemp(join(tmpdir(), "kb-secured-plugins-nolock-"));
    const projectWithLock = await mkdtemp(join(tmpdir(), "kb-secured-plugins-lock-"));
    try {
      await mkdir(join(projectWithLock, ".kb"), { recursive: true });
      await writeFile(
        join(projectWithLock, ".kb", "marketplace.lock"),
        JSON.stringify({ schema: "kb.marketplace/3", plugins: {} }),
      );

      const adminHeaders = {
        authorization: `Bearer ${adminToken}`,
        "content-type": "application/json",
      };

      const addWithoutLock = await running.fetchGateway("/api/v1/projects", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ path: projectWithoutLock }),
      });
      expect(addWithoutLock.status).toBe(201);
      const addedWithoutLock = (await addWithoutLock.json()) as { data: { id: string } };

      const addWithLock = await running.fetchGateway("/api/v1/projects", {
        method: "POST",
        headers: adminHeaders,
        body: JSON.stringify({ path: projectWithLock }),
      });
      expect(addWithLock.status).toBe(201);
      const addedWithLock = (await addWithLock.json()) as { data: { id: string } };

      const unauthRes = await running.fetchGateway(
        `/api/v1/plugins?projectId=${encodeURIComponent(addedWithoutLock.data.id)}`,
      );
      expect(unauthRes.status).toBe(401);

      for (const projectId of [addedWithoutLock.data.id, addedWithLock.data.id]) {
        const res = await running.fetchGateway(
          `/api/v1/plugins?projectId=${encodeURIComponent(projectId)}`,
          { headers: { authorization: `Bearer ${adminToken}` } },
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as { ok: true; data: unknown[] };
        expect(body).toEqual({ ok: true, data: [] });
      }
    } finally {
      await rm(projectWithoutLock, { recursive: true, force: true });
      await rm(projectWithLock, { recursive: true, force: true });
    }
  });
});
