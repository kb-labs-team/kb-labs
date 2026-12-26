/**
 * @module @kb-labs/core-contracts/policy
 *
 * Policy Decision Point, Principal Model, Assurance Levels, and Route Scope
 * Contracts (ADR-0020 principle #4, ADR-0061, ADR-0063 §3–§4).
 *
 * Tokens carry identity, never permissions. Authorization decisions live
 * entirely behind `IPolicyDecisionPoint`.
 */

import type { Permission } from './permissions.js';

/**
 * Legacy authenticated caller identity (`check` / `enumeratePermissions`).
 *
 * Note the **absence** of `role`, `scopes`, `permissions`: those never
 * appear in tokens (ADR-0020, principle #3).
 */
export interface Identity {
  /** Internal stable user id (`users.userId`) for `type: 'user'`, or
   *  machine-client id for `type: 'machine'`. */
  userId: string;
  /** Tenant the identity belongs to. Cross-tenant access is denied at
   *  the middleware layer before `check` is called. */
  tenantId: string;
  type: 'user' | 'machine';
}

/**
 * The thing being acted upon. `type` is the resource kind (`'user'`,
 * `'invite'`, `'workflow'`, ...); `id`/`tenantId` are the specific
 * instance when known.
 */
export interface Resource {
  type: string;
  id?: string;
  tenantId?: string;
}

/**
 * Per-request attributes available to ABAC predicates (region, time, IP, etc.).
 */
export type PolicyContext = Record<string, unknown>;

/**
 * Decision from the legacy `check` method. `reason` on deny is for logs and
 * admin debug surfaces — user-facing responses just say "forbidden".
 */
export type PolicyDecision =
  | { allow: true }
  | { allow: false; reason: string };

// ── ADR-0063 Principal, Assurance, Scope, and Unified PDP Contracts ──────────

export const HUMAN_ASSURANCE_LEVELS = [
  'none',
  'human-session',
  'browser-operator',
  'owner-reauthenticated',
] as const;

/** Verified human operator assurance level (ADR-0063 §3.1). */
export type HumanAssurance = (typeof HUMAN_ASSURANCE_LEVELS)[number];

export const AUTHORIZATION_SCOPES = [
  'public',
  'organization',
  'project',
  'execution',
  'self',
  'internal-service',
] as const;

/** Authoritative route authorization scope classification (ADR-0063 §4.4, `INV-07`). */
export type AuthorizationScope = (typeof AUTHORIZATION_SCOPES)[number];

export const AUTHORIZATION_PLANES = [
  'http',
  'ws',
  'sse',
  'cli',
  'mcp',
  'workflow',
] as const;

/** Execution or discovery plane requesting an authorization decision. */
export type AuthorizationPlane = (typeof AUTHORIZATION_PLANES)[number];

/**
 * Scoped constraints attached to a `kbl_pat_*` Personal Access Token (ADR-0063 §4.3).
 * `null` means unconstrained within the owner's live authority; `[]` means zero authority.
 */
export interface PatScopeConstraints {
  readonly allowedProjectIds: readonly string[] | null;
  readonly allowedPermissions: readonly string[] | null;
}

export interface HumanPrincipal {
  readonly kind: 'human';
  readonly userId: string;
  readonly tenantId: string;
  readonly sessionFamilyId?: string;
  readonly tokenId?: string;
  readonly source?: 'browser-session' | 'cli-session' | 'recovery-session';
  readonly assurance: HumanAssurance;
  readonly isOwner?: boolean;
  readonly providerNamespaceId?: string;
}

export interface PatPrincipal {
  readonly kind: 'pat';
  readonly tokenId: string;
  readonly ownerUserId: string;
  readonly tenantId: string;
  readonly allowedProjectIds: readonly string[] | null;
  readonly allowedPermissions: readonly string[] | null;
  readonly assurance?: 'none';
}

export interface ProxySessionPrincipal {
  readonly kind: 'proxy-session';
  readonly userId: string;
  readonly tenantId: string;
  readonly providerNamespaceId: string;
  readonly sessionId?: string;
  readonly assurance: HumanAssurance;
}

export interface PlatformAppPrincipal {
  readonly kind: 'platform-app';
  readonly appId: string;
  readonly tokenId?: string;
  readonly tenantId: string;
  readonly projectId?: string;
  readonly allowedPermissions?: readonly string[];
  readonly assurance?: 'none';
}

export interface HostRunnerPrincipal {
  readonly kind: 'host-runner';
  readonly hostId: string;
  readonly clientId?: string;
  readonly tenantId: string;
  readonly projectId?: string;
  readonly assurance?: 'none';
}

