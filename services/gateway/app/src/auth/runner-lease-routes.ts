/**
 * @module @kb-labs/gateway-app/auth/runner-lease-routes
 *
 * Internal endpoints issuing and revoking single-project, TTL-bounded,
 * least-privilege `kbl_pat_*` leases for external CLI agent runners (`ADR-0077`, `S-508.4`–`S-508.5`).
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  PERMISSIONS,
  WILDCARD_PERMISSION,
  permissionSetAllows,
  type HumanPrincipal,
  type LocalPrincipal,
} from '@kb-labs/core-contracts';
import { createErrorEnvelope, type IDocumentDatabase } from '@kb-labs/core-platform';
import {
  ORG_ONLY_PLATFORM_PERMISSIONS,
  isValidProjectId,
  runInDocumentTransaction,
  type ApiTokensStore,
  type IPolicyDecisionPoint,
  type PolicyRevisionsStore,
  type RbacPluginCatalogStore,
  type SecurityAuditStore,
  type SessionsStore,
  type UnifiedPolicyDecisionPoint,
  type UsersStore,
} from '@kb-labs/gateway-auth';

export const RUNNER_LEASE_DEFAULT_TTL_MS = 15 * 60 * 1000;
export const RUNNER_LEASE_MIN_TTL_MS = 60 * 1000;
export const RUNNER_LEASE_MAX_TTL_MS = 60 * 60 * 1000;
export const RUNNER_LEASE_ENV_VAR = 'KB_MCP_TOKEN';

const ALLOWED_BACKEND_IDS = new Set(['agy', 'codex', 'claude', 'gemini']);
const ALLOWED_PRINCIPAL_KINDS = new Set(['human', 'local']);
const ALLOWED_EXECUTION_SCOPES = new Set(['all', 'dev', 'read-only']);
const IAM_OR_CREDENTIAL_PREFIXES = ['users:', 'roles:', 'invites:', 'tokens:', 'auth:', 'iam:'];
const ISSUE_PERMISSION = 'agent:runner-lease:issue';
const REVOKE_PERMISSION = 'agent:runner-lease:revoke';
const EXTRA_NON_DELEGABLE_PERMISSIONS: ReadonlySet<string> = new Set([
  PERMISSIONS.ACCOUNT_READ,
  PERMISSIONS.ACCOUNT_WRITE,
  'project:members:manage',
  'project:automations:manage',
]);

/** Canonical platform permissions permitted in `read-only` execution scope (fail-closed allowlist). */
const READ_ONLY_PLATFORM_PERMISSIONS: ReadonlySet<string> = new Set([
  PERMISSIONS.PROJECTS_READ,
  PERMISSIONS.PROJECT_LOG_SUMMARY_READ,
  PERMISSIONS.PLUGINS_READ,
  PERMISSIONS.MARKETPLACE_READ,
  PERMISSIONS.WORKFLOWS_READ,
  PERMISSIONS.ANALYTICS_READ,
  PERMISSIONS.ACTIVITY_READ,
  PERMISSIONS.ACTIVITY_SUBSCRIBE,
  PERMISSIONS.AUDIT_READ,
  PERMISSIONS.LOGS_READ,
  PERMISSIONS.QUOTAS_READ,
]);

/** Platform/plugin permissions stripped in `dev` scope to match `access-profile.ts`. */
const DEV_DENIED_PERMISSIONS: ReadonlySet<string> = new Set([
  PERMISSIONS.PLUGINS_WRITE,
  PERMISSIONS.PLATFORM_SETTINGS_WRITE,
  'plugin:@kb-labs/agents:mcp-manage',
]);

const READ_ONLY_PLUGIN_CAP_SUFFIX_RE = /(?::|-)(?:access|read|list|get|search|view)$/i;
const PLATFORM_PERM_SET: ReadonlySet<string> = new Set(Object.values(PERMISSIONS));

function isUnifiedPdp(pdp: IPolicyDecisionPoint): pdp is UnifiedPolicyDecisionPoint {
  return 'enumerateScopedPermissions' in pdp && typeof pdp.enumerateScopedPermissions === 'function';
}

