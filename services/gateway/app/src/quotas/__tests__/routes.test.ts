import { describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import fastifyCookie from '@fastify/cookie';
import {
  PERMISSIONS,
  WILDCARD_PERMISSION,
  type AuthenticatedPrincipal,
} from '@kb-labs/core-contracts';
import {
  PLATFORM_AUDIT_COLLECTION,
  PlatformAuditStore,
  QUOTA_COLLECTIONS,
  QuotaGovernanceEngine,
  buildScopeKey,
  buildUtcWindowBucketKey,
  type INotifier,
  type NotificationEvent,
  type QuotaAlertOutboxRecord,
  type QuotaPolicyRecord,
  type QuotaUsageReceiptRecord,
} from '@kb-labs/core-platform';
import {
  InMemoryDocumentDatabase,
  InMemoryKVStore,
} from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import type { BaseDocument } from '@kb-labs/core-platform/adapters';
import {
  PlatformAppsStore,
  ProviderRegistry,
  type IPolicyDecisionPoint,
  type UnifiedPolicyDecisionPoint,
  type UsersStore,
  type MembershipsStore,
  type SessionsStore,
  type ApiTokensStore,
  type InvitesStore,
  type TenantResolver,
} from '@kb-labs/gateway-auth';
import type { AuthContext } from '@kb-labs/gateway-contracts';
import {
  QuotaAlertOutboxWorker,
  type QuotaActivityItem,
} from '../alert-outbox-worker.js';
import { computeUserQuotaSummaries, registerQuotaRoutes } from '../routes.js';
import { registerUserAuthRoutes, type UserAuthServiceForRoutes } from '../../auth/user-routes.js';

interface TestAuditLogDoc extends BaseDocument {
  fields: {
    event: string;
    outcome: string;
    actorId: string;
  };
}

type TestAuthHeader = AuthContext & { isInstallationOperator?: boolean };

function createMockPdp(
  grantsByUser: Record<
    string,
    { org?: string[]; projects?: Record<string, string[]> }
  >,
): UnifiedPolicyDecisionPoint {
  const permsFor = (userId: string, projectId?: string): string[] => {
    const entry = grantsByUser[userId];
    if (!entry) {
      return [];
    }
    const org = entry.org ?? [];
    if (!projectId) {
      return [...org];
    }
    const proj = entry.projects?.[projectId] ?? [];
    return [...new Set([...org, ...proj])];
  };

  const allows = (perms: string[], needed: string): boolean =>
    perms.includes(WILDCARD_PERMISSION) || perms.includes(needed);

  const pdp: UnifiedPolicyDecisionPoint = {
    async check(subject, permission, resource, ctx) {
      const projectId =
        (resource as { projectId?: string } | undefined)?.projectId ??
        (typeof ctx?.projectId === 'string' ? ctx.projectId : undefined);
      const perms = permsFor(subject.userId, projectId);
      return allows(perms, permission)
        ? { allow: true }
        : { allow: false, reason: 'denied' };
    },
    async enumeratePermissions(subject) {
      return permsFor(subject.userId);
    },
    async authorize(req) {
      const userId =
        req.principal.kind === 'human' || req.principal.kind === 'proxy-session'
          ? req.principal.userId
          : req.principal.kind === 'local'
            ? (req.principal.userId ?? req.principal.principalId)
            : req.principal.kind === 'pat'
              ? req.principal.ownerUserId
              : '';
      const perms = permsFor(userId, req.resource?.projectId);
      const allow = allows(perms, req.action);
      return {
        allow,
        reason: allow ? 'granted' : 'denied',
        effectivePermissions: perms,
        policyRevision: 1,
      };
    },
    async enumerateScopedPermissions(principal: AuthenticatedPrincipal, scope) {
      const userId =
        principal.kind === 'human' || principal.kind === 'proxy-session'
          ? principal.userId
          : principal.kind === 'local'
            ? (principal.userId ?? principal.principalId)
            : principal.kind === 'pat'
              ? principal.ownerUserId
              : '';
      return { permissions: permsFor(userId, scope?.projectId), policyRevision: 1 };
    },
    async enumerateScopedPermissionsInTx(principal: AuthenticatedPrincipal, scope) {
      return pdp.enumerateScopedPermissions(principal, scope);
    },
    async evaluateWorkflowStepAuthority() {
      return {
        allow: false,
        reason: 'unused',
        effectivePermissions: [],
        policyRevision: 1,
      };
    },
    clearCaches() {},
  };
  return pdp;
}

async function createQuotaTestApp(opts?: {
  multiTenant?: boolean;
  installationOperatorIds?: string[];
  grants?: Record<string, { org?: string[]; projects?: Record<string, string[]> }>;
  docs?: InMemoryDocumentDatabase;
  kv?: InMemoryKVStore;
  now?: () => number;
  storageBreakdownProvider?: Parameters<typeof registerQuotaRoutes>[1]['storageBreakdownProvider'];
  storageDeletePrefixes?: Parameters<typeof registerQuotaRoutes>[1]['storageDeletePrefixes'];
  alertOutboxWorker?: QuotaAlertOutboxWorker;
}) {
  const docs = opts?.docs ?? new InMemoryDocumentDatabase();
  const kv = opts?.kv ?? new InMemoryKVStore();
  const now = opts?.now ?? (() => Date.UTC(2027, 0, 15, 12, 0, 0));
  const authAudit = new PlatformAuditStore(docs, now);
  const pdp = createMockPdp(opts?.grants ?? {});
  const quotaEngine = new QuotaGovernanceEngine({ docs, kv, now, logger: new NoOpLogger() });
  await quotaEngine.ensureCollections();

  const app: FastifyInstance = Fastify({ logger: false });
  await app.register(fastifyCookie);
  app.addHook('onRequest', async (request) => {
    const raw = request.headers['x-test-auth'];
    if (typeof raw === 'string') {
      request.authContext = JSON.parse(raw) as TestAuthHeader;
    }
  });

  registerQuotaRoutes(app, {
    authEnabled: true,
    multiTenant: opts?.multiTenant ?? false,
    installationId: 'inst_1',
    installationOperatorIds: opts?.installationOperatorIds ?? [],
    docs,
    kv,
    quotaEngine,
    pdp,
    authAudit,
    logger: new NoOpLogger(),
    now,
    storageBreakdownProvider: opts?.storageBreakdownProvider,
    storageDeletePrefixes: opts?.storageDeletePrefixes,
    alertOutboxWorker: opts?.alertOutboxWorker,
  });

  await app.ready();
  return { app, docs, kv, quotaEngine, authAudit, pdp, now };
}

function authHeader(auth: TestAuthHeader): Record<string, string> {
  return { 'x-test-auth': JSON.stringify(auth) };
}

const TENANT_OWNER: TestAuthHeader = {
  type: 'user',
  source: 'browser-session',
  assurance: 'owner-reauthenticated',
  userId: 'usr_owner',
  namespaceId: 'ten_1',
  tier: 'pro',
  permissions: [WILDCARD_PERMISSION],
};

const INST_OP: TestAuthHeader = {
  type: 'user',
  source: 'browser-session',
  assurance: 'browser-operator',
  userId: 'usr_inst_op',
  namespaceId: 'ten_1',
  tier: 'pro',
  permissions: [WILDCARD_PERMISSION],
  isInstallationOperator: true,
};

const PROJECT_ADMIN: TestAuthHeader = {
  type: 'user',
  source: 'browser-session',
  assurance: 'browser-operator',
  userId: 'usr_proj_admin',
  namespaceId: 'ten_1',
  projectId: 'prj_a',
  tier: 'pro',
  permissions: [PERMISSIONS.QUOTAS_READ, PERMISSIONS.QUOTAS_WRITE],
};

describe('Quota governance HTTP routes (ADR-0076 Rev 10)', () => {
  it('blocks tenant system:owner (*) from installation-scoped policies on multi-tenant hosts and writes durable denied audit', async () => {
    const { app, docs } = await createQuotaTestApp({
      multiTenant: true,
      installationOperatorIds: ['usr_inst_op'],
      grants: {
        usr_owner: { org: [WILDCARD_PERMISSION] },
        usr_inst_op: { org: [WILDCARD_PERMISSION] },
      },
    });

    try {
      // Tenant wildcard owner MUST be denied BEFORE wildcard `*` matching.
      const deniedCreate = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/quotas',
        headers: authHeader(TENANT_OWNER),
        payload: {
          scopeType: 'installation',
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          window: 'calendar_month',
          mode: 'hard',
          limitUsd: '1000',
        },
      });
      expect(deniedCreate.statusCode).toBe(403);
      expect(deniedCreate.json().error.code).toBe('KB_AUTH_FORBIDDEN');

      // Durable denied audit written outside any tx.
      const logs = await docs.find<TestAuditLogDoc>(PLATFORM_AUDIT_COLLECTION, {});
      expect(
        logs.some(
          (l) =>
            l.fields.event === 'quota.policy.create' &&
            l.fields.outcome === 'denied' &&
            l.fields.actorId === 'usr_owner',
        ),
      ).toBe(true);

      // Listed installation operator succeeds.
      const allowedCreate = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/quotas',
        headers: authHeader(INST_OP),
        payload: {
          scopeType: 'installation',
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          window: 'calendar_month',
          mode: 'hard',
          limitUsd: '1000',
        },
      });
      expect(allowedCreate.statusCode).toBe(201);
      const policyId = allowedCreate.json().data.policy.policyId as string;

      // Tenant owner also cannot UPDATE or DELETE the installation policy.
      const deniedUpdate = await app.inject({
        method: 'PUT',
        url: `/api/v1/admin/quotas/${policyId}`,
        headers: authHeader(TENANT_OWNER),
        payload: { limitUsd: '9999' },
      });
      expect(deniedUpdate.statusCode).toBe(403);

      const deniedDelete = await app.inject({
        method: 'DELETE',
        url: `/api/v1/admin/quotas/${policyId}`,
        headers: authHeader(TENANT_OWNER),
      });
      expect(deniedDelete.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('denies non-human/PAT/app/host credentials from mutating quotas and audits denials', async () => {
    const { app, docs } = await createQuotaTestApp({
      grants: {
        usr_owner: { org: [WILDCARD_PERMISSION] },
      },
    });

    try {
      const pat: TestAuthHeader = {
        type: 'user',
        source: 'api-token',
        userId: 'usr_owner',
        tokenId: 'tok_1',
        namespaceId: 'ten_1',
        tier: 'pro',
        permissions: [WILDCARD_PERMISSION],
      };
      const res = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/quotas',
        headers: authHeader(pat),
        payload: {
          scopeType: 'tenant',
          scopeId: 'ten_1',
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          window: 'day',
          mode: 'hard',
          limitUsd: '50',
        },
      });
      expect(res.statusCode).toBe(403);

      const logs = await docs.find<TestAuditLogDoc>(PLATFORM_AUDIT_COLLECTION, {});
      expect(logs.some((l) => l.fields.outcome === 'denied')).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('enforces project-admin sub-limit boundary (own sub-limit OK, own ceiling 403, cross-project 403)', async () => {
    const { app, quotaEngine } = await createQuotaTestApp({
      grants: {
        usr_owner: { org: [WILDCARD_PERMISSION] },
        usr_proj_admin: {
          projects: { prj_a: [PERMISSIONS.QUOTAS_READ, PERMISSIONS.QUOTAS_WRITE] },
        },
      },
    });

    try {
      // Seed project ceilings for prj_a and prj_b.
      const prjACeiling = await quotaEngine.upsertPolicy({
        installationId: 'inst_1',
        tenantId: 'ten_1',
        projectId: 'prj_a',
        scopeType: 'project',
        scopeId: 'prj_a',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'calendar_month',
        mode: 'hard',
        limitCanonical: '100000000000',
      });
      await quotaEngine.upsertPolicy({
        installationId: 'inst_1',
        tenantId: 'ten_1',
        projectId: 'prj_b',
        scopeType: 'project',
        scopeId: 'prj_b',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'calendar_month',
        mode: 'hard',
        limitCanonical: '100000000000',
      });

      // Own sub-limit (user) in prj_a succeeds.
      const okSubLimit = await app.inject({
        method: 'POST',
        url: '/api/v1/projects/prj_a/quotas',
        headers: authHeader(PROJECT_ADMIN),
        payload: {
          scopeType: 'user',
          scopeId: 'usr_dev',
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          window: 'day',
          mode: 'hard',
          limitUsd: '10',
        },
      });
      expect(okSubLimit.statusCode).toBe(201);

      // Raising own project ceiling is forbidden.
      const deniedCeiling = await app.inject({
        method: 'PUT',
        url: `/api/v1/projects/prj_a/quotas/${prjACeiling.policyId}`,
        headers: authHeader(PROJECT_ADMIN),
        payload: { limitUsd: '500' },
      });
      expect(deniedCeiling.statusCode).toBe(403);
      expect(deniedCeiling.json().error.code).toBe('KB_AUTH_FORBIDDEN');

      // Touching another project is forbidden.
      const deniedCrossProject = await app.inject({
        method: 'POST',
        url: '/api/v1/projects/prj_b/quotas',
        headers: authHeader(PROJECT_ADMIN),
        payload: {
          scopeType: 'user',
          scopeId: 'usr_dev',
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          window: 'day',
          mode: 'hard',
          limitUsd: '10',
        },
      });
      expect(deniedCrossProject.statusCode).toBe(403);
    } finally {
      await app.close();
    }
  });

  it('coalesces duplicate boost-requests, enforces approve/decline/cross-project 403 and stale 409', async () => {
    let clock = Date.UTC(2027, 0, 15, 12, 0, 0);
    const { app, docs, quotaEngine } = await createQuotaTestApp({
      now: () => clock,
      grants: {
        usr_owner: { org: [WILDCARD_PERMISSION] },
        usr_proj_admin: {
          projects: { prj_a: [PERMISSIONS.QUOTAS_READ, PERMISSIONS.QUOTAS_WRITE] },
        },
        usr_dev: {
          projects: { prj_a: [PERMISSIONS.QUOTAS_READ] },
        },
      },
    });

    try {
      const ceiling = await quotaEngine.upsertPolicy({
        installationId: 'inst_1',
        tenantId: 'ten_1',
        projectId: 'prj_a',
        scopeType: 'project',
        scopeId: 'prj_a',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'hard',
        limitCanonical: '10000000000',
      });
      const devHeader = authHeader({
        type: 'user',
        source: 'browser-session',
        assurance: 'browser-operator',
        userId: 'usr_dev',
        namespaceId: 'ten_1',
        projectId: 'prj_a',
        tier: 'pro',
        permissions: [PERMISSIONS.QUOTAS_READ],
      });

      const first = await app.inject({
        method: 'POST',
        url: '/api/v1/projects/prj_a/quotas/boost-requests',
        headers: devHeader,
        payload: { policyId: ceiling.policyId, requestedDeltaUsd: '5', reason: 'Need more' },
      });
      expect(first.statusCode).toBe(201);
      expect(first.json().data.coalesced).toBe(false);
      const reqId = first.json().data.request.requestId as string;

      // Duplicate in same (scopeKey, metric, windowBucketKey) coalesces into 1 row + 1 Activity item.
      const second = await app.inject({
        method: 'POST',
        url: '/api/v1/projects/prj_a/quotas/boost-requests',
        headers: devHeader,
        payload: { policyId: ceiling.policyId, requestedDeltaUsd: '10', reason: 'Still blocked' },
      });
      expect(second.statusCode).toBe(200);
      expect(second.json().data.coalesced).toBe(true);
      expect(second.json().data.request.requestId).toBe(reqId);

      const allRequests = await docs.find(QUOTA_COLLECTIONS.boostRequests, {});
      expect(allRequests).toHaveLength(1);
      const allAlerts = await docs.find(QUOTA_COLLECTIONS.alertOutbox, {});
      expect(allAlerts).toHaveLength(1);

      // Project admin cannot approve own project ceiling boost -> 403.
      const projAdminApprove = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/prj_a/quotas/boost-requests/${reqId}/approve`,
        headers: authHeader(PROJECT_ADMIN),
      });
      expect(projAdminApprove.statusCode).toBe(403);

      // Cross-project approve -> 403.
      const crossApprove = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/prj_b/quotas/boost-requests/${reqId}/approve`,
        headers: authHeader(TENANT_OWNER),
      });
      expect(crossApprove.statusCode).toBe(403);

      // Tenant owner approves -> 200.
      const ownerApprove = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/prj_a/quotas/boost-requests/${reqId}/approve`,
        headers: authHeader(TENANT_OWNER),
      });
      expect(ownerApprove.statusCode).toBe(200);
      expect(ownerApprove.json().data.request.status).toBe('approved');

      // Already-resolved request -> 409 KB_QUOTA_BOOST_REQUEST_STALE.
      const staleAgain = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/prj_a/quotas/boost-requests/${reqId}/decline`,
        headers: authHeader(TENANT_OWNER),
      });
      expect(staleAgain.statusCode).toBe(409);
      expect(staleAgain.json().error.code).toBe('KB_QUOTA_BOOST_REQUEST_STALE');

      // Expired window -> 409 KB_QUOTA_BOOST_REQUEST_STALE.
      clock += 2 * 86_400_000;
      const newReq = await app.inject({
        method: 'POST',
        url: '/api/v1/projects/prj_a/quotas/boost-requests',
        headers: devHeader,
        payload: { policyId: ceiling.policyId, requestedDeltaUsd: '2', reason: 'Day 2' },
      });
      expect(newReq.statusCode).toBe(201);
      const expiredReqId = newReq.json().data.request.requestId as string;
      clock += 2 * 86_400_000; // jump past UTC day reset
      const expiredApprove = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/prj_a/quotas/boost-requests/${expiredReqId}/approve`,
        headers: authHeader(TENANT_OWNER),
      });
      expect(expiredApprove.statusCode).toBe(409);
      expect(expiredApprove.json().error.code).toBe('KB_QUOTA_BOOST_REQUEST_STALE');
    } finally {
      await app.close();
    }
  });

  it('enforces effective PDP permission matrix on storage-breakdown and storage-prefixes', async () => {
    const deleteSpy = vi.fn(async ({ prefixes }: { prefixes: readonly string[] }) => ({
      deletedPrefixes: [...prefixes],
      reclaimedBytes: '2048',
    }));
    const { app } = await createQuotaTestApp({
      grants: {
        usr_viewer: { projects: { prj_a: [PERMISSIONS.PROJECTS_READ] } },
        usr_dev: { projects: { prj_a: [PERMISSIONS.PROJECTS_READ, PERMISSIONS.PROJECTS_WRITE] } },
        usr_qwrite_only: { projects: { prj_a: [PERMISSIONS.QUOTAS_WRITE] } },
        usr_qrw_no_pwrite: {
          projects: { prj_a: [PERMISSIONS.QUOTAS_READ, PERMISSIONS.QUOTAS_WRITE] },
        },
      },
      storageBreakdownProvider: async () => ({
        prefixes: [{ prefix: 'runs/', objectCount: 4, bytes: '2048' }],
        totalBytes: '2048',
      }),
      storageDeletePrefixes: deleteSpy,
    });

    const userHeader = (userId: string) =>
      authHeader({
        type: 'user',
        source: 'browser-session',
        assurance: 'browser-operator',
        userId,
        namespaceId: 'ten_1',
        projectId: 'prj_a',
        tier: 'pro',
        permissions: [],
      });

    try {
      // viewer: can view breakdown, CANNOT delete prefixes.
      const viewerGet = await app.inject({
        method: 'GET',
        url: '/api/v1/projects/prj_a/quotas/storage-breakdown',
        headers: userHeader('usr_viewer'),
      });
      expect(viewerGet.statusCode).toBe(200);
      expect(viewerGet.json().data.canDeletePrefixes).toBe(false);
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: '/api/v1/projects/prj_a/quotas/storage-prefixes',
            headers: userHeader('usr_viewer'),
            payload: { prefixes: ['runs/'] },
          })
        ).statusCode,
      ).toBe(403);

      // quotas:write-only: denied both breakdown AND delete.
      expect(
        (
          await app.inject({
            method: 'GET',
            url: '/api/v1/projects/prj_a/quotas/storage-breakdown',
            headers: userHeader('usr_qwrite_only'),
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: '/api/v1/projects/prj_a/quotas/storage-prefixes',
            headers: userHeader('usr_qwrite_only'),
            payload: { prefixes: ['runs/'] },
          })
        ).statusCode,
      ).toBe(403);

      // quotas:read + quotas:write WITHOUT projects:write: view OK, delete 403.
      const qrwGet = await app.inject({
        method: 'GET',
        url: '/api/v1/projects/prj_a/quotas/storage-breakdown',
        headers: userHeader('usr_qrw_no_pwrite'),
      });
      expect(qrwGet.statusCode).toBe(200);
      expect(qrwGet.json().data.canDeletePrefixes).toBe(false);
      expect(
        (
          await app.inject({
            method: 'DELETE',
            url: '/api/v1/projects/prj_a/quotas/storage-prefixes',
            headers: userHeader('usr_qrw_no_pwrite'),
            payload: { prefixes: ['runs/'] },
          })
        ).statusCode,
      ).toBe(403);

      // developer (projects:write): view OK with canDeletePrefixes=true, delete 200.
      const devGet = await app.inject({
        method: 'GET',
        url: '/api/v1/projects/prj_a/quotas/storage-breakdown',
        headers: userHeader('usr_dev'),
      });
      expect(devGet.statusCode).toBe(200);
      expect(devGet.json().data.canDeletePrefixes).toBe(true);
      const devDel = await app.inject({
        method: 'DELETE',
        url: '/api/v1/projects/prj_a/quotas/storage-prefixes',
        headers: userHeader('usr_dev'),
        payload: { prefixes: ['runs/'] },
      });
      expect(devDel.statusCode).toBe(200);
      expect(deleteSpy).toHaveBeenCalledTimes(1);
    } finally {
      await app.close();
    }
  });

  it('redacts company USD amounts into qualitative parentHealth on GET /api/v1/account/quotas', async () => {
    const { app, quotaEngine } = await createQuotaTestApp({
      grants: {
        usr_alice: { projects: { prj_a: [PERMISSIONS.PROJECTS_READ] } },
      },
    });
    try {
      // Tenant ceiling $100 (company USD — must NEVER leak to user).
      await quotaEngine.upsertPolicy({
        installationId: 'inst_1',
        tenantId: 'ten_1',
        projectId: '_org',
        scopeType: 'tenant',
        scopeId: 'ten_1',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'calendar_month',
        mode: 'hard',
        limitCanonical: '100000000000',
      });
      // Own user ceiling $10.
      await quotaEngine.upsertPolicy({
        installationId: 'inst_1',
        tenantId: 'ten_1',
        projectId: 'prj_a',
        scopeType: 'user',
        scopeId: 'usr_alice',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        window: 'day',
        mode: 'hard',
        limitCanonical: '10000000000',
      });

      const res = await app.inject({
        method: 'GET',
        url: '/api/v1/account/quotas?projectId=prj_a',
        headers: authHeader({
          type: 'user',
          source: 'browser-session',
          assurance: 'browser-operator',
          userId: 'usr_alice',
          namespaceId: 'ten_1',
          tier: 'pro',
          permissions: [],
        }),
      });
      expect(res.statusCode).toBe(200);
      const body = res.json().data;
      expect(body.parentHealth).toBe('healthy');
      expect(body.items).toHaveLength(1);
      expect(body.items[0].scopeType).toBe('user');
      expect(body.items[0].effectiveLimit).toBe('10000000000');
      expect(JSON.stringify(body)).not.toContain('100000000000');
    } finally {
      await app.close();
    }
  });

  it('keeps policyRevision strictly monotonic across preset apply and undo', async () => {
    const { app } = await createQuotaTestApp({
      grants: { usr_owner: { org: [WILDCARD_PERMISSION] } },
    });

    try {
      const initial = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/quotas',
        headers: authHeader(TENANT_OWNER),
        payload: {
          scopeType: 'tenant',
          scopeId: 'ten_1',
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          window: 'calendar_month',
          mode: 'warn',
          limitUsd: '42',
        },
      });
      expect(initial.statusCode).toBe(201);
      const rev1 = initial.json().data.policy.revision as number;

      const applied = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/quotas/presets/balanced-team',
        headers: authHeader(TENANT_OWNER),
      });
      expect(applied.statusCode).toBe(200);
      const rev2 = applied.json().data.policyRevision as number;
      expect(rev2).toBeGreaterThan(rev1);

      const undone = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/quotas/undo',
        headers: authHeader(TENANT_OWNER),
      });
      expect(undone.statusCode).toBe(200);
      const rev3 = undone.json().data.policyRevision as number;
      expect(rev3).toBeGreaterThan(rev2);

      const restoredTenant = (
        undone.json().data.restoredPolicies as QuotaPolicyRecord[]
      ).find((p) => p.scopeType === 'tenant');
      expect(restoredTenant?.limitCanonical).toBe('42000000000');
    } finally {
      await app.close();
    }
  });

  it('distinguishes empty backtest history from $0 observed spend', async () => {
    const nowMs = Date.UTC(2027, 0, 15, 12, 0, 0);
    const { app, docs } = await createQuotaTestApp({
      now: () => nowMs,
      grants: { usr_owner: { org: [WILDCARD_PERMISSION] } },
    });

    try {
      const empty = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/quotas/backtest?metric=ai.cost_nano_usd&limit=10&window=day',
        headers: authHeader(TENANT_OWNER),
      });
      expect(empty.statusCode).toBe(200);
      expect(empty.json().data.hasHistory).toBe(false);
      expect(empty.json().data.peak).toBeNull();
      expect(empty.json().data.pricedCoveragePct).toBeNull();

      await docs.insertOne<QuotaUsageReceiptRecord>(QUOTA_COLLECTIONS.usageReceipts, {
        receiptId: 'rcp_zero',
        reservationId: 'res_zero',
        operationId: 'op_zero',
        installationId: 'inst_1',
        tenantId: 'ten_1',
        projectId: 'prj_a',
        subjectKind: 'user',
        subjectId: 'usr_a',
        resource: 'llm',
        metric: 'ai.cost_nano_usd',
        pricingSource: 'provider',
        pricingRevision: 'v1',
        usageStatus: 'verified',
        pricingMismatch: false,
        heldFemto: '0',
        settledFemto: '0',
        overageFemto: '0',
        totalChargedFemto: '0',
        correctionEpoch: 0,
        allocationSnapshots: [],
        appliedCorrectionIds: [],
        expiresAtMs: nowMs + 86_400_000,
      });

      const zeroObs = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/quotas/backtest?metric=ai.cost_nano_usd&limit=10&window=day',
        headers: authHeader(TENANT_OWNER),
      });
      expect(zeroObs.statusCode).toBe(200);
      expect(zeroObs.json().data.hasHistory).toBe(true);
      expect(zeroObs.json().data.peak).toBe('0');
      expect(zeroObs.json().data.average).toBe('0');
      expect(zeroObs.json().data.pricedCoveragePct).toBe(100);
    } finally {
      await app.close();
    }
  });

  it('POST /auth/apps enforces quotas:write, rolls back atomically on invalid/failing initialQuotas, and enriches GET /auth/apps', async () => {
    const docs = new InMemoryDocumentDatabase();
    const kv = new InMemoryKVStore();
    const now = () => Date.UTC(2027, 0, 15, 12, 0, 0);
    const authAudit = new PlatformAuditStore(docs, now);
    const platformApps = new PlatformAppsStore(docs, now);
    const quotaEngine = new QuotaGovernanceEngine({ docs, kv, now });
    await quotaEngine.ensureCollections();

    const pdp = createMockPdp({
      usr_settings_only: { org: [PERMISSIONS.PLATFORM_SETTINGS_READ, PERMISSIONS.PLATFORM_SETTINGS_WRITE] },
      usr_full_admin: {
        org: [
          PERMISSIONS.PLATFORM_SETTINGS_READ,
          PERMISSIONS.PLATFORM_SETTINGS_WRITE,
          PERMISSIONS.QUOTAS_WRITE,
        ],
      },
    });

    const app = Fastify({ logger: false });
    await app.register(fastifyCookie);
    app.addHook('onRequest', async (request) => {
      const userId = String(request.headers['x-test-user'] ?? '');
      if (userId) {
        request.authContext = {
          type: 'user',
          source: 'browser-session',
          assurance: 'browser-operator',
          userId,
          namespaceId: 'ten_1',
          tier: 'pro',
          permissions: [],
        };
        request.userAuthContext = {
          userId,
          tenantId: 'ten_1',
          email: `${userId}@example.com`,
          role: 'admin',
          sessionId: 'sess_1',
          source: 'browser-session',
        } as unknown as typeof request.userAuthContext;
      }
    });

    registerUserAuthRoutes(app, {
      localMode: false,
      userAuthService: {} as UserAuthServiceForRoutes,
      users: {} as UsersStore,
      memberships: {} as MembershipsStore,
      sessions: {} as SessionsStore,
      apiTokens: {} as ApiTokensStore,
      platformApps,
      invites: {} as InvitesStore,
      authAudit,
      providers: new ProviderRegistry(),
      pdp: pdp as IPolicyDecisionPoint,
      tenantResolver: {} as TenantResolver,
      bootstrapTenantId: 'ten_1',
      cookieOpts: { cookieSecure: false },
      accessTtlSec: 900,
      refreshTtlSec: 86400,
      inviteTtlMs: 86400000,
      jwtConfig: { secret: 'test-secret-test-secret-test-secret' },
      docs,
      kv,
      quotaEngine,
      installationId: 'inst_1',
    });
    await app.ready();

    try {
      // Missing quotas:write -> 403 + durable denied audit + 0 apps created.
      const forbidden = await app.inject({
        method: 'POST',
        url: '/auth/apps',
        headers: { 'x-test-user': 'usr_settings_only' },
        payload: {
          name: 'Blocked App',
          permissions: {},
          initialQuotas: [
            {
              resource: 'llm',
              metric: 'ai.cost_nano_usd',
              window: 'day',
              mode: 'hard',
              limitUsd: '25',
            },
          ],
        },
      });
      expect(forbidden.statusCode).toBe(403);
      expect(await platformApps.listByTenant('ten_1')).toHaveLength(0);

      // Invalid initialQuotas -> 400 + 0 apps created.
      const invalid = await app.inject({
        method: 'POST',
        url: '/auth/apps',
        headers: { 'x-test-user': 'usr_full_admin' },
        payload: {
          name: 'Invalid Cap App',
          permissions: {},
          initialQuotas: [
            {
              resource: 'llm',
              metric: 'ai.cost_nano_usd',
              window: 'day',
              mode: 'hard',
              limitCanonical: '-500',
            },
          ],
        },
      });
      expect(invalid.statusCode).toBe(400);
      expect(await platformApps.listByTenant('ten_1')).toHaveLength(0);

      // Valid atomic creation -> 201 + app + quota policy created together.
      const created = await app.inject({
        method: 'POST',
        url: '/auth/apps',
        headers: { 'x-test-user': 'usr_full_admin' },
        payload: {
          name: 'Capped App',
          projectId: 'prj_a',
          permissions: {},
          initialQuotas: [
            {
              resource: 'llm',
              metric: 'ai.cost_nano_usd',
              window: 'day',
              mode: 'hard',
              limitUsd: '25',
            },
          ],
        },
      });
      expect(created.statusCode).toBe(201);
      expect(created.json().data.initialQuotas).toHaveLength(1);

      // GET /auth/apps ensures quota collections exist and returns quotaSummary readout.
      const ensureCollectionsSpy = vi.spyOn(quotaEngine, 'ensureCollections');
      const list = await app.inject({
        method: 'GET',
        url: '/auth/apps',
        headers: { 'x-test-user': 'usr_full_admin' },
      });
      expect(list.statusCode).toBe(200);
      expect(ensureCollectionsSpy).toHaveBeenCalledTimes(1);
      expect(list.json().data.apps[0].quotaSummary.caps).toHaveLength(1);
      expect(list.json().data.apps[0].quotaSummary.caps[0].effectiveLimit).toBe('25000000000');
      ensureCollectionsSpy.mockRestore();

      // Simulate mid-transaction DB failure when inserting quota_policies:
      // platform_apps insert MUST roll back leaving 0 new uncapped apps!
      const origTx = docs.transaction.bind(docs);
      const txSpy = vi.spyOn(docs, 'transaction').mockImplementationOnce(async (fn) =>
        origTx(async (tx) => {
          const origInsert = tx.insertOne.bind(tx);
          tx.insertOne = async (col, doc) => {
            if (col === QUOTA_COLLECTIONS.policies) {
              throw new Error('simulated_quota_insert_failure');
            }
            return origInsert(col, doc);
          };
          return fn(tx);
        }),
      );

      const failedTx = await app.inject({
        method: 'POST',
        url: '/auth/apps',
        headers: { 'x-test-user': 'usr_full_admin' },
        payload: {
          name: 'Should Rollback App',
          permissions: {},
          initialQuotas: [
            {
              resource: 'llm',
              metric: 'ai.cost_nano_usd',
              window: 'day',
              mode: 'hard',
              limitUsd: '10',
            },
          ],
        },
      });
      expect(failedTx.statusCode).toBe(500);
      expect(txSpy).toHaveBeenCalledTimes(1);
      expect(await platformApps.listByTenant('ten_1')).toHaveLength(1);
    } finally {
      await app.close();
    }
  });

  it('dispatches alert outbox per-channel with deterministic alertDeliveryId, skipped_no_channel, and zero ops Telegram spam for user alerts', async () => {
    const docs = new InMemoryDocumentDatabase();
    const nowMs = Date.UTC(2027, 0, 15, 12, 0, 0);
    const authAudit = new PlatformAuditStore(docs, () => nowMs);
    const activities: QuotaActivityItem[] = [];
    const notifications: Array<Omit<NotificationEvent, 'id' | 'emittedAt'> & { source?: string }> = [];

    const notifier: INotifier = {
      async notify(event) {
        notifications.push(event);
      },
      subscribe() {
        return () => {};
      },
    };

    const worker = new QuotaAlertOutboxWorker({
      docs,
      authAudit,
      activitySink: {
        async deliver(item) {
          activities.push(item);
          return { status: 'delivered' };
        },
      },
      notifier,
      hasConfiguredNotifierChannel: true,
      now: () => nowMs,
    });

    const projectScopeKey = buildScopeKey({
      installationId: 'inst_1',
      tenantId: 'ten_1',
      projectId: 'prj_a',
      scopeType: 'project',
      scopeId: 'prj_a',
    });
    const userScopeKey = buildScopeKey({
      installationId: 'inst_1',
      tenantId: 'ten_1',
      projectId: 'prj_a',
      scopeType: 'user',
      scopeId: 'usr_alice',
    });

    await docs.insertOne<QuotaAlertOutboxRecord>(QUOTA_COLLECTIONS.alertOutbox, {
      alertId: 'alt_prj',
      eventName: 'quota.threshold_crossed',
      severity: 'warning',
      installationId: 'inst_1',
      tenantId: 'ten_1',
      projectId: 'prj_a',
      scopeKey: projectScopeKey,
      summary: 'Project prj_a hit 80%',
      windowBucketKey: buildUtcWindowBucketKey('day', nowMs),
      channels: {
        audit: { alertDeliveryId: 'alt_prj:audit', status: 'pending', attempts: 0 },
        activity: { alertDeliveryId: 'alt_prj:activity', status: 'pending', attempts: 0 },
        notifier: { alertDeliveryId: 'alt_prj:notifier', status: 'pending', attempts: 0 },
      },
      occurredAtMs: nowMs,
    });

    await docs.insertOne<QuotaAlertOutboxRecord>(QUOTA_COLLECTIONS.alertOutbox, {
      alertId: 'alt_user',
      eventName: 'quota.exhausted',
      severity: 'critical',
      installationId: 'inst_1',
      tenantId: 'ten_1',
      projectId: 'prj_a',
      scopeKey: userScopeKey,
      summary: 'User usr_alice exhausted personal cap',
      windowBucketKey: buildUtcWindowBucketKey('day', nowMs),
      channels: {
        audit: { alertDeliveryId: 'alt_user:audit', status: 'pending', attempts: 0 },
        activity: { alertDeliveryId: 'alt_user:activity', status: 'pending', attempts: 0 },
        notifier: { alertDeliveryId: 'alt_user:notifier', status: 'pending', attempts: 0 },
      },
      occurredAtMs: nowMs,
    });

    const firstPass = await worker.dispatchPending();
    expect(firstPass.delivered).toBe(5);
    expect(firstPass.skippedNoChannel).toBe(1); // user notifier skipped!

    // Project activity links to /projects/:projectId/access?tab=quotas.
    const prjActivity = activities.find((a) => a.alertId === 'alt_prj');
    expect(prjActivity?.audience).toBe('project-admin');
    expect(prjActivity?.link).toBe('/projects/prj_a/access?tab=quotas');

    // User activity stays in personal session ONLY; ZERO ops notifier calls!
    const userActivity = activities.find((a) => a.alertId === 'alt_user');
    expect(userActivity?.audience).toBe('user-session');
    expect(userActivity?.targetUserId).toBe('usr_alice');
    expect(notifications).toHaveLength(1);
    expect(notifications[0]?.metadata?.fundingClass).toBe('platform_system');
    expect(notifications[0]?.metadata?.alertDeliveryId).toBe('alt_prj:notifier');

    // Re-running dispatch is idempotent (0 duplicate sends).
    const secondPass = await worker.dispatchPending();
    expect(secondPass.delivered).toBe(0);
    expect(secondPass.alreadyAcked).toBe(6);
    expect(notifications).toHaveLength(1);

    // Worker with NO notifier channel records honest skipped_no_channel.
    const noChannelWorker = new QuotaAlertOutboxWorker({
      docs,
      now: () => nowMs,
    });
    await docs.insertOne<QuotaAlertOutboxRecord>(QUOTA_COLLECTIONS.alertOutbox, {
      alertId: 'alt_no_ch',
      eventName: 'quota.threshold_crossed',
      severity: 'info',
      installationId: 'inst_1',
      tenantId: 'ten_1',
      projectId: '_org',
      scopeKey: buildScopeKey({
        installationId: 'inst_1',
        tenantId: 'ten_1',
        projectId: '_org',
        scopeType: 'tenant',
        scopeId: 'ten_1',
      }),
      summary: 'Tenant hit 50%',
      channels: {
        notifier: { alertDeliveryId: 'alt_no_ch:notifier', status: 'pending', attempts: 0 },
      },
      occurredAtMs: nowMs,
    });
    const resNoCh = await noChannelWorker.dispatchPending();
    expect(resNoCh.skippedNoChannel).toBe(1);
    const saved = (
      await docs.find<QuotaAlertOutboxRecord>(QUOTA_COLLECTIONS.alertOutbox, {
        alertId: 'alt_no_ch',
      })
    )[0];
    expect(saved?.channels.notifier?.status).toBe('skipped_no_channel');

    // Failing notifier persists failed status with attempts and lastError.
    const failingWorker = new QuotaAlertOutboxWorker({
      docs,
      notifier: {
        async notify() {
          throw new Error('telegram_503');
        },
        subscribe() {
          return () => {};
        },
      },
      hasConfiguredNotifierChannel: true,
      now: () => nowMs,
    });
    await docs.insertOne<QuotaAlertOutboxRecord>(QUOTA_COLLECTIONS.alertOutbox, {
      alertId: 'alt_fail',
      eventName: 'quota.exhausted',
      severity: 'critical',
      installationId: 'inst_1',
      tenantId: 'ten_1',
      projectId: '_org',
      scopeKey: buildScopeKey({
        installationId: 'inst_1',
        tenantId: 'ten_1',
        projectId: '_org',
        scopeType: 'tenant',
        scopeId: 'ten_1',
      }),
      summary: 'Tenant hit 100%',
      channels: {
        notifier: { alertDeliveryId: 'alt_fail:notifier', status: 'pending', attempts: 0 },
      },
      occurredAtMs: nowMs,
    });
    const failRes = await failingWorker.dispatchPending();
    expect(failRes.failed).toBe(1);
    const failedDoc = (
      await docs.find<QuotaAlertOutboxRecord>(QUOTA_COLLECTIONS.alertOutbox, {
        alertId: 'alt_fail',
      })
    )[0];
    expect(failedDoc?.channels.notifier?.status).toBe('failed');
    expect(failedDoc?.channels.notifier?.attempts).toBe(1);
    expect(failedDoc?.channels.notifier?.lastError).toBe('telegram_503');
  });

  it('computes user quota override summaries and resolves human entityLabels in admin/project quota responses', async () => {
    const fixedNow = Date.UTC(2027, 0, 15, 12, 0, 0);
    const { app, docs } = await createQuotaTestApp({
      grants: {
        usr_owner: { org: [WILDCARD_PERMISSION] },
      },
      now: () => fixedNow,
    });

    try {
      await docs.insertOne<BaseDocument & { userId: string; tenantId: string; email: string }>(
        'users',
        { userId: 'usr_dev', tenantId: 'ten_1', email: 'dev@acme.test' },
      );
      await docs.insertOne<BaseDocument & { userId: string; tenantId: string; email: string }>(
        'users',
        { userId: 'usr_plain', tenantId: 'ten_1', email: 'plain@acme.test' },
      );
      await docs.insertOne<BaseDocument & { appId: string; tenantId: string; name: string }>(
        'platform_apps',
        { appId: 'app_ci_1', tenantId: 'ten_1', name: 'ci-deploy-bot' },
      );

      // Healthy user override ($10/day)
      const userPolicyRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/quotas',
        headers: authHeader(TENANT_OWNER),
        payload: {
          scopeType: 'user',
          scopeId: 'usr_dev',
          projectId: 'prj_a',
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          window: 'day',
          mode: 'hard',
          limitUsd: '10',
        },
      });
      expect(userPolicyRes.statusCode).toBe(201);

      // Exhausted user override ($0/day)
      const exhaustedRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/quotas',
        headers: authHeader(TENANT_OWNER),
        payload: {
          scopeType: 'user',
          scopeId: 'usr_capped',
          projectId: 'prj_a',
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          window: 'day',
          mode: 'hard',
          limitUsd: '0',
        },
      });
      expect(exhaustedRes.statusCode).toBe(201);

      // App override
      const appPolicyRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/quotas',
        headers: authHeader(TENANT_OWNER),
        payload: {
          scopeType: 'app',
          scopeId: 'app_ci_1',
          projectId: 'prj_a',
          resource: 'llm',
          metric: 'llm.rpm',
          window: 'minute',
          mode: 'hard',
          limitCanonical: '60',
        },
      });
      expect(appPolicyRes.statusCode).toBe(201);

      const summaries = await computeUserQuotaSummaries(
        docs,
        'inst_1',
        'ten_1',
        ['usr_dev', 'usr_plain', 'usr_capped'],
        fixedNow,
      );
      expect(summaries.get('usr_dev')).toEqual({ hasOverride: true, health: 'healthy' });
      expect(summaries.get('usr_capped')).toEqual({ hasOverride: true, health: 'exhausted' });
      expect(summaries.has('usr_plain')).toBe(false);

      const adminRes = await app.inject({
        method: 'GET',
        url: '/api/v1/admin/quotas',
        headers: authHeader(TENANT_OWNER),
      });
      expect(adminRes.statusCode).toBe(200);
      const adminBody = adminRes.json<{ data: { entityLabels?: Record<string, string> } }>();
      expect(adminBody.data.entityLabels?.usr_dev).toBe('dev@acme.test');
      expect(adminBody.data.entityLabels?.app_ci_1).toBe('ci-deploy-bot');

      const projectRes = await app.inject({
        method: 'GET',
        url: '/api/v1/projects/prj_a/quotas',
        headers: authHeader(TENANT_OWNER),
      });
      expect(projectRes.statusCode).toBe(200);
      const projectBody = projectRes.json<{ data: { entityLabels?: Record<string, string> } }>();
      expect(projectBody.data.entityLabels?.usr_dev).toBe('dev@acme.test');
      expect(projectBody.data.entityLabels?.app_ci_1).toBe('ci-deploy-bot');
    } finally {
      await app.close();
    }
  });

  // case: S-501.6, S-501.11, S-503.10, S-499.2, S-502.1
  it('derives resource from metric, rejects mismatched resource and per-user vectorStore.stored_vectors, checks operator auth before validation, and splits created vs updated audit events', async () => {
    const fixedNow = Date.UTC(2027, 0, 15, 12, 0, 0);
    const { app, docs } = await createQuotaTestApp({
      multiTenant: true,
      installationOperatorIds: ['usr_inst_op'],
      grants: {
        usr_owner: { org: [WILDCARD_PERMISSION] },
      },
      now: () => fixedNow,
    });

    try {
      // Non-operator submitting malformed installation policy must receive 403, not 400.
      const unauthInstall = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/quotas',
        headers: authHeader(TENANT_OWNER),
        payload: { scopeType: 'installation', metric: 'invalid.metric' },
      });
      expect(unauthInstall.statusCode).toBe(403);

      // Mismatched resource is rejected with 400.
      const mismatch = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/quotas',
        headers: authHeader(TENANT_OWNER),
        payload: {
          scopeType: 'tenant',
          resource: 'storage',
          metric: 'llm.rpm',
          window: 'minute',
          mode: 'hard',
          limitCanonical: '10',
        },
      });
      expect(mismatch.statusCode).toBe(400);

      // vectorStore.stored_vectors is rejected on user and user_default scopes (S-502.1).
      for (const scopeType of ['user', 'user_default'] as const) {
        const forbiddenMetric = await app.inject({
          method: 'POST',
          url: '/api/v1/admin/quotas',
          headers: authHeader(TENANT_OWNER),
          payload: {
            scopeType,
            scopeId: scopeType === 'user' ? 'usr_dev' : '_default',
            metric: 'vectorStore.stored_vectors',
            window: 'gauge',
            mode: 'hard',
            limitCanonical: '100',
          },
        });
        expect(forbiddenMetric.statusCode).toBe(400);
        expect(forbiddenMetric.json<{ error: { message: string } }>().error.message)
          .toContain('cannot be configured on per-user scopes');
      }

      // Omitting resource derives canonical resource from metric; emits created then updated audit events (S-499.2).
      const createdRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/quotas',
        headers: authHeader(TENANT_OWNER),
        payload: {
          scopeType: 'tenant',
          metric: 'ai.cost_nano_usd',
          window: 'calendar_month',
          mode: 'hard',
          limitUsd: '25',
        },
      });
      expect(createdRes.statusCode).toBe(201);
      expect(createdRes.json<{ data: { policy: QuotaPolicyRecord } }>().data.policy.resource).toBe('llm');

      const updatedRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/quotas',
        headers: authHeader(TENANT_OWNER),
        payload: {
          scopeType: 'tenant',
          metric: 'ai.cost_nano_usd',
          window: 'calendar_month',
          mode: 'hard',
          limitUsd: '50',
        },
      });
      expect(updatedRes.statusCode).toBe(201);

      const audits = await docs.find<TestAuditLogDoc>(PLATFORM_AUDIT_COLLECTION, {});
      const policyEvents = audits
        .map((a) => a.fields.event)
        .filter((e) => e === 'quota.policy.created' || e === 'quota.policy.updated');
      expect(policyEvents).toEqual(['quota.policy.created', 'quota.policy.updated']);
    } finally {
      await app.close();
    }
  });

  it('returns policyId, resetGeneration, and balance from admin and project reset-window routes', async () => {
    const fixedNow = Date.UTC(2027, 0, 15, 12, 0, 0);
    const { app } = await createQuotaTestApp({
      grants: {
        usr_owner: { org: [WILDCARD_PERMISSION] },
      },
      now: () => fixedNow,
    });

    try {
      const createRes = await app.inject({
        method: 'POST',
        url: '/api/v1/admin/quotas',
        headers: authHeader(TENANT_OWNER),
        payload: {
          scopeType: 'user',
          scopeId: 'usr_dev',
          projectId: 'prj_a',
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          window: 'day',
          mode: 'hard',
          limitUsd: '10',
        },
      });
      expect(createRes.statusCode).toBe(201);
      const { policy } = createRes.json<{ data: { policy: QuotaPolicyRecord } }>().data;

      const adminReset = await app.inject({
        method: 'POST',
        url: `/api/v1/admin/quotas/${policy.policyId}/reset-window`,
        headers: authHeader(TENANT_OWNER),
        payload: { reason: 'unit_test_admin_reset' },
      });
      expect(adminReset.statusCode).toBe(200);
      const adminBody = adminReset.json<{
        ok: boolean;
        data: { policyId: string; resetGeneration: number; balance: { resetGeneration: number } };
      }>();
      expect(adminBody.ok).toBe(true);
      expect(adminBody.data.policyId).toBe(policy.policyId);
      expect(adminBody.data.resetGeneration).toBe(adminBody.data.balance.resetGeneration);

      const projectReset = await app.inject({
        method: 'POST',
        url: `/api/v1/projects/prj_a/quotas/${policy.policyId}/reset-window`,
        headers: authHeader(TENANT_OWNER),
        payload: { reason: 'unit_test_project_reset' },
      });
      expect(projectReset.statusCode).toBe(200);
      const projectBody = projectReset.json<{
        ok: boolean;
        data: { policyId: string; resetGeneration: number; balance: { resetGeneration: number } };
      }>();
      expect(projectBody.ok).toBe(true);
      expect(projectBody.data.policyId).toBe(policy.policyId);
      expect(projectBody.data.resetGeneration).toBe(projectBody.data.balance.resetGeneration);
      expect(projectBody.data.resetGeneration).toBeGreaterThan(adminBody.data.resetGeneration);
    } finally {
      await app.close();
    }
  });
});
