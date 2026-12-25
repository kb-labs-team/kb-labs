/**
 * Integration tests for distributed execution support in `@kb-labs/gateway-app`:
 * - S-421.1..3: Onboarding bundle, hardware passport, project assignments, drain, pull-lease claim/complete + epoch fencing
 * - S-422.1..2: Offline-tolerant `workspace: 'none'` control-plane dispatch + durable queue (`202` + status)
 * - S-424.1..2: Isolated registrable preview domain tunnel, domain collision guard, TTL (`410`), RBAC/token (`401`/`403`), Studio cookie stripping
 * - S-425.3: Strict `'self'` CSP with `'sha256-...'` hash for inline bootstrap config on Studio static serving
 */
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { PERMISSIONS, pluginAccessPermissionId } from '@kb-labs/core-contracts';
import { ErrorEnvelopeError } from '@kb-labs/core-platform';
import { InMemoryCache, createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import { AuthConfigSchema, type GatewayConfig } from '@kb-labs/gateway-contracts';
import {
  ApiTokensStore,
  SessionsStore,
  UsersStore,
  signAccessToken,
  type UnifiedPolicyDecisionPoint,
} from '@kb-labs/gateway-auth';
import { ExecutionLeaseQueue, ExecutionMeteringJournal, globalDispatcher } from '@kb-labs/gateway-core';
import type { ManifestV3 } from '@kb-labs/plugin-contracts';
import { createServer, type UserAuthServerDeps } from '../server.js';
import { HostRegistry } from '../hosts/registry.js';
import { buildStudioCspHeader, deriveConnectOrigins } from '../studio/static.js';
import { registerExecuteRoutes } from '../execute/routes.js';
import { registerTelemetryRoutes } from '../telemetry/routes.js';
import {
  MAX_PREVIEW_TTL_MS,
  MIN_PREVIEW_TTL_MS,
  PreviewTunnelManager,
  registerPreviewDomainHook,
  registerPreviewRoutes,
  stripStudioCookies,
  validatePreviewDomainIsolation,
} from '../preview/routes.js';

const jwtConfig = { secret: 'test-secret-at-least-32-chars-long!' };

function makeConfig(overrides: Partial<GatewayConfig> = {}): GatewayConfig {
  return {
    port: 0,
    upstreams: {},
    staticTokens: {},
    auth: AuthConfigSchema.parse({ enabled: true }),
    ...overrides,
  };
}

function makeUnifiedPdp(
  permissionsByUser: Record<string, readonly string[]>,
  policyRevision = 7,
): UnifiedPolicyDecisionPoint {
  const pdp = {
    can: async ({ userId, permission }: { userId?: string; permission: string }) =>
      (permissionsByUser[userId ?? ''] ?? []).includes(permission),
    enumeratePermissions: async ({ userId }: { userId?: string }) => [
      ...(permissionsByUser[userId ?? ''] ?? []),
    ],
    enumerateScopedPermissions: async (principal: {
      userId?: string;
      ownerUserId?: string;
      machineId?: string;
    }) => ({
      permissions: [
        ...(permissionsByUser[principal.userId ?? principal.ownerUserId ?? principal.machineId ?? ''] ?? []),
      ],
      policyRevision,
    }),
    evaluate: async (input: { principal: { userId?: string }; permission: string }) => {
      const allow = (permissionsByUser[input.principal.userId ?? ''] ?? []).includes(
        input.permission,
      );
      return {
        allow,
        effect: allow ? ('allow' as const) : ('deny' as const),
        reason: allow ? 'granted' : 'missing',
        policyRevision,
      };
    },
  };
  return pdp as unknown as UnifiedPolicyDecisionPoint;
}

function makeQueuedByPayload(
  userId: string,
  namespaceId: string,
  projectId: string,
  permissions: readonly string[] = [PERMISSIONS.PROJECTS_READ],
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    descriptor: {
      hostType: 'workflow',
      pluginId: '@kb-labs/test',
      tenantId: namespaceId,
      projectId,
    },
    queuedBy: {
      principalType: 'user',
      principalId: userId,
      source: 'cli-session',
      userId,
      tenantId: namespaceId,
      projectId,
      submittedPermissionsCeiling: [...permissions],
      requiredPermissions: [...permissions],
      queuedAt: Date.now(),
      ...overrides,
    },
  };
}

async function makeLeaseUserAuth(
  namespaceId: string,
  userId = 'usr-lease-1',
  permissions: readonly string[] = [PERMISSIONS.PROJECTS_READ],
) {
  const docs = createInMemoryDocumentDatabase();
  const users = new UsersStore(docs);
  const sessions = new SessionsStore(docs, {
    refreshTtlMs: 30 * 24 * 3600 * 1000,
    graceWindowMs: 5_000,
  });
  const apiTokens = new ApiTokensStore(docs);
  await users.create({
    userId,
    tenantId: namespaceId,
    username: userId,
    status: 'active',
  });
  const session = await sessions.createSession({
    userId,
    tenantId: namespaceId,
    deviceCtx: { userAgent: 'vitest', ip: '127.0.0.1' },
    surface: 'cli',
  });
  const permsByUser: Record<string, readonly string[]> = {
    [userId]: permissions,
  };
  const pdp = makeUnifiedPdp(permsByUser, 1);
  const userAuth = {
    users,
    sessions,
    apiTokens,
    pdp,
    accessTtlSec: 900,
    bootstrapTenantId: namespaceId,
  } as unknown as UserAuthServerDeps;
  return { userAuth, users, sessions, apiTokens, pdp, permsByUser, sessionFamilyId: session.familyId };
}