function isSafeIdentifier(value: unknown, maxLen = 128): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= maxLen && !/[\r\n\0]/.test(value);
}

function isNonDelegablePermission(permission: string): boolean {
  const lower = permission.trim().toLowerCase();
  if (!lower || lower === WILDCARD_PERMISSION || lower.includes('*')) {
    return true;
  }
  if (ORG_ONLY_PLATFORM_PERMISSIONS.has(permission) || EXTRA_NON_DELEGABLE_PERMISSIONS.has(lower)) {
    return true;
  }
  return IAM_OR_CREDENTIAL_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function isPermissionAllowedInScope(permission: string, executionScope: 'all' | 'dev' | 'read-only'): boolean {
  if (executionScope === 'all') {
    return true;
  }
  const lower = permission.toLowerCase();
  if (executionScope === 'dev') {
    if (DEV_DENIED_PERMISSIONS.has(lower) || lower.endsWith(':mcp-manage')) {
      return false;
    }
    return true;
  }
  // read-only: strict fail-closed allowlist for platform permissions & plugin read suffixes.
  if (PLATFORM_PERM_SET.has(permission)) {
    return READ_ONLY_PLATFORM_PERMISSIONS.has(permission);
  }
  if (lower.startsWith('plugin:')) {
    return READ_ONLY_PLUGIN_CAP_SUFFIX_RE.test(lower);
  }
  return false;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function buildIsolatedMcpTokenEnvVar(projectId: string): string {
  return `KB_MCP_TOKEN_${sha256Hex(projectId).slice(0, 8).toUpperCase()}`;
}

function internalSecretMatches(expected: string | undefined, provided: unknown): boolean {
  if (!expected || typeof provided !== 'string' || provided.length === 0) {
    return false;
  }
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  const providedDigest = createHash('sha256').update(provided, 'utf8').digest();
  return timingSafeEqual(expectedDigest, providedDigest);
}

export interface RunnerLeaseRouteDeps {
  readonly internalSecret: string;
  readonly localMode: boolean;
  readonly docs: IDocumentDatabase;
  readonly apiTokens: ApiTokensStore;
  readonly users: UsersStore;
  readonly sessions: Pick<SessionsStore, 'hasActiveFamily'>;
  readonly pdp: IPolicyDecisionPoint;
  readonly securityAudit: SecurityAuditStore;
  readonly policyRevisions: PolicyRevisionsStore;
  readonly rbacPluginCatalog?: RbacPluginCatalogStore;
  readonly projectExists?: (tenantId: string, projectId: string) => Promise<boolean>;
}

/**
 * Audit hook invoked by Gateway's global auth middleware when a request to
 * `/internal/auth/runner-leases*` is rejected before the route handler runs.
 */
export function createRunnerLeaseInternalAuthRejectionAuditor(deps: {
  readonly localMode: boolean;
  readonly bootstrapTenantId?: string;
  readonly securityAudit: SecurityAuditStore;
}) {
  return async (
    request: FastifyRequest,
    routePath: string,
    secretState: 'missing' | 'invalid',
  ): Promise<void> => {
    if (!routePath.startsWith('/internal/auth/runner-leases')) {
      return;
    }
    try {
      await deps.securityAudit.append({
        tenantId: deps.localMode ? 'local' : (deps.bootstrapTenantId?.trim() || 'system'),
        action: 'auth.runner_lease.denied',
        source: 'gateway.runner-lease',
        outcome: 'deny',
        code: 'KB_AUTH_REQUIRED',
        details: {
          reason: 'invalid_internal_secret',
          secretState,
          path: routePath,
        },
      });
    } catch (err) {
      request.log.error(
        {
          event: 'gateway.runner_lease.audit_failed',
          action: 'auth.runner_lease.denied',
          errName: err instanceof Error ? err.name : 'unknown_error',
        },
        'Failed to persist runner lease internal-auth rejection audit event',
      );
    }
  };
}

interface CreateRunnerLeaseBody {
  tenantId?: unknown;
  userId?: unknown;
  projectId?: unknown;
  runId?: unknown;
  backendId?: unknown;
  principalKind?: unknown;
  sessionFamilyId?: unknown;
  simulatedPermissions?: unknown;
  executionScope?: unknown;
  ttlMs?: unknown;
  permissions?: unknown;
}

interface RevokeRunnerLeaseBody {
  tenantId?: unknown;
  userId?: unknown;
  projectId?: unknown;
  runId?: unknown;
}

async function auditLeaseEvent(
  deps: RunnerLeaseRouteDeps,
  request: FastifyRequest,
  input: {
    tenantId: string;
    projectId?: string;
    action: 'auth.runner_lease.issued' | 'auth.runner_lease.denied' | 'auth.runner_lease.revoked';
    actorId?: string;
    credentialId?: string;
    runId?: string;
    outcome: 'allow' | 'deny';
    code?: string;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  try {
    await deps.securityAudit.append({
      tenantId: input.tenantId,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      action: input.action,
      ...(input.actorId ? { actorId: input.actorId } : {}),
      ...(input.credentialId ? { credentialId: input.credentialId, targetId: input.credentialId, targetType: 'runner-lease' } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      source: 'gateway.runner-lease',
      outcome: input.outcome,
      ...(input.code ? { code: input.code } : {}),
      ...(input.details ? { details: input.details } : {}),
    });
  } catch (err) {
    // Never leak tokens; still emit observable structured error logs.
    request.log.error(
      { event: 'gateway.runner_lease.audit_failed', action: input.action, errName: err instanceof Error ? err.name : 'unknown_error' },
      'Failed to persist runner lease security audit event',
    );
  }
}

async function verifyInternalCaller(
  request: FastifyRequest,
  reply: FastifyReply,
  deps: RunnerLeaseRouteDeps,
): Promise<boolean> {
  if (internalSecretMatches(deps.internalSecret, request.headers['x-internal-secret'])) {
    return true;
  }
  await auditLeaseEvent(deps, request, {
    tenantId: deps.localMode ? 'local' : 'system',
    action: 'auth.runner_lease.denied',
    outcome: 'deny',
    code: 'KB_AUTH_REQUIRED',
    details: { reason: 'invalid_internal_secret', path: request.url.split('?', 1)[0] },
  });
  void reply.code(401).send({
    ok: false,
    error: createErrorEnvelope('KB_AUTH_REQUIRED', {
      details: { gatewayUrl: request.url },
      message: 'Internal authentication secret is required.',
      correlationId: String(request.id),
    }),
  });
  return false;
}

async function resolveProjectPermissionUniverse(
  deps: RunnerLeaseRouteDeps,
  tenantId: string,
): Promise<readonly string[]> {
  if (deps.rbacPluginCatalog) {
    const snap = await deps.rbacPluginCatalog.getCatalog(tenantId);
    return snap.projectScopedPermissionIds;
  }
  return Object.values(PERMISSIONS).filter((perm) => !ORG_ONLY_PLATFORM_PERMISSIONS.has(perm));
}

export function registerRunnerLeaseRoutes(
  app: FastifyInstance,
  deps: RunnerLeaseRouteDeps,
): void {
  const realm = deps.localMode ? 'local' : 'secured';

  app.post<{ Body: CreateRunnerLeaseBody }>(
    '/internal/auth/runner-leases',
    { config: { authScope: 'internal-service', ux: 'raw' } },
    async (request, reply) => {
      if (!(await verifyInternalCaller(request, reply, deps))) {
        return;
      }

      if (!deps.projectExists) {
        return reply.code(503).send({
          ok: false,
          error: createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
            message: 'Project verification registry is unavailable for runner leases.',
            correlationId: String(request.id),
          }),
        });
      }

      const body = request.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: 'Request body must be a JSON object.',
            correlationId: String(request.id),
          }),
        });
      }

      if (!isSafeIdentifier(body.tenantId)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'tenantId' },
            message: 'tenantId is required.',
            correlationId: String(request.id),
          }),
        });
      }
      if (!isSafeIdentifier(body.userId)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'userId' },
            message: 'userId is required.',
            correlationId: String(request.id),
          }),
        });
      }
      if (typeof body.projectId !== 'string' || !body.projectId.trim() || !isValidProjectId(body.projectId.trim())) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'projectId' },
            message: 'A single valid projectId is required for runner leases.',
            correlationId: String(request.id),
          }),
        });
      }
      if (!isSafeIdentifier(body.runId)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'runId' },
            message: 'runId is required.',
            correlationId: String(request.id),
          }),
        });
      }
      if (typeof body.backendId !== 'string' || !ALLOWED_BACKEND_IDS.has(body.backendId)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'backendId' },
            message: 'backendId must be an allowlisted external CLI runner.',
            correlationId: String(request.id),
          }),
        });
      }

      const tenantId = body.tenantId.trim();
      const userId = body.userId.trim();
      const projectId = body.projectId.trim();
      const runId = body.runId.trim();
      const backendId = body.backendId;

      const principalKind = body.principalKind === undefined
        ? (deps.localMode ? 'local' : 'human')
        : body.principalKind;
      if (typeof principalKind !== 'string' || !ALLOWED_PRINCIPAL_KINDS.has(principalKind)) {
        await auditLeaseEvent(deps, request, {
          tenantId,
          projectId,
          actorId: userId,
          runId,
          action: 'auth.runner_lease.denied',
          outcome: 'deny',
          code: 'KB_AUTH_FORBIDDEN',
          details: { backendId, reason: 'delegated_principal_forbidden' },
        });
        return reply.code(403).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            details: { permission: ISSUE_PERMISSION },
            message: 'Delegated or machine principals cannot mint ephemeral runner leases.',
            correlationId: String(request.id),
          }),
        });
      }

      const rawScope = body.executionScope === undefined ? 'all' : body.executionScope;
      if (typeof rawScope !== 'string' || !ALLOWED_EXECUTION_SCOPES.has(rawScope)) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'executionScope' },
            message: 'executionScope must be "all", "dev", or "read-only".',
            correlationId: String(request.id),
          }),
        });
      }
      const executionScope = rawScope as 'all' | 'dev' | 'read-only';

      let ttlMs = RUNNER_LEASE_DEFAULT_TTL_MS;
      if (body.ttlMs !== undefined) {
        if (
          typeof body.ttlMs !== 'number' ||
          !Number.isFinite(body.ttlMs) ||
          !Number.isInteger(body.ttlMs) ||
          body.ttlMs < RUNNER_LEASE_MIN_TTL_MS ||
          body.ttlMs > RUNNER_LEASE_MAX_TTL_MS
        ) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'ttlMs' },
              message: `ttlMs must be an integer between ${RUNNER_LEASE_MIN_TTL_MS} and ${RUNNER_LEASE_MAX_TTL_MS}.`,
              correlationId: String(request.id),
            }),
          });
        }
        ttlMs = body.ttlMs;
      }

      let simulatedPermissions: string[] | undefined;
      if (body.simulatedPermissions !== undefined) {
        if (
          !Array.isArray(body.simulatedPermissions)
          || body.simulatedPermissions.some((p) => typeof p !== 'string' || !p.trim())
        ) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'simulatedPermissions' },
              message: 'simulatedPermissions must be an array of non-empty strings.',
              correlationId: String(request.id),
            }),
          });
        }
        simulatedPermissions = [...new Set(body.simulatedPermissions.map((p) => (p as string).trim()))];
      }

      if (deps.localMode && (tenantId !== 'local' || userId !== 'local-admin' || principalKind !== 'local')) {
        await auditLeaseEvent(deps, request, {
          tenantId,
          projectId,
          actorId: userId,
          runId,
          action: 'auth.runner_lease.denied',
          outcome: 'deny',
          code: 'KB_AUTH_FORBIDDEN',
          details: { backendId, reason: 'local_identity_mismatch' },
        });
        return reply.code(403).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            details: { permission: ISSUE_PERMISSION },
            message: 'Local mode runner leases are restricted to local-admin in tenant "local".',
            correlationId: String(request.id),
          }),
        });
      }

      const projectExists = await deps.projectExists(tenantId, projectId);
      if (!projectExists) {
        await auditLeaseEvent(deps, request, {
          tenantId,
          projectId,
          actorId: userId,
          runId,
          action: 'auth.runner_lease.denied',
          outcome: 'deny',
          code: 'KB_RUNTIME_INPUT_INVALID',
          details: { backendId, reason: 'unknown_or_unbound_project' },
        });
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            details: { field: 'projectId' },
            message: `Unknown project ID "${projectId}".`,
            correlationId: String(request.id),
          }),
        });
      }

      let principal: HumanPrincipal | LocalPrincipal;
      if (deps.localMode) {
        const localUser = await deps.users.getById('local-admin');
        if (localUser && localUser.status !== 'active') {
          await auditLeaseEvent(deps, request, {
            tenantId,
            projectId,
            actorId: userId,
            runId,
            action: 'auth.runner_lease.denied',
            outcome: 'deny',
            code: 'KB_AUTH_FORBIDDEN',
            details: { backendId, reason: 'local_operator_inactive' },
          });
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: ISSUE_PERMISSION },
              message: 'Local operator account is not active.',
              correlationId: String(request.id),
            }),
          });
        }
        principal = {
          kind: 'local',
          principalId: 'local-admin',
          userId: 'local-admin',
          tenantId: 'local',
          assurance: 'none',
          ...(simulatedPermissions !== undefined ? { simulatedPermissions } : {}),
        };
      } else {
        if (principalKind !== 'human') {
          await auditLeaseEvent(deps, request, {
            tenantId,
            projectId,
            actorId: userId,
            runId,
            action: 'auth.runner_lease.denied',
            outcome: 'deny',
            code: 'KB_AUTH_FORBIDDEN',
            details: { backendId, reason: 'secured_requires_human_principal' },
          });
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: ISSUE_PERMISSION },
              message: 'Secured mode runner leases require a verified human principal.',
              correlationId: String(request.id),
            }),
          });
        }
        if (!isSafeIdentifier(body.sessionFamilyId)) {
          await auditLeaseEvent(deps, request, {
            tenantId,
            projectId,
            actorId: userId,
            runId,
            action: 'auth.runner_lease.denied',
            outcome: 'deny',
            code: 'KB_AUTH_FORBIDDEN',
            details: { backendId, reason: 'missing_session_family' },
          });
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: ISSUE_PERMISSION },
              message: 'An active initiating session family is required for runner leases.',
              correlationId: String(request.id),
            }),
          });
        }
        const sessionFamilyId = body.sessionFamilyId.trim();
        const sessionActive = await deps.sessions.hasActiveFamily(sessionFamilyId, userId);
        if (!sessionActive) {
          await auditLeaseEvent(deps, request, {
            tenantId,
            projectId,
            actorId: userId,
            runId,
            action: 'auth.runner_lease.denied',
            outcome: 'deny',
            code: 'KB_AUTH_FORBIDDEN',
            details: { backendId, reason: 'inactive_session_family' },
          });
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: ISSUE_PERMISSION },
              message: 'Initiating session family is missing or revoked.',
              correlationId: String(request.id),
            }),
          });
        }
        const user = await deps.users.getById(userId);
        if (!user || user.status !== 'active' || user.tenantId !== tenantId) {
          await auditLeaseEvent(deps, request, {
            tenantId,
            projectId,
            actorId: userId,
            runId,
            action: 'auth.runner_lease.denied',
            outcome: 'deny',
            code: 'KB_AUTH_FORBIDDEN',
            details: { backendId, reason: 'user_inactive_or_wrong_tenant' },
          });
          return reply.code(403).send({
            ok: false,
            error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
              details: { permission: ISSUE_PERMISSION },
              message: 'User account is missing, inactive, or does not belong to the requested tenant.',
              correlationId: String(request.id),
            }),
          });
        }
        principal = {
          kind: 'human',
          userId,
          tenantId,
          sessionFamilyId,
          assurance: 'none',
        };
      }

      if (!isUnifiedPdp(deps.pdp)) {
        return reply.code(503).send({
          ok: false,
          error: createErrorEnvelope('KB_SERVICE_UNAVAILABLE', {
            message: 'Unified PDP is required to compute runner lease permissions.',
            correlationId: String(request.id),
          }),
        });
      }

      const projectUniverse = await resolveProjectPermissionUniverse(deps, tenantId);
      const universeSet = new Set(projectUniverse);
      const scoped = await deps.pdp.enumerateScopedPermissions(principal, { projectId });
      const liveCeiling = scoped.permissions.includes(WILDCARD_PERMISSION)
        ? projectUniverse
        : scoped.permissions;

      const concreteCeiling = [...new Set(liveCeiling)]
        .filter((perm) => universeSet.has(perm))
        .filter((perm) => !isNonDelegablePermission(perm))
        .filter((perm) => isPermissionAllowedInScope(perm, executionScope));

      let allowedPermissions: string[];
      if (body.permissions !== undefined) {
        if (!Array.isArray(body.permissions) || body.permissions.some((p) => typeof p !== 'string' || !p.trim())) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'permissions' },
              message: 'permissions must be an array of non-empty strings.',
              correlationId: String(request.id),
            }),
          });
        }
        const rawRequested = [...new Set(body.permissions.map((p) => (p as string).trim()))];
        for (const perm of rawRequested) {
          if (isNonDelegablePermission(perm)) {
            await auditLeaseEvent(deps, request, {
              tenantId,
              projectId,
              actorId: userId,
              runId,
              action: 'auth.runner_lease.denied',
              outcome: 'deny',
              code: 'KB_AUTH_PRIVILEGE_ESCALATION',
              details: { backendId, reason: 'non_delegable_permission_requested' },
            });
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_PRIVILEGE_ESCALATION', {
                message: `Requested runner lease permission "${perm}" is not delegable.`,
                correlationId: String(request.id),
              }),
            });
          }
          if (!universeSet.has(perm)) {
            return reply.code(400).send({
              ok: false,
              error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
                details: { field: 'permissions' },
                message: `Unknown or non-project-scoped permission "${perm}".`,
                correlationId: String(request.id),
              }),
            });
          }
          if (!permissionSetAllows(concreteCeiling, perm)) {
            await auditLeaseEvent(deps, request, {
              tenantId,
              projectId,
              actorId: userId,
              runId,
              action: 'auth.runner_lease.denied',
              outcome: 'deny',
              code: 'KB_AUTH_PRIVILEGE_ESCALATION',
              details: { backendId, executionScope, reason: 'permission_exceeds_ceiling' },
            });
            return reply.code(403).send({
              ok: false,
              error: createErrorEnvelope('KB_AUTH_PRIVILEGE_ESCALATION', {
                message: `Requested runner lease permission "${perm}" exceeds caller ceiling.`,
                correlationId: String(request.id),
              }),
            });
          }
        }
        allowedPermissions = rawRequested;
      } else {
        allowedPermissions = concreteCeiling;
      }

      if (allowedPermissions.length === 0) {
        await auditLeaseEvent(deps, request, {
          tenantId,
          projectId,
          actorId: userId,
          runId,
          action: 'auth.runner_lease.denied',
          outcome: 'deny',
          code: 'KB_AUTH_FORBIDDEN',
          details: { backendId, executionScope, reason: 'empty_effective_permissions' },
        });
        return reply.code(403).send({
          ok: false,
          error: createErrorEnvelope('KB_AUTH_FORBIDDEN', {
            details: { permission: ISSUE_PERMISSION },
            message: 'No eligible project-scoped permissions remain for this runner lease.',
            correlationId: String(request.id),
          }),
        });
      }

      const created = await deps.apiTokens.create({
        userId,
        tenantId,
        realm,
        name: `ephemeral-runner:${backendId}:${runId.slice(0, 32)}`,
        ttlMs,
        allowedProjectIds: [projectId],
        allowedPermissions,
        purpose: 'agent',
        credentialKind: 'runner-lease',
        leaseMeta: { runId, projectId, backendId },
      });

      await auditLeaseEvent(deps, request, {
        tenantId,
        projectId,
        actorId: userId,
        credentialId: created.record.tokenId,
        runId,
        action: 'auth.runner_lease.issued',
        outcome: 'allow',
        details: { backendId, executionScope, ttlMs, permissionCount: allowedPermissions.length },
      });

      return reply.code(201).send({
        leaseId: created.record.tokenId,
        token: created.token,
        expiresAt: created.record.expiresAt,
        envVarName: RUNNER_LEASE_ENV_VAR,
        isolatedEnvVarName: buildIsolatedMcpTokenEnvVar(projectId),
      });
    },
  );

  app.post<{ Params: { leaseId: string }; Body: RevokeRunnerLeaseBody }>(
    '/internal/auth/runner-leases/:leaseId/revoke',
    { config: { authScope: 'internal-service', ux: 'raw' } },
    async (request, reply) => {
      if (!(await verifyInternalCaller(request, reply, deps))) {
        return;
      }

      const leaseId = request.params.leaseId?.trim();
      const body = request.body;
      if (
        !leaseId
        || !isSafeIdentifier(body?.tenantId)
        || !isSafeIdentifier(body?.userId)
        || typeof body?.projectId !== 'string'
        || !isValidProjectId(body.projectId.trim())
      ) {
        return reply.code(400).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
            message: 'leaseId, tenantId, userId, and valid projectId are required.',
            correlationId: String(request.id),
          }),
        });
      }

      const tenantId = body.tenantId.trim();
      const userId = body.userId.trim();
      const projectId = body.projectId.trim();
      let runId: string | undefined;
      if (body.runId !== undefined) {
        if (!isSafeIdentifier(body.runId)) {
          return reply.code(400).send({
            ok: false,
            error: createErrorEnvelope('KB_RUNTIME_INPUT_INVALID', {
              details: { field: 'runId' },
              message: 'runId must be a non-empty safe string when provided.',
              correlationId: String(request.id),
            }),
          });
        }
        runId = body.runId.trim();
      }

      const txResult = await runInDocumentTransaction(
        deps.docs,
        [
          () => deps.apiTokens.ensureSchema(),
          () => deps.policyRevisions.ensureSchema(),
          () => deps.securityAudit.ensureSchema(),
        ],
        async (tx) => {
          const result = await deps.apiTokens.revokeRunnerLease(leaseId, {
            tenantId,
            userId,
            projectId,
            ...(runId ? { runId } : {}),
            realm,
            tx,
          });
          if (result.status !== 'revoked') {
            return { result, nextRevision: undefined as number | undefined };
          }
          const nextRevision = await deps.policyRevisions.bumpRevision(tenantId, {
            tx,
            deferPublish: true,
          });
          await deps.securityAudit.append(
            {
              tenantId,
              projectId: result.leaseMeta?.projectId ?? projectId,
              action: 'auth.runner_lease.revoked',
              actorId: userId,
              credentialId: leaseId,
              targetId: leaseId,
              targetType: 'runner-lease',
              ...(result.leaseMeta?.runId ? { runId: result.leaseMeta.runId } : {}),
              source: 'gateway.runner-lease',
              outcome: 'allow',
              details: {
                status: result.status,
                ...(result.leaseMeta?.backendId ? { backendId: result.leaseMeta.backendId } : {}),
                ...(result.leaseMeta?.projectId ? { projectId: result.leaseMeta.projectId } : {}),
                ...(result.leaseMeta?.runId ? { runId: result.leaseMeta.runId } : {}),
              },
            },
            { tx },
          );
          return { result, nextRevision };
        },
      );

      if (txResult.result.status === 'not_found') {
        await auditLeaseEvent(deps, request, {
          tenantId,
          projectId,
          actorId: userId,
          credentialId: leaseId,
          ...(runId ? { runId } : {}),
          action: 'auth.runner_lease.denied',
          outcome: 'deny',
          code: 'KB_RUNTIME_RESOURCE_NOT_FOUND',
          details: { permission: REVOKE_PERMISSION, reason: 'lease_not_found_or_scope_mismatch' },
        });
        return reply.code(404).send({
          ok: false,
          error: createErrorEnvelope('KB_RUNTIME_RESOURCE_NOT_FOUND', {
            message: 'Runner lease not found.',
            correlationId: String(request.id),
          }),
        });
      }

      if (txResult.nextRevision !== undefined) {
        await deps.policyRevisions.publishRevisionUpdate(tenantId, txResult.nextRevision);
      }

      return reply.code(200).send({ revoked: true, status: txResult.result.status });
    },
  );
}
