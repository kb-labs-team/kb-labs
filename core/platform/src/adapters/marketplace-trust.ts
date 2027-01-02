/**
 * @module @kb-labs/core-platform/adapters/marketplace-trust
 * Platform-owned trust grant store and deterministic trust evaluation for
 * installed plugins and adapters (S-433, S-434).
 *
 * Stored outside editable project `.kb/marketplace.lock` at
 * `<platformRoot>/.kb/marketplace-trust.json` so untrusted projects cannot
 * self-approve execution.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import * as path from 'node:path';

export const MARKETPLACE_TRUST_SCHEMA = 'kb.marketplace-trust/1' as const;

export type PackageTrustTier =
  | 'official'
  | 'verified-org'
  | 'community'
  | 'trusted-local'
  | 'untrusted';

export type TrustGrantMode = 'pinned' | 'live-dev-path';

export type TrustDriftReason = 'digest' | 'version' | 'permissions' | 'source' | 'key';

export type MarketplaceTrustScope = 'platform' | 'project';

export interface MarketplaceTrustGrant {
  id: string;
  kind: string;
  scope: MarketplaceTrustScope;
  projectId?: string;
  mode: TrustGrantMode;
  version: string;
  artifactSha256?: string;
  resolvedPath?: string;
  source: string;
  keyId?: string;
  permissionsFingerprint: string;
  grantedAt: string;
  grantedBy: string;
}

export interface MarketplaceTrustStore {
  schema: typeof MARKETPLACE_TRUST_SCHEMA;
  grants: MarketplaceTrustGrant[];
}

export interface TrustEvaluationInput {
  id: string;
  kind: string;
  scope: MarketplaceTrustScope;
  projectId?: string;
  version?: string;
  artifactSha256?: string;
  resolvedPath?: string;
  source: string;
  keyId?: string;
  signatureStatus?: 'verified' | 'unsigned' | 'not-applicable';
  officialKeyFingerprints?: readonly string[];
  corporateKeyFingerprints?: readonly string[];
  permissions?: unknown;
  topology?: 'local' | 'secured' | string;
  isLinked?: boolean;
  /** Lockfile hint when an entry is explicitly marked untrusted/trusted. */
  lockTrust?: 'trusted' | 'untrusted';
}

export interface TrustEvaluationResult {
  tier: PackageTrustTier;
  executionApproved: boolean;
  permissionsFingerprint: string;
  grant?: MarketplaceTrustGrant;
  driftReason?: TrustDriftReason;
}

export function resolveMarketplaceTrustStorePath(platformRoot: string): string {
  return path.join(path.resolve(platformRoot), '.kb', 'marketplace-trust.json');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizePermissionValue(value: unknown, prefix = ''): string[] {
  if (value === undefined || value === null || value === false) {
    return [];
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) { return []; }
    if (!prefix) {
      const m = trimmed.match(/^([a-zA-Z0-9_.-]+)\s*:\s*(.+)$/);
      return [m ? `${m[1]}:${m[2]}` : trimmed];
    }
    return [`${prefix}:${trimmed}`];
  }
  if (typeof value === 'boolean') {
    return value ? [prefix || 'true'] : [];
  }
  if (typeof value === 'number') {
    return [prefix ? `${prefix}:${String(value)}` : String(value)];
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return prefix ? [`${prefix}:[]`] : [];
    }
    return value.flatMap((entry) => {
      if (isRecord(entry)) {
        const parts = normalizePermissionValue(entry).sort();
        return parts.length > 0 ? [`${prefix || 'item'}:{${parts.join(',')}}`] : [];
      }
      return normalizePermissionValue(entry, prefix);
    });
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return keys.flatMap((key) => {
      const nextPrefix = prefix ? `${prefix}.${key}` : key;
      return normalizePermissionValue(value[key], nextPrefix);
    });
  }
  return [];
}

/**
 * Deterministic SHA-256 fingerprint over canonical sorted permission labels.
 * Preserves wildcards (for example double-star slash star) so broadening
 * permissions always changes the fingerprint.
 */