function parseNdjson(body: string): Array<Record<string, unknown>> {
  return body
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function issueOperatorJwt(_cache: InMemoryCache, namespaceId = 'ns-dist'): Promise<string> {
  const { token } = await signAccessToken(
    {
      hostId: 'operator-1',
      namespaceId,
      tier: 'enterprise',
      type: 'machine_access',
      permissions: [
        PERMISSIONS.PLATFORM_SETTINGS_WRITE,
        PERMISSIONS.PLATFORM_SETTINGS_READ,
        PERMISSIONS.PROJECTS_READ,
      ],
    },
    jwtConfig,
  );
  return token;
}

describe('distributed execution gateway integration (S-421, S-422, S-424, S-425)', () => {
  const apps: FastifyInstance[] = [];
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  afterEach(async () => {
    while (apps.length > 0) {
      await apps.pop()!.close();
    }
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function makeStudioDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'gw-csp-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(
      join(dir, 'index.html'),
      '<!doctype html><html><head><title>Studio</title></head><body>OK</body></html>',
    );
    writeFileSync(join(dir, 'assets', 'app.deadbeef.js'), 'console.log("ok")');
    return dir;
  }

  // case: S-425.3
  it('emits strict self-origin CSP with exact sha256 hash for inline bootstrap script and security headers on index and assets', async () => {
    const studioDir = makeStudioDir();
    const cache = new InMemoryCache();
    const app = await createServer(
      makeConfig({
        studio: {
          enabled: true,
          dir: studioDir,
          apiBaseUrl: 'https://api.example.org/api/v1',
          eventsBaseUrl: 'https://events.example.org/events',
        },
      }),
      cache,
      new NoOpLogger(),
      jwtConfig,
      new HostRegistry(cache),
      mockServiceTransport({
        call: async () => ({ ok: true, statusCode: 200, payload: null }),
      }),
    );
    apps.push(app);

    const indexRes = await app.inject({ method: 'GET', url: '/' });
    expect(indexRes.statusCode).toBe(200);

    const expectedInlineBody =
      'window.__KB_STUDIO_CONFIG__ = {"KB_API_BASE_URL":"https://api.example.org/api/v1","KB_EVENTS_BASE_URL":"https://events.example.org/events"};';
    expect(indexRes.body).toContain(`<script>${expectedInlineBody}</script></head>`);

    const expectedHash = createHash('sha256').update(expectedInlineBody, 'utf8').digest('base64');
    const csp = String(indexRes.headers['content-security-policy'] ?? '');
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain(`script-src 'self' 'sha256-${expectedHash}'`);
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain('https://api.example.org');
    expect(csp).toContain('wss://api.example.org');
    expect(csp).toContain('https://events.example.org');
    expect(csp).toContain('wss://events.example.org');
    expect(indexRes.headers['x-content-type-options']).toBe('nosniff');
    expect(indexRes.headers['x-frame-options']).toBe('DENY');
    expect(indexRes.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');

    const assetRes = await app.inject({ method: 'GET', url: '/assets/app.deadbeef.js' });
    expect(assetRes.statusCode).toBe(200);
    expect(String(assetRes.headers['content-security-policy'] ?? '')).toContain("default-src 'self'");
    expect(assetRes.headers['x-content-type-options']).toBe('nosniff');
    expect(assetRes.headers['x-frame-options']).toBe('DENY');
    expect(assetRes.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');

    expect(buildStudioCspHeader({ scriptSha256: expectedHash })).toContain(
      `script-src 'self' 'sha256-${expectedHash}'`,
    );
  });

  // case: S-421.1
  it('returns secret-free onboarding bundle for operators, rejects host-runner, and persists hardware passport on registration', async () => {
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache);
    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      registry,
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
    );
    apps.push(app);

    const operatorToken = await issueOperatorJwt(cache, 'ns-dist');

    // Onboarding bundle for human operator
    const onboardRes = await app.inject({
      method: 'GET',
      url: '/hosts/onboarding',
      headers: { authorization: `Bearer ${operatorToken}` },
    });
    expect(onboardRes.statusCode).toBe(200);
    const bundle = onboardRes.json().data as {
      tokenEnvSnippet: string;
      enrollCommand: string;
      agentPrompt: string;
      docsUrl: string;
    };
    expect(bundle.tokenEnvSnippet).toContain('KB_ENROLL_TOKEN');
    expect(bundle.enrollCommand).toContain('$KB_ENROLL_TOKEN');
    expect(bundle.enrollCommand).not.toContain('kbl_enroll_');
    expect(bundle.agentPrompt).not.toContain('kbl_enroll_');

    // Issue enrollment token and register a node with hardware passport
    const enrollRes = await app.inject({
      method: 'POST',
      url: '/hosts/enrollments',
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { namespaceId: 'ns-dist' },
    });
    expect(enrollRes.statusCode).toBe(201);
    const enrollToken = enrollRes.json().data.token as string;

    const hardware = {
      cpuCores: 16,
      memoryMb: 65536,
      diskGb: 512,
      gpu: { vendor: 'nvidia', model: 'L40S', vramMb: 49152, count: 1 },
      runtimes: ['docker' as const],
      arch: 'x64',
      os: 'linux',
    };

    const regRes = await app.inject({
      method: 'POST',
      url: '/hosts/register',
      headers: { authorization: `Bearer ${enrollToken}` },
      payload: {
        name: 'gpu-node-1',
        namespaceId: 'ns-dist',
        capabilities: ['execution', 'filesystem'],
        workspacePaths: ['/srv/workspaces'],
        hardware,
      },
    });
    expect(regRes.statusCode).toBe(201);
    const { hostId, machineToken } = regRes.json().data as { hostId: string; machineToken: string };

    // Host runner cannot access onboarding endpoint
    const deniedOnboard = await app.inject({
      method: 'GET',
      url: '/hosts/onboarding',
      headers: { authorization: `Bearer ${machineToken}` },
    });
    expect(deniedOnboard.statusCode).toBe(403);

    // Hardware passport is persisted in HostRegistry and exposed by GET /hosts/:hostId
    const hostRes = await app.inject({
      method: 'GET',
      url: `/hosts/${hostId}`,
      headers: { authorization: `Bearer ${operatorToken}` },
    });
    expect(hostRes.statusCode).toBe(200);
    expect(hostRes.json().data.hardware).toEqual(hardware);
  });

  // case: S-421.1
  it('ignores client-supplied projectId/projectIds on kbl_enroll_* registration unless bound by the enrollment token', async () => {
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache);
    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      registry,
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
    );
    apps.push(app);

    const operatorToken = await issueOperatorJwt(cache, 'ns-dist');

    // Unbound enrollment token: client-supplied projectId/projectIds MUST be ignored
    const unboundEnrollRes = await app.inject({
      method: 'POST',
      url: '/hosts/enrollments',
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { namespaceId: 'ns-dist' },
    });
    expect(unboundEnrollRes.statusCode).toBe(201);
    const unboundToken = unboundEnrollRes.json().data.token as string;

    const regUnbound = await app.inject({
      method: 'POST',
      url: '/hosts/register',
      headers: { authorization: `Bearer ${unboundToken}` },
      payload: {
        name: 'spoof-node-1',
        namespaceId: 'ns-dist',
        capabilities: ['execution'],
        workspacePaths: [],
        projectId: 'proj-secret',
        projectIds: ['proj-secret', 'proj-other'],
      },
    });
    expect(regUnbound.statusCode).toBe(201);
    const unboundHost = await registry.get(regUnbound.json().data.hostId as string, 'ns-dist');
    expect(unboundHost?.projectId).toBeUndefined();
    expect(unboundHost?.projectIds).toBeUndefined();

    // Enrollment token with explicit allowlist: ONLY allowlisted projects are assigned
    const boundEnrollRes = await app.inject({
      method: 'POST',
      url: '/hosts/enrollments',
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { namespaceId: 'ns-dist', projectIds: ['proj-allowed'] },
    });
    expect(boundEnrollRes.statusCode).toBe(201);
    const boundToken = boundEnrollRes.json().data.token as string;

    const regBound = await app.inject({
      method: 'POST',
      url: '/hosts/register',
      headers: { authorization: `Bearer ${boundToken}` },
      payload: {
        name: 'bound-node-1',
        namespaceId: 'ns-dist',
        capabilities: ['execution'],
        workspacePaths: [],
        projectId: 'proj-forbidden',
        projectIds: ['proj-forbidden', 'proj-allowed'],
      },
    });
    expect(regBound.statusCode).toBe(201);
    const boundHost = await registry.get(regBound.json().data.hostId as string, 'ns-dist');
    expect(boundHost?.projectId).toBeUndefined();
    expect(boundHost?.projectIds).toEqual(['proj-allowed']);
  });

  // case: S-421.2
  it('assigns projects to hosts and enforces pull-lease claim and monotonic epoch fencing', async () => {
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache);
    const leaseQueue = new ExecutionLeaseQueue();
    const { userAuth, sessionFamilyId } = await makeLeaseUserAuth('ns-dist');
    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      registry,
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
      userAuth,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { leaseQueue },
    );
    apps.push(app);

    const operatorToken = await issueOperatorJwt(cache, 'ns-dist');
    const regA = await registry.register({
      name: 'gpu-node',
      namespaceId: 'ns-dist',
      capabilities: ['execution'],
      workspacePaths: [],
    });
    const regB = await registry.register({
      name: 'web-node',
      namespaceId: 'ns-dist',
      capabilities: ['execution'],
      workspacePaths: [],
    });

    const assignA = await app.inject({
      method: 'PATCH',
      url: `/hosts/${regA.descriptor.hostId}/projects`,
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { projectIds: ['proj-ml'] },
    });
    expect(assignA.statusCode).toBe(200);
    expect(assignA.json().data.projectIds).toEqual(['proj-ml']);

    const assignB = await app.inject({
      method: 'PATCH',
      url: `/hosts/${regB.descriptor.hostId}/projects`,
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { projectIds: ['proj-web'] },
    });
    expect(assignB.statusCode).toBe(200);

    // Host runner cannot reassign projects
    const forbiddenAssign = await app.inject({
      method: 'PATCH',
      url: `/hosts/${regA.descriptor.hostId}/projects`,
      headers: { authorization: `Bearer ${regA.machineToken}` },
      payload: { projectIds: ['proj-web'] },
    });
    expect(forbiddenAssign.statusCode).toBe(403);

    // Enqueue ML task
    await leaseQueue.enqueue({
      taskId: 'task-ml-1',
      namespaceId: 'ns-dist',
      projectId: 'proj-ml',
      pluginId: '@kb-labs/ml',
      handlerRef: 'train.js',
      workspaceMode: 'sticky',
      stickyInteractive: true,
      payload: makeQueuedByPayload('usr-lease-1', 'ns-dist', 'proj-ml', [PERMISSIONS.PROJECTS_READ], { sessionFamilyId }),
    });

    // web-node cannot claim ML task
    const emptyClaim = await app.inject({
      method: 'POST',
      url: `/hosts/${regB.descriptor.hostId}/leases/claim`,
      headers: { authorization: `Bearer ${regB.machineToken}` },
      payload: {},
    });
    expect(emptyClaim.statusCode).toBe(200);
    expect(emptyClaim.json().data.lease).toBeNull();

    // gpu-node claims ML task
    const claimRes = await app.inject({
      method: 'POST',
      url: `/hosts/${regA.descriptor.hostId}/leases/claim`,
      headers: { authorization: `Bearer ${regA.machineToken}` },
      payload: {},
    });
    expect(claimRes.statusCode).toBe(200);
    const claimed = claimRes.json().data.lease as { leaseId: string; epoch: number; taskId: string };
    expect(claimed.taskId).toBe('task-ml-1');
    expect(claimed.epoch).toBe(1);

    // Stale epoch completion fails with 409 KB_CONFIG_CONFLICT
    const missingProjectRes = await app.inject({
      method: 'POST',
      url: `/hosts/${regA.descriptor.hostId}/leases/${claimed.leaseId}/complete`,
      headers: { authorization: `Bearer ${regA.machineToken}` },
      payload: { epoch: claimed.epoch, result: { ok: true } },
    });
    expect(missingProjectRes.statusCode).toBe(400);
    expect(missingProjectRes.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');

    const staleRes = await app.inject({
      method: 'POST',
      url: `/hosts/${regA.descriptor.hostId}/leases/${claimed.leaseId}/complete`,
      headers: { authorization: `Bearer ${regA.machineToken}` },
      payload: { epoch: 0, projectId: 'proj-ml', result: { ok: true } },
    });
    expect(staleRes.statusCode).toBe(409);
    expect(staleRes.json().error.code).toBe('KB_CONFIG_CONFLICT');
    expect(staleRes.json().error.details).toEqual({ path: `leases/${claimed.leaseId}/epoch` });

    // Valid epoch completes
    const commitSpy = vi.spyOn(leaseQueue, 'commitLeaseResult');
    const completeRes = await app.inject({
      method: 'POST',
      url: `/hosts/${regA.descriptor.hostId}/leases/${claimed.leaseId}/complete`,
      headers: { authorization: `Bearer ${regA.machineToken}` },
      payload: { epoch: claimed.epoch, projectId: 'proj-ml', result: { accuracy: 0.99 } },
    });
    expect(completeRes.statusCode).toBe(200);
    expect(completeRes.json().data.status).toBe('completed');
    expect(commitSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        leaseId: claimed.leaseId,
        epoch: claimed.epoch,
        namespaceId: 'ns-dist',
        hostId: regA.descriptor.hostId,
        projectId: 'proj-ml',
      }),
    );
  });

  // case: S-421.3
  it('drains an active host, fences stale commits, and fails over sticky tasks to another assigned host', async () => {
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache);
    const leaseQueue = new ExecutionLeaseQueue();
    const { userAuth, sessionFamilyId } = await makeLeaseUserAuth('ns-dist');
    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      registry,
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
      userAuth,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { leaseQueue },
    );
    apps.push(app);

    const operatorToken = await issueOperatorJwt(cache, 'ns-dist');
    const regA = await registry.register({
      name: 'node-a',
      namespaceId: 'ns-dist',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-shared'],
    });
    const regB = await registry.register({
      name: 'node-b',
      namespaceId: 'ns-dist',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-shared'],
    });

    await leaseQueue.enqueue({
      taskId: 'task-failover-1',
      namespaceId: 'ns-dist',
      projectId: 'proj-shared',
      pluginId: '@kb-labs/agent',
      handlerRef: 'turn.js',
      workspaceMode: 'sticky',
      stickyInteractive: true,
      payload: makeQueuedByPayload('usr-lease-1', 'ns-dist', 'proj-shared', [PERMISSIONS.PROJECTS_READ], { sessionFamilyId }),
    });

    const firstClaim = await app.inject({
      method: 'POST',
      url: `/hosts/${regA.descriptor.hostId}/leases/claim`,
      headers: { authorization: `Bearer ${regA.machineToken}` },
      payload: {},
    });
    const leaseA = firstClaim.json().data.lease as { leaseId: string; epoch: number };

    // Drain node-a
    const drainRes = await app.inject({
      method: 'POST',
      url: `/hosts/${regA.descriptor.hostId}/drain`,
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: {
        s3SnapshotKey: 's3://kb-snapshots/proj-shared/rev-2.tar.zst',
        workspaceRevision: 'rev-2',
      },
    });
    expect(drainRes.statusCode).toBe(200);
    expect(drainRes.json().data.draining).toBe(true);
    expect(drainRes.json().data.requeuedTaskIds).toContain('task-failover-1');
    expect(globalDispatcher.isDraining(regA.descriptor.hostId, 'ns-dist')).toBe(true);

    const hostAfterDrain = await registry.get(regA.descriptor.hostId, 'ns-dist');
    expect(hostAfterDrain?.status).toBe('draining');

    // Reconnect while draining must preserve draining status (never silently clear administrative drain)
    await registry.setOnline(regA.descriptor.hostId, 'ns-dist', 'conn-reconnect');
    const hostAfterReconnect = await registry.get(regA.descriptor.hostId, 'ns-dist');
    expect(hostAfterReconnect?.status).toBe('draining');
    expect(hostAfterReconnect?.drainingAt).toBeDefined();
    expect(hostAfterReconnect?.connections).toEqual(['conn-reconnect']);

    // Old lease from drained node-a is rejected with 409 KB_CONFIG_CONFLICT
    const staleCommit = await app.inject({
      method: 'POST',
      url: `/hosts/${regA.descriptor.hostId}/leases/${leaseA.leaseId}/complete`,
      headers: { authorization: `Bearer ${regA.machineToken}` },
      payload: { epoch: leaseA.epoch, projectId: 'proj-shared', result: { stale: true } },
    });
    expect(staleCommit.statusCode).toBe(409);
    expect(staleCommit.json().error.code).toBe('KB_CONFIG_CONFLICT');

    // node-b claims the requeued task with a strictly higher epoch and snapshot key
    const failoverClaim = await app.inject({
      method: 'POST',
      url: `/hosts/${regB.descriptor.hostId}/leases/claim`,
      headers: { authorization: `Bearer ${regB.machineToken}` },
      payload: {},
    });
    const leaseB = failoverClaim.json().data.lease as {
      leaseId: string;
      epoch: number;
      s3SnapshotKey?: string;
      workspaceRevision?: string;
    };
    expect(leaseB.epoch).toBeGreaterThan(leaseA.epoch);
    expect(leaseB.s3SnapshotKey).toBe('s3://kb-snapshots/proj-shared/rev-2.tar.zst');
    expect(leaseB.workspaceRevision).toBe('rev-2');

    // Drain supports optional projectSnapshots map and rejects malformed projectSnapshots
    const drainSpy = vi.spyOn(leaseQueue, 'drainHost');
    const badDrain = await app.inject({
      method: 'POST',
      url: `/hosts/${regB.descriptor.hostId}/drain`,
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: {
        projectSnapshots: { 'proj-shared': 'not-an-object' },
      },
    });
    expect(badDrain.statusCode).toBe(400);
    expect(badDrain.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');
    expect(drainSpy).not.toHaveBeenCalled();

    const projectSnapshots = {
      'proj-shared': {
        s3SnapshotKey: 's3://kb-snapshots/proj-shared/rev-3.tar.zst',
        workspaceRevision: 'rev-3',
      },
    };
    const multiDrain = await app.inject({
      method: 'POST',
      url: `/hosts/${regB.descriptor.hostId}/drain`,
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { projectSnapshots },
    });
    expect(multiDrain.statusCode).toBe(200);
    expect(drainSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        namespaceId: 'ns-dist',
        hostId: regB.descriptor.hostId,
        projectSnapshots,
      }),
    );
  });

  // case: S-422.1
  it('executes workspace: "none" routes via controlPlaneExecutor when zero project nodes are online', async () => {
    const cache = new InMemoryCache();
    const controlPlaneExecutor = vi.fn(async (payload: Record<string, unknown>) => ({
      handledBy: 'control-plane',
      pluginId: payload.pluginId,
    }));

    const manifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@kb-labs/meta',
      version: '1.0.0',
      rest: {
        basePath: '/v1/plugins/meta',
        routes: [
          {
            method: 'POST',
            path: '/status',
            handler: 'handlers/status.js',
            workspace: 'none',
          },
        ],
      },
    };

    const { userAuth: metaUserAuth } = await makeLeaseUserAuth('ns-offline', 'operator-1', [
      PERMISSIONS.PROJECTS_READ,
      pluginAccessPermissionId('@kb-labs/meta'),
    ]);
    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      new HostRegistry(cache),
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
      metaUserAuth,
      [{ pluginId: '@kb-labs/meta', pluginRoot: '/tmp/meta', manifest }],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { controlPlaneExecutor },
    );
    apps.push(app);

    const operatorToken = await issueOperatorJwt(cache, 'ns-offline');
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: {
        pluginId: '@kb-labs/meta',
        handlerRef: 'handlers/status.js',
        surfaceKind: 'rest',
        projectId: 'proj-mobile',
        input: { check: true },
      },
    });
    expect(res.statusCode).toBe(200);
    expect(controlPlaneExecutor).toHaveBeenCalledTimes(1);
    const events = parseNdjson(res.body);
    const done = events.find((e) => e.type === 'execution:done');
    expect(done).toBeDefined();
    expect(done?.exitCode).toBe(0);
    expect((done?.metadata as { result?: { handledBy?: string } })?.result?.handledBy).toBe(
      'control-plane',
    );
  });

  // case: S-422.1
  it('routes workspace: "none" directly to controlPlaneExecutor even when an execution host is online, and fails closed on conflicting workspaceMode', async () => {
    const cache = new InMemoryCache();
    const controlPlaneExecutor = vi.fn(async () => ({ handledBy: 'control-plane-preferred' }));
    const hostCallSpy = vi.spyOn(globalDispatcher, 'call').mockResolvedValue({ handledBy: 'host' });
    const hostLookupSpy = vi.spyOn(globalDispatcher, 'firstHostForProject').mockReturnValue({
      ok: true,
      hostId: 'online-host-1',
    });

    const manifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@kb-labs/meta',
      version: '1.0.0',
      rest: {
        basePath: '/v1/plugins/meta',
        routes: [
          {
            method: 'POST',
            path: '/status',
            handler: 'handlers/status.js',
            workspace: 'none',
          },
          {
            method: 'POST',
            path: '/dual-none',
            handler: 'handlers/dual.js',
            workspace: 'none',
          },
        ],
      },
      workflows: {
        handlers: [
          {
            id: 'dual-write',
            handler: 'handlers/dual.js',
            workspace: 'write',
          },
        ],
      },
    };

    const { userAuth: onlineUserAuth } = await makeLeaseUserAuth('ns-online', 'operator-1', [
      PERMISSIONS.PROJECTS_READ,
      pluginAccessPermissionId('@kb-labs/meta'),
    ]);
    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      new HostRegistry(cache),
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
      onlineUserAuth,
      [{ pluginId: '@kb-labs/meta', pluginRoot: '/tmp/meta', manifest }],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { controlPlaneExecutor },
    );
    apps.push(app);

    const operatorToken = await issueOperatorJwt(cache, 'ns-online');
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: {
        pluginId: '@kb-labs/meta',
        handlerRef: 'handlers/status.js',
        surfaceKind: 'rest',
        projectId: 'proj-online',
        input: {},
      },
    });
    expect(res.statusCode).toBe(200);
    expect(controlPlaneExecutor).toHaveBeenCalledTimes(1);
    expect(hostCallSpy).not.toHaveBeenCalled();
    expect(hostLookupSpy).not.toHaveBeenCalled();

    // Ambiguous handlerRef with conflicting workspaceMode fails closed with 403 before host selection
    const conflictRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: {
        pluginId: '@kb-labs/meta',
        handlerRef: 'handlers/dual.js',
        projectId: 'proj-online',
        input: {},
      },
    });
    expect(conflictRes.statusCode).toBe(403);
    expect(conflictRes.json().error.code).toBe('KB_AUTH_FORBIDDEN');
    expect(hostCallSpy).not.toHaveBeenCalled();
    expect(hostLookupSpy).not.toHaveBeenCalled();
  });

  // case: S-422.2
  it('enqueues offline workspace-requiring executions when queueIfOffline is true and reports status via GET /api/v1/execute/queue/:taskId', async () => {
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache);
    const leaseQueue = new ExecutionLeaseQueue();
    await leaseQueue.setProjectCleanSource('ns-queue', 'proj-q', {
      s3SnapshotKey: 'projects/proj-q/rev_baseline_q.json',
      workspaceRevision: 'rev_baseline_q',
    });
    const { userAuth } = await makeLeaseUserAuth('ns-queue', 'operator-1', [
      PERMISSIONS.PROJECTS_READ,
      pluginAccessPermissionId('@kb-labs/workflows'),
    ]);
    const manifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@kb-labs/workflows',
      version: '1.0.0',
      workflows: {
        handlers: [
          {
            id: 'run',
            handler: 'handlers/run.js',
            workspace: 'write',
          },
        ],
      },
    };

    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      registry,
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
      userAuth,
      [{ pluginId: '@kb-labs/workflows', pluginRoot: '/tmp/wf', manifest }],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { leaseQueue },
    );
    apps.push(app);

    const operatorToken = await issueOperatorJwt(cache, 'ns-queue');
    const enqueueRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: {
        pluginId: '@kb-labs/workflows',
        handlerRef: 'handlers/run.js',
        surfaceKind: 'workflow',
        projectId: 'proj-q',
        input: { step: 1 },
        queueIfOffline: true,
      },
    });
    expect(enqueueRes.statusCode).toBe(202);
    const queued = enqueueRes.json().data as { taskId: string; executionId: string; status: string };
    expect(queued.status).toBe('queued');

    const statusRes = await app.inject({
      method: 'GET',
      url: `/api/v1/execute/queue/${queued.taskId}`,
      headers: { authorization: `Bearer ${operatorToken}` },
    });
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().data.status).toBe('queued');
    expect(statusRes.json().data.stickyInteractive).toBe(false);

    // Assigned node reconnects, claims lease, completes task
    const reg = await registry.register({
      name: 'worker-q',
      namespaceId: 'ns-queue',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-q'],
    });
    const claimRes = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/claim`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: {},
    });
    const claimed = claimRes.json().data.lease as { leaseId: string; epoch: number; taskId: string };
    expect(claimed.taskId).toBe(queued.taskId);

    const completeRes = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/${claimed.leaseId}/complete`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: { epoch: claimed.epoch, projectId: 'proj-q', result: { done: true } },
    });
    expect(completeRes.statusCode).toBe(200);

    const finalStatus = await app.inject({
      method: 'GET',
      url: `/api/v1/execute/queue/${queued.taskId}`,
      headers: { authorization: `Bearer ${operatorToken}` },
    });
    expect(finalStatus.statusCode).toBe(200);
    expect(finalStatus.json().data.status).toBe('completed');
    expect(finalStatus.json().data.result).toEqual({ done: true });

    // Cross-namespace access is rejected
    const otherToken = await issueOperatorJwt(cache, 'ns-other');
    const crossNs = await app.inject({
      method: 'GET',
      url: `/api/v1/execute/queue/${queued.taskId}`,
      headers: { authorization: `Bearer ${otherToken}` },
    });
    expect(crossNs.statusCode).toBe(403);

    // Internal lease fields are redacted from queue status responses
    expect(finalStatus.json().data.leaseId).toBeUndefined();
    expect(finalStatus.json().data.epoch).toBeUndefined();
    expect(finalStatus.json().data.s3SnapshotKey).toBeUndefined();
    expect(finalStatus.json().data.workspaceRevision).toBeUndefined();
  });

  // case: S-422.2
  it('omits raw caller permissions from queued payloads, marks queuedAt/policyRevision, and re-checks live project RBAC on status read', async () => {
    const leaseQueue = new ExecutionLeaseQueue();
    await leaseQueue.setProjectCleanSource('ns-rbac-q', 'proj-q', {
      s3SnapshotKey: 'projects/proj-q/rev_baseline_rbac.json',
      workspaceRevision: 'rev_baseline_rbac',
    });
    const manifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@kb-labs/workflows',
      version: '1.0.0',
      workflows: {
        handlers: [
          {
            id: 'run',
            handler: 'handlers/run.js',
            workspace: 'write',
          },
        ],
      },
    };
    const permsByUser: Record<string, string[]> = {
      'user-1': [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId('@kb-labs/workflows')],
    };
    const pdp = makeUnifiedPdp(permsByUser, 42);

    const execApp = Fastify({ logger: false });
    apps.push(execApp);
    execApp.addHook('preHandler', async (request) => {
      request.authContext = {
        type: 'user',
        userId: 'user-1',
        namespaceId: 'ns-rbac-q',
        tier: 'enterprise',
        permissions: [],
      };
    });
    registerExecuteRoutes(execApp, new NoOpLogger(), {
      authEnabled: true,
      pdp,
      getManifests: () => [{ pluginId: '@kb-labs/workflows', manifest }],
      leaseQueue,
    });
    await execApp.ready();

    const enqueueRes = await execApp.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/workflows',
        handlerRef: 'handlers/run.js',
        surfaceKind: 'workflow',
        projectId: 'proj-q',
        input: { step: 1 },
        queueIfOffline: true,
      },
    });
    expect(enqueueRes.statusCode).toBe(202);
    const taskId = enqueueRes.json().data.taskId as string;

    // Stored payload must not embed raw caller permissions as permanent authority
    const storedTask = await leaseQueue.getTask(taskId);
    const payload = storedTask?.payload as {
      queuedAt?: number;
      policyRevision?: number;
      descriptor?: { caller?: unknown };
      queuedBy?: { permissions?: unknown; policyRevision?: number; queuedAt?: number };
    };
    expect(payload.descriptor?.caller).toBeUndefined();
    expect(payload.queuedBy?.permissions).toBeUndefined();
    expect(typeof payload.queuedAt).toBe('number');
    expect(payload.policyRevision).toBe(42);
    expect(payload.queuedBy?.policyRevision).toBe(42);

    // Allowed user reads status with internal fields redacted
    const okStatus = await execApp.inject({
      method: 'GET',
      url: `/api/v1/execute/queue/${taskId}`,
    });
    expect(okStatus.statusCode).toBe(200);
    expect(okStatus.json().data.leaseId).toBeUndefined();
    expect(okStatus.json().data.epoch).toBeUndefined();
    expect(okStatus.json().data.s3SnapshotKey).toBeUndefined();
    expect(okStatus.json().data.workspaceRevision).toBeUndefined();

    // After revoking permissions live in PDP, status read is denied with 403
    permsByUser['user-1'] = [];
    const revokedStatus = await execApp.inject({
      method: 'GET',
      url: `/api/v1/execute/queue/${taskId}`,
    });
    expect(revokedStatus.statusCode).toBe(403);
  });

  // case: S-424.1
  it('refuses colliding or missing studio domains in secured mode, fails closed without unified PDP, and enforces TTL bounds', async () => {
    const cache = new InMemoryCache();
    await expect(
      createServer(
        makeConfig(),
        cache,
        new NoOpLogger(),
        jwtConfig,
        new HostRegistry(cache),
        mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { previewDomain: 'studio.example.com', studioDomain: 'studio.example.com' },
      ),
    ).rejects.toSatisfy((err: unknown) => {
      return err instanceof ErrorEnvelopeError && err.envelope.code === 'KB_HOST_EXPOSURE_REFUSED';
    });

    await expect(
      createServer(
        makeConfig(),
        cache,
        new NoOpLogger(),
        jwtConfig,
        new HostRegistry(cache),
        mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { previewDomain: 'preview.studio.example.com', studioDomain: 'studio.example.com' },
      ),
    ).rejects.toSatisfy((err: unknown) => {
      return err instanceof ErrorEnvelopeError && err.envelope.code === 'KB_HOST_EXPOSURE_REFUSED';
    });

    // Missing studioDomain in secured mode must fail closed with KB_HOST_EXPOSURE_REFUSED
    let missingStudioErr: unknown;
    try {
      validatePreviewDomainIsolation('kbpreview.dev', undefined, { authEnabled: true });
    } catch (err) {
      missingStudioErr = err;
    }
    expect(missingStudioErr).toBeInstanceOf(ErrorEnvelopeError);
    expect((missingStudioErr as ErrorEnvelopeError).envelope.code).toBe('KB_HOST_EXPOSURE_REFUSED');
    await expect(
      createServer(
        makeConfig(),
        cache,
        new NoOpLogger(),
        jwtConfig,
        new HostRegistry(cache),
        mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { previewDomain: 'kbpreview.dev' },
      ),
    ).rejects.toSatisfy((err: unknown) => {
      return err instanceof ErrorEnvelopeError && err.envelope.code === 'KB_HOST_EXPOSURE_REFUSED';
    });

    // Secured server without unified PDP fails closed (403) on preview control-plane routes
    const appNoPdp = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      new HostRegistry(cache),
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { previewDomain: 'kbpreview.dev', studioDomain: 'studio.kblabs.app' },
    );
    apps.push(appNoPdp);

    const operatorToken = await issueOperatorJwt(cache, 'ns-prev');
    const deniedNoPdp = await appNoPdp.inject({
      method: 'POST',
      url: '/api/v1/previews',
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: {
        projectId: 'proj-web',
        hostId: 'host-1',
        targetPort: 3000,
        subdomain: 'myapp',
        ttlMs: MIN_PREVIEW_TTL_MS,
      },
    });
    expect(deniedNoPdp.statusCode).toBe(403);

    // With authoritative unified PDP: TTL bounds enforced and lifecycle works
    const manager = new PreviewTunnelManager('kbpreview.dev', 'studio.kblabs.app', Date.now, {
      authEnabled: true,
    });
    const pdp = makeUnifiedPdp({
      'operator-1': [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId('@kb-labs/preview')],
    });
    const previewApp = Fastify({ logger: false });
    apps.push(previewApp);
    previewApp.addHook('preHandler', async (request) => {
      request.authContext = {
        type: 'user',
        userId: 'operator-1',
        namespaceId: 'ns-prev',
        tier: 'enterprise',
        permissions: [],
      };
    });
    registerPreviewRoutes(previewApp, manager, { authEnabled: true, pdp });
    await previewApp.ready();

    // TTL below 5m rejected
    const tooShort = await previewApp.inject({
      method: 'POST',
      url: '/api/v1/previews',
      payload: {
        projectId: 'proj-web',
        hostId: 'host-1',
        targetPort: 3000,
        subdomain: 'short',
        ttlMs: MIN_PREVIEW_TTL_MS - 1,
      },
    });
    expect(tooShort.statusCode).toBe(400);
    expect(tooShort.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');

    // TTL above 24h rejected
    const tooLong = await previewApp.inject({
      method: 'POST',
      url: '/api/v1/previews',
      payload: {
        projectId: 'proj-web',
        hostId: 'host-1',
        targetPort: 3000,
        subdomain: 'long',
        ttlMs: MAX_PREVIEW_TTL_MS + 1,
      },
    });
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');

    const createRes = await previewApp.inject({
      method: 'POST',
      url: '/api/v1/previews',
      payload: {
        projectId: 'proj-web',
        hostId: 'host-1',
        targetPort: 3000,
        subdomain: 'myapp',
        ttlMs: MIN_PREVIEW_TTL_MS,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json().data as {
      tunnelId: string;
      publicUrl: string;
      previewToken: string;
      expiresAt: number;
      ttlMs: number;
    };
    expect(created.publicUrl).toBe('https://myapp.kbpreview.dev');
    expect(created.previewToken).toMatch(/^kbp_/);

    const listRes = await previewApp.inject({
      method: 'GET',
      url: '/api/v1/previews',
    });
    expect(listRes.statusCode).toBe(200);
    const tunnels = listRes.json().data.previews as Array<Record<string, unknown>>;
    expect(tunnels).toHaveLength(1);
    expect(tunnels[0]?.previewToken).toBeUndefined();
    expect(tunnels[0]?.tokenHash).toBeUndefined();

    const delRes = await previewApp.inject({
      method: 'DELETE',
      url: `/api/v1/previews/${created.tunnelId}`,
    });
    expect(delRes.statusCode).toBe(204);
  });

  // case: S-424.2
  it('enforces preview token/RBAC (401/403), TTL expiry (410), strips credentials/Studio cookies, and avoids echoing cookies in fallback', async () => {
    expect(
      stripStudioCookies('kb_access=a; kb_refresh=b; kb_csrf=c; __Host-kb=d; app_theme=dark'),
    ).toBe('app_theme=dark');
    expect(stripStudioCookies('kb_access=a; __Host-session=d')).toBeUndefined();

    let nowMs = 1_700_000_000_000;
    const seenCookies: Array<string | undefined> = [];
    const seenTargetUrls: string[] = [];
    const seenHeaders: Array<Record<string, string | string[] | undefined>> = [];
    const cache = new InMemoryCache();
    const pdp = makeUnifiedPdp({
      'operator-1': [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId('@kb-labs/preview')],
    });
    const manager = new PreviewTunnelManager('kbpreview.dev', 'studio.kblabs.app', () => nowMs, {
      authEnabled: true,
    });
    const previewApp = Fastify({ logger: false });
    apps.push(previewApp);
    registerPreviewDomainHook(previewApp, manager, {
      previewDomain: 'kbpreview.dev',
      studioDomain: 'studio.kblabs.app',
      authEnabled: true,
      pdp,
      cache,
      jwtConfig,
      now: () => nowMs,
      previewProxy: async ({ reply, sanitizedCookieHeader, sanitizedHeaders, targetUrl }) => {
        seenCookies.push(sanitizedCookieHeader);
        seenHeaders.push(sanitizedHeaders);
        seenTargetUrls.push(targetUrl);
        return reply
          .header('set-cookie', [
            'kb_access=spoof; Path=/',
            '__Host-evil=1; Secure',
            'preview_pref=ok; Path=/',
          ])
          .code(200)
          .send({ proxied: true });
      },
    });
    previewApp.addHook('preHandler', async (request) => {
      request.authContext = {
        type: 'user',
        userId: 'operator-1',
        namespaceId: 'ns-prev',
        tier: 'enterprise',
        permissions: [],
      };
    });
    registerPreviewRoutes(previewApp, manager, { authEnabled: true, pdp });
    await previewApp.ready();

    const createRes = await previewApp.inject({
      method: 'POST',
      url: '/api/v1/previews',
      payload: {
        projectId: 'proj-web',
        targetPort: 4173,
        subdomain: 'demo',
        ttlMs: MIN_PREVIEW_TTL_MS,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const { previewToken } = createRes.json().data as { previewToken: string };

    // Unknown subdomain → 404
    const unknownRes = await previewApp.inject({
      method: 'GET',
      url: '/',
      headers: { host: 'ghost.kbpreview.dev' },
    });
    expect(unknownRes.statusCode).toBe(404);

    // Missing token → 401
    const unauthRes = await previewApp.inject({
      method: 'GET',
      url: '/',
      headers: {
        host: 'demo.kbpreview.dev',
        cookie: 'kb_access=secret; kb_refresh=ref; kb_csrf=csrf; __Host-kb=host; preview_ui=1',
      },
    });
    expect(unauthRes.statusCode).toBe(401);
    expect(seenCookies).toHaveLength(0);

    // Valid query token + auth/preview headers → 200 with kb_preview_token, auth headers, and Studio cookies stripped
    const okRes = await previewApp.inject({
      method: 'GET',
      url: `/app?foo=1&kb_preview_token=${encodeURIComponent(previewToken)}&bar=2`,
      headers: {
        host: 'demo.kbpreview.dev',
        authorization: 'Bearer should-be-stripped',
        'x-kb-preview-token': previewToken,
        cookie: 'kb_access=secret; kb_refresh=ref; kb_csrf=csrf; __Host-kb=host; preview_ui=1',
      },
    });
    expect(okRes.statusCode).toBe(200);
    expect(seenCookies).toEqual(['preview_ui=1']);
    expect(seenTargetUrls).toEqual(['http://127.0.0.1:4173/app?foo=1&bar=2']);
    expect(seenHeaders[0]?.authorization).toBeUndefined();
    expect(seenHeaders[0]?.['x-kb-preview-token']).toBeUndefined();
    expect(seenHeaders[0]?.cookie).toBe('preview_ui=1');
    const rawSetCookie = okRes.headers['set-cookie'];
    const setCookies = Array.isArray(rawSetCookie)
      ? rawSetCookie
      : rawSetCookie
        ? [rawSetCookie]
        : [];
    expect(setCookies.some((c) => c.startsWith('kb_access='))).toBe(false);
    expect(setCookies.some((c) => c.toLowerCase().startsWith('__host-'))).toBe(false);
    expect(setCookies.some((c) => c.startsWith('preview_pref='))).toBe(true);

    // Bearer-auth lookup fails closed when authEnabled && !isUnifiedPdp(pdp)
    const noPdpApp = Fastify({ logger: false });
    apps.push(noPdpApp);
    registerPreviewDomainHook(noPdpApp, manager, {
      previewDomain: 'kbpreview.dev',
      studioDomain: 'studio.kblabs.app',
      authEnabled: true,
      cache,
      jwtConfig,
      now: () => nowMs,
    });
    await noPdpApp.ready();
    const operatorToken = await issueOperatorJwt(cache, 'ns-prev');
    const bearerNoPdp = await noPdpApp.inject({
      method: 'GET',
      url: '/',
      headers: {
        host: 'demo.kbpreview.dev',
        authorization: `Bearer ${operatorToken}`,
      },
    });
    expect(bearerNoPdp.statusCode).toBe(403);

    // Default fallback JSON response does NOT echo retained cookie headers
    const fallbackRes = await noPdpApp.inject({
      method: 'GET',
      url: '/',
      headers: {
        host: 'demo.kbpreview.dev',
        'x-kb-preview-token': previewToken,
        cookie: 'kb_access=secret; preview_ui=1',
      },
    });
    expect(fallbackRes.statusCode).toBe(200);
    expect(fallbackRes.json().data.forwardedCookieHeader).toBeUndefined();

    // After TTL expiration → 410
    nowMs += MIN_PREVIEW_TTL_MS + 1_000;
    const expiredRes = await previewApp.inject({
      method: 'GET',
      url: '/',
      headers: {
        host: 'demo.kbpreview.dev',
        'x-kb-preview-token': previewToken,
      },
    });
    expect(expiredRes.statusCode).toBe(410);
  });

  // case: S-424.2
  it('requires studioDomain in all modes, rejects multi-label public-suffix collisions, and verifies hostId assignment', async () => {
    // Missing studioDomain must fail even when authEnabled is false
    expect(() => validatePreviewDomainIsolation('kbpreview.dev', undefined, { authEnabled: false })).toThrowError(
      ErrorEnvelopeError,
    );
    expect(() => validatePreviewDomainIsolation('kbpreview.dev', '')).toThrowError(ErrorEnvelopeError);

    // Multi-label public-suffix collisions must be refused
    expect(() => validatePreviewDomainIsolation('pv.app.co.uk', 'studio.app.co.uk')).toThrowError(ErrorEnvelopeError);
    expect(() => validatePreviewDomainIsolation('pv.team.github.io', 'studio.team.github.io')).toThrowError(
      ErrorEnvelopeError,
    );
    expect(() => validatePreviewDomainIsolation('pv.dev.trycloudflare.com', 'studio.dev.trycloudflare.com')).toThrowError(
      ErrorEnvelopeError,
    );
    expect(() => validatePreviewDomainIsolation('pv.app.vercel.app', 'studio.app.vercel.app')).toThrowError(
      ErrorEnvelopeError,
    );
    expect(() => validatePreviewDomainIsolation('pv.app.pages.dev', 'studio.app.pages.dev')).toThrowError(
      ErrorEnvelopeError,
    );
    expect(() => validatePreviewDomainIsolation('pv.app.netlify.app', 'studio.app.netlify.app')).toThrowError(
      ErrorEnvelopeError,
    );
    expect(() => validatePreviewDomainIsolation('pv.app.ngrok-free.app', 'studio.app.ngrok-free.app')).toThrowError(
      ErrorEnvelopeError,
    );
    expect(() => validatePreviewDomainIsolation('pv.app.localhost.localdomain', 'studio.app.localhost.localdomain')).toThrowError(
      ErrorEnvelopeError,
    );

    // Distinct registrable domains under multi-label public suffixes remain allowed
    expect(validatePreviewDomainIsolation('pv.kbpreview.co.uk', 'studio.kblabs.co.uk')).toBe('pv.kbpreview.co.uk');
    expect(validatePreviewDomainIsolation('pv.kbpreview.github.io', 'studio.kblabs.github.io')).toBe(
      'pv.kbpreview.github.io',
    );

    // Host assignment verification in POST /api/v1/previews
    const cache = new InMemoryCache();
    const hostRegistry = new HostRegistry(cache);
    const assigned = await hostRegistry.register({
      name: 'web-node',
      namespaceId: 'ns-prev',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-web'],
    });
    const other = await hostRegistry.register({
      name: 'other-node',
      namespaceId: 'ns-prev',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-other'],
    });
    const pdp = makeUnifiedPdp({
      'operator-1': [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId('@kb-labs/preview')],
    });
    const manager = new PreviewTunnelManager('kbpreview.dev', 'studio.kblabs.app', Date.now, {
      authEnabled: true,
    });
    const previewApp = Fastify({ logger: false });
    apps.push(previewApp);
    previewApp.addHook('preHandler', async (request) => {
      request.authContext = {
        type: 'user',
        userId: 'operator-1',
        namespaceId: 'ns-prev',
        tier: 'enterprise',
        permissions: [],
      };
    });
    registerPreviewRoutes(previewApp, manager, {
      authEnabled: true,
      pdp,
      hostRegistry,
    });
    await previewApp.ready();

    // Unknown hostId → 403
    const unknownHost = await previewApp.inject({
      method: 'POST',
      url: '/api/v1/previews',
      payload: {
        projectId: 'proj-web',
        hostId: 'does-not-exist',
        targetPort: 3000,
        ttlMs: MIN_PREVIEW_TTL_MS,
      },
    });
    expect(unknownHost.statusCode).toBe(403);
    expect(unknownHost.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    // Host assigned to different project → 403
    const wrongProjectHost = await previewApp.inject({
      method: 'POST',
      url: '/api/v1/previews',
      payload: {
        projectId: 'proj-web',
        hostId: other.descriptor.hostId,
        targetPort: 3000,
        ttlMs: MIN_PREVIEW_TTL_MS,
      },
    });
    expect(wrongProjectHost.statusCode).toBe(403);
    expect(wrongProjectHost.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    // Host assigned to target project → 201
    const okHost = await previewApp.inject({
      method: 'POST',
      url: '/api/v1/previews',
      payload: {
        projectId: 'proj-web',
        hostId: assigned.descriptor.hostId,
        targetPort: 3000,
        ttlMs: MIN_PREVIEW_TTL_MS,
      },
    });
    expect(okHost.statusCode).toBe(201);
  });

  // case: S-425.1
  it('enforces zero-egress for local-only projects across execute, preview, and telemetry', async () => {
    const cache = new InMemoryCache();
    const hostRegistry = new HostRegistry(cache);
    const leaseQueue = new ExecutionLeaseQueue();
    const hostCallSpy = vi.spyOn(globalDispatcher, 'call').mockResolvedValue({ ok: true });
    vi.spyOn(globalDispatcher, 'firstHostForProject').mockReturnValue({
      ok: true,
      hostId: 'cloud-host-1',
    });
    const controlPlaneExecutor = vi.fn(async () => ({ handledBy: 'control-plane' }));

    const resolveProjectResidency = async (projectId: string) =>
      projectId === 'proj-local' ? ('local-only' as const) : ('prefer-cloud' as const);

    const host = await hostRegistry.register({
      name: 'cloud-host-1',
      namespaceId: 'ns-res',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-local'],
    });

    const manifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@kb-labs/demo',
      version: '1.0.0',
      rest: {
        basePath: '/v1/plugins/demo',
        routes: [{ method: 'POST', path: '/run', handler: 'run.js', workspace: 'write' }],
      },
    };

    const app = Fastify({ logger: false });
    apps.push(app);
    app.addHook('preHandler', async (request) => {
      request.authContext = {
        type: 'user',
        userId: 'user-1',
        namespaceId: 'ns-res',
        tier: 'enterprise',
        permissions: [PERMISSIONS.PROJECTS_READ],
      };
    });
    registerExecuteRoutes(app, new NoOpLogger(), {
      authEnabled: false,
      leaseQueue,
      controlPlaneExecutor,
      getManifests: () => [{ pluginId: '@kb-labs/demo', manifest }],
      resolveProjectResidency,
    });
    const previewManager = new PreviewTunnelManager('kbpreview.dev', 'studio.kblabs.app');
    registerPreviewRoutes(app, previewManager, {
      authEnabled: false,
      hostRegistry,
      resolveProjectResidency,
    });
    registerTelemetryRoutes(app, new NoOpLogger(), {
      resolveProjectResidency,
    });
    await app.ready();

    // Execute remote dispatch refused with 409 KB_CONFIG_CONFLICT and 0 dispatcher calls
    const execRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/demo',
        handlerRef: 'run.js',
        projectId: 'proj-local',
        input: {},
      },
    });
    expect(execRes.statusCode).toBe(409);
    expect(execRes.json().error.code).toBe('KB_CONFIG_CONFLICT');
    expect(hostCallSpy).not.toHaveBeenCalled();
    expect(controlPlaneExecutor).not.toHaveBeenCalled();

    // Offline queueing refused too
    const enqueueSpy = vi.spyOn(leaseQueue, 'enqueue');
    const queueRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/demo',
        handlerRef: 'run.js',
        projectId: 'proj-local',
        queueIfOffline: true,
        input: {},
      },
    });
    expect(queueRes.statusCode).toBe(409);
    expect(queueRes.json().error.code).toBe('KB_CONFIG_CONFLICT');
    expect(enqueueSpy).not.toHaveBeenCalled();

    // Preview tunnel creation refused
    const previewRes = await app.inject({
      method: 'POST',
      url: '/api/v1/previews',
      payload: {
        projectId: 'proj-local',
        hostId: host.descriptor.hostId,
        targetPort: 3000,
        ttlMs: MIN_PREVIEW_TTL_MS,
      },
    });
    expect(previewRes.statusCode).toBe(409);
    expect(previewRes.json().error.code).toBe('KB_CONFIG_CONFLICT');

    // Telemetry ingest refused for local-only projectId (body and tag)
    const telBodyRes = await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      payload: {
        projectId: 'proj-local',
        events: [{ source: 'cli', type: 'cmd.run' }],
      },
    });
    expect(telBodyRes.statusCode).toBe(409);
    expect(telBodyRes.json().error.code).toBe('KB_CONFIG_CONFLICT');

    const telTagRes = await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      payload: {
        events: [{ source: 'cli', type: 'cmd.run', tags: { projectId: 'proj-local' } }],
      },
    });
    expect(telTagRes.statusCode).toBe(409);
    expect(telTagRes.json().error.code).toBe('KB_CONFIG_CONFLICT');
  });

  // case: S-425.2
  it('returns 409 confirmation when prefer-cloud is unreachable and runs locally only after localFallbackConfirmed', async () => {
    vi.spyOn(globalDispatcher, 'firstHostForProject').mockReturnValue({
      ok: false,
      reason: 'no_project_host',
    });
    const controlPlaneExecutor = vi.fn(async () => ({ ranLocally: true }));

    const app = Fastify({ logger: false });
    apps.push(app);
    app.addHook('preHandler', async (request) => {
      request.authContext = {
        type: 'user',
        userId: 'user-1',
        namespaceId: 'ns-cloud',
        tier: 'enterprise',
        permissions: [PERMISSIONS.PROJECTS_READ],
      };
    });
    registerExecuteRoutes(app, new NoOpLogger(), {
      authEnabled: false,
      controlPlaneExecutor,
      resolveProjectResidency: async () => 'prefer-cloud',
    });
    await app.ready();

    const promptRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/demo',
        handlerRef: 'run.js',
        projectId: 'proj-cloud',
        input: {},
      },
    });
    expect(promptRes.statusCode).toBe(409);
    expect(promptRes.json().error.code).toBe('KB_CONFIG_CONFLICT');
    expect(promptRes.json().error.message).toBe('Cloud unreachable — run locally?');
    expect(promptRes.json().error.details).toEqual({
      path: 'projects/proj-cloud/executionResidency/cloudFallback',
    });
    expect(controlPlaneExecutor).not.toHaveBeenCalled();

    const fallbackRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/demo',
        handlerRef: 'run.js',
        projectId: 'proj-cloud',
        localFallbackConfirmed: true,
        input: {},
      },
    });
    expect(fallbackRes.statusCode).toBe(200);
    expect(controlPlaneExecutor).toHaveBeenCalledTimes(1);
    const events = parseNdjson(fallbackRes.body);
    const done = events.find((e) => e.type === 'execution:done');
    expect(done?.exitCode).toBe(0);
    expect((done?.metadata as { result?: { ranLocally?: boolean } })?.result?.ranLocally).toBe(true);
  });

  // case: S-421.3
  it('fences active leases when PATCH /hosts/:hostId/projects removes a project and rejects subsequent complete with 403', async () => {
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache);
    const leaseQueue = new ExecutionLeaseQueue();
    const { userAuth, sessionFamilyId } = await makeLeaseUserAuth('ns-dist');
    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      registry,
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
      userAuth,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { leaseQueue },
    );
    apps.push(app);

    const operatorToken = await issueOperatorJwt(cache, 'ns-dist');
    const regA = await registry.register({
      name: 'node-revoke-a',
      namespaceId: 'ns-dist',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-revoked', 'proj-kept'],
    });
    const regB = await registry.register({
      name: 'node-revoke-b',
      namespaceId: 'ns-dist',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-revoked'],
    });

    await leaseQueue.enqueue({
      taskId: 'task-revoked-1',
      namespaceId: 'ns-dist',
      projectId: 'proj-revoked',
      pluginId: '@kb-labs/ml',
      handlerRef: 'train.js',
      workspaceMode: 'sticky',
      stickyInteractive: true,
      payload: makeQueuedByPayload('usr-lease-1', 'ns-dist', 'proj-revoked', [PERMISSIONS.PROJECTS_READ], { sessionFamilyId }),
    });

    const claimA = await app.inject({
      method: 'POST',
      url: `/hosts/${regA.descriptor.hostId}/leases/claim`,
      headers: { authorization: `Bearer ${regA.machineToken}` },
      payload: {},
    });
    expect(claimA.statusCode).toBe(200);
    const leaseA = claimA.json().data.lease as { leaseId: string; epoch: number; projectId: string };
    expect(leaseA.projectId).toBe('proj-revoked');

    // Remove proj-revoked from node-revoke-a
    const patchRes = await app.inject({
      method: 'PATCH',
      url: `/hosts/${regA.descriptor.hostId}/projects`,
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { projectIds: ['proj-kept'] },
    });
    expect(patchRes.statusCode).toBe(200);

    // Subsequent complete from node-revoke-a is rejected with 403 KB_AUTH_FORBIDDEN
    const completeRevoked = await app.inject({
      method: 'POST',
      url: `/hosts/${regA.descriptor.hostId}/leases/${leaseA.leaseId}/complete`,
      headers: { authorization: `Bearer ${regA.machineToken}` },
      payload: { epoch: leaseA.epoch, projectId: 'proj-revoked', result: { bad: true } },
    });
    expect(completeRevoked.statusCode).toBe(403);
    expect(completeRevoked.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    // Task was fenced and requeued so node-revoke-b can claim it with strictly higher epoch
    const claimB = await app.inject({
      method: 'POST',
      url: `/hosts/${regB.descriptor.hostId}/leases/claim`,
      headers: { authorization: `Bearer ${regB.machineToken}` },
      payload: {},
    });
    expect(claimB.statusCode).toBe(200);
    const leaseB = claimB.json().data.lease as { leaseId: string; epoch: number; taskId: string };
    expect(leaseB.taskId).toBe('task-revoked-1');
    expect(leaseB.epoch).toBeGreaterThan(leaseA.epoch);
  });

  // case: S-421.3
  it('blocks lease claim after restart when drainingAt is persisted in HostRegistry and restores dispatcher drain on WS reconnect', async () => {
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache);
    const leaseQueue = new ExecutionLeaseQueue();
    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      registry,
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { leaseQueue },
    );
    apps.push(app);

    const reg = await registry.register({
      name: 'node-restart-drain',
      namespaceId: 'ns-dist',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-drain'],
      drainingAt: Date.now(),
    });
    // Ensure dispatcher has NOT been warmed with drain state (simulating gateway restart)
    globalDispatcher.setDraining(reg.descriptor.hostId, 'ns-dist', false);
    expect(globalDispatcher.isDraining(reg.descriptor.hostId, 'ns-dist')).toBe(false);

    await leaseQueue.enqueue({
      taskId: 'task-drain-restart',
      namespaceId: 'ns-dist',
      projectId: 'proj-drain',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run.js',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
    });

    const claimRes = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/claim`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: {},
    });
    expect(claimRes.statusCode).toBe(200);
    expect(claimRes.json().data).toEqual({ lease: null, draining: true });

    // WS reconnect handler restores globalDispatcher draining flag from HostRegistry
    const { createWsHandler } = await import('../hosts/ws-handler.js');
    const { EventEmitter } = await import('node:events');
    const wsHandler = createWsHandler(cache, jwtConfig, new NoOpLogger(), registry);
    globalDispatcher.setDraining(reg.descriptor.hostId, 'ns-dist', false);
    expect(globalDispatcher.isDraining(reg.descriptor.hostId, 'ns-dist')).toBe(false);

    const { token: machineJwt } = await signAccessToken(
      {
        hostId: reg.descriptor.hostId,
        namespaceId: 'ns-dist',
        tier: 'enterprise',
        type: 'machine_access',
        permissions: [],
      },
      jwtConfig,
    );
    const fakeSocket = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      close: vi.fn(),
    });
    const wsPromise = wsHandler(fakeSocket as unknown as Parameters<typeof wsHandler>[0], {
      headers: { authorization: `Bearer ${machineJwt}` },
    });
    fakeSocket.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          type: 'hello',
          protocolVersion: '1.0',
          agentVersion: '0.1.0',
          capabilities: ['execution'],
        }),
      ),
    );
    await wsPromise;
    expect(globalDispatcher.isDraining(reg.descriptor.hostId, 'ns-dist')).toBe(true);
    fakeSocket.emit('close');
  });

  // case: S-422.1
  it('derives job handler workspaceMode via getHandlerWorkspaceMode instead of hardcoding write', async () => {
    const cache = new InMemoryCache();
    const controlPlaneExecutor = vi.fn(async () => ({ handledBy: 'control-plane-job' }));
    const hostCallSpy = vi.spyOn(globalDispatcher, 'call').mockResolvedValue({ handledBy: 'host' });
    const hostLookupSpy = vi.spyOn(globalDispatcher, 'firstHostForProject').mockReturnValue({
      ok: true,
      hostId: 'online-host-job',
    });

    const manifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@kb-labs/meta-job',
      version: '1.0.0',
      jobs: {
        handlers: [
          {
            id: 'notify',
            handler: 'handlers/notify.js',
          },
        ],
      },
    };

    const { userAuth: jobUserAuth } = await makeLeaseUserAuth('ns-job', 'operator-1', [
      PERMISSIONS.PROJECTS_READ,
      pluginAccessPermissionId('@kb-labs/meta-job'),
    ]);
    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      new HostRegistry(cache),
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
      jobUserAuth,
      [{ pluginId: '@kb-labs/meta-job', pluginRoot: '/tmp/meta-job', manifest }],
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { controlPlaneExecutor },
    );
    apps.push(app);

    const operatorToken = await issueOperatorJwt(cache, 'ns-job');
    const res = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: {
        pluginId: '@kb-labs/meta-job',
        handlerRef: 'handlers/notify.js',
        surfaceKind: 'job',
        surfaceId: 'notify',
        projectId: 'proj-job',
        input: {},
      },
    });
    expect(res.statusCode).toBe(200);
    expect(controlPlaneExecutor).toHaveBeenCalledTimes(1);
    expect(hostCallSpy).not.toHaveBeenCalled();
    expect(hostLookupSpy).not.toHaveBeenCalled();
  });

  // case: S-425.3
  it('derives CSP WebSocket origins identically to studio/app/server.js and ignores relative URLs', () => {
    expect(
      deriveConnectOrigins([
        '/api/v1',
        'http://localhost:4000/api/v1',
        'https://gw.example.org/api/v1',
        'http://localhost:4000/events',
        'ws://events.example.org/ws',
        'wss://stream.example.org/ws',
        'ftp://ignored.example.org',
      ]),
    ).toEqual([
      'http://localhost:4000',
      'ws://localhost:4000',
      'https://gw.example.org',
      'wss://gw.example.org',
      'ws://events.example.org',
      'http://events.example.org',
      'wss://stream.example.org',
      'https://stream.example.org',
    ]);
  });

  // case: S-425.1
  it('blocks and revokes an active preview tunnel with 409 after the project switches to local-only residency', async () => {
    const cache = new InMemoryCache();
    let residency: 'local-only' | 'prefer-cloud' = 'prefer-cloud';
    const previewProxy = vi.fn(async () => ({ proxied: true }));
    const manager = new PreviewTunnelManager('kbpreview.dev', 'studio.kblabs.ru', Date.now, {
      authEnabled: true,
    });
    const pdp = makeUnifiedPdp({
      'operator-1': [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId('@kb-labs/preview')],
    });
    const app = Fastify({ logger: false });
    apps.push(app);
    registerPreviewDomainHook(app, manager, {
      previewDomain: 'kbpreview.dev',
      studioDomain: 'studio.kblabs.ru',
      authEnabled: true,
      pdp,
      cache,
      jwtConfig,
      previewProxy,
      resolveProjectResidency: async (projectId) =>
        projectId === 'proj-switch' ? residency : undefined,
    });
    app.addHook('preHandler', async (request) => {
      request.authContext = {
        type: 'user',
        userId: 'operator-1',
        namespaceId: 'ns-dist',
        tier: 'enterprise',
        permissions: [],
      };
    });
    registerPreviewRoutes(app, manager, {
      authEnabled: true,
      pdp,
      resolveProjectResidency: async (projectId) =>
        projectId === 'proj-switch' ? residency : undefined,
    });
    await app.ready();

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/v1/previews',
      payload: {
        projectId: 'proj-switch',
        targetPort: 3000,
        subdomain: 'switch-test',
        ttlMs: MIN_PREVIEW_TTL_MS,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const created = createRes.json().data as { previewToken: string };

    // Accessible while prefer-cloud
    const okRes = await app.inject({
      method: 'GET',
      url: '/',
      headers: {
        host: 'switch-test.kbpreview.dev',
        'x-kb-preview-token': created.previewToken,
      },
    });
    expect(okRes.statusCode).toBe(200);
    expect(previewProxy).toHaveBeenCalledTimes(1);

    // Switch project to local-only -> 409 & revoke tunnel
    residency = 'local-only';
    const blockedRes = await app.inject({
      method: 'GET',
      url: '/',
      headers: {
        host: 'switch-test.kbpreview.dev',
        'x-kb-preview-token': created.previewToken,
      },
    });
    expect(blockedRes.statusCode).toBe(409);
    expect(blockedRes.json()).toMatchObject({
      ok: false,
      error: {
        code: 'KB_CONFIG_CONFLICT',
        details: { path: 'projects/proj-switch/executionResidency' },
      },
    });
    expect(previewProxy).toHaveBeenCalledTimes(1);

    // Subsequent access returns 404 because the tunnel was revoked
    const afterRevokeRes = await app.inject({
      method: 'GET',
      url: '/',
      headers: {
        host: 'switch-test.kbpreview.dev',
        'x-kb-preview-token': created.previewToken,
      },
    });
    expect(afterRevokeRes.statusCode).toBe(404);
  });

  // case: S-425.1
  it('skips local-only projects on lease claim, blocks lease complete with 409, and records metering on complete', async () => {
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache);
    const leaseQueue = new ExecutionLeaseQueue();
    const meteringJournal = new ExecutionMeteringJournal();
    let localOnlyResidency: 'local-only' | 'prefer-cloud' = 'prefer-cloud';
    const { userAuth, sessionFamilyId } = await makeLeaseUserAuth('ns-dist');

    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      registry,
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
      userAuth,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        leaseQueue,
        meteringJournal,
        resolveProjectResidency: async (projectId) =>
          projectId === 'proj-res-lock' ? localOnlyResidency : 'prefer-cloud',
      },
    );
    apps.push(app);

    const reg = await registry.register({
      name: 'node-meter-1',
      namespaceId: 'ns-dist',
      capabilities: ['execution'],
      workspacePaths: ['/srv/ws'],
      projectIds: ['proj-res-lock', 'proj-cloud-ok'],
    });
    const operatorToken = await issueOperatorJwt(cache, 'ns-dist');

    // Enqueue one task for each project
    await leaseQueue.enqueue({
      namespaceId: 'ns-dist',
      projectId: 'proj-res-lock',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run.js',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
      payload: makeQueuedByPayload('usr-lease-1', 'ns-dist', 'proj-res-lock', [PERMISSIONS.PROJECTS_READ], { sessionFamilyId }),
    });
    await leaseQueue.enqueue({
      namespaceId: 'ns-dist',
      projectId: 'proj-cloud-ok',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run.js',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
      payload: makeQueuedByPayload('usr-lease-1', 'ns-dist', 'proj-cloud-ok', [PERMISSIONS.PROJECTS_READ], { sessionFamilyId }),
    });

    // Switch proj-res-lock to local-only -> claim skips it and claims proj-cloud-ok
    localOnlyResidency = 'local-only';
    const claimRes = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/claim`,
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: {},
    });
    expect(claimRes.statusCode).toBe(200);
    const claimed = claimRes.json().data.lease as { leaseId: string; taskId: string; epoch: number; projectId: string };
    expect(claimed.projectId).toBe('proj-cloud-ok');

    // Completing proj-cloud-ok succeeds and records metering event
    const completeOk = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/${claimed.leaseId}/complete`,
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { epoch: claimed.epoch, projectId: 'proj-cloud-ok', result: { ok: true } },
    });
    expect(completeOk.statusCode).toBe(200);

    const events = await meteringJournal.listProjectEvents({
      tenantId: 'ns-dist',
      projectId: 'proj-cloud-ok',
    });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      idempotencyKey: `lease:${claimed.leaseId}:${claimed.epoch}`,
      tenantId: 'ns-dist',
      projectId: 'proj-cloud-ok',
      kind: 'node-active-seconds',
      leaseId: claimed.leaseId,
      taskId: claimed.taskId,
      metadata: {
        hostId: reg.descriptor.hostId,
        epoch: claimed.epoch,
      },
    });

    // Now lease proj-res-lock while prefer-cloud, then flip to local-only before complete -> 409
    localOnlyResidency = 'prefer-cloud';
    const claimRes2 = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/claim`,
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: {},
    });
    const claimed2 = claimRes2.json().data.lease as { leaseId: string; epoch: number; projectId: string };
    expect(claimed2.projectId).toBe('proj-res-lock');

    localOnlyResidency = 'local-only';
    const completeBlocked = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/${claimed2.leaseId}/complete`,
      headers: { authorization: `Bearer ${operatorToken}` },
      payload: { epoch: claimed2.epoch, projectId: 'proj-res-lock', result: { leaked: true } },
    });
    expect(completeBlocked.statusCode).toBe(409);
    expect(completeBlocked.json()).toMatchObject({
      ok: false,
      error: {
        code: 'KB_CONFIG_CONFLICT',
        details: { path: 'projects/proj-res-lock/executionResidency' },
      },
    });
    const lockedEvents = await meteringJournal.listProjectEvents({
      tenantId: 'ns-dist',
      projectId: 'proj-res-lock',
    });
    expect(lockedEvents).toHaveLength(0);
  });

  // case: S-422.2
  it('enforces handler-specific manifest requiredPermissions on GET /api/v1/execute/queue/:taskId', async () => {
    const app = Fastify();
    const leaseQueue = new ExecutionLeaseQueue();
    const task = await leaseQueue.enqueue({
      namespaceId: 'ns-q',
      projectId: 'proj-q',
      pluginId: '@kb-labs/deploy',
      handlerRef: 'handlers/release.js',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
      payload: {},
    });

    const manifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@kb-labs/deploy',
      version: '1.0.0',
      cli: {
        commands: [
          {
            path: 'deploy release',
            describe: 'Release service',
            handler: 'handlers/release.js',
            requiredPermissions: ['plugin:@kb-labs/deploy:release'],
          },
        ],
      },
    };

    const pdp = makeUnifiedPdp({
      usr_basic: [PERMISSIONS.PROJECTS_READ, pluginAccessPermissionId('@kb-labs/deploy')],
      usr_deployer: [
        PERMISSIONS.PROJECTS_READ,
        pluginAccessPermissionId('@kb-labs/deploy'),
        'plugin:@kb-labs/deploy:release',
      ],
    });

    app.addHook('onRequest', async (request) => {
      const userId = String(request.headers['x-test-user'] ?? 'usr_basic');
      (request as typeof request & { authContext?: unknown }).authContext = {
        type: 'user',
        userId,
        namespaceId: 'ns-q',
        tier: 'pro',
        permissions: [],
        source: 'browser-session',
      };
    });

    registerExecuteRoutes(app, new NoOpLogger(), {
      authEnabled: true,
      pdp,
      leaseQueue,
      getManifests: () => [{ pluginId: '@kb-labs/deploy', manifest }],
    });
    await app.ready();
    apps.push(app);

    const denied = await app.inject({
      method: 'GET',
      url: `/api/v1/execute/queue/${task.taskId}`,
      headers: { 'x-test-user': 'usr_basic' },
    });
    expect(denied.statusCode, denied.body).toBe(403);
    expect(denied.json()).toMatchObject({
      ok: false,
      error: {
        code: 'KB_AUTH_FORBIDDEN',
      },
    });

    const allowed = await app.inject({
      method: 'GET',
      url: `/api/v1/execute/queue/${task.taskId}`,
      headers: { 'x-test-user': 'usr_deployer' },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({
      ok: true,
      data: { taskId: task.taskId, status: 'queued' },
    });
  });

  // case: S-425.1
  it('refuses telemetry ingest when auth.projectId resolves to local-only residency', async () => {
    const app = Fastify();
    app.addHook('onRequest', async (request) => {
      (request as typeof request & { authContext?: unknown }).authContext = {
        type: 'machine',
        userId: 'machine-1',
        namespaceId: 'ns-tel',
        projectId: 'proj-tel-local',
        tier: 'pro',
        permissions: ['*'],
      };
    });

    registerTelemetryRoutes(app, new NoOpLogger(), {
      resolveProjectResidency: async (projectId) =>
        projectId === 'proj-tel-local' ? 'local-only' : undefined,
    });
    await app.ready();
    apps.push(app);

    const res = await app.inject({
      method: 'POST',
      url: '/telemetry/v1/ingest',
      payload: {
        events: [{ source: 'cli', type: 'command.run' }],
      },
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({
      ok: false,
      error: {
        code: 'KB_CONFIG_CONFLICT',
        details: {
          path: 'projects/proj-tel-local/executionResidency',
        },
      },
    });
  });

  // case: S-421.2
  it('rejects missing queuedBy and revoked PAT on /claim, and supports /leases/:leaseId/renew + idempotent /complete', async () => {
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache);
    const leaseQueue = new ExecutionLeaseQueue();
    const { userAuth, apiTokens, sessionFamilyId } = await makeLeaseUserAuth('ns-dist', 'usr-pat-owner', [
      PERMISSIONS.PROJECTS_READ,
    ]);
    const issued = await apiTokens.create({
      tenantId: 'ns-dist',
      userId: 'usr-pat-owner',
      name: 'ci-pat',
      allowedProjectIds: ['proj-authz'],
    });
    await apiTokens.revokeByUser(issued.record.tokenId, 'usr-pat-owner');

    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      registry,
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
      userAuth,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { leaseQueue },
    );
    apps.push(app);

    const reg = await registry.register({
      name: 'node-authz-1',
      namespaceId: 'ns-dist',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-authz'],
    });

    await leaseQueue.enqueue({
      taskId: 'task-1-no-auth',
      namespaceId: 'ns-dist',
      projectId: 'proj-authz',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run.js',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
      payload: {},
    });
    await leaseQueue.enqueue({
      taskId: 'task-2-revoked-pat',
      namespaceId: 'ns-dist',
      projectId: 'proj-authz',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run.js',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
      payload: makeQueuedByPayload('usr-pat-owner', 'ns-dist', 'proj-authz', [PERMISSIONS.PROJECTS_READ], {
        principalType: 'pat',
        source: 'api-token',
        tokenId: issued.record.tokenId,
        patAllowedProjectIds: ['proj-authz'],
      }),
    });
    await leaseQueue.enqueue({
      taskId: 'task-3-good-claim',
      namespaceId: 'ns-dist',
      projectId: 'proj-authz',
      pluginId: '@kb-labs/workflow',
      handlerRef: 'run.js',
      workspaceMode: 'clean-ref',
      stickyInteractive: false,
      payload: makeQueuedByPayload('usr-pat-owner', 'ns-dist', 'proj-authz', [PERMISSIONS.PROJECTS_READ], { sessionFamilyId }),
    });

    const claimRes = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/claim`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: {},
    });
    expect(claimRes.statusCode).toBe(200);
    const leased = claimRes.json().data.lease as {
      taskId: string;
      leaseId: string;
      epoch: number;
      leaseExpiresAt: number;
      payload: { descriptor?: { caller?: { permissions?: string[]; policyRevision?: number } } };
    };
    expect(leased.taskId).toBe('task-3-good-claim');
    expect(leased.payload.descriptor?.caller?.permissions).toEqual([PERMISSIONS.PROJECTS_READ]);
    expect(leased.payload.descriptor?.caller?.policyRevision).toBe(1);
    expect((await leaseQueue.getTask('task-1-no-auth'))?.failureReason).toBe('missing_queued_authority');
    expect((await leaseQueue.getTask('task-2-revoked-pat'))?.failureReason).toBe('revoked_api_token');

    // Renew with stale epoch -> 409 with details.path
    const renewStale = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/${leased.leaseId}/renew`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: { epoch: leased.epoch - 1, projectId: 'proj-authz', durationMs: 30_000 },
    });
    expect(renewStale.statusCode).toBe(409);
    expect(renewStale.json()).toMatchObject({
      ok: false,
      error: {
        code: 'KB_CONFIG_CONFLICT',
        details: { path: `leases/${leased.leaseId}/epoch` },
      },
    });

    // Renew with valid epoch -> 200 and extends expiry
    const renewOk = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/${leased.leaseId}/renew`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: { epoch: leased.epoch, projectId: 'proj-authz', durationMs: 120_000 },
    });
    expect(renewOk.statusCode).toBe(200);
    expect((renewOk.json().data as { leaseExpiresAt: number }).leaseExpiresAt).toBeGreaterThan(
      leased.leaseExpiresAt,
    );

    // Complete + idempotent retry both return 200
    const complete1 = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/${leased.leaseId}/complete`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: { epoch: leased.epoch, projectId: 'proj-authz', result: { ok: true } },
    });
    expect(complete1.statusCode).toBe(200);

    const completeRetry = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/${leased.leaseId}/complete`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: { epoch: leased.epoch, projectId: 'proj-authz', result: { ok: true } },
    });
    expect(completeRetry.statusCode).toBe(200);
    expect(completeRetry.json().data.status).toBe('completed');
  });

  // case: S-422.2
  it('routes online workspace execution through leaseQueue instead of direct globalDispatcher.call', async () => {
    const leaseQueue = new ExecutionLeaseQueue();
    await leaseQueue.setProjectCleanSource('ns-online-lease', 'proj-online', {
      s3SnapshotKey: 'projects/proj-online/rev_baseline_online.json',
      workspaceRevision: 'rev_baseline_online',
    });
    const hostLookupSpy = vi.spyOn(globalDispatcher, 'firstHostForProject').mockReturnValue({
      ok: true,
      hostId: 'online-node-1',
    });
    const hostCallSpy = vi.spyOn(globalDispatcher, 'call').mockResolvedValue({ unexpected: true });

    const app = Fastify({ logger: false });
    apps.push(app);
    app.addHook('preHandler', async (request) => {
      request.authContext = {
        type: 'user',
        userId: 'usr-exec-online',
        namespaceId: 'ns-online-lease',
        tier: 'enterprise',
        permissions: [PERMISSIONS.PROJECTS_READ],
      };
    });
    registerExecuteRoutes(app, new NoOpLogger(), {
      leaseQueue,
      getManifests: () => [
        {
          pluginId: '@kb-labs/workflows',
          manifest: {
            schema: 'kb.plugin/3',
            id: '@kb-labs/workflows',
            version: '1.0.0',
            workflows: {
              handlers: [{ id: 'run', handler: 'handlers/run.js', workspace: 'write' }],
            },
          },
        },
      ],
    });
    await app.ready();

    const execPromise = app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/workflows',
        handlerRef: 'handlers/run.js',
        surfaceKind: 'workflow',
        projectId: 'proj-online',
        input: { value: 42 },
      },
    });

    // Wait briefly until task is enqueued, then claim and complete it through the queue
    let claimed = null;
    for (let i = 0; i < 40 && !claimed; i++) {
      claimed = await leaseQueue.claimNextForHost({
        namespaceId: 'ns-online-lease',
        hostId: 'online-node-1',
        assignedProjectIds: ['proj-online'],
      });
      if (!claimed) {
        await new Promise((r) => setTimeout(r, 10));
      }
    }
    expect(claimed).not.toBeNull();
    await leaseQueue.commitLeaseResult({
      leaseId: claimed!.leaseId,
      epoch: claimed!.epoch,
      namespaceId: 'ns-online-lease',
      projectId: 'proj-online',
      hostId: 'online-node-1',
      result: { viaLeaseQueue: true },
    });

    const execRes = await execPromise;
    expect(execRes.statusCode).toBe(200);
    expect(hostLookupSpy).toHaveBeenCalled();
    expect(hostCallSpy).not.toHaveBeenCalled();
    const events = parseNdjson(execRes.body);
    const done = events.find((e) => e.type === 'execution:done');
    expect(done?.exitCode).toBe(0);
    expect((done?.metadata as { result?: { viaLeaseQueue?: boolean } })?.result?.viaLeaseQueue).toBe(
      true,
    );
  });

  // case: S-424.1
  it('emits details.path on duplicate preview subdomain conflict', async () => {
    const manager = new PreviewTunnelManager('kbpreview.dev', 'studio.kblabs.app', Date.now, {
      authEnabled: false,
    });
    const app = Fastify({ logger: false });
    apps.push(app);
    app.addHook('preHandler', async (request) => {
      request.authContext = {
        type: 'user',
        userId: 'usr-prev',
        namespaceId: 'ns-prev-dup',
        tier: 'pro',
        permissions: ['*'],
      };
    });
    registerPreviewRoutes(app, manager, { authEnabled: false });
    await app.ready();

    const first = await app.inject({
      method: 'POST',
      url: '/api/v1/previews',
      payload: {
        projectId: 'proj-dup',
        hostId: 'host-1',
        targetPort: 3000,
        subdomain: 'taken-sub',
        ttlMs: MIN_PREVIEW_TTL_MS,
      },
    });
    expect(first.statusCode).toBe(201);

    const second = await app.inject({
      method: 'POST',
      url: '/api/v1/previews',
      payload: {
        projectId: 'proj-dup',
        hostId: 'host-1',
        targetPort: 3000,
        subdomain: 'taken-sub',
        ttlMs: MIN_PREVIEW_TTL_MS,
      },
    });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({
      ok: false,
      error: {
        code: 'KB_CONFIG_CONFLICT',
        details: { path: 'previews/taken-sub' },
      },
    });
  });

  // case: S-422.2
  it('propagates effective manifest permissions, #exportName, and sse/ws/cron surfaces on execute', async () => {
    const manifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@kb-labs/demo-surfaces',
      version: '1.0.0',
      permissions: {
        env: { read: ['DEMO_VAR'] },
        platform: { cache: true },
      },
      jobs: {
        handlers: [
          {
            id: 'nightly-job',
            handler: './dist/jobs/nightly.js#nightlyHandler',
            workspace: 'none',
            permissions: { fs: { read: ['.'] } },
          },
        ],
      },
      cron: {
        schedules: [
          {
            id: 'nightly-cron',
            schedule: '0 2 * * *',
            job: { type: 'nightly-job' },
            workspace: 'none',
            permissions: { env: { read: ['CRON_ONLY'] } },
          },
        ],
      },
      sse: {
        streams: [
          {
            path: '/events',
            handler: './dist/sse/events.js#eventsStream',
            workspace: 'none',
          },
        ],
      },
      ws: {
        channels: [
          {
            path: '/live',
            handler: './dist/ws/live.js#liveChannel',
            workspace: 'none',
          },
        ],
      },
    };

    const captured: Array<Record<string, unknown>> = [];
    const app = Fastify({ logger: false });
    apps.push(app);
    app.addHook('preHandler', async (request) => {
      request.authContext = {
        type: 'user',
        userId: 'usr-surf',
        namespaceId: 'ns-surf',
        tier: 'pro',
        permissions: ['*'],
      };
    });
    registerExecuteRoutes(app, new NoOpLogger(), {
      authEnabled: false,
      getManifests: () => [{ pluginId: '@kb-labs/demo-surfaces', manifest }],
      controlPlaneExecutor: async (payload) => {
        captured.push(payload);
        return { ok: true };
      },
    });
    await app.ready();

    const cronRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/demo-surfaces',
        handlerRef: './dist/jobs/nightly.js',
        exportName: 'nightlyHandler',
        surfaceKind: 'cron',
        surfaceId: 'nightly-cron',
        projectId: 'proj-surf',
        input: {},
      },
    });
    expect(cronRes.statusCode).toBe(200);
    expect(captured[0]?.handlerRef).toBe('dist/jobs/nightly.js#nightlyHandler');
    expect((captured[0]?.descriptor as { permissions?: unknown })?.permissions).toMatchObject({
      env: { read: ['CRON_ONLY'] },
      fs: { read: ['.'] },
      platform: { cache: true },
    });

    const sseRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/demo-surfaces',
        handlerRef: './dist/sse/events.js#eventsStream',
        surfaceKind: 'sse',
        surfaceId: '/events',
        projectId: 'proj-surf',
        input: {},
      },
    });
    expect(sseRes.statusCode).toBe(200);
    expect((captured[1]?.descriptor as { permissions?: unknown })?.permissions).toMatchObject({
      env: { read: ['DEMO_VAR'] },
      platform: { cache: true },
    });

    const wsRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/demo-surfaces',
        handlerRef: './dist/ws/live.js#liveChannel',
        surfaceKind: 'ws',
        surfaceId: '/live',
        projectId: 'proj-surf',
        input: {},
      },
    });
    expect(wsRes.statusCode).toBe(200);
    expect((captured[2]?.descriptor as { hostType?: string })?.hostType).toBe('ws');
  });

  // case: S-422.2
  it('validates queued human sessionFamilyId strictly (not jti) and denies missing family or recovery-session', async () => {
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache);
    const leaseQueue = new ExecutionLeaseQueue();
    const { userAuth, sessions } = await makeLeaseUserAuth('ns-fam', 'usr-fam-owner', [
      PERMISSIONS.PROJECTS_READ,
    ]);
    const userId = 'usr-fam-owner';
    const reg = await registry.register({
      name: 'fam-worker',
      namespaceId: 'ns-fam',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-fam'],
    });
    const sessionFamilyId = 'fam-active-123';
    const hasActiveFamilySpy = vi
      .spyOn(sessions, 'hasActiveFamily')
      .mockImplementation(async (familyId, uid) => familyId === sessionFamilyId && uid === userId);

    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      registry,
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
      userAuth,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { leaseQueue },
    );
    apps.push(app);

    const baseQueuedBy = {
      principalType: 'user',
      principalId: userId,
      userId,
      tenantId: 'ns-fam',
      projectId: 'proj-fam',
      submittedPermissionsCeiling: [PERMISSIONS.PROJECTS_READ],
      requiredPermissions: [PERMISSIONS.PROJECTS_READ],
      queuedAt: Date.now(),
    };

    // 1. Missing sessionFamilyId (even with tokenId) -> denied
    await leaseQueue.enqueue({
      taskId: 'task-1-no-family',
      namespaceId: 'ns-fam',
      projectId: 'proj-fam',
      pluginId: '@kb-labs/workflows',
      handlerRef: 'run.js',
      payload: {
        queuedBy: { ...baseQueuedBy, source: 'browser-session', tokenId: 'jti-only-1' },
      },
    });
    // 2. recovery-session -> denied
    await leaseQueue.enqueue({
      taskId: 'task-2-recovery',
      namespaceId: 'ns-fam',
      projectId: 'proj-fam',
      pluginId: '@kb-labs/workflows',
      handlerRef: 'run.js',
      payload: {
        queuedBy: { ...baseQueuedBy, source: 'recovery-session', sessionFamilyId },
      },
    });
    // 3. Valid sessionFamilyId distinct from tokenId (jti) -> allowed
    await leaseQueue.enqueue({
      taskId: 'task-3-good-family',
      namespaceId: 'ns-fam',
      projectId: 'proj-fam',
      pluginId: '@kb-labs/workflows',
      handlerRef: 'run.js',
      payload: {
        queuedBy: {
          ...baseQueuedBy,
          source: 'browser-session',
          tokenId: 'jti-different-999',
          sessionFamilyId,
        },
      },
    });

    const claimRes = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/claim`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: {},
    });
    expect(claimRes.statusCode).toBe(200);
    expect(claimRes.json().data.lease.taskId).toBe('task-3-good-family');
    expect((await leaseQueue.getTask('task-1-no-family'))?.failureReason).toBe('missing_session_family');
    expect((await leaseQueue.getTask('task-2-recovery'))?.failureReason).toBe('recovery_session_forbidden');
    expect(hasActiveFamilySpy).toHaveBeenCalledWith(sessionFamilyId, userId);
    expect(hasActiveFamilySpy).not.toHaveBeenCalledWith('jti-different-999', userId);
  });

  // case: S-422.2
  it('records non-zero compute duration when metering fails on first /complete and succeeds on retry', async () => {
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache);
    const docs = createInMemoryDocumentDatabase();
    let now = 9_000_000;
    const leaseQueue = new ExecutionLeaseQueue({ docs, now: () => now, defaultLeaseDurationMs: 60_000 });
    const meteringJournal = new ExecutionMeteringJournal({ docs });
    const { userAuth, sessionFamilyId } = await makeLeaseUserAuth('ns-meter-retry', 'usr-m', [
      PERMISSIONS.PROJECTS_READ,
    ]);
    const reg = await registry.register({
      name: 'meter-worker',
      namespaceId: 'ns-meter-retry',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-m'],
    });
    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      registry,
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
      userAuth,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { leaseQueue, meteringJournal },
    );
    apps.push(app);

    await leaseQueue.enqueue({
      taskId: 'task-meter-retry-1',
      namespaceId: 'ns-meter-retry',
      projectId: 'proj-m',
      pluginId: '@kb-labs/workflows',
      handlerRef: 'run.js',
      payload: makeQueuedByPayload('usr-m', 'ns-meter-retry', 'proj-m', [PERMISSIONS.PROJECTS_READ], {
        sessionFamilyId,
      }),
    });

    now += 1_000;
    const claimRes = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/claim`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: {},
    });
    const claimed = claimRes.json().data.lease as { leaseId: string; epoch: number };

    now += 12_500;
    const realRecord = meteringJournal.recordLeaseComputeUsage.bind(meteringJournal);
    let failOnce = true;
    vi.spyOn(meteringJournal, 'recordLeaseComputeUsage').mockImplementation(async (entry) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('transient metering db outage');
      }
      return realRecord(entry);
    });

    const attempt1 = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/${claimed.leaseId}/complete`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: { epoch: claimed.epoch, projectId: 'proj-m', result: { ok: true } },
    });
    expect(attempt1.statusCode).toBeGreaterThanOrEqual(500);

    // Retry 30 seconds later after task is already completed in DB
    now += 30_000;
    const attempt2 = await app.inject({
      method: 'POST',
      url: `/hosts/${reg.descriptor.hostId}/leases/${claimed.leaseId}/complete`,
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: { epoch: claimed.epoch, projectId: 'proj-m', result: { ok: true } },
    });
    expect(attempt2.statusCode).toBe(200);

    const events = await meteringJournal.listProjectEvents({
      tenantId: 'ns-meter-retry',
      projectId: 'proj-m',
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.quantity).toBe(12.5);
  });

  // case: S-402.6
  it('binds authorized manifest surface to exact executed export and rejects undeclared or conflicting exports (P0-7)', async () => {
    const manifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@kb-labs/dual-export',
      version: '1.0.0',
      permissions: { platform: { cache: true } },
      rest: {
        basePath: '/v1/plugins/dual',
        routes: [
          {
            method: 'POST',
            path: '/public',
            handler: './dist/multi.js#handlerA',
            requiredPermissions: ['read'],
            workspace: 'none',
          },
          {
            method: 'POST',
            path: '/admin',
            handler: './dist/multi.js#handlerB',
            requiredPermissions: ['admin'],
            workspace: 'none',
          },
        ],
      },
    };

    const captured: Array<Record<string, unknown>> = [];
    const app = Fastify({ logger: false });
    apps.push(app);
    const pdp = makeUnifiedPdp({
      'usr-reader': [
        PERMISSIONS.PROJECTS_READ,
        pluginAccessPermissionId('@kb-labs/dual-export'),
        'plugin:@kb-labs/dual-export:read',
      ],
    });
    app.addHook('preHandler', async (request) => {
      request.authContext = {
        type: 'user',
        userId: 'usr-reader',
        namespaceId: 'ns-p07',
        tier: 'pro',
        permissions: [PERMISSIONS.PROJECTS_READ],
      };
    });
    registerExecuteRoutes(app, new NoOpLogger(), {
      authEnabled: true,
      pdp,
      getManifests: () => [{ pluginId: '@kb-labs/dual-export', manifest }],
      controlPlaneExecutor: async (payload) => {
        captured.push(payload);
        return { ok: true };
      },
    });
    await app.ready();

    // 1. Missing export (defaults to 'default') when only #handlerA/#handlerB exist -> 403
    const defaultRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/dual-export',
        handlerRef: './dist/multi.js',
        projectId: 'proj-p07',
        input: {},
      },
    });
    expect(defaultRes.statusCode).toBe(403);

    // 2. Conflicting inline #export and separate exportName -> 403
    const conflictRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/dual-export',
        handlerRef: './dist/multi.js#handlerA',
        exportName: 'handlerB',
        projectId: 'proj-p07',
        input: {},
      },
    });
    expect(conflictRes.statusCode).toBe(403);

    // 3. Undeclared export -> 403
    const undeclaredRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/dual-export',
        handlerRef: './dist/multi.js#handlerC',
        projectId: 'proj-p07',
        input: {},
      },
    });
    expect(undeclaredRes.statusCode).toBe(403);

    // 4. Multiple # segments / trailing # -> 403
    const badHashRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/dual-export',
        handlerRef: './dist/multi.js#',
        projectId: 'proj-p07',
        input: {},
      },
    });
    expect(badHashRes.statusCode).toBe(403);

    // 5. Authorized exact export (#handlerA) -> 200 with canonical handlerRef & exportName
    const okRes = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/dual-export',
        handlerRef: './dist/multi.js#handlerA',
        projectId: 'proj-p07',
        input: { ping: true },
      },
    });
    expect(okRes.statusCode).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.handlerRef).toBe('dist/multi.js#handlerA');
    expect(captured[0]?.exportName).toBe('handlerA');

    // 6. Unauthorized exact export (#handlerB) -> 403
    const deniedB = await app.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/dual-export',
        handlerRef: './dist/multi.js#handlerB',
        projectId: 'proj-p07',
        input: {},
      },
    });
    expect(deniedB.statusCode).toBe(403);
    expect(captured).toHaveLength(1);
  });

  // case: S-422.1
  it('builds proper ws and cron HostContext variants and classifies cron as clean-ref in both offline and online queue paths (P1-4)', async () => {
    const manifest: ManifestV3 = {
      schema: 'kb.plugin/3',
      id: '@kb-labs/p14-surfaces',
      version: '1.0.0',
      jobs: {
        handlers: [
          {
            id: 'cleanup-job',
            handler: 'dist/jobs/cleanup.js#runCleanup',
            workspace: 'write',
          },
        ],
      },
      cron: {
        schedules: [
          {
            id: 'nightly-cleanup',
            schedule: '15 3 * * *',
            job: { type: 'cleanup-job' },
            workspace: 'write',
          },
        ],
      },
      ws: {
        channels: [
          {
            path: '/events',
            handler: 'dist/ws/events.js#eventsHandler',
            workspace: 'none',
          },
        ],
      },
    };

    const capturedCp: Array<Record<string, unknown>> = [];
    const leaseQueue = new ExecutionLeaseQueue();
    await leaseQueue.setProjectCleanSource('ns-p14-offline', 'proj-p14', {
      s3SnapshotKey: 'projects/proj-p14/rev_baseline_p14_off.json',
      workspaceRevision: 'rev_baseline_p14_off',
    });

    // 1. Offline path: ws runs via controlPlaneExecutor with host:'ws'; cron queues as clean-ref with host:'cron'
    const appOffline = Fastify({ logger: false });
    apps.push(appOffline);
    appOffline.addHook('preHandler', async (request) => {
      request.authContext = {
        type: 'user',
        userId: 'usr-p14',
        namespaceId: 'ns-p14-offline',
        tier: 'pro',
        permissions: ['*'],
      };
    });
    registerExecuteRoutes(appOffline, new NoOpLogger(), {
      authEnabled: false,
      getManifests: () => [{ pluginId: '@kb-labs/p14-surfaces', manifest }],
      leaseQueue,
      controlPlaneExecutor: async (payload) => {
        capturedCp.push(payload);
        return { ok: true };
      },
    });
    await appOffline.ready();

    const wsRes = await appOffline.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/p14-surfaces',
        handlerRef: 'dist/ws/events.js#eventsHandler',
        surfaceKind: 'ws',
        projectId: 'proj-p14',
        input: {},
      },
    });
    expect(wsRes.statusCode).toBe(200);
    const wsCtx = (capturedCp[0]?.descriptor as { hostContext?: Record<string, unknown> })?.hostContext;
    expect(wsCtx).toMatchObject({
      host: 'ws',
      channelPath: '/events',
      tenantId: 'ns-p14-offline',
      userId: 'usr-p14',
    });

    const cronOfflineRes = await appOffline.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/p14-surfaces',
        handlerRef: 'dist/jobs/cleanup.js#runCleanup',
        surfaceKind: 'cron',
        surfaceId: 'nightly-cleanup',
        projectId: 'proj-p14',
        queueIfOffline: true,
        input: {},
      },
    });
    expect(cronOfflineRes.statusCode).toBe(202);
    const offlineTaskId = cronOfflineRes.json().data.taskId as string;
    const offlineTask = await leaseQueue.getTask(offlineTaskId);
    expect(offlineTask?.workspaceMode).toBe('clean-ref');
    expect(offlineTask?.stickyInteractive).toBe(false);
    const offlineCronCtx = ((offlineTask?.payload as Record<string, unknown>)?.descriptor as {
      hostContext?: Record<string, unknown>;
    })?.hostContext;
    expect(offlineCronCtx).toMatchObject({
      host: 'cron',
      cronId: 'nightly-cleanup',
      schedule: '15 3 * * *',
    });

    // 2. Online path with leaseQueue: cron also queues as clean-ref with host:'cron'
    const hostLookupSpy = vi.spyOn(globalDispatcher, 'firstHostForProject').mockReturnValue({
      ok: true,
      hostId: 'node-p14',
    });
    const appOnline = Fastify({ logger: false });
    apps.push(appOnline);
    appOnline.addHook('preHandler', async (request) => {
      request.authContext = {
        type: 'user',
        userId: 'usr-p14',
        namespaceId: 'ns-p14-online',
        tier: 'pro',
        permissions: ['*'],
      };
    });
    const onlineQueue = new ExecutionLeaseQueue();
    await onlineQueue.setProjectCleanSource('ns-p14-online', 'proj-p14', {
      s3SnapshotKey: 'projects/proj-p14/rev_baseline_p14_on.json',
      workspaceRevision: 'rev_baseline_p14_on',
    });
    const enqueueSpy = vi.spyOn(onlineQueue, 'enqueue');
    vi.spyOn(onlineQueue, 'waitForTaskCompletion').mockImplementation(async (taskId) => {
      const task = await onlineQueue.getTask(taskId);
      return { ...task!, status: 'completed', result: { ok: true } };
    });
    registerExecuteRoutes(appOnline, new NoOpLogger(), {
      authEnabled: false,
      getManifests: () => [{ pluginId: '@kb-labs/p14-surfaces', manifest }],
      leaseQueue: onlineQueue,
    });
    await appOnline.ready();

    const cronOnlineRes = await appOnline.inject({
      method: 'POST',
      url: '/api/v1/execute',
      payload: {
        pluginId: '@kb-labs/p14-surfaces',
        handlerRef: 'dist/jobs/cleanup.js#runCleanup',
        surfaceKind: 'cron',
        surfaceId: 'nightly-cleanup',
        projectId: 'proj-p14',
        input: {},
      },
    });
    expect(cronOnlineRes.statusCode).toBe(200);
    expect(hostLookupSpy).toHaveBeenCalled();
    expect(enqueueSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceMode: 'clean-ref',
        stickyInteractive: false,
        handlerRef: 'dist/jobs/cleanup.js#runCleanup',
        payload: expect.objectContaining({
          descriptor: expect.objectContaining({
            hostType: 'cron',
            hostContext: expect.objectContaining({
              host: 'cron',
              cronId: 'nightly-cleanup',
              schedule: '15 3 * * *',
            }),
          }),
        }),
      }),
    );
  });

  // case: S-421.3
  it('supports cross-node shared workspace snapshot PUT/GET with hash, path, assignment, and residency guards (P1-3)', async () => {
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache);
    const docs = createInMemoryDocumentDatabase();
    let residencyPolicy: 'local-only' | 'prefer-cloud' = 'prefer-cloud';

    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      registry,
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        docs,
        resolveProjectResidency: async () => residencyPolicy,
      },
    );
    apps.push(app);

    const regA = await registry.register({
      name: 'snap-node-a',
      namespaceId: 'ns-snap',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-snap'],
    });
    const regB = await registry.register({
      name: 'snap-node-b',
      namespaceId: 'ns-snap',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-snap'],
    });
    const regUnassigned = await registry.register({
      name: 'snap-node-other',
      namespaceId: 'ns-snap',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-other'],
    });

    const files = [
      { path: 'src/index.ts', contentBase64: Buffer.from('export const x = 1;\n').toString('base64') },
      { path: 'README.md', contentBase64: Buffer.from('# Hello\n').toString('base64') },
    ];
    const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const hash = createHash('sha256');
    for (const file of sorted) {
      const content = Buffer.from(file.contentBase64, 'base64');
      hash.update(`${file.path}\0${content.length}\0`);
      hash.update(content);
      hash.update('\0');
    }
    const revision = `rev_${hash.digest('hex')}`;
    const manifest = {
      version: 1 as const,
      projectId: 'proj-snap',
      revision,
      files,
    };

    // 1. PUT from node A succeeds
    const putRes = await app.inject({
      method: 'PUT',
      url: `/hosts/${regA.descriptor.hostId}/snapshots/proj-snap/${revision}`,
      headers: { authorization: `Bearer ${regA.machineToken}` },
      payload: { manifest },
    });
    expect(putRes.statusCode).toBe(200);
    expect(putRes.json().data).toEqual({
      s3SnapshotKey: `projects/proj-snap/${revision}.json`,
      revision,
    });

    // 2. GET from node B (different assigned node) returns exact manifest
    const getRes = await app.inject({
      method: 'GET',
      url: `/hosts/${regB.descriptor.hostId}/snapshots/proj-snap/${revision}`,
      headers: { authorization: `Bearer ${regB.machineToken}` },
    });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.json().data.manifest).toEqual(manifest);

    // 3. Unassigned node rejected with 403
    const unassignedRes = await app.inject({
      method: 'GET',
      url: `/hosts/${regUnassigned.descriptor.hostId}/snapshots/proj-snap/${revision}`,
      headers: { authorization: `Bearer ${regUnassigned.machineToken}` },
    });
    expect(unassignedRes.statusCode).toBe(403);

    // 4. Tampered hash rejected with 400
    const tamperedManifest = {
      ...manifest,
      files: [{ path: 'README.md', contentBase64: Buffer.from('# Tampered\n').toString('base64') }],
    };
    const tamperedRes = await app.inject({
      method: 'PUT',
      url: `/hosts/${regA.descriptor.hostId}/snapshots/proj-snap/${revision}`,
      headers: { authorization: `Bearer ${regA.machineToken}` },
      payload: { manifest: tamperedManifest },
    });
    expect(tamperedRes.statusCode).toBe(400);
    expect(tamperedRes.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');

    // 5. Forbidden .kb/ path rejected with 400
    const kbFiles = [{ path: '.kb/secret.json', contentBase64: Buffer.from('{}').toString('base64') }];
    const kbHash = createHash('sha256');
    const kbBuf = Buffer.from('{}');
    kbHash.update(`.kb/secret.json\0${kbBuf.length}\0`);
    kbHash.update(kbBuf);
    kbHash.update('\0');
    const kbRev = `rev_${kbHash.digest('hex')}`;
    const kbRes = await app.inject({
      method: 'PUT',
      url: `/hosts/${regA.descriptor.hostId}/snapshots/proj-snap/${kbRev}`,
      headers: { authorization: `Bearer ${regA.machineToken}` },
      payload: {
        manifest: {
          version: 1,
          projectId: 'proj-snap',
          revision: kbRev,
          files: kbFiles,
        },
      },
    });
    expect(kbRes.statusCode).toBe(400);
    expect(kbRes.json().error.code).toBe('KB_RUNTIME_INPUT_INVALID');

    // 6. local-only residency refused with 409 KB_CONFIG_CONFLICT
    residencyPolicy = 'local-only';
    const localOnlyPut = await app.inject({
      method: 'PUT',
      url: `/hosts/${regA.descriptor.hostId}/snapshots/proj-snap/${revision}`,
      headers: { authorization: `Bearer ${regA.machineToken}` },
      payload: { manifest },
    });
    expect(localOnlyPut.statusCode).toBe(409);
    expect(localOnlyPut.json().error.code).toBe('KB_CONFIG_CONFLICT');
    const localOnlyGet = await app.inject({
      method: 'GET',
      url: `/hosts/${regB.descriptor.hostId}/snapshots/proj-snap/${revision}`,
      headers: { authorization: `Bearer ${regB.machineToken}` },
    });
    expect(localOnlyGet.statusCode).toBe(409);
    expect(localOnlyGet.json().error.code).toBe('KB_CONFIG_CONFLICT');

    // 7. End-to-end envelope compatibility matching createGatewaySnapshotRemoteStore (P1-3)
    residencyPolicy = 'prefer-cloud';
    const { createGatewaySnapshotRemoteStore } = await import(
      '../../../../host-agent/app/src/workspace-snapshot.js'
    );
    const makeInjectFetch =
      (): typeof fetch =>
      async (input, init) => {
        const url = new URL(String(input));
        const res = await app.inject({
          method: (init?.method ?? 'GET') as 'GET' | 'PUT' | 'POST',
          url: `${url.pathname}${url.search}`,
          headers: (init?.headers ?? {}) as Record<string, string>,
          ...(init?.body !== undefined ? { payload: String(init.body) } : {}),
        });
        return new Response(res.body, {
          status: res.statusCode,
          headers: { 'Content-Type': String(res.headers['content-type'] ?? 'application/json') },
        });
      };

    const storeA = createGatewaySnapshotRemoteStore({
      gatewayUrl: 'https://gateway.example.com',
      hostId: regA.descriptor.hostId,
      getMachineToken: () => regA.machineToken,
      fetchImpl: makeInjectFetch(),
    });
    const storeB = createGatewaySnapshotRemoteStore({
      gatewayUrl: 'https://gateway.example.com',
      hostId: regB.descriptor.hostId,
      getMachineToken: () => regB.machineToken,
      fetchImpl: makeInjectFetch(),
    });
    const uploadedKey = await storeA.upload('proj-snap', revision, {
      ...manifest,
      createdAt: new Date().toISOString(),
    });
    expect(uploadedKey).toBe(`projects/proj-snap/${revision}.json`);
    const downloaded = await storeB.download('proj-snap', revision, uploadedKey);
    expect(downloaded?.projectId).toBe('proj-snap');
    expect(downloaded?.revision).toBe(revision);
    expect(downloaded?.files).toEqual(manifest.files);
  });

  // case: S-422.2
  it('binds normal clean-ref cron dispatch to immutable cleanSource revision across nodes and fails closed without one (P1-9)', async () => {
    const { mkdtemp, mkdir, readFile, rm, writeFile, access } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { executeClaimedCloudLeaseTask } = await import('../../../../host-agent/app/src/daemon.js');
    const {
      computeWorkspaceRevision,
      createGatewaySnapshotRemoteStore,
      persistWorkspaceSnapshot,
    } = await import('../../../../host-agent/app/src/workspace-snapshot.js');

    const root = await mkdtemp(join(tmpdir(), 'kb-p19-e2e-'));
    try {
      const cache = new InMemoryCache();
      const registry = new HostRegistry(cache);
      const docs = createInMemoryDocumentDatabase();
      const leaseQueue = new ExecutionLeaseQueue({ docs });
      const { userAuth } = await makeLeaseUserAuth('ns-p19', 'operator-1', [
        PERMISSIONS.PROJECTS_READ,
        PERMISSIONS.PROJECTS_WRITE,
        pluginAccessPermissionId('@kb-labs/workflows'),
      ]);
      const wfManifest: ManifestV3 = {
        schema: 'kb.plugin/3',
        id: '@kb-labs/workflows',
        version: '1.0.0',
        jobs: {
          handlers: [
            {
              id: 'nightly-job',
              handler: 'dist/jobs/nightly.js#run',
              workspace: 'write',
            },
          ],
        },
        cron: {
          schedules: [
            {
              id: 'nightly-clean',
              schedule: '0 4 * * *',
              job: { type: 'nightly-job' },
              workspace: 'write',
            },
          ],
        },
      };
      const app = await createServer(
        makeConfig(),
        cache,
        new NoOpLogger(),
        jwtConfig,
        registry,
        mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
        userAuth,
        [{ pluginId: '@kb-labs/workflows', pluginRoot: '/tmp/wf', manifest: wfManifest }],
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { docs, leaseQueue },
      );
      apps.push(app);

      const regA = await registry.register({
        name: 'node-a-p19',
        namespaceId: 'ns-p19',
        capabilities: ['execution'],
        workspacePaths: [],
        projectIds: ['proj-p19'],
      });
      const regB = await registry.register({
        name: 'node-b-p19',
        namespaceId: 'ns-p19',
        capabilities: ['execution'],
        workspacePaths: [],
        projectIds: ['proj-p19'],
      });

      const opToken = await issueOperatorJwt(cache, 'ns-p19');

      // 1. Without a clean source baseline, normal cron dispatch MUST fail closed with 409
      const noBaselineRes = await app.inject({
        method: 'POST',
        url: '/api/v1/execute',
        headers: { authorization: `Bearer ${opToken}` },
        payload: {
          pluginId: '@kb-labs/workflows',
          handlerRef: 'dist/jobs/nightly.js#run',
          surfaceKind: 'cron',
          surfaceId: 'nightly-clean',
          projectId: 'proj-p19',
          queueIfOffline: true,
          input: {},
        },
      });
      expect(noBaselineRes.statusCode, noBaselineRes.body).toBe(409);
      expect(noBaselineRes.json().error.code).toBe('KB_CONFIG_CONFLICT');

      // 2. Node A uploads clean baseline v1 with cleanSource: true
      const makeInjectFetch =
        (): typeof fetch =>
        async (input, init) => {
          const url = new URL(String(input));
          const res = await app.inject({
            method: (init?.method ?? 'GET') as 'GET' | 'PUT' | 'POST',
            url: `${url.pathname}${url.search}`,
            headers: (init?.headers ?? {}) as Record<string, string>,
            ...(init?.body !== undefined ? { payload: String(init.body) } : {}),
          });
          return new Response(res.body, {
            status: res.statusCode,
            headers: { 'Content-Type': String(res.headers['content-type'] ?? 'application/json') },
          });
        };

      const storeA = createGatewaySnapshotRemoteStore({
        gatewayUrl: 'https://gateway.example.com',
        hostId: regA.descriptor.hostId,
        getMachineToken: () => regA.machineToken,
        fetchImpl: makeInjectFetch(),
      });
      const storeB = createGatewaySnapshotRemoteStore({
        gatewayUrl: 'https://gateway.example.com',
        hostId: regB.descriptor.hostId,
        getMachineToken: () => regB.machineToken,
        fetchImpl: makeInjectFetch(),
      });

      const cleanDir = join(root, 'clean-v1');
      const dirtyDir = join(root, 'dirty-v2');
      const localStoreA = join(root, 'store-a');
      const localStoreB = join(root, 'store-b');
      const nodeBWsRoot = join(root, 'node-b-ws');
      await mkdir(cleanDir, { recursive: true });
      await mkdir(dirtyDir, { recursive: true });
      await mkdir(nodeBWsRoot, { recursive: true });
      await writeFile(join(cleanDir, 'app.txt'), 'clean-baseline-v1', 'utf-8');
      await writeFile(join(dirtyDir, 'app.txt'), 'dirty-interactive-v2', 'utf-8');
      await writeFile(join(dirtyDir, 'dirty-only.txt'), 'secret-uncommitted', 'utf-8');

      const v1Rev = await computeWorkspaceRevision(cleanDir);
      await persistWorkspaceSnapshot(cleanDir, localStoreA, 'proj-p19', v1Rev, {
        remoteStore: storeA,
        cleanSource: true,
      });

      // 3. Simulate dirty interactive sticky commit v2 (must NOT overwrite cleanSource v1)
      const v2Rev = await computeWorkspaceRevision(dirtyDir);
      const v2Key = await persistWorkspaceSnapshot(dirtyDir, localStoreA, 'proj-p19', v2Rev, {
        remoteStore: storeA,
      });
      const stickyTask = await leaseQueue.enqueue({
        taskId: 'sticky-p19',
        namespaceId: 'ns-p19',
        projectId: 'proj-p19',
        pluginId: '@kb-labs/agents',
        handlerRef: 'dist/turn.js',
        workspaceMode: 'sticky',
        stickyInteractive: true,
      });
      const stickyClaim = await leaseQueue.claimNextForHost({
        namespaceId: 'ns-p19',
        hostId: regA.descriptor.hostId,
        assignedProjectIds: ['proj-p19'],
      });
      expect(stickyClaim?.taskId).toBe(stickyTask.taskId);
      await leaseQueue.commitLeaseResult({
        namespaceId: 'ns-p19',
        projectId: 'proj-p19',
        hostId: regA.descriptor.hostId,
        leaseId: stickyClaim!.leaseId,
        epoch: stickyClaim!.epoch,
        s3SnapshotKey: v2Key,
        workspaceRevision: v2Rev,
        result: { ok: true },
      });

      // 4. Normal clean-ref cron dispatch WITHOUT caller-supplied sourceSnapshotKey binds v1
      const enqueueRes = await app.inject({
        method: 'POST',
        url: '/api/v1/execute',
        headers: { authorization: `Bearer ${opToken}` },
        payload: {
          pluginId: '@kb-labs/workflows',
          handlerRef: 'dist/jobs/nightly.js#run',
          surfaceKind: 'cron',
          surfaceId: 'nightly-clean',
          projectId: 'proj-p19',
          queueIfOffline: true,
          input: {},
        },
      });
      expect(enqueueRes.statusCode).toBe(202);
      const cronTaskId = enqueueRes.json().data.taskId as string;
      const claimedCron = await leaseQueue.claimNextForHost({
        namespaceId: 'ns-p19',
        hostId: regB.descriptor.hostId,
        assignedProjectIds: ['proj-p19'],
      });
      expect(claimedCron?.taskId).toBe(cronTaskId);
      expect(claimedCron?.s3SnapshotKey).toBe(`projects/proj-p19/${v1Rev}.json`);
      expect(claimedCron?.workspaceRevision).toBe(v1Rev);

      // 5. Node B materializes v1 into isolated .kb-clean-ref dir, never sees dirty-only.txt, and cleans up
      let observedContent = '';
      let observedDirty = false;
      let observedDir = '';
      await executeClaimedCloudLeaseTask(
        {
          workspaceRoot: nodeBWsRoot,
          snapshotStoreDir: localStoreB,
          remoteSnapshotStore: storeB,
          executionHandler: {
            handle: async (call) => {
              const req = call.args[0] as { workspaceDir?: string };
              observedDir = req.workspaceDir!;
              observedContent = await readFile(join(observedDir, 'app.txt'), 'utf-8');
              try {
                await access(join(observedDir, 'dirty-only.txt'));
                observedDirty = true;
              } catch {
                observedDirty = false;
              }
              return { cronOk: true };
            },
          },
        },
        claimedCron!,
      );
      expect(observedContent).toBe('clean-baseline-v1');
      expect(observedDirty).toBe(false);
      await expect(access(observedDir)).rejects.toThrow();

      // 6. Operator can also promote an existing uploaded snapshot via PUT /api/v1/projects/:projectId/clean-source
      const promoteRes = await app.inject({
        method: 'PUT',
        url: '/api/v1/projects/proj-p19/clean-source',
        headers: { authorization: `Bearer ${opToken}` },
        payload: { revision: v2Rev },
      });
      expect(promoteRes.statusCode).toBe(200);
      expect(await leaseQueue.getProjectCleanSource('ns-p19', 'proj-p19')).toEqual({
        s3SnapshotKey: v2Key,
        workspaceRevision: v2Rev,
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  // case: S-422.2
  it('enforces target-project PDP authorization on PUT /api/v1/projects/:projectId/clean-source (P1-11)', async () => {
    const cache = new InMemoryCache();
    const registry = new HostRegistry(cache);
    const docs = createInMemoryDocumentDatabase();
    const leaseQueue = new ExecutionLeaseQueue({ docs });
    const scopedGrants: Record<string, string[]> = {
      'user-proj-writer::proj-allowed': [PERMISSIONS.PROJECTS_WRITE],
      'user-proj-writer::proj-other': [],
      'user-excluded::proj-excluded': [],
      'user-admin::proj-allowed': [PERMISSIONS.PLATFORM_SETTINGS_WRITE],
      'user-admin::proj-other': [PERMISSIONS.PLATFORM_SETTINGS_WRITE],
      'user-admin::proj-excluded': [PERMISSIONS.PLATFORM_SETTINGS_WRITE],
    };
    const { userAuth: baseUserAuth } = await makeLeaseUserAuth('ns-p111', 'user-admin', [
      PERMISSIONS.PLATFORM_SETTINGS_WRITE,
    ]);
    const pdp = {
      ...baseUserAuth.pdp,
      enumerateScopedPermissions: async (
        principal: { kind: string; userId?: string; machineId?: string },
        scope?: { projectId?: string },
      ) => {
        const uid = principal.userId ?? principal.machineId ?? '';
        if (!scope?.projectId) {
          // Intentionally return unscoped org permissions to prove route resolves target projectId.
          if (uid === 'user-excluded') {
            return { permissions: [PERMISSIONS.PROJECTS_WRITE], policyRevision: 1 };
          }
          if (uid === 'user-admin') {
            return { permissions: [PERMISSIONS.PLATFORM_SETTINGS_WRITE], policyRevision: 1 };
          }
          return { permissions: [], policyRevision: 1 };
        }
        return {
          permissions: scopedGrants[`${uid}::${scope.projectId}`] ?? [],
          policyRevision: 1,
        };
      },
    } as unknown as UserAuthServerDeps['pdp'];
    const app = await createServer(
      makeConfig(),
      cache,
      new NoOpLogger(),
      jwtConfig,
      registry,
      mockServiceTransport({ call: async () => ({ ok: true, statusCode: 200, payload: null }) }),
      { ...baseUserAuth, pdp },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { docs, leaseQueue },
    );
    apps.push(app);

    const reg = await registry.register({
      name: 'node-p111',
      namespaceId: 'ns-p111',
      capabilities: ['execution'],
      workspacePaths: [],
      projectIds: ['proj-allowed', 'proj-other', 'proj-excluded'],
    });
    const { createHash } = await import('node:crypto');
    const content = Buffer.from('export const ok = true;\n');
    const hash = createHash('sha256')
      .update(`index.ts\0${content.length}\0`)
      .update(content)
      .update('\0')
      .digest('hex');
    const rev = `rev_${hash}`;
    for (const proj of ['proj-allowed', 'proj-other', 'proj-excluded']) {
      const uploadRes = await app.inject({
        method: 'PUT',
        url: `/hosts/${reg.descriptor.hostId}/snapshots/${proj}/${rev}`,
        headers: { authorization: `Bearer ${reg.machineToken}` },
        payload: {
          manifest: {
            version: 1,
            projectId: proj,
            revision: rev,
            createdAt: new Date().toISOString(),
            files: [{ path: 'index.ts', contentBase64: content.toString('base64') }],
          },
        },
      });
      expect(uploadRes.statusCode).toBe(200);
    }

    const issueUserJwt = async (userId: string) =>
      (
        await signAccessToken(
          {
            hostId: userId,
            namespaceId: 'ns-p111',
            tier: 'enterprise',
            type: 'machine_access',
            permissions: [],
          },
          jwtConfig,
        )
      ).token;

    const writerToken = await issueUserJwt('user-proj-writer');
    const excludedToken = await issueUserJwt('user-excluded');
    const adminToken = await issueUserJwt('user-admin');

    // 1. Project-only writer succeeds on proj-allowed despite empty unscoped org permissions, denied on proj-other
    const okWriter = await app.inject({
      method: 'PUT',
      url: '/api/v1/projects/proj-allowed/clean-source',
      headers: { authorization: `Bearer ${writerToken}` },
      payload: { revision: rev },
    });
    expect(okWriter.statusCode).toBe(200);

    const deniedOther = await app.inject({
      method: 'PUT',
      url: '/api/v1/projects/proj-other/clean-source',
      headers: { authorization: `Bearer ${writerToken}` },
      payload: { revision: rev },
    });
    expect(deniedOther.statusCode).toBe(403);

    // 2. Explicitly excluded user with org-level PROJECTS_WRITE is denied on proj-excluded
    const deniedExcluded = await app.inject({
      method: 'PUT',
      url: '/api/v1/projects/proj-excluded/clean-source',
      headers: { authorization: `Bearer ${excludedToken}` },
      payload: { revision: rev },
    });
    expect(deniedExcluded.statusCode).toBe(403);

    // 3. Global admin succeeds on proj-excluded
    const okAdmin = await app.inject({
      method: 'PUT',
      url: '/api/v1/projects/proj-excluded/clean-source',
      headers: { authorization: `Bearer ${adminToken}` },
      payload: { revision: rev },
    });
    expect(okAdmin.statusCode).toBe(200);

    // 4. host-runner machine token is denied
    const deniedHost = await app.inject({
      method: 'PUT',
      url: '/api/v1/projects/proj-allowed/clean-source',
      headers: { authorization: `Bearer ${reg.machineToken}` },
      payload: { revision: rev },
    });
    expect(deniedHost.statusCode).toBe(403);
  });
});