export interface AutomationPrincipal {
  readonly kind: 'automation';
  readonly automationId: string;
  readonly grantId?: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly trigger: 'cron' | 'webhook' | 'event';
  readonly allowedPluginIds?: readonly string[];
  readonly allowedPermissions?: readonly string[];
  readonly assurance?: 'none';
}

export interface MachinePrincipal {
  readonly kind: 'machine';
  readonly machineId: string;
  readonly tokenId?: string;
  readonly tenantId: string;
  readonly projectId?: string;
  readonly allowedPermissions?: readonly string[];
  readonly assurance?: 'none';
}

export interface LocalPrincipal {
  readonly kind: 'local';
  readonly principalId: string;
  readonly userId?: string;
  readonly tenantId: string;
  readonly projectId?: string;
  readonly simulatedPermissions?: readonly string[];
  readonly assurance?: HumanAssurance;
}

/** Discriminated union of all authenticated platform principals (ADR-0063 §4). */
export type AuthenticatedPrincipal =
  | HumanPrincipal
  | PatPrincipal
  | ProxySessionPrincipal
  | PlatformAppPrincipal
  | HostRunnerPrincipal
  | AutomationPrincipal
  | MachinePrincipal
  | LocalPrincipal;

export type AuthenticatedPrincipalKind = AuthenticatedPrincipal['kind'];

/**
 * Credential-preserving execution provenance persisted on interactive workflow runs
 * and asynchronous dispatches (ADR-0063 §4.5, `S-403.7`). Never stores raw bearer tokens.
 */
export interface InitiatingPrincipalRef {
  readonly tenantId: string;
  readonly projectId: string;
  readonly principalKind: AuthenticatedPrincipalKind;
  readonly principalId: string;
  readonly credentialId: string;
  readonly initiatorUserId?: string;
  readonly credentialConstraints?: PatScopeConstraints;
  readonly submittedExecutionCeiling?: readonly string[];
}

/** Enriched resource descriptor for project- and plugin-scoped PDP evaluation. */
export interface AuthorizationResource extends Resource {
  readonly projectId?: string;
  readonly pluginId?: string;
  readonly surfaceId?: string;
  readonly executionId?: string;
  readonly targetUserId?: string;
  readonly scope?: AuthorizationScope;
}

/** Unified PDP authorization input across all discovery and execution planes (ADR-0063 §4.1). */
export interface AuthorizationRequest {
  readonly principal: AuthenticatedPrincipal;
  readonly action: string;
  readonly resource?: AuthorizationResource;
  readonly plane?: AuthorizationPlane;
  readonly minimumAssurance?: HumanAssurance;
  readonly context?: PolicyContext;
}

/** Unified PDP decision carrying authoritative `policyRevision` and cache validity bound. */
export interface AuthorizationDecision {
  readonly allow: boolean;
  readonly reason: string;
  readonly policyRevision: number;
  readonly authorityValidUntil?: number;
  readonly effectivePermissions: readonly string[];
}

/** Declarative route authorization scope metadata validated by `check-route-auth-scope.mjs`. */
export interface RouteAuthScopeDeclaration {
  readonly method: string;
  readonly url: string;
  readonly scope: AuthorizationScope;
  readonly requiredPermissions?: readonly string[];
  readonly minimumAssurance?: HumanAssurance;
}

/**
 * The single authorization seam in the platform.
 */
export interface IPolicyDecisionPoint {
  /**
   * Decide whether `identity` may perform `action` on `resource` under
   * `ctx`. Must never throw on policy denial — throws are reserved for
   * infrastructure failures (store down, etc).
   */
  check(
    identity: Identity,
    action: string,
    resource?: Resource,
    ctx?: PolicyContext,
  ): Promise<PolicyDecision>;

  /**
   * Return the set of permissions `identity` currently holds.
   */
  enumeratePermissions(identity: Identity): Promise<string[]>;

  /**
   * Evaluate a rich project/plugin/assurance-aware `AuthorizationRequest` (ADR-0063 §4).
   */
  authorize?(request: AuthorizationRequest): Promise<AuthorizationDecision>;

  /**
   * Enumerate effective permissions for `principal` in organization or `projectId` scope,
   * returning the authoritative `policyRevision` and earliest `authorityValidUntil` deadline.
   */
  enumerateScopedPermissions?(
    principal: AuthenticatedPrincipal,
    scope?: { projectId?: string },
  ): Promise<{
    permissions: string[];
    policyRevision: number;
    authorityValidUntil?: number;
  }>;
}

/**
 * Type-level reassurance that `Permission` is assignable where `action`
 * is expected. Re-exported here for callers that import the policy
 * contract by itself.
 */
export type { Permission };