export function computePermissionsFingerprint(permissions: unknown): string {
  const canonical = [...new Set(normalizePermissionValue(permissions))].sort();
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

export function extractPermissionLabels(permissions: unknown): string[] {
  return [...new Set(normalizePermissionValue(permissions))].sort();
}

export function emptyMarketplaceTrustStore(): MarketplaceTrustStore {
  return { schema: MARKETPLACE_TRUST_SCHEMA, grants: [] };
}

export function readMarketplaceTrustStore(platformRoot: string): MarketplaceTrustStore {
  const storePath = resolveMarketplaceTrustStorePath(platformRoot);
  if (!existsSync(storePath)) {
    return emptyMarketplaceTrustStore();
  }
  try {
    const parsed = JSON.parse(readFileSync(storePath, 'utf8')) as unknown;
    if (!isRecord(parsed) || parsed.schema !== MARKETPLACE_TRUST_SCHEMA || !Array.isArray(parsed.grants)) {
      return emptyMarketplaceTrustStore();
    }
    const grants = parsed.grants.filter((entry): entry is MarketplaceTrustGrant => (
      isRecord(entry)
      && typeof entry.id === 'string'
      && typeof entry.kind === 'string'
      && (entry.scope === 'platform' || entry.scope === 'project')
      && (entry.mode === 'pinned' || entry.mode === 'live-dev-path')
      && typeof entry.version === 'string'
      && typeof entry.source === 'string'
      && typeof entry.permissionsFingerprint === 'string'
      && typeof entry.grantedAt === 'string'
      && typeof entry.grantedBy === 'string'
    ));
    return { schema: MARKETPLACE_TRUST_SCHEMA, grants };
  } catch {
    return emptyMarketplaceTrustStore();
  }
}

export function writeMarketplaceTrustStore(platformRoot: string, store: MarketplaceTrustStore): void {
  const storePath = resolveMarketplaceTrustStorePath(platformRoot);
  mkdirSync(path.dirname(storePath), { recursive: true });
  const tmpPath = `${storePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify({
    schema: MARKETPLACE_TRUST_SCHEMA,
    grants: store.grants,
  }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  renameSync(tmpPath, storePath);
}

function sameGrantSlot(
  grant: MarketplaceTrustGrant,
  target: { id: string; kind: string; scope: MarketplaceTrustScope; projectId?: string },
): boolean {
  return (
    grant.id === target.id
    && grant.kind === target.kind
    && grant.scope === target.scope
    && (grant.projectId ?? '') === (target.projectId ?? '')
  );
}

export function upsertMarketplaceTrustGrant(
  platformRoot: string,
  grant: MarketplaceTrustGrant,
  options?: { topology?: string; isLinked?: boolean },
): MarketplaceTrustGrant {
  if (grant.mode === 'live-dev-path') {
    if (options?.topology !== undefined && options.topology !== 'local') {
      throw new Error('live-dev-path trust grants are only allowed in local topology.');
    }
    if (options?.isLinked === false) {
      throw new Error('live-dev-path trust grants are only allowed for --link packages.');
    }
    if (!grant.resolvedPath) {
      throw new Error('live-dev-path trust grants require a resolvedPath.');
    }
  }
  const store = readMarketplaceTrustStore(platformRoot);
  const nextGrants = store.grants.filter((entry) => !sameGrantSlot(entry, grant));
  nextGrants.push(grant);
  writeMarketplaceTrustStore(platformRoot, {
    schema: MARKETPLACE_TRUST_SCHEMA,
    grants: nextGrants,
  });
  return grant;
}

export function revokeMarketplaceTrustGrant(
  platformRoot: string,
  target: { id: string; kind?: string; scope?: MarketplaceTrustScope; projectId?: string },
): boolean {
  const store = readMarketplaceTrustStore(platformRoot);
  const nextGrants = store.grants.filter((entry) => {
    if (entry.id !== target.id) { return true; }
    if (target.kind && entry.kind !== target.kind) { return true; }
    if (target.scope && entry.scope !== target.scope) { return true; }
    if (target.projectId !== undefined && (entry.projectId ?? '') !== target.projectId) { return true; }
    return false;
  });
  if (nextGrants.length === store.grants.length) {
    return false;
  }
  writeMarketplaceTrustStore(platformRoot, {
    schema: MARKETPLACE_TRUST_SCHEMA,
    grants: nextGrants,
  });
  return true;
}

export function findMatchingTrustGrant(
  store: MarketplaceTrustStore,
  input: Pick<TrustEvaluationInput, 'id' | 'kind' | 'scope' | 'projectId'>,
): MarketplaceTrustGrant | undefined {
  // Exact (id, kind, scope, projectId) match only — never let a platform grant
  // silently bypass project-scoped review or cross project boundaries (S-433.4).
  return store.grants.find((entry) => (
    entry.id === input.id
    && entry.kind === input.kind
    && entry.scope === input.scope
    && (entry.projectId ?? '') === (input.projectId ?? '')
  ));
}

/**
 * Evaluate package trust tier and execution approval strictly from verified
 * cryptographic identity or explicit platform-owned trust grants.
 *
 * Package naming prefixes (such as `@kb-labs/*`) NEVER grant `official` tier
 * without verified key evidence.
 */
export function evaluatePackageTrust(
  store: MarketplaceTrustStore,
  input: TrustEvaluationInput,
): TrustEvaluationResult {
  const permissionsFingerprint = computePermissionsFingerprint(input.permissions);

  // Built-in platform/workspace entries shipped inside the installation itself
  // (never side-loaded local/npm packages).
  if (
    (input.source === 'platform' || input.source === 'workspace')
    && input.lockTrust !== 'untrusted'
  ) {
    return { tier: 'official', executionApproved: true, permissionsFingerprint };
  }

  // Verified cryptographic registry signature.
  if (input.signatureStatus === 'verified' && input.keyId && input.lockTrust !== 'untrusted') {
    if (input.officialKeyFingerprints?.includes(input.keyId)) {
      return { tier: 'official', executionApproved: true, permissionsFingerprint };
    }
    if (input.corporateKeyFingerprints?.includes(input.keyId)) {
      return { tier: 'verified-org', executionApproved: true, permissionsFingerprint };
    }
    if (input.source === 'marketplace' || input.source === 'registry') {
      return { tier: 'community', executionApproved: true, permissionsFingerprint };
    }
  }

  // Explicit admin grant stored outside editable project marketplace.lock.
  const grant = findMatchingTrustGrant(store, input);
  if (grant) {
    if (grant.mode === 'live-dev-path') {
      if (input.topology !== 'local') {
        return { tier: 'untrusted', executionApproved: false, permissionsFingerprint, grant, driftReason: 'source' };
      }
      if (input.isLinked !== true) {
        return { tier: 'untrusted', executionApproved: false, permissionsFingerprint, grant, driftReason: 'source' };
      }
      if (grant.resolvedPath && input.resolvedPath && path.resolve(grant.resolvedPath) !== path.resolve(input.resolvedPath)) {
        return { tier: 'untrusted', executionApproved: false, permissionsFingerprint, grant, driftReason: 'source' };
      }
      if (input.permissions !== undefined && grant.permissionsFingerprint !== permissionsFingerprint) {
        return { tier: 'untrusted', executionApproved: false, permissionsFingerprint, grant, driftReason: 'permissions' };
      }
      return { tier: 'trusted-local', executionApproved: true, permissionsFingerprint, grant };
    }

    // Pinned grant — require a concrete SHA-256 digest on both grant and artifact,
    // and auto-revoke on version, digest, source, key, or permissions drift.
    if (input.version !== undefined && grant.version !== input.version) {
      return { tier: 'untrusted', executionApproved: false, permissionsFingerprint, grant, driftReason: 'version' };
    }
    if (!grant.artifactSha256 || !input.artifactSha256 || grant.artifactSha256 !== input.artifactSha256) {
      return { tier: 'untrusted', executionApproved: false, permissionsFingerprint, grant, driftReason: 'digest' };
    }
    if (grant.source !== input.source) {
      return { tier: 'untrusted', executionApproved: false, permissionsFingerprint, grant, driftReason: 'source' };
    }
    if ((grant.keyId ?? '') !== (input.keyId ?? '')) {
      return { tier: 'untrusted', executionApproved: false, permissionsFingerprint, grant, driftReason: 'key' };
    }
    if (input.permissions !== undefined && grant.permissionsFingerprint !== permissionsFingerprint) {
      return { tier: 'untrusted', executionApproved: false, permissionsFingerprint, grant, driftReason: 'permissions' };
    }
    return { tier: 'trusted-local', executionApproved: true, permissionsFingerprint, grant };
  }

  return { tier: 'untrusted', executionApproved: false, permissionsFingerprint };
}

export function entryRequiresTrustApproval(
  entry: {
    source?: unknown;
    managedBy?: unknown;
    trust?: unknown;
    signatureStatus?: unknown;
    link?: unknown;
    resolvedPath?: unknown;
    integrity?: unknown;
    marketplaceSourceKeyFingerprint?: unknown;
  },
  scope: MarketplaceTrustScope = 'platform',
): boolean {
  // A repo-editable project lockfile cannot self-approve without a platform-owned
  // trusted keyring check; require explicit platform trust approval in project scope.
  if (scope === 'project') {
    return true;
  }
  const source = typeof entry.source === 'string' ? entry.source : 'local';
  if (source === 'platform' || source === 'workspace') {
    return entry.trust === 'untrusted';
  }
  if (source === 'marketplace' && entry.managedBy === 'release-default') {
    return false;
  }
  if (source === 'local' || entry.trust === 'untrusted') {
    return true;
  }
  if (source !== 'marketplace' || entry.signatureStatus !== 'verified') {
    return true;
  }
  return false;
}

/**
 * Shared fail-closed execution approval check consulted by Gateway, REST API,
 * and Host (`S-433.1`–`S-433.3`).
 *
 * - Inspects BOTH project and platform `.kb/marketplace.lock` files.
 * - Fails closed on unreadable/corrupt lockfiles.
 * - Treats `source: 'local'` entries (whose lock records omit `trust`),
 *   explicit `trust: 'untrusted'`, and non-verified marketplace entries as
 *   untrusted unless an exact grant matches in `<platformRoot>/.kb/marketplace-trust.json`.
 */
export function isPluginExecutionApprovedForRoots(
  pluginId: string,
  roots: {
    platformRoot: string;
    projectRoot?: string;
    projectId?: string;
    topology?: string;
    permissions?: unknown;
    failClosedWithoutProjectRoot?: boolean;
  },
): { approved: boolean; reason?: string } {
  const platformRoot = path.resolve(roots.platformRoot);
  const candidates: Array<{ root: string; scope: MarketplaceTrustScope }> = [];
  if (roots.projectRoot && path.resolve(roots.projectRoot) !== platformRoot) {
    candidates.push({ root: path.resolve(roots.projectRoot), scope: 'project' });
  }
  candidates.push({ root: platformRoot, scope: 'platform' });

  const trustStore = readMarketplaceTrustStore(platformRoot);
  if (
    roots.projectId
    && !roots.projectRoot
    && (roots.topology === 'secured' || roots.failClosedWithoutProjectRoot === true)
  ) {
    return {
      approved: false,
      reason: `Cannot verify project plugin trust for ${pluginId} without resolved projectRoot.`,
    };
  }
  for (const candidate of candidates) {
    const dualRoleProject = candidate.scope === 'project'
      && existsSync(path.join(candidate.root, '.kb-platform-launch.json'));
    const lockFileName = dualRoleProject ? 'marketplace.project.lock' : 'marketplace.lock';
    const lockPath = path.join(candidate.root, '.kb', lockFileName);
    if (!existsSync(lockPath)) { continue; }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
    } catch {
      return {
        approved: false,
        reason: `Marketplace lockfile at ${lockPath} is unreadable; failing closed for plugin ${pluginId}.`,
      };
    }
    if (!isRecord(parsed)) {
      return {
        approved: false,
        reason: `Marketplace lockfile at ${lockPath} is malformed; failing closed for plugin ${pluginId}.`,
      };
    }
    const plugins = isRecord(parsed.plugins) ? parsed.plugins : undefined;
    const entry = plugins?.[pluginId];
    if (!isRecord(entry)) { continue; }
    if (!entryRequiresTrustApproval(entry, candidate.scope)) {
      return { approved: true };
    }
    const source = typeof entry.source === 'string' ? entry.source : 'local';
    const evaluation = evaluatePackageTrust(trustStore, {
      id: pluginId,
      kind: 'plugin',
      scope: candidate.scope,
      ...(candidate.scope === 'project' && roots.projectId ? { projectId: roots.projectId } : {}),
      ...(typeof entry.version === 'string' ? { version: entry.version } : {}),
      ...(typeof entry.artifactSha256 === 'string' ? { artifactSha256: entry.artifactSha256 } : {}),
      ...(typeof entry.resolvedPath === 'string'
        ? { resolvedPath: path.resolve(candidate.root, entry.resolvedPath) }
        : typeof entry.link === 'string'
          ? { resolvedPath: path.resolve(candidate.root, entry.link) }
          : {}),
      source,
      ...(typeof entry.marketplaceSourceKeyFingerprint === 'string'
        ? { keyId: entry.marketplaceSourceKeyFingerprint }
        : {}),
      signatureStatus: 'not-applicable',
      ...(typeof entry.link === 'string' ? { isLinked: true } : {}),
      ...(roots.topology ? { topology: roots.topology } : {}),
      ...(roots.permissions !== undefined ? { permissions: roots.permissions } : {}),
      lockTrust: 'untrusted',
    });
    if (!evaluation.executionApproved) {
      const drift = evaluation.driftReason ? ` (${evaluation.driftReason} drift)` : '';
      return {
        approved: false,
        reason: `Plugin ${pluginId} is untrusted${drift}. Run "kb marketplace trust grant ${pluginId}" or approve it in Marketplace.`,
      };
    }
    return { approved: true };
  }
  if (
    roots.topology === 'secured'
    && roots.projectRoot
    && path.resolve(roots.projectRoot) !== platformRoot
    && existsSync(path.join(platformRoot, '.kb', 'marketplace.lock'))
  ) {
    const evaluation = evaluatePackageTrust(trustStore, {
      id: pluginId,
      kind: 'plugin',
      scope: 'project',
      ...(roots.projectId ? { projectId: roots.projectId } : {}),
      source: 'local',
      lockTrust: 'untrusted',
      topology: roots.topology,
      ...(roots.permissions !== undefined ? { permissions: roots.permissions } : {}),
    });
    if (!evaluation.executionApproved) {
      const drift = evaluation.driftReason ? ` (${evaluation.driftReason} drift)` : '';
      return {
        approved: false,
        reason: `Plugin ${pluginId} is untrusted${drift}. Run "kb marketplace trust grant ${pluginId}" or approve it in Marketplace.`,
      };
    }
  }
  return { approved: true };
}

/**
 * Guard consulted by `adapter-manifest-loader.ts` and `core/registry/src/adapters.ts`
 * before dynamically importing an installed adapter module under `platformRoot`.
 *
 * Fails closed on unreadable lockfiles, `source: 'local'` entries, explicit
 * `trust: 'untrusted'`, and non-verified marketplace entries without an exact
 * grant in `<platformRoot>/.kb/marketplace-trust.json`.
 */
export function getInstalledAdapterTrustBlockReason(
  spec: string,
  platformRoot: string,
): string | undefined {
  const parts = spec.split('/');
  const id = parts.slice(0, spec.startsWith('@') ? 2 : 1).join('/');
  const resolvedRoot = path.resolve(platformRoot);
  const lockPath = path.join(resolvedRoot, '.kb', 'marketplace.lock');
  if (!existsSync(lockPath)) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch {
    return `Marketplace lockfile at ${lockPath} is unreadable; blocking adapter ${id} before dynamic import.`;
  }
  if (!isRecord(parsed)) {
    return `Marketplace lockfile at ${lockPath} is malformed; blocking adapter ${id} before dynamic import.`;
  }
  const adapters = isRecord(parsed.adapters) ? parsed.adapters : undefined;
  let lockKey = id;
  let entry: unknown = adapters?.[id];
  if (!isRecord(entry) && adapters) {
    const matched = Object.entries(adapters).find(
      ([, candidate]) => isRecord(candidate) && candidate.package === id,
    );
    if (matched) {
      [lockKey, entry] = matched;
    }
  }
  if (!isRecord(entry)) {
    return undefined;
  }
  if (!entryRequiresTrustApproval(entry)) {
    return undefined;
  }
  const source = typeof entry.source === 'string' ? entry.source : 'local';
  const store = readMarketplaceTrustStore(resolvedRoot);
  const evaluationInput: TrustEvaluationInput = {
    id: lockKey,
    kind: 'adapter',
    scope: 'platform',
    ...(typeof entry.version === 'string' ? { version: entry.version } : {}),
    ...(typeof entry.artifactSha256 === 'string' ? { artifactSha256: entry.artifactSha256 } : {}),
    ...(typeof entry.resolvedPath === 'string'
      ? { resolvedPath: path.resolve(resolvedRoot, entry.resolvedPath) }
      : typeof entry.link === 'string'
        ? { resolvedPath: path.resolve(resolvedRoot, entry.link) }
        : {}),
    source,
    ...(typeof entry.marketplaceSourceKeyFingerprint === 'string' ? { keyId: entry.marketplaceSourceKeyFingerprint } : {}),
    signatureStatus: 'not-applicable',
    ...(typeof entry.link === 'string' ? { isLinked: true } : {}),
    topology: process.env.KB_SECURED_MODE === 'true' ? 'secured' : 'local',
    lockTrust: 'untrusted',
  };
  let evaluation = evaluatePackageTrust(store, evaluationInput);
  if (lockKey !== id && !evaluation.grant) {
    evaluation = evaluatePackageTrust(store, { ...evaluationInput, id });
  }
  if (evaluation.executionApproved) {
    return undefined;
  }
  const driftSuffix = evaluation.driftReason
    ? ` (trust invalidated due to ${evaluation.driftReason} drift)`
    : '';
  return `Adapter ${id} is untrusted and blocked before dynamic import${driftSuffix}. Run "kb marketplace trust grant ${id}" to approve.`;
}
