/**
 * @module @kb-labs/gateway-auth/auth-configuration-service
 *
 * Single transactional configuration authority (`AuthConfigurationService`) and
 * monotonic replica-fresh runtime cache (`RuntimeAuthConfigManager`) for
 * Release Auth Experience (`S-507`).
 *
 * Lifecycle guarantees (SQLite `BEGIN IMMEDIATE`-safe):
 * 1. Consistent read snapshot (`configs`, `instances`, `settings`, `snapshotRevision`).
 * 2. Pure candidate registry build + live `forceRefresh: true` probes BEFORE
 *    acquiring the DB write lock. Standalone `auth.provider.activation_failed`
 *    audit on failure (`S-398.10`).
 * 3. Single atomic write tx: re-verify authoritative revision, nested writes with
 *    `{ tx, bumpRevision: false }`, post-mutation anti-lockout via
 *    `evaluateUserSignInMethods`, audit `{ tx }`, single CAS `bumpRevision`.
 * 4. Post-commit `publishRevisionUpdate`, monotonic snapshot swap, `pdp.clearCaches()`.
 * 5. Fail-closed `ensureFresh` (`503 KB_AUTH_CONFIG_SYNC_FAILED`) on missing
 *    revision, lookup error, regression, or rebuild failure.
 */

import { createHash } from 'node:crypto';
import type {
  IdentityProviderDeps,
  IdentityProviderOperationalState,
} from '@kb-labs/core-contracts';
import type {
  BaseDocument,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import type { AccountProvisioningConfig } from './account-resolver.js';
import {
  AuthProviderConfigsStore,
  type AuthProviderConfigRecord,
  type AuthProviderSecretSource,
  type OidcProviderPreset,
} from './auth-provider-configs-store.js';
import {
  AuthProviderInstancesStore,
  canonicalizeIssuerOrDirectoryId,
  deterministicBuiltInEmailPasswordIssuer,
  deterministicBuiltInEmailPasswordNamespaceId,
  type AuthProviderInstanceRecord,
  type ProviderAssurancePolicy,
} from './auth-provider-instances-store.js';
import {
  validateUiSecretEnvVar,
  type AuthSecretCipher,
  type EncryptedSecretEnvelope,
} from './auth-secret-cipher.js';
import {
  AuthSettingsStore,
  createDefaultAuthTenantSettings,
  type AuthTenantSettingsRecord,
  type ProvisioningMode,
} from './auth-settings-store.js';
import type { CredentialsStore } from './credentials-store.js';
import type { IdpGroupMappingsStore } from './idp-group-mappings-store.js';
import type { UnifiedPolicyDecisionPoint } from './policy-pdp.js';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import {
  buildCandidateProviderRegistry,
  type AdapterPackagePolicyOptions,
  type ProviderConfigEntry,
  type ProvidersConfig,
} from './provider-loader.js';
import {
  evaluateLiveOperationalState,
  ProviderRegistry,
} from './provider-registry.js';
import { validateCaCertPem } from './providers/oidc-http.js';
import {
  ALLOWED_OIDC_ALGORITHMS,
  OidcConfigSchema,
  testOidcProviderConnection,
  type OidcConnectionTestResult,
  type OidcFetchUserInfoMode,
  type OidcSigningAlgorithm,
  type OidcTokenAuthMethod,
} from './providers/oidc.js';
import { GatewayAuthError } from './rbac-errors.js';
import { BUILTIN_ROLE_IDS, type RolesStore } from './roles-store.js';
import type { SecurityAuditStore } from './security-audit-store.js';
import { runInDocumentTransaction } from './tx-runner.js';
import {
  evaluateUserSignInMethods,
  type EffectiveSignInProviderState,
} from './usable-admin.js';
import type { UserIdentitiesStore } from './user-identities-store.js';
import type { UsersStore } from './users-store.js';

export type AuthProviderSource = 'config' | 'ui' | 'builtin';
export type AuthProviderConflictCode =
  | 'issuer_or_adapter_mismatch'
  | 'shadowed_by_config'
  | 'activation_failed';

export interface AuthProviderConflict {
  readonly providerId: string;
  readonly code: AuthProviderConflictCode;
  readonly message: string;
  readonly existingNamespaceId?: string;
}

export interface EffectiveProviderEntry {
  readonly providerId: string;
  readonly type: string;
  readonly kind: 'password' | 'redirect' | 'credentials' | 'request';
  readonly adapterPackageId: string;
  readonly issuerOrDirectoryId: string;
  readonly displayName: string;
  readonly preset?: OidcProviderPreset;
  readonly source: AuthProviderSource;
  readonly enabled: boolean;
  readonly order: number;
  readonly providerNamespaceId?: string;
  readonly assurance?: ProviderAssurancePolicy;
  readonly secretSource?: AuthProviderSecretSource;
  readonly secretEnvVar?: string;
  readonly secretConfigured: boolean;
  readonly caCertConfigured: boolean;
  readonly publicConfig: Record<string, unknown>;
  readonly conflict?: AuthProviderConflict;
}

export interface AdminAuthProviderView {
  readonly id: string;
  readonly type: string;
  readonly kind: 'password' | 'redirect' | 'credentials' | 'request';
  readonly adapterPackageId: string;
  readonly issuerOrDirectoryId: string;
  readonly displayName: string;
  readonly preset?: OidcProviderPreset;
  readonly source: AuthProviderSource;
  readonly enabled: boolean;
  readonly providerNamespaceId?: string;
  readonly issuer?: string;
  readonly clientId?: string;
  readonly secretConfigured: boolean;
  readonly caCertConfigured: boolean;
  readonly secretSource?: AuthProviderSecretSource;
  readonly secretEnvVar?: string;
  readonly assurance?: ProviderAssurancePolicy;
  readonly config: Record<string, unknown>;
  readonly conflict?: AuthProviderConflict;
  readonly operationalState: 'operational' | 'unavailable' | 'indeterminate';
  readonly checkedAt?: number;
  readonly failure?: 'unreachable' | 'invalid-discovery';
}

export interface AdminProvidersListResult {
  readonly configRevision: number;
  readonly persistenceWarning?: string;
  readonly canDisablePassword: boolean;
  readonly disablePasswordBlockReason?: string;
  readonly providers: AdminAuthProviderView[];
}

export interface RuntimeAuthSnapshot {
  readonly tenantId: string;
  readonly revision: number;
  readonly registry: ProviderRegistry;
  readonly settings: AuthTenantSettingsRecord;
  readonly effectiveProviders: EffectiveProviderEntry[];
  readonly conflicts: AuthProviderConflict[];
  readonly configDigest: string;
}

export interface ResolveEffectiveAuthStateInput {
  readonly tenantId: string;
  readonly declarativeProviders: ProvidersConfig;
  readonly dbConfigs: readonly AuthProviderConfigRecord[];
  readonly instances: readonly AuthProviderInstanceRecord[];
  readonly settings: AuthTenantSettingsRecord;
  readonly secretCipher: AuthSecretCipher;
  readonly allowedSecretEnvPrefixes?: readonly string[];
  /**
   * Provider IDs that must rethrow secret/env resolution errors instead of
   * quarantining with `conflict.code = 'activation_failed'` (`H2`).
   */
  readonly strictProviderIds?: ReadonlySet<string>;
}

export interface ResolvedEffectiveAuthState {
  readonly activeProvidersConfig: Record<string, ProviderConfigEntry>;
  readonly effectiveProviders: EffectiveProviderEntry[];
  readonly conflicts: AuthProviderConflict[];
  readonly configDigest: string;
}

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{1,62}$/;
const UI_FORBIDDEN_OIDC_KEYS = new Set(['caCertFile', 'caCertEnv', 'groupsClaim']);

function assertUiProviderId(providerId: string): string {
  const trimmed = providerId.trim().toLowerCase();
  if (!PROVIDER_ID_PATTERN.test(trimmed)) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Invalid providerId "${providerId}". Use lowercase letters, digits, hyphens, or underscores (2–63 chars).`,
      { details: { field: 'providerId' } },
    );
  }
  return trimmed;
}

function inferAdapterPackageId(type: string): string {
  if (type === 'email-password' || type === 'oidc') {
    return `builtin:${type}`;
  }
  return type;
}

function inferIssuerOrDirectoryId(
  tenantId: string,
  providerId: string,
  type: string,
  config: Record<string, unknown>,
): string {
  if (typeof config.issuer === 'string' && config.issuer.trim() !== '') {
    return canonicalizeIssuerOrDirectoryId(config.issuer);
  }
  if (typeof config.directoryId === 'string' && config.directoryId.trim() !== '') {
    return canonicalizeIssuerOrDirectoryId(config.directoryId);
  }
  if (type === 'email-password') {
    return deterministicBuiltInEmailPasswordIssuer(tenantId);
  }
  return canonicalizeIssuerOrDirectoryId(`${type}:${providerId}:${tenantId}`);
}

function inferKindFromType(type: string): EffectiveProviderEntry['kind'] {
  if (type === 'email-password') {
    return 'password';
  }
  if (type === 'oidc') {
    return 'redirect';
  }
  return 'redirect';
}

function sanitizeOidcPublicConfig(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const allowedKeys = [
    'issuer',
    'clientId',
    'scopes',
    'tokenAuthMethod',
    'pkce',
    'algorithms',
    'clockToleranceSec',
    'caCertPem',
    'internalBackchannelUrl',
    'allowInsecureInternalHttp',
    'claims',
    'fetchUserInfo',
    'allowUnverifiedEmail',
  ];
  for (const key of allowedKeys) {
    if (raw[key] !== undefined) {
      out[key] = structuredClone(raw[key]);
    }
  }
  return out;
}

function sanitizeOidcAdminViewConfig(raw: Record<string, unknown>): Record<string, unknown> {
  const out = sanitizeOidcPublicConfig(raw);
  delete out.caCertPem;
  return out;
}

const CUSTOM_ADAPTER_META_KEYS = new Set([
  'type',
  'id',
  'label',
  'displayName',
  'directoryId',
  'issuer',
  'order',
  'enabled',
  'preset',
  'assurance',
  'providerNamespaceId',
]);
const CUSTOM_ADAPTER_SECRET_KEY_RE = /secret|password|token|private|key|cert|credential/i;

function sanitizeCustomAdapterPublicConfig(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (CUSTOM_ADAPTER_META_KEYS.has(key)) {
      continue;
    }
    if (CUSTOM_ADAPTER_SECRET_KEY_RE.test(key)) {
      out[key] = '[redacted]';
      continue;
    }
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'boolean'
    ) {
      out[key] = value;
    } else if (Array.isArray(value)) {
      out[key] = value.map((item) =>
        typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean'
          ? item
          : '[complex]',
      );
    }
  }
  return out;
}

function rejectUiForbiddenKeys(raw: Record<string, unknown>): void {
  for (const key of UI_FORBIDDEN_OIDC_KEYS) {
    if (raw[key] !== undefined) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Field "${key}" is not allowed via UI configuration.`,
        { details: { field: key } },
      );
    }
  }
}

function normalizeUiOidcConfigPayload(input: {
  readonly providerId: string;
  readonly displayName: string;
  readonly preset?: OidcProviderPreset;
  readonly config: Record<string, unknown>;
  readonly secretInput?: OidcSecretMutationInput;
  readonly existingConfig?: AuthProviderConfigRecord | null;
  readonly allowedSecretEnvPrefixes?: readonly string[];
}): {
  readonly sanitizedConfig: Record<string, unknown>;
  readonly secretSource: AuthProviderSecretSource;
  readonly secretEnvVar?: string;
  readonly plainSecretToEncrypt?: string;
  readonly keepExistingEncrypted: boolean;
} {
  rejectUiForbiddenKeys(input.config);
  if (typeof input.config.clientSecret === 'string' || typeof input.config.clientSecretEnv === 'string') {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'Pass secrets via the structured secret field, not inside config.',
      { details: { field: 'secret' } },
    );
  }

  const rawTokenAuth = input.config.tokenAuthMethod;
  const tokenAuthMethod: OidcTokenAuthMethod =
    rawTokenAuth === 'client_secret_basic' ||
    rawTokenAuth === 'client_secret_post' ||
    rawTokenAuth === 'none'
      ? rawTokenAuth
      : 'client_secret_post';

  const pkce = input.config.pkce !== undefined ? Boolean(input.config.pkce) : true;
  if (tokenAuthMethod === 'none' && !pkce) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'PKCE (S256) must be enabled when tokenAuthMethod is "none".',
      { details: { field: 'pkce' } },
    );
  }

  let caCertPem: string | undefined;
  if (input.config.caCertPem === null || input.config.caCertPem === '') {
    // Explicit clear -> revert to system trust store
    caCertPem = undefined;
  } else if (typeof input.config.caCertPem === 'string' && input.config.caCertPem.trim() !== '') {
    caCertPem = validateCaCertPem(input.config.caCertPem);
  } else if (
    input.config.caCertPem === undefined &&
    typeof input.existingConfig?.config.caCertPem === 'string' &&
    input.existingConfig.config.caCertPem.trim() !== ''
  ) {
    // Preserve stored Root CA PEM across non-CA edits & Edit-mode Test connection
    caCertPem = validateCaCertPem(input.existingConfig.config.caCertPem);
  }

  const candidateForSchema: Record<string, unknown> = {
    type: 'oidc',
    id: input.providerId,
    label: input.displayName,
    ...(input.preset !== undefined ? { preset: input.preset } : {}),
    issuer: input.config.issuer,
    clientId: input.config.clientId,
    tokenAuthMethod,
    pkce,
    ...(input.config.scopes !== undefined ? { scopes: input.config.scopes } : {}),
    ...(input.config.algorithms !== undefined ? { algorithms: input.config.algorithms } : {}),
    ...(input.config.clockToleranceSec !== undefined
      ? { clockToleranceSec: input.config.clockToleranceSec }
      : {}),
    ...(caCertPem !== undefined ? { caCertPem } : {}),
    ...(typeof input.config.internalBackchannelUrl === 'string' &&
    input.config.internalBackchannelUrl.trim() !== ''
      ? { internalBackchannelUrl: input.config.internalBackchannelUrl.trim() }
      : {}),
    ...(input.config.allowInsecureInternalHttp !== undefined
      ? { allowInsecureInternalHttp: Boolean(input.config.allowInsecureInternalHttp) }
      : {}),
    ...(input.config.claims !== undefined ? { claims: input.config.claims } : {}),
    ...(input.config.fetchUserInfo !== undefined ? { fetchUserInfo: input.config.fetchUserInfo } : {}),
    ...(input.config.allowUnverifiedEmail !== undefined
      ? { allowUnverifiedEmail: Boolean(input.config.allowUnverifiedEmail) }
      : {}),
  };

  const parsed = OidcConfigSchema.safeParse(candidateForSchema);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      first ? `${first.path.join('.') || 'config'}: ${first.message}` : 'Invalid OIDC configuration.',
      { details: { field: first?.path.join('.') || 'config' } },
    );
  }

  const sanitizedConfig: Record<string, unknown> = {
    issuer: canonicalizeIssuerOrDirectoryId(parsed.data.issuer),
    clientId: parsed.data.clientId,
    tokenAuthMethod,
    pkce,
    scopes:
      parsed.data.scopes && parsed.data.scopes.length > 0
        ? [...new Set(['openid', ...parsed.data.scopes])]
        : ['openid', 'email', 'profile'],
    algorithms: parsed.data.algorithms
      ? [...parsed.data.algorithms]
      : ([...ALLOWED_OIDC_ALGORITHMS] as OidcSigningAlgorithm[]),
    clockToleranceSec: parsed.data.clockToleranceSec ?? 5,
    ...(caCertPem !== undefined ? { caCertPem } : {}),
    ...(parsed.data.internalBackchannelUrl !== undefined
      ? { internalBackchannelUrl: parsed.data.internalBackchannelUrl }
      : {}),
    allowInsecureInternalHttp: parsed.data.allowInsecureInternalHttp === true,
    ...(parsed.data.claims !== undefined ? { claims: parsed.data.claims } : {}),
    fetchUserInfo: (parsed.data.fetchUserInfo ?? 'auto') as OidcFetchUserInfoMode,
    allowUnverifiedEmail: parsed.data.allowUnverifiedEmail === true,
  };

  const secretInput = input.secretInput ?? { action: input.existingConfig ? 'keep' : 'none' };

  if (tokenAuthMethod === 'none') {
    return {
      sanitizedConfig,
      secretSource: 'none',
      keepExistingEncrypted: false,
    };
  }

  if (secretInput.action === 'clear') {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'A client secret is required unless tokenAuthMethod is "none".',
      { details: { field: 'secret' } },
    );
  }

  if (secretInput.action === 'set_env') {
    const validatedEnv = validateUiSecretEnvVar(
      secretInput.envVar,
      input.allowedSecretEnvPrefixes,
    );
    return {
      sanitizedConfig,
      secretSource: 'env',
      secretEnvVar: validatedEnv,
      keepExistingEncrypted: false,
    };
  }

  if (secretInput.action === 'set_encrypted') {
    if (!secretInput.value || secretInput.value.trim() === '') {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'Client secret value must be non-empty.',
        { details: { field: 'secret' } },
      );
    }
    return {
      sanitizedConfig,
      secretSource: 'encrypted',
      plainSecretToEncrypt: secretInput.value,
      keepExistingEncrypted: false,
    };
  }

  if (secretInput.action === 'keep' && input.existingConfig) {
    if (input.existingConfig.secretSource === 'env' && input.existingConfig.secretEnvVar) {
      return {
        sanitizedConfig,
        secretSource: 'env',
        secretEnvVar: input.existingConfig.secretEnvVar,
        keepExistingEncrypted: false,
      };
    }
    if (input.existingConfig.secretSource === 'encrypted' && input.existingConfig.encryptedSecret) {
      return {
        sanitizedConfig,
        secretSource: 'encrypted',
        keepExistingEncrypted: true,
      };
    }
  }

  throw new GatewayAuthError(
    'KB_RUNTIME_INPUT_INVALID',
    'Client secret is required for confidential OIDC clients (use encrypted value or env: reference).',
    { details: { field: 'secret' } },
  );
}

function computeConfigDigest(
  entries: readonly EffectiveProviderEntry[],
  activeProvidersConfig: Readonly<Record<string, ProviderConfigEntry>>,
): string {
  const canonicalEntries = entries.map((e) => ({
    id: e.providerId,
    type: e.type,
    name: e.displayName,
    preset: e.preset ?? null,
    enabled: e.enabled,
    order: e.order,
    ns: e.providerNamespaceId ?? null,
    iss: e.issuerOrDirectoryId,
    assurance: e.assurance ?? null,
    secretSource: e.secretSource ?? null,
    secretEnvVar: e.secretEnvVar ?? null,
    publicConfig: e.publicConfig,
    conflict: e.conflict?.code ?? null,
    src: e.source,
  }));
  const sortedActive = Object.keys(activeProvidersConfig)
    .sort()
    .map((k) => [k, activeProvidersConfig[k]]);
  return createHash('sha256')
    .update(JSON.stringify({ entries: canonicalEntries, active: sortedActive }))
    .digest('hex')
    .slice(0, 16);
}

/**
 * Pure effective-state resolution combining declarative `kb.config.jsonc`
 * providers, DB `auth_provider_configs`, and immutable `auth_provider_instances`
 * (`S-507.6`, Plan v7 §5.1).
 */
export function resolveEffectiveAuthState(
  input: ResolveEffectiveAuthStateInput,
): ResolvedEffectiveAuthState {
  const declarativeMap = input.declarativeProviders ?? {};
  const hasDeclarativeMap = Object.keys(declarativeMap).length > 0;
  const dbById = new Map(input.dbConfigs.map((c) => [c.providerId, c]));
  const instanceById = new Map(input.instances.map((i) => [i.providerId, i]));

  const effectiveProviders: EffectiveProviderEntry[] = [];
  const activeProvidersConfig: Record<string, ProviderConfigEntry> = {};
  const conflicts: AuthProviderConflict[] = [];

  // 1. Built-in `email-password` effective state
  const dbEmailPwd = dbById.get('email-password');
  const declEmailPwd = declarativeMap['email-password'];
  const emailPwdEnabled =
    dbEmailPwd !== undefined
      ? dbEmailPwd.enabled
      : declEmailPwd !== undefined
        ? declEmailPwd.enabled !== false
        : !hasDeclarativeMap;
  const emailPwdInstance = instanceById.get('email-password');
  const emailPwdIssuer = deterministicBuiltInEmailPasswordIssuer(input.tenantId);

  effectiveProviders.push({
    providerId: 'email-password',
    type: 'email-password',
    kind: 'password',
    adapterPackageId: 'builtin:email-password',
    issuerOrDirectoryId: emailPwdIssuer,
    displayName: dbEmailPwd?.displayName ?? 'Email & Password',
    source: 'builtin',
    enabled: emailPwdEnabled,
    order: 0,
    providerNamespaceId:
      emailPwdInstance?.providerNamespaceId ??
      deterministicBuiltInEmailPasswordNamespaceId(input.tenantId),
    secretConfigured: false,
    caCertConfigured: false,
    publicConfig: {},
  });

  if (emailPwdEnabled) {
    activeProvidersConfig['email-password'] = {
      type: 'email-password',
      enabled: true,
    };
  }

  // 2. External declarative providers (config-owned, read-only)
  const seenIds = new Set<string>(['email-password']);
  for (const [providerId, entry] of Object.entries(declarativeMap)) {
    if (providerId === 'email-password') {
      continue;
    }
    seenIds.add(providerId);
    const adapterPackageId = inferAdapterPackageId(entry.type);
    const issuerOrDirectoryId = inferIssuerOrDirectoryId(
      input.tenantId,
      providerId,
      entry.type,
      entry,
    );
    const existingInstance = instanceById.get(providerId);
    let conflict: AuthProviderConflict | undefined;

    if (
      existingInstance &&
      (existingInstance.adapterPackageId !== adapterPackageId ||
        existingInstance.issuerOrDirectoryId !== issuerOrDirectoryId)
    ) {
      conflict = {
        providerId,
        code: 'issuer_or_adapter_mismatch',
        message: `Provider "${providerId}" conflicts with existing namespace "${existingInstance.providerNamespaceId}" (adapter or issuer mismatch) and is quarantined.`,
        existingNamespaceId: existingInstance.providerNamespaceId,
      };
      conflicts.push(conflict);
    }

    const dbCollision = dbById.get(providerId);
    if (dbCollision && !conflict) {
      const shadowedConflict: AuthProviderConflict = {
        providerId,
        code: 'shadowed_by_config',
        message: `UI-managed provider "${providerId}" is shadowed by declarative config.`,
        existingNamespaceId: existingInstance?.providerNamespaceId,
      };
      conflicts.push(shadowedConflict);
    }

    const enabled = entry.enabled !== false && !conflict;
    const publicConfig =
      entry.type === 'oidc'
        ? sanitizeOidcPublicConfig(entry)
        : sanitizeCustomAdapterPublicConfig(entry);
    const caCertConfigured = Boolean(
      (typeof entry.caCertPem === 'string' && entry.caCertPem.trim()) ||
        (typeof entry.caCertFile === 'string' && entry.caCertFile.trim()) ||
        (typeof entry.caCertEnv === 'string' && entry.caCertEnv.trim()),
    );

    effectiveProviders.push({
      providerId,
      type: entry.type,
      kind: inferKindFromType(entry.type),
      adapterPackageId,
      issuerOrDirectoryId,
      displayName: typeof entry.label === 'string' && entry.label.trim() ? entry.label.trim() : providerId,
      ...(entry.preset === 'generic' || entry.preset === 'keycloak' || entry.preset === 'google'
        ? { preset: entry.preset }
        : {}),
      source: 'config',
      enabled,
      order: 50,
      ...(existingInstance && !conflict
        ? { providerNamespaceId: existingInstance.providerNamespaceId }
        : {}),
      ...(entry.assurance ? { assurance: { ...entry.assurance } } : {}),
      secretSource:
        typeof entry.clientSecretEnv === 'string'
          ? 'env'
          : typeof entry.clientSecret === 'string'
            ? 'encrypted'
            : 'none',
      ...(typeof entry.clientSecretEnv === 'string' ? { secretEnvVar: entry.clientSecretEnv } : {}),
      secretConfigured: Boolean(entry.clientSecretEnv || entry.clientSecret),
      caCertConfigured,
      publicConfig,
      ...(conflict ? { conflict } : {}),
    });

    if (enabled) {
      activeProvidersConfig[providerId] = {
        ...entry,
        enabled: true,
      };
    }
  }

  // 3. UI-managed DB providers
  for (const dbCfg of input.dbConfigs) {
    if (seenIds.has(dbCfg.providerId)) {
      continue;
    }
    const adapterPackageId = inferAdapterPackageId(dbCfg.type);
    const issuerOrDirectoryId = inferIssuerOrDirectoryId(
      input.tenantId,
      dbCfg.providerId,
      dbCfg.type,
      dbCfg.config,
    );
    const existingInstance = instanceById.get(dbCfg.providerId);
    let conflict: AuthProviderConflict | undefined;

    if (
      existingInstance &&
      (existingInstance.adapterPackageId !== adapterPackageId ||
        existingInstance.issuerOrDirectoryId !== issuerOrDirectoryId)
    ) {
      conflict = {
        providerId: dbCfg.providerId,
        code: 'issuer_or_adapter_mismatch',
        message: `Provider "${dbCfg.providerId}" conflicts with existing namespace "${existingInstance.providerNamespaceId}" (adapter or issuer mismatch) and is quarantined.`,
        existingNamespaceId: existingInstance.providerNamespaceId,
      };
      conflicts.push(conflict);
    }

    let enabled = dbCfg.enabled && !conflict;
    const publicConfig = dbCfg.type === 'oidc' ? sanitizeOidcPublicConfig(dbCfg.config) : {};
    const caCertConfigured = Boolean(
      typeof dbCfg.config.caCertPem === 'string' && dbCfg.config.caCertPem.trim(),
    );
    const secretConfigured =
      (dbCfg.secretSource === 'env' && Boolean(dbCfg.secretEnvVar)) ||
      (dbCfg.secretSource === 'encrypted' && Boolean(dbCfg.encryptedSecret));

    let runtimeEntry: ProviderConfigEntry | undefined;
    if (enabled) {
      const candidateEntry: ProviderConfigEntry = {
        type: dbCfg.type,
        enabled: true,
        label: dbCfg.displayName,
        ...(dbCfg.preset !== undefined ? { preset: dbCfg.preset } : {}),
        ...publicConfig,
        ...(dbCfg.assurance ? { assurance: { ...dbCfg.assurance } } : {}),
      };
      try {
        if (dbCfg.secretSource === 'env' && dbCfg.secretEnvVar) {
          validateUiSecretEnvVar(dbCfg.secretEnvVar, input.allowedSecretEnvPrefixes);
          candidateEntry.clientSecretEnv = dbCfg.secretEnvVar;
        } else if (dbCfg.secretSource === 'encrypted' && dbCfg.encryptedSecret) {
          if (!existingInstance) {
            throw new GatewayAuthError(
              'KB_AUTH_CONFIG_SYNC_FAILED',
              `Missing provider instance namespace for encrypted provider "${dbCfg.providerId}".`,
            );
          }
          candidateEntry.clientSecret = input.secretCipher.decrypt(dbCfg.encryptedSecret, {
            tenantId: input.tenantId,
            providerId: dbCfg.providerId,
            providerNamespaceId: existingInstance.providerNamespaceId,
            field: 'clientSecret',
          });
        }
        runtimeEntry = candidateEntry;
      } catch (err) {
        if (input.strictProviderIds?.has(dbCfg.providerId)) {
          throw err;
        }
        conflict = {
          providerId: dbCfg.providerId,
          code: 'activation_failed',
          message: `Provider "${dbCfg.providerId}" failed secret validation and is quarantined: ${err instanceof Error ? err.message : String(err)}`,
          ...(existingInstance ? { existingNamespaceId: existingInstance.providerNamespaceId } : {}),
        };
        conflicts.push(conflict);
        enabled = false;
      }
    }

    effectiveProviders.push({
      providerId: dbCfg.providerId,
      type: dbCfg.type,
      kind: inferKindFromType(dbCfg.type),
      adapterPackageId,
      issuerOrDirectoryId,
      displayName: dbCfg.displayName,
      ...(dbCfg.preset !== undefined ? { preset: dbCfg.preset } : {}),
      source: 'ui',
      enabled,
      order: dbCfg.order,
      ...(existingInstance && conflict?.code !== 'issuer_or_adapter_mismatch'
        ? { providerNamespaceId: existingInstance.providerNamespaceId }
        : {}),
      ...(dbCfg.assurance ? { assurance: { ...dbCfg.assurance } } : {}),
      ...(dbCfg.secretSource !== undefined ? { secretSource: dbCfg.secretSource } : {}),
      ...(dbCfg.secretEnvVar !== undefined ? { secretEnvVar: dbCfg.secretEnvVar } : {}),
      secretConfigured,
      caCertConfigured,
      publicConfig,
      ...(conflict ? { conflict } : {}),
    });

    if (enabled && runtimeEntry) {
      activeProvidersConfig[dbCfg.providerId] = runtimeEntry;
    }
  }

  effectiveProviders.sort((a, b) =>
    a.order !== b.order ? a.order - b.order : a.providerId.localeCompare(b.providerId),
  );

  return {
    activeProvidersConfig,
    effectiveProviders,
    conflicts,
    configDigest: computeConfigDigest(effectiveProviders, activeProvidersConfig),
  };
}

// ── RuntimeAuthConfigManager ──────────────────────────────────────────────────

export interface RuntimeAuthConfigManagerOptions {
  readonly docs: IDocumentDatabase;
  readonly providerConfigs: AuthProviderConfigsStore;
  readonly providerInstances: AuthProviderInstancesStore;
  readonly settings: AuthSettingsStore;
  readonly policyRevisions: PolicyRevisionsStore;
  readonly secretCipher: AuthSecretCipher;
  readonly declarativeProviders: ProvidersConfig;
  readonly buildProviderDeps: (tenantId: string) => IdentityProviderDeps;
  readonly allowedSecretEnvPrefixes?: readonly string[];
  readonly platformRoot?: string;
  readonly packagePolicy?: AdapterPackagePolicyOptions;
  readonly pdp?: UnifiedPolicyDecisionPoint;
  readonly roles?: RolesStore;
  readonly audit?: SecurityAuditStore;
}

export class RuntimeAuthConfigManager {
  private readonly snapshots = new Map<string, RuntimeAuthSnapshot>();
  private readonly inFlightReconcile = new Map<string, Promise<RuntimeAuthSnapshot>>();

  constructor(private readonly opts: RuntimeAuthConfigManagerOptions) {}

  getSnapshot(tenantId: string): RuntimeAuthSnapshot | undefined {
    return this.snapshots.get(tenantId);
  }

  getRegistry(tenantId: string): ProviderRegistry | undefined {
    return this.snapshots.get(tenantId)?.registry;
  }

  getSettings(tenantId: string): AuthTenantSettingsRecord {
    return this.snapshots.get(tenantId)?.settings ?? createDefaultAuthTenantSettings(tenantId);
  }

  getProvisioning(tenantId: string): AccountProvisioningConfig {
    const s = this.getSettings(tenantId);
    return {
      mode: s.provisioning.mode,
      allowedDomains: [...s.provisioning.allowedDomains],
      requiredGroups: [...s.provisioning.requiredGroups],
      defaultOrgRoleId: s.provisioning.defaultOrgRoleId,
    };
  }

  /**
   * Monotonic swap: only replaces local snapshot if `snapshot.revision` strictly
   * advances beyond the currently held revision.
   */
  applyCommittedSnapshot(tenantId: string, snapshot: RuntimeAuthSnapshot): void {
    const current = this.snapshots.get(tenantId);
    if (!current || snapshot.revision > current.revision) {
      this.snapshots.set(tenantId, snapshot);
      this.opts.pdp?.clearCaches();
      if (current && current.registry !== snapshot.registry) {
        const prevRegistry = current.registry;
        const timer = setTimeout(() => {
          void prevRegistry.dispose().catch(() => undefined);
        }, 10_000);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
      }
    } else if (current.registry !== snapshot.registry) {
      void snapshot.registry.dispose().catch(() => undefined);
    }
  }

  async initializeForStartup(tenantId: string): Promise<RuntimeAuthSnapshot> {
    const revision = await this.opts.policyRevisions.getAuthoritativeRevision(tenantId);
    if (revision === null) {
      throw new GatewayAuthError(
        'KB_AUTH_CONFIG_SYNC_FAILED',
        `Missing authoritative policy revision during startup for tenant "${tenantId}".`,
      );
    }
    const snapshot = await this.reconcileFromStore(tenantId, revision);
    return snapshot;
  }

  private async isTenantInitializedInStore(tenantId: string): Promise<boolean> {
    if ((await this.opts.providerConfigs.listByTenant(tenantId)).length > 0) {
      return true;
    }
    if ((await this.opts.providerInstances.listByTenant(tenantId)).length > 0) {
      return true;
    }
    if (this.opts.roles && (await this.opts.roles.hasPersistedRoles(tenantId))) {
      return true;
    }
    const existingUsers = await this.opts.docs
      .find<BaseDocument & { tenantId: string }>('users', { tenantId: { $eq: tenantId } }, { limit: 1 })
      .catch(() => []);
    return existingUsers.length > 0;
  }

  /**
   * Ensure local in-memory snapshot matches the authoritative `policyRevision`
   * stored in `IDocumentDatabase`. Fails closed (`503 KB_AUTH_CONFIG_SYNC_FAILED`)
   * on lookup failure, missing doc on an initialized tenant, revision regression,
   * or rebuild failure. Unknown/uninitialized tenants return an uncached empty
   * snapshot so downstream auth rejects spoofed `Host` headers with `401`/`404`.
   */
  async ensureFresh(tenantId: string): Promise<RuntimeAuthSnapshot> {
    const current = this.snapshots.get(tenantId);
    let authoritativeRevision: number | null;
    try {
      authoritativeRevision = await this.opts.policyRevisions.getAuthoritativeRevision(tenantId);
    } catch (err) {
      throw new GatewayAuthError(
        'KB_AUTH_CONFIG_SYNC_FAILED',
        `Failed to read authoritative policy revision for tenant "${tenantId}".`,
        { cause: err },
      );
    }

    if (authoritativeRevision === null) {
      if (current !== undefined || (await this.isTenantInitializedInStore(tenantId))) {
        throw new GatewayAuthError(
          'KB_AUTH_CONFIG_SYNC_FAILED',
          `Missing authoritative policy revision for tenant "${tenantId}".`,
        );
      }
      return {
        tenantId,
        revision: 0,
        registry: new ProviderRegistry(),
        settings: createDefaultAuthTenantSettings(tenantId),
        effectiveProviders: [],
        conflicts: [],
        configDigest: 'uninitialized',
      };
    }
    if (current && authoritativeRevision < current.revision) {
      throw new GatewayAuthError(
        'KB_AUTH_CONFIG_SYNC_FAILED',
        `Authoritative policy revision regressed for tenant "${tenantId}" (local=${current.revision}, authoritative=${authoritativeRevision}).`,
      );
    }
    if (current && authoritativeRevision === current.revision) {
      return current;
    }

    return this.reconcileFromStore(tenantId, authoritativeRevision);
  }

  private async reconcileFromStore(
    tenantId: string,
    triggeredAuthoritativeRevision: number,
  ): Promise<RuntimeAuthSnapshot> {
    const existing = this.inFlightReconcile.get(tenantId);
    if (existing) {
      const result = await existing;
      if (result.revision >= triggeredAuthoritativeRevision) {
        return result;
      }
    }

    const work = (async (): Promise<RuntimeAuthSnapshot> => {
      try {
        const snapshotData = await runInDocumentTransaction(
          this.opts.docs,
          [
            () => this.opts.providerConfigs.ensureSchema(),
            () => this.opts.providerInstances.ensureSchema(),
            () => this.opts.settings.ensureSchema(),
            () => this.opts.policyRevisions.ensureSchema(),
          ],
          async (tx) => {
            const snapshotRevision = await this.opts.policyRevisions.getAuthoritativeRevision(
              tenantId,
              tx,
            );
            const dbConfigs = await this.opts.providerConfigs.listByTenant(tenantId, tx);
            const instances = await this.opts.providerInstances.listByTenant(tenantId, tx);
            const settings = await this.opts.settings.getEffective(tenantId, tx);
            return { snapshotRevision, dbConfigs, instances, settings };
          },
        );

        if (
          snapshotData.snapshotRevision === null ||
          snapshotData.snapshotRevision < triggeredAuthoritativeRevision
        ) {
          throw new GatewayAuthError(
            'KB_AUTH_CONFIG_SYNC_FAILED',
            `Consistent snapshot revision (${snapshotData.snapshotRevision}) lagged behind triggered authoritative revision (${triggeredAuthoritativeRevision}).`,
          );
        }

        const resolved = resolveEffectiveAuthState({
          tenantId,
          declarativeProviders: this.opts.declarativeProviders,
          dbConfigs: snapshotData.dbConfigs,
          instances: snapshotData.instances,
          settings: snapshotData.settings,
          secretCipher: this.opts.secretCipher,
          allowedSecretEnvPrefixes: this.opts.allowedSecretEnvPrefixes,
        });

        const current = this.snapshots.get(tenantId);
        let registry: ProviderRegistry;
        const runtimeConflicts = [...resolved.conflicts];
        let effectiveProviders = resolved.effectiveProviders;
        let configDigest = resolved.configDigest;

        if (current && current.configDigest === resolved.configDigest) {
          // Reuse existing registry when provider configuration/secrets are unchanged
          // (e.g., RBAC role/mapping edits or SSO login revision bumps, `M2` / `L8`).
          registry = current.registry;
        } else {
          const buildFailures: Array<{ providerId: string; error: unknown }> = [];
          const built = await buildCandidateProviderRegistry(
            resolved.activeProvidersConfig,
            this.opts.buildProviderDeps(tenantId),
            {
              platformRoot: this.opts.platformRoot,
              packagePolicy: this.opts.packagePolicy,
              allowEmpty: true,
              tolerateProviderErrors: true,
              onProviderError: (failedId, error) => {
                buildFailures.push({ providerId: failedId, error });
              },
            },
          );
          registry = built.registry;

          if (buildFailures.length > 0) {
            const failedMap = new Map<string, AuthProviderConflict>();
            for (const f of buildFailures) {
              const c: AuthProviderConflict = {
                providerId: f.providerId,
                code: 'activation_failed',
                message: `Provider "${f.providerId}" failed activation and is quarantined: ${f.error instanceof Error ? f.error.message : String(f.error)}`,
              };
              runtimeConflicts.push(c);
              failedMap.set(f.providerId, c);
              if (this.opts.audit) {
                void this.opts.audit
                  .append({
                    tenantId,
                    action: 'auth.provider.activation_failed',
                    actorId: 'system',
                    targetId: f.providerId,
                    outcome: 'deny',
                    ...(f.error instanceof GatewayAuthError ? { code: f.error.code } : {}),
                    details: {
                      providerId: f.providerId,
                      reason: f.error instanceof Error ? f.error.message : String(f.error),
                      quarantined: true,
                    },
                  })
                  .catch(() => undefined);
              }
            }
            effectiveProviders = effectiveProviders.map((entry) => {
              const c = failedMap.get(entry.providerId);
              return c ? { ...entry, enabled: false, conflict: c } : entry;
            });
            const remainingActive = Object.fromEntries(
              Object.entries(resolved.activeProvidersConfig).filter(
                ([id]) => !failedMap.has(id),
              ),
            );
            configDigest = computeConfigDigest(effectiveProviders, remainingActive);
          }
        }

        const nextSnapshot: RuntimeAuthSnapshot = {
          tenantId,
          revision: snapshotData.snapshotRevision,
          registry,
          settings: snapshotData.settings,
          effectiveProviders,
          conflicts: runtimeConflicts,
          configDigest,
        };

        this.applyCommittedSnapshot(tenantId, nextSnapshot);
        return this.snapshots.get(tenantId) ?? nextSnapshot;
      } catch (err) {
        if (err instanceof GatewayAuthError && err.code === 'KB_AUTH_CONFIG_SYNC_FAILED') {
          throw err;
        }
        throw new GatewayAuthError(
          'KB_AUTH_CONFIG_SYNC_FAILED',
          `Failed to reconcile runtime auth configuration for tenant "${tenantId}": ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
    })();

    this.inFlightReconcile.set(tenantId, work);
    try {
      return await work;
    } finally {
      if (this.inFlightReconcile.get(tenantId) === work) {
        this.inFlightReconcile.delete(tenantId);
      }
    }
  }
}

// ── AuthConfigurationService ──────────────────────────────────────────────────

export type OidcSecretMutationInput =
  | { readonly action: 'keep' }
  | { readonly action: 'none' }
  | { readonly action: 'clear' }
  | { readonly action: 'set_encrypted'; readonly value: string }
  | { readonly action: 'set_env'; readonly envVar: string };

export interface CreateOidcProviderInput {
  readonly tenantId: string;
  readonly providerId: string;
  readonly displayName: string;
  readonly preset?: OidcProviderPreset;
  readonly enabled?: boolean;
  readonly order?: number;
  readonly expectedRevision: number;
  readonly config: Record<string, unknown>;
  readonly secret: OidcSecretMutationInput;
  readonly assurance?: ProviderAssurancePolicy;
  readonly actorId: string;
}

export interface UpdateProviderInput {
  readonly tenantId: string;
  readonly providerId: string;
  readonly expectedRevision: number;
  readonly enabled?: boolean;
  readonly displayName?: string;
  readonly order?: number;
  readonly config?: Record<string, unknown>;
  readonly secret?: OidcSecretMutationInput;
  readonly assurance?: ProviderAssurancePolicy;
  readonly actorId: string;
}

export interface DeleteProviderInput {
  readonly tenantId: string;
  readonly providerId: string;
  readonly expectedRevision: number;
  readonly actorId: string;
}

export interface UpdateProvisioningInput {
  readonly tenantId: string;
  readonly expectedRevision: number;
  readonly provisioning: {
    readonly mode: ProvisioningMode;
    readonly allowedDomains?: readonly string[];
    readonly requiredGroups?: readonly string[];
    readonly defaultOrgRoleId?: string;
  };
  readonly autoRedirectSso?: boolean;
  readonly actorId: string;
}

export interface TestDraftOidcInput {
  readonly tenantId: string;
  readonly providerId?: string;
  readonly existingProviderId?: string;
  readonly config: Record<string, unknown>;
  readonly secret?: OidcSecretMutationInput;
}

export interface UnlinkUserIdentityInput {
  readonly tenantId: string;
  readonly targetUserId: string;
  readonly identityId: string;
  readonly actorId: string;
  readonly expectedRevision?: number;
}

export interface AuthConfigurationServiceOptions {
  readonly docs: IDocumentDatabase;
  readonly providerConfigs: AuthProviderConfigsStore;
  readonly providerInstances: AuthProviderInstancesStore;
  readonly settings: AuthSettingsStore;
  readonly idpGroupMappings: IdpGroupMappingsStore;
  readonly users: UsersStore;
  readonly credentials: CredentialsStore;
  readonly userIdentities: UserIdentitiesStore;
  readonly policyRevisions: PolicyRevisionsStore;
  readonly secretCipher: AuthSecretCipher;
  readonly runtimeManager: RuntimeAuthConfigManager;
  readonly declarativeProviders: ProvidersConfig;
  readonly buildProviderDeps: (tenantId: string) => IdentityProviderDeps;
  readonly allowedSecretEnvPrefixes?: readonly string[];
  readonly platformRoot?: string;
  readonly packagePolicy?: AdapterPackagePolicyOptions;
  readonly pdp?: UnifiedPolicyDecisionPoint;
  readonly roles?: RolesStore;
  readonly audit?: SecurityAuditStore;
  readonly isNonPersistentStorage?: boolean;
  readonly probeTimeoutMs?: number;
  readonly testFetch?: typeof globalThis.fetch;
}

interface ConsistentReadSnapshot {
  readonly snapshotRevision: number;
  readonly dbConfigs: AuthProviderConfigRecord[];
  readonly instances: AuthProviderInstanceRecord[];
  readonly settings: AuthTenantSettingsRecord;
}

export class AuthConfigurationService {
  constructor(private readonly opts: AuthConfigurationServiceOptions) {}

  private async readConsistentSnapshot(tenantId: string): Promise<ConsistentReadSnapshot> {
    return runInDocumentTransaction(
      this.opts.docs,
      [
        () => this.opts.providerConfigs.ensureSchema(),
        () => this.opts.providerInstances.ensureSchema(),
        () => this.opts.settings.ensureSchema(),
        () => this.opts.policyRevisions.ensureSchema(),
      ],
      async (tx) => {
        const snapshotRevision = await this.opts.policyRevisions.getAuthoritativeRevision(
          tenantId,
          tx,
        );
        if (snapshotRevision === null) {
          throw new GatewayAuthError(
            'KB_AUTH_CONFIG_SYNC_FAILED',
            `Missing authoritative policy revision for tenant "${tenantId}".`,
          );
        }
        const dbConfigs = await this.opts.providerConfigs.listByTenant(tenantId, tx);
        const instances = await this.opts.providerInstances.listByTenant(tenantId, tx);
        const settings = await this.opts.settings.getEffective(tenantId, tx);
        return { snapshotRevision, dbConfigs, instances, settings };
      },
    );
  }

  private assertExpectedRevision(expectedRevision: number, currentRevision: number): void {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'expectedRevision must be a positive integer.',
        { details: { field: 'expectedRevision' } },
      );
    }
    if (expectedRevision !== currentRevision) {
      throw new GatewayAuthError(
        'KB_AUTH_CONFIG_CONFLICT',
        `Configuration revision mismatch (expected ${expectedRevision}, current ${currentRevision}).`,
        { details: { expectedRevision, currentRevision } },
      );
    }
  }

  private async emitActivationFailedAudit(
    tenantId: string,
    actorId: string,
    error: unknown,
  ): Promise<void> {
    if (!this.opts.audit) {
      return;
    }
    await this.opts.audit.append({
      tenantId,
      action: 'auth.provider.activation_failed',
      actorId,
      outcome: 'deny',
      ...(error instanceof GatewayAuthError ? { code: error.code } : {}),
      details: {
        reason: error instanceof Error ? error.message : String(error),
        preservedFallback: true,
      },
    });
  }

  private async probeRegistryProviders(
    registry: ProviderRegistry,
  ): Promise<Map<string, IdentityProviderOperationalState>> {
    const out = new Map<string, IdentityProviderOperationalState>();
    const entries = registry.list();
    await Promise.all(
      entries.map(async (summary) => {
        const adapter = registry.getAdapter(summary.id);
        if (!adapter) {
          return;
        }
        const state = await evaluateLiveOperationalState(adapter, {
          timeoutMs: this.opts.probeTimeoutMs,
        });
        out.set(summary.id, state);
      }),
    );
    return out;
  }

  private buildSignInProviderStates(
    effectiveProviders: readonly EffectiveProviderEntry[],
    probes: ReadonlyMap<string, IdentityProviderOperationalState>,
  ): EffectiveSignInProviderState[] {
    return effectiveProviders.map((entry) => {
      const probe = entry.enabled ? probes.get(entry.providerId) : undefined;
      return {
        providerId: entry.providerId,
        kind: entry.kind,
        enabled: entry.enabled,
        ...(entry.providerNamespaceId !== undefined
          ? { providerNamespaceId: entry.providerNamespaceId }
          : {}),
        operationalState: entry.enabled ? (probe?.state ?? 'indeterminate') : 'unavailable',
      };
    });
  }

  private async resolveAuditActorMeta(
    actorId: string | undefined,
    tx?: IDocumentTransaction,
  ): Promise<{ actorId?: string; actorType?: string; actorLabel?: string }> {
    if (!actorId) {
      return {};
    }
    try {
      const u = await this.opts.users.getById(actorId, tx);
      const label = u?.displayName?.trim() || u?.email?.trim() || actorId;
      return { actorId, actorType: 'user', actorLabel: label };
    } catch {
      return { actorId, actorType: 'user' };
    }
  }

  private async verifyTxRevisionMatches(
    tenantId: string,
    snapshotRevision: number,
    tx: IDocumentTransaction,
  ): Promise<void> {
    const current = await this.opts.policyRevisions.getAuthoritativeRevision(tenantId, tx);
    if (current === null) {
      throw new GatewayAuthError(
        'KB_AUTH_CONFIG_SYNC_FAILED',
        `Missing authoritative policy revision for tenant "${tenantId}".`,
      );
    }
    if (current !== snapshotRevision) {
      throw new GatewayAuthError(
        'KB_AUTH_CONFIG_CONFLICT',
        `Configuration changed concurrently (expected revision ${snapshotRevision}, current ${current}).`,
        { details: { expectedRevision: snapshotRevision, currentRevision: current } },
      );
    }
  }

  private async listEnsureSchemas(): Promise<Array<() => Promise<void>>> {
    return [
      () => this.opts.providerConfigs.ensureSchema(),
      () => this.opts.providerInstances.ensureSchema(),
      () => this.opts.settings.ensureSchema(),
      () => this.opts.idpGroupMappings.ensureSchema(),
      () => this.opts.users.ensureSchema(),
      () => this.opts.credentials.ensureSchema(),
      () => this.opts.userIdentities.ensureSchema(),
      () => this.opts.policyRevisions.ensureSchema(),
      ...(this.opts.audit ? [() => this.opts.audit!.ensureSchema()] : []),
    ];
  }

  async listAdminProviders(tenantId: string): Promise<AdminProvidersListResult> {
    const snapshot = await this.readConsistentSnapshot(tenantId);
    const resolved = resolveEffectiveAuthState({
      tenantId,
      declarativeProviders: this.opts.declarativeProviders,
      dbConfigs: snapshot.dbConfigs,
      instances: snapshot.instances,
      settings: snapshot.settings,
      secretCipher: this.opts.secretCipher,
      allowedSecretEnvPrefixes: this.opts.allowedSecretEnvPrefixes,
    });

    let probes = new Map<string, IdentityProviderOperationalState>();
    let activeRegistry: ProviderRegistry | undefined;
    try {
      const runtimeSnap = await this.opts.runtimeManager.ensureFresh(tenantId);
      activeRegistry = runtimeSnap.registry;
      const list = await runtimeSnap.registry.operationalList({ timeoutMs: this.opts.probeTimeoutMs });
      probes = new Map(list.map((info) => [info.id, info.operational]));
    } catch {
      // Leave probes empty -> operationalState reports 'indeterminate'.
    }

    const providers: AdminAuthProviderView[] = resolved.effectiveProviders.map((entry) => {
      const op = entry.enabled ? probes.get(entry.providerId) : undefined;
      const liveAdapter = activeRegistry?.getAdapter(entry.providerId);
      const resolvedKind = liveAdapter?.kind ?? entry.kind;
      const resolvedDisplayName =
        entry.source === 'config' &&
        liveAdapter?.label &&
        entry.displayName === entry.providerId
          ? liveAdapter.label
          : entry.displayName;
      return {
        id: entry.providerId,
        type: entry.type,
        kind: resolvedKind,
        adapterPackageId: entry.adapterPackageId,
        issuerOrDirectoryId: entry.issuerOrDirectoryId,
        displayName: resolvedDisplayName,
        ...(entry.preset !== undefined ? { preset: entry.preset } : {}),
        source: entry.source,
        enabled: entry.enabled,
        ...(entry.providerNamespaceId !== undefined
          ? { providerNamespaceId: entry.providerNamespaceId }
          : {}),
        ...(typeof entry.publicConfig.issuer === 'string'
          ? { issuer: entry.publicConfig.issuer }
          : {}),
        ...(typeof entry.publicConfig.clientId === 'string'
          ? { clientId: entry.publicConfig.clientId }
          : {}),
        secretConfigured: entry.secretConfigured,
        caCertConfigured: entry.caCertConfigured,
        ...(entry.secretSource !== undefined ? { secretSource: entry.secretSource } : {}),
        ...(entry.secretEnvVar !== undefined ? { secretEnvVar: entry.secretEnvVar } : {}),
        ...(entry.assurance !== undefined ? { assurance: { ...entry.assurance } } : {}),
        config:
          entry.type === 'oidc'
            ? sanitizeOidcAdminViewConfig(entry.publicConfig)
            : structuredClone(entry.publicConfig),
        ...(entry.conflict !== undefined ? { conflict: entry.conflict } : {}),
        operationalState: entry.enabled ? (op?.state ?? 'indeterminate') : 'unavailable',
        ...(op?.checkedAt !== undefined ? { checkedAt: op.checkedAt } : {}),
        ...(op && op.state === 'unavailable' ? { failure: op.failure } : {}),
      };
    });

    // Compute whether email-password can currently be disabled for the root Owner.
    let canDisablePassword = false;
    let disablePasswordBlockReason: string | undefined;
    const owner = await this.opts.users.findOwnerByTenant(tenantId);
    if (!owner) {
      canDisablePassword = true;
    } else {
      const ownerIdentities = await this.opts.userIdentities.listByUser(tenantId, owner.userId);
      const ownerCreds = await this.opts.credentials.getCredential(owner.userId, 'email-password');
      const simulated = resolved.effectiveProviders.map((entry) => ({
        providerId: entry.providerId,
        kind: entry.kind,
        enabled: entry.providerId === 'email-password' ? false : entry.enabled,
        ...(entry.providerNamespaceId !== undefined
          ? { providerNamespaceId: entry.providerNamespaceId }
          : {}),
        operationalState:
          entry.providerId === 'email-password'
            ? ('unavailable' as const)
            : entry.enabled
              ? (probes.get(entry.providerId)?.state ?? ('indeterminate' as const))
              : ('unavailable' as const),
      }));
      const check = evaluateUserSignInMethods({
        user: owner,
        credentials: ownerCreds ? [ownerCreds] : [],
        userIdentities: ownerIdentities,
        effectiveProviders: simulated,
      });
      canDisablePassword = check.hasUsableMethod;
      if (!canDisablePassword) {
        disablePasswordBlockReason =
          check.indeterminateMethods.length > 0 || check.unavailableMethods.length > 0
            ? 'owner_external_provider_not_operational'
            : 'owner_has_no_linked_external_identity';
      }
    }

    return {
      configRevision: snapshot.snapshotRevision,
      ...(this.opts.isNonPersistentStorage
        ? { persistenceWarning: 'Non-persistent storage: changes will not survive restart.' }
        : {}),
      canDisablePassword,
      ...(disablePasswordBlockReason !== undefined ? { disablePasswordBlockReason } : {}),
      providers,
    };
  }

  async getProvisioning(
    tenantId: string,
  ): Promise<{ configRevision: number; settings: AuthTenantSettingsRecord }> {
    const snapshot = await this.readConsistentSnapshot(tenantId);
    return {
      configRevision: snapshot.snapshotRevision,
      settings: snapshot.settings,
    };
  }

  async createOidcProvider(input: CreateOidcProviderInput): Promise<RuntimeAuthSnapshot> {
    const providerId = assertUiProviderId(input.providerId);
    if (providerId === 'email-password') {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'Provider id "email-password" is reserved for the built-in password provider.',
        { details: { field: 'providerId' } },
      );
    }

    // Phase 1: Consistent read snapshot
    const snapshot = await this.readConsistentSnapshot(input.tenantId);
    this.assertExpectedRevision(input.expectedRevision, snapshot.snapshotRevision);

    if (this.opts.declarativeProviders && Object.prototype.hasOwnProperty.call(this.opts.declarativeProviders, providerId)) {
      throw new GatewayAuthError(
        'KB_AUTH_CONFIG_MANAGED',
        `Provider "${providerId}" is managed by declarative config and cannot be created via UI.`,
        { details: { providerId } },
      );
    }
    if (snapshot.dbConfigs.some((c) => c.providerId === providerId)) {
      throw new GatewayAuthError(
        'KB_UPDATE_CONFLICT',
        `Provider "${providerId}" already exists.`,
        { details: { providerId } },
      );
    }

    const displayName = input.displayName.trim();
    if (!displayName) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'displayName must be non-empty.',
        { details: { field: 'displayName' } },
      );
    }

    const normalized = normalizeUiOidcConfigPayload({
      providerId,
      displayName,
      preset: input.preset,
      config: input.config,
      secretInput: input.secret,
      allowedSecretEnvPrefixes: this.opts.allowedSecretEnvPrefixes,
    });

    const canonicalIssuer = String(normalized.sanitizedConfig.issuer);
    const existingInstance = snapshot.instances.find((i) => i.providerId === providerId);
    if (
      existingInstance &&
      (existingInstance.adapterPackageId !== 'builtin:oidc' ||
        existingInstance.issuerOrDirectoryId !== canonicalIssuer)
    ) {
      if (this.opts.audit) {
        await this.opts.audit.append({
          tenantId: input.tenantId,
          action: 'auth.provider.issuer_mismatch_blocked',
          actorId: input.actorId,
          targetId: existingInstance.providerNamespaceId,
          outcome: 'conflict',
          code: 'KB_AUTH_IDENTITY_CONFLICT',
          details: { providerId },
        });
      }
      throw new GatewayAuthError(
        'KB_AUTH_IDENTITY_CONFLICT',
        `Provider "${providerId}" is permanently bound to a different adapter or upstream issuer.`,
        { details: { providerId, providerNamespaceId: existingInstance.providerNamespaceId } },
      );
    }

    const targetNamespaceId =
      existingInstance?.providerNamespaceId ?? `ns_${cryptoRandomUuidFallback()}`;

    let encryptedSecret: EncryptedSecretEnvelope | undefined;
    if (normalized.plainSecretToEncrypt !== undefined) {
      encryptedSecret = this.opts.secretCipher.encrypt(normalized.plainSecretToEncrypt, {
        tenantId: input.tenantId,
        providerId,
        providerNamespaceId: targetNamespaceId,
        field: 'clientSecret',
      });
    }

    const candidateRecord: AuthProviderConfigRecord = {
      tenantId: input.tenantId,
      providerId,
      type: 'oidc',
      displayName,
      ...(input.preset !== undefined ? { preset: input.preset } : {}),
      enabled: input.enabled ?? true,
      order: input.order ?? 100,
      config: normalized.sanitizedConfig,
      ...(input.assurance !== undefined ? { assurance: { ...input.assurance } } : {}),
      secretSource: normalized.secretSource,
      ...(normalized.secretEnvVar !== undefined ? { secretEnvVar: normalized.secretEnvVar } : {}),
      ...(encryptedSecret !== undefined ? { encryptedSecret } : {}),
      updatedBy: input.actorId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const virtualInstances: AuthProviderInstanceRecord[] = existingInstance
      ? snapshot.instances.map((i) =>
          i.providerId === providerId ? { ...i, status: 'active' as const } : i,
        )
      : [
          ...snapshot.instances,
          {
            providerNamespaceId: targetNamespaceId,
            tenantId: input.tenantId,
            providerId,
            adapterPackageId: 'builtin:oidc',
            issuerOrDirectoryId: canonicalIssuer,
            ...(input.assurance !== undefined ? { assurancePolicy: { ...input.assurance } } : {}),
            status: 'active',
            updatedByOwnerAt: Date.now(),
            createdAt: Date.now(),
            updatedAt: Date.now(),
          },
        ];

    // Phase 2: Pure candidate build (zero DB write lock!)
    let resolved;
    let built;
    try {
      const strictIds = candidateRecord.enabled ? new Set([providerId]) : undefined;
      resolved = resolveEffectiveAuthState({
        tenantId: input.tenantId,
        declarativeProviders: this.opts.declarativeProviders,
        dbConfigs: [...snapshot.dbConfigs, candidateRecord],
        instances: virtualInstances,
        settings: snapshot.settings,
        secretCipher: this.opts.secretCipher,
        allowedSecretEnvPrefixes: this.opts.allowedSecretEnvPrefixes,
        strictProviderIds: strictIds,
      });
      built = await buildCandidateProviderRegistry(
        resolved.activeProvidersConfig,
        this.opts.buildProviderDeps(input.tenantId),
        {
          platformRoot: this.opts.platformRoot,
          packagePolicy: this.opts.packagePolicy,
          allowEmpty: true,
          tolerateProviderErrors: true,
          strictProviderIds: strictIds,
        },
      );
    } catch (err) {
      await this.emitActivationFailedAudit(input.tenantId, input.actorId, err);
      throw err;
    }

    // Phase 3: Single atomic write transaction
    const schemas = await this.listEnsureSchemas();
    let nextRevision: number;
    let issuerMismatchAfterRollback = false;
    try {
      nextRevision = await runInDocumentTransaction(this.opts.docs, schemas, async (tx) => {
        await this.verifyTxRevisionMatches(input.tenantId, snapshot.snapshotRevision, tx);

        try {
          await this.opts.providerInstances.registerOrVerifyInstance(
            {
              providerNamespaceId: targetNamespaceId,
              tenantId: input.tenantId,
              providerId,
              adapterPackageId: 'builtin:oidc',
              issuerOrDirectoryId: canonicalIssuer,
              assurancePolicy: input.assurance,
              replaceAssurancePolicy: true,
              status: candidateRecord.enabled ? 'active' : 'disabled',
              actorId: input.actorId,
            },
            { tx, bumpRevision: false },
          );
        } catch (err) {
          if (err instanceof GatewayAuthError && err.code === 'KB_AUTH_IDENTITY_CONFLICT') {
            issuerMismatchAfterRollback = true;
          }
          throw err;
        }

        await this.opts.providerConfigs.upsert(
          {
            tenantId: input.tenantId,
            providerId,
            type: 'oidc',
            displayName,
            preset: input.preset,
            enabled: candidateRecord.enabled,
            order: candidateRecord.order,
            config: candidateRecord.config,
            assurance: candidateRecord.assurance,
            secretSource: candidateRecord.secretSource,
            secretEnvVar: candidateRecord.secretEnvVar,
            encryptedSecret: candidateRecord.encryptedSecret,
            updatedBy: input.actorId,
          },
          { tx },
        );

        if (this.opts.audit) {
          const actorMeta = await this.resolveAuditActorMeta(input.actorId, tx);
          await this.opts.audit.append(
            {
              tenantId: input.tenantId,
              action: 'auth.provider.created',
              ...actorMeta,
              targetId: targetNamespaceId,
              targetType: 'auth_provider',
              targetLabel: `${displayName} (${providerId})`,
              outcome: 'info',
              details: {
                providerId,
                type: 'oidc',
                enabled: candidateRecord.enabled,
                secretSource: candidateRecord.secretSource,
              },
            },
            { tx },
          );
        }

        return this.opts.policyRevisions.bumpRevision(input.tenantId, {
          tx,
          expectedRevision: snapshot.snapshotRevision,
          conflictCode: 'KB_AUTH_CONFIG_CONFLICT',
          deferPublish: true,
        });
      });
    } catch (err) {
      if (issuerMismatchAfterRollback && this.opts.audit) {
        await this.opts.audit.append({
          tenantId: input.tenantId,
          action: 'auth.provider.issuer_mismatch_blocked',
          actorId: input.actorId,
          targetId: targetNamespaceId,
          outcome: 'conflict',
          code: 'KB_AUTH_IDENTITY_CONFLICT',
          details: { providerId },
        });
      }
      throw err;
    }

    // Phase 4: Post-commit publish & monotonic swap
    await this.opts.policyRevisions.publishRevisionUpdate(input.tenantId, nextRevision);
    const committed: RuntimeAuthSnapshot = {
      tenantId: input.tenantId,
      revision: nextRevision,
      registry: built.registry,
      settings: snapshot.settings,
      effectiveProviders: resolved.effectiveProviders,
      conflicts: resolved.conflicts,
      configDigest: resolved.configDigest,
    };
    this.opts.runtimeManager.applyCommittedSnapshot(input.tenantId, committed);
    return committed;
  }

  async updateProvider(input: UpdateProviderInput): Promise<RuntimeAuthSnapshot> {
    const providerId = input.providerId.trim().toLowerCase();

    // Phase 1: Consistent read snapshot
    const snapshot = await this.readConsistentSnapshot(input.tenantId);
    this.assertExpectedRevision(input.expectedRevision, snapshot.snapshotRevision);

    // Built-in `email-password` toggle
    if (providerId === 'email-password') {
      const currentResolved = resolveEffectiveAuthState({
        tenantId: input.tenantId,
        declarativeProviders: this.opts.declarativeProviders,
        dbConfigs: snapshot.dbConfigs,
        instances: snapshot.instances,
        settings: snapshot.settings,
        secretCipher: this.opts.secretCipher,
        allowedSecretEnvPrefixes: this.opts.allowedSecretEnvPrefixes,
      });
      const currentEntry = currentResolved.effectiveProviders.find(
        (p) => p.providerId === 'email-password',
      );
      const nextEnabled = input.enabled ?? currentEntry?.enabled ?? true;
      const isDisabling = Boolean(currentEntry?.enabled) && !nextEnabled;

      const candidateRecord: AuthProviderConfigRecord = {
        tenantId: input.tenantId,
        providerId: 'email-password',
        type: 'email-password',
        displayName: input.displayName?.trim() || 'Email & Password',
        enabled: nextEnabled,
        order: 0,
        config: {},
        secretSource: 'none',
        updatedBy: input.actorId,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };

      const nextDbConfigs = [
        ...snapshot.dbConfigs.filter((c) => c.providerId !== 'email-password'),
        candidateRecord,
      ];
      let resolved;
      let built;
      try {
        resolved = resolveEffectiveAuthState({
          tenantId: input.tenantId,
          declarativeProviders: this.opts.declarativeProviders,
          dbConfigs: nextDbConfigs,
          instances: snapshot.instances,
          settings: snapshot.settings,
          secretCipher: this.opts.secretCipher,
          allowedSecretEnvPrefixes: this.opts.allowedSecretEnvPrefixes,
        });
        built = await buildCandidateProviderRegistry(
          resolved.activeProvidersConfig,
          this.opts.buildProviderDeps(input.tenantId),
          {
            platformRoot: this.opts.platformRoot,
            packagePolicy: this.opts.packagePolicy,
            allowEmpty: true,
            tolerateProviderErrors: true,
          },
        );
      } catch (err) {
        await this.emitActivationFailedAudit(input.tenantId, input.actorId, err);
        throw err;
      }

      // Phase 2: Pre-tx live probes BEFORE SQLite write lock when disabling!
      const probes = isDisabling
        ? await this.probeRegistryProviders(built.registry)
        : new Map<string, IdentityProviderOperationalState>();

      // Phase 3: Single atomic write transaction
      const schemas = await this.listEnsureSchemas();
      const nextRevision = await runInDocumentTransaction(this.opts.docs, schemas, async (tx) => {
        await this.verifyTxRevisionMatches(input.tenantId, snapshot.snapshotRevision, tx);

        await this.opts.providerConfigs.upsert(
          {
            tenantId: input.tenantId,
            providerId: 'email-password',
            type: 'email-password',
            displayName: candidateRecord.displayName,
            enabled: nextEnabled,
            order: 0,
            config: {},
            secretSource: 'none',
            updatedBy: input.actorId,
          },
          { tx },
        );

        if (isDisabling) {
          const owner = await this.opts.users.findOwnerByTenant(input.tenantId, tx);
          if (owner && owner.status === 'active') {
            const ownerCred = await this.opts.credentials.getCredential(
              owner.userId,
              'email-password',
              tx,
            );
            const ownerIdentities = await this.opts.userIdentities.listByUser(
              input.tenantId,
              owner.userId,
              tx,
            );
            const evalResult = evaluateUserSignInMethods({
              user: owner,
              credentials: ownerCred ? [ownerCred] : [],
              userIdentities: ownerIdentities,
              effectiveProviders: this.buildSignInProviderStates(resolved.effectiveProviders, probes),
            });
            if (!evalResult.hasUsableMethod) {
              throw new GatewayAuthError(
                'KB_AUTH_OWNER_LOCKOUT_PREVENTED',
                'Cannot disable email-password login: the root Owner has no operational linked external sign-in method.',
                { details: { providerId: 'email-password' } },
              );
            }
          }
        }

        if (this.opts.audit) {
          const actorMeta = await this.resolveAuditActorMeta(input.actorId, tx);
          await this.opts.audit.append(
            {
              tenantId: input.tenantId,
              action: 'auth.provider.updated',
              ...actorMeta,
              targetId: 'email-password',
              targetType: 'auth_provider',
              targetLabel: 'Email & Password (email-password)',
              outcome: 'info',
              details: { providerId: 'email-password', enabled: nextEnabled },
            },
            { tx },
          );
        }

        return this.opts.policyRevisions.bumpRevision(input.tenantId, {
          tx,
          expectedRevision: snapshot.snapshotRevision,
          conflictCode: 'KB_AUTH_CONFIG_CONFLICT',
          deferPublish: true,
        });
      });

      await this.opts.policyRevisions.publishRevisionUpdate(input.tenantId, nextRevision);
      const committed: RuntimeAuthSnapshot = {
        tenantId: input.tenantId,
        revision: nextRevision,
        registry: built.registry,
        settings: snapshot.settings,
        effectiveProviders: resolved.effectiveProviders,
        conflicts: resolved.conflicts,
        configDigest: resolved.configDigest,
      };
      this.opts.runtimeManager.applyCommittedSnapshot(input.tenantId, committed);
      return committed;
    }

    // Config-managed external providers cannot be mutated via UI
    if (
      this.opts.declarativeProviders &&
      Object.prototype.hasOwnProperty.call(this.opts.declarativeProviders, providerId)
    ) {
      throw new GatewayAuthError(
        'KB_AUTH_CONFIG_MANAGED',
        `Provider "${providerId}" is managed by declarative config and is read-only.`,
        { details: { providerId } },
      );
    }

    const existingConfig = snapshot.dbConfigs.find((c) => c.providerId === providerId);
    if (!existingConfig) {
      throw new GatewayAuthError(
        'KB_RUNTIME_RESOURCE_NOT_FOUND',
        `Auth provider "${providerId}" not found.`,
        { details: { providerId } },
      );
    }
    const existingInstance = snapshot.instances.find((i) => i.providerId === providerId);

    const displayName = input.displayName?.trim() || existingConfig.displayName;
    const mergedConfigInput = input.config ?? existingConfig.config;

    // Enforce immutable `issuer` before persisting (`ADR-0063 §1.2`, `S-399.8`, `S-507.7`)
    const existingIssuer =
      typeof existingConfig.config.issuer === 'string'
        ? canonicalizeIssuerOrDirectoryId(existingConfig.config.issuer)
        : undefined;
    if (
      existingIssuer &&
      typeof mergedConfigInput.issuer === 'string' &&
      canonicalizeIssuerOrDirectoryId(mergedConfigInput.issuer) !== existingIssuer
    ) {
      if (this.opts.audit) {
        await this.opts.audit.append({
          tenantId: input.tenantId,
          action: 'auth.provider.issuer_mismatch_blocked',
          actorId: input.actorId,
          targetId: existingInstance?.providerNamespaceId ?? providerId,
          outcome: 'conflict',
          code: 'KB_AUTH_IDENTITY_CONFLICT',
          details: { providerId, expectedIssuer: existingIssuer },
        });
      }
      throw new GatewayAuthError(
        'KB_AUTH_IDENTITY_CONFLICT',
        `Issuer URL for provider "${providerId}" is immutable. Create a new provider with a different providerId to change issuers.`,
        { details: { providerId } },
      );
    }

    const normalized = normalizeUiOidcConfigPayload({
      providerId,
      displayName,
      preset: existingConfig.preset,
      config: mergedConfigInput,
      secretInput: input.secret ?? { action: 'keep' },
      existingConfig,
      allowedSecretEnvPrefixes: this.opts.allowedSecretEnvPrefixes,
    });

    const targetNamespaceId = existingInstance?.providerNamespaceId;
    let encryptedSecret: EncryptedSecretEnvelope | undefined;
    if (normalized.plainSecretToEncrypt !== undefined) {
      if (!targetNamespaceId) {
        throw new GatewayAuthError(
          'KB_AUTH_CONFIG_SYNC_FAILED',
          `Missing provider instance namespace for "${providerId}".`,
        );
      }
      encryptedSecret = this.opts.secretCipher.encrypt(normalized.plainSecretToEncrypt, {
        tenantId: input.tenantId,
        providerId,
        providerNamespaceId: targetNamespaceId,
        field: 'clientSecret',
      });
    } else if (normalized.keepExistingEncrypted) {
      encryptedSecret = existingConfig.encryptedSecret;
    }

    const nextEnabled = input.enabled ?? existingConfig.enabled;
    const isDisabling = existingConfig.enabled && !nextEnabled;
    const nextAssurance =
      input.assurance !== undefined ? { ...input.assurance } : existingConfig.assurance;

    const candidateRecord: AuthProviderConfigRecord = {
      ...existingConfig,
      displayName,
      enabled: nextEnabled,
      order: input.order ?? existingConfig.order,
      config: normalized.sanitizedConfig,
      assurance: nextAssurance,
      secretSource: normalized.secretSource,
      secretEnvVar: normalized.secretEnvVar,
      encryptedSecret,
      updatedBy: input.actorId,
      updatedAt: Date.now(),
    };

    const nextDbConfigs = snapshot.dbConfigs.map((c) =>
      c.providerId === providerId ? candidateRecord : c,
    );
    const nextInstances = snapshot.instances.map((i) =>
      i.providerId === providerId
        ? {
            ...i,
            status: candidateRecord.enabled ? ('active' as const) : ('disabled' as const),
            assurancePolicy: nextAssurance ? { ...nextAssurance } : {},
          }
        : i,
    );

    let resolved;
    let built;
    try {
      const strictIds = candidateRecord.enabled ? new Set([providerId]) : undefined;
      resolved = resolveEffectiveAuthState({
        tenantId: input.tenantId,
        declarativeProviders: this.opts.declarativeProviders,
        dbConfigs: nextDbConfigs,
        instances: nextInstances,
        settings: snapshot.settings,
        secretCipher: this.opts.secretCipher,
        allowedSecretEnvPrefixes: this.opts.allowedSecretEnvPrefixes,
        strictProviderIds: strictIds,
      });
      built = await buildCandidateProviderRegistry(
        resolved.activeProvidersConfig,
        this.opts.buildProviderDeps(input.tenantId),
        {
          platformRoot: this.opts.platformRoot,
          packagePolicy: this.opts.packagePolicy,
          allowEmpty: true,
          tolerateProviderErrors: true,
          strictProviderIds: strictIds,
        },
      );
    } catch (err) {
      await this.emitActivationFailedAudit(input.tenantId, input.actorId, err);
      throw err;
    }

    const mutatesConnectivity =
      input.config !== undefined || (input.secret !== undefined && input.secret.action !== 'keep');
    const requiresAntiLockoutCheck =
      isDisabling || (existingConfig.enabled && nextEnabled && mutatesConnectivity);

    const probes = requiresAntiLockoutCheck
      ? await this.probeRegistryProviders(built.registry)
      : new Map<string, IdentityProviderOperationalState>();

    const schemas = await this.listEnsureSchemas();
    let issuerMismatchAfterRollback = false;
    let nextRevision: number;
    try {
      nextRevision = await runInDocumentTransaction(this.opts.docs, schemas, async (tx) => {
        await this.verifyTxRevisionMatches(input.tenantId, snapshot.snapshotRevision, tx);

        try {
          await this.opts.providerInstances.registerOrVerifyInstance(
            {
              tenantId: input.tenantId,
              providerId,
              adapterPackageId: 'builtin:oidc',
              issuerOrDirectoryId: String(normalized.sanitizedConfig.issuer),
              assurancePolicy: nextAssurance,
              replaceAssurancePolicy: true,
              status: candidateRecord.enabled ? 'active' : 'disabled',
              actorId: input.actorId,
            },
            { tx, bumpRevision: false },
          );
        } catch (err) {
          if (err instanceof GatewayAuthError && err.code === 'KB_AUTH_IDENTITY_CONFLICT') {
            issuerMismatchAfterRollback = true;
          }
          throw err;
        }

        await this.opts.providerConfigs.upsert(
          {
            tenantId: input.tenantId,
            providerId,
            type: 'oidc',
            displayName: candidateRecord.displayName,
            preset: candidateRecord.preset,
            enabled: candidateRecord.enabled,
            order: candidateRecord.order,
            config: candidateRecord.config,
            assurance: candidateRecord.assurance,
            secretSource: candidateRecord.secretSource,
            secretEnvVar: candidateRecord.secretEnvVar,
            encryptedSecret: candidateRecord.encryptedSecret,
            updatedBy: input.actorId,
          },
          { tx },
        );

        if (requiresAntiLockoutCheck) {
          const owner = await this.opts.users.findOwnerByTenant(input.tenantId, tx);
          if (owner && owner.status === 'active') {
            const ownerCred = await this.opts.credentials.getCredential(
              owner.userId,
              'email-password',
              tx,
            );
            const ownerIdentities = await this.opts.userIdentities.listByUser(
              input.tenantId,
              owner.userId,
              tx,
            );
            const evalResult = evaluateUserSignInMethods({
              user: owner,
              credentials: ownerCred ? [ownerCred] : [],
              userIdentities: ownerIdentities,
              effectiveProviders: this.buildSignInProviderStates(resolved.effectiveProviders, probes),
            });
            if (!evalResult.hasUsableMethod) {
              throw new GatewayAuthError(
                'KB_AUTH_OWNER_LOCKOUT_PREVENTED',
                `Cannot update provider "${providerId}": the root Owner would have no operational sign-in method.`,
                { details: { providerId } },
              );
            }
          }
        }

        if (this.opts.audit) {
          const actorMeta = await this.resolveAuditActorMeta(input.actorId, tx);
          await this.opts.audit.append(
            {
              tenantId: input.tenantId,
              action: 'auth.provider.updated',
              ...actorMeta,
              targetId: existingInstance?.providerNamespaceId ?? providerId,
              targetType: 'auth_provider',
              targetLabel: `${displayName} (${providerId})`,
              outcome: 'info',
              details: {
                providerId,
                enabled: candidateRecord.enabled,
                secretSource: candidateRecord.secretSource,
              },
            },
            { tx },
          );
        }

        return this.opts.policyRevisions.bumpRevision(input.tenantId, {
          tx,
          expectedRevision: snapshot.snapshotRevision,
          conflictCode: 'KB_AUTH_CONFIG_CONFLICT',
          deferPublish: true,
        });
      });
    } catch (err) {
      if (issuerMismatchAfterRollback && this.opts.audit) {
        await this.opts.audit.append({
          tenantId: input.tenantId,
          action: 'auth.provider.issuer_mismatch_blocked',
          actorId: input.actorId,
          targetId: existingInstance?.providerNamespaceId ?? providerId,
          outcome: 'conflict',
          code: 'KB_AUTH_IDENTITY_CONFLICT',
          details: { providerId },
        });
      }
      throw err;
    }

    await this.opts.policyRevisions.publishRevisionUpdate(input.tenantId, nextRevision);
    const committed: RuntimeAuthSnapshot = {
      tenantId: input.tenantId,
      revision: nextRevision,
      registry: built.registry,
      settings: snapshot.settings,
      effectiveProviders: resolved.effectiveProviders,
      conflicts: resolved.conflicts,
      configDigest: resolved.configDigest,
    };
    this.opts.runtimeManager.applyCommittedSnapshot(input.tenantId, committed);
    return committed;
  }

  async deleteProvider(input: DeleteProviderInput): Promise<RuntimeAuthSnapshot> {
    const providerId = input.providerId.trim().toLowerCase();
    if (providerId === 'email-password') {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'Built-in provider "email-password" cannot be deleted; disable it instead.',
        { details: { field: 'providerId' } },
      );
    }

    const snapshot = await this.readConsistentSnapshot(input.tenantId);
    this.assertExpectedRevision(input.expectedRevision, snapshot.snapshotRevision);

    if (
      this.opts.declarativeProviders &&
      Object.prototype.hasOwnProperty.call(this.opts.declarativeProviders, providerId)
    ) {
      throw new GatewayAuthError(
        'KB_AUTH_CONFIG_MANAGED',
        `Provider "${providerId}" is managed by declarative config and cannot be deleted via UI.`,
        { details: { providerId } },
      );
    }

    const existingConfig = snapshot.dbConfigs.find((c) => c.providerId === providerId);
    if (!existingConfig) {
      throw new GatewayAuthError(
        'KB_RUNTIME_RESOURCE_NOT_FOUND',
        `Auth provider "${providerId}" not found.`,
        { details: { providerId } },
      );
    }
    const existingInstance = snapshot.instances.find((i) => i.providerId === providerId);

    const nextDbConfigs = snapshot.dbConfigs.filter((c) => c.providerId !== providerId);
    const nextInstances = snapshot.instances.map((i) =>
      i.providerId === providerId ? { ...i, status: 'disabled' as const } : i,
    );

    const resolved = resolveEffectiveAuthState({
      tenantId: input.tenantId,
      declarativeProviders: this.opts.declarativeProviders,
      dbConfigs: nextDbConfigs,
      instances: nextInstances,
      settings: snapshot.settings,
      secretCipher: this.opts.secretCipher,
      allowedSecretEnvPrefixes: this.opts.allowedSecretEnvPrefixes,
    });
    const built = await buildCandidateProviderRegistry(
      resolved.activeProvidersConfig,
      this.opts.buildProviderDeps(input.tenantId),
      {
        platformRoot: this.opts.platformRoot,
        packagePolicy: this.opts.packagePolicy,
        allowEmpty: true,
        tolerateProviderErrors: true,
      },
    );

    const probes = existingConfig.enabled
      ? await this.probeRegistryProviders(built.registry)
      : new Map<string, IdentityProviderOperationalState>();

    const schemas = await this.listEnsureSchemas();
    const nextRevision = await runInDocumentTransaction(this.opts.docs, schemas, async (tx) => {
      await this.verifyTxRevisionMatches(input.tenantId, snapshot.snapshotRevision, tx);

      if (existingConfig.enabled) {
        const owner = await this.opts.users.findOwnerByTenant(input.tenantId, tx);
        if (owner && owner.status === 'active') {
          const ownerCred = await this.opts.credentials.getCredential(
            owner.userId,
            'email-password',
            tx,
          );
          const ownerIdentities = await this.opts.userIdentities.listByUser(
            input.tenantId,
            owner.userId,
            tx,
          );
          const evalResult = evaluateUserSignInMethods({
            user: owner,
            credentials: ownerCred ? [ownerCred] : [],
            userIdentities: ownerIdentities,
            effectiveProviders: this.buildSignInProviderStates(resolved.effectiveProviders, probes),
          });
          if (!evalResult.hasUsableMethod) {
            throw new GatewayAuthError(
              'KB_AUTH_OWNER_LOCKOUT_PREVENTED',
              `Cannot delete provider "${providerId}": the root Owner would have no operational sign-in method.`,
              { details: { providerId } },
            );
          }
        }
      }

      await this.opts.providerConfigs.delete(input.tenantId, providerId, { tx });
      if (existingInstance) {
        await this.opts.providerInstances.setStatus(input.tenantId, providerId, 'disabled', {
          tx,
          bumpRevision: false,
          actorId: input.actorId,
        });
        await this.opts.idpGroupMappings.disableMappingsForNamespace(
          input.tenantId,
          existingInstance.providerNamespaceId,
          input.actorId,
          { tx, bumpRevision: false },
        );
      }

      if (this.opts.audit) {
        const actorMeta = await this.resolveAuditActorMeta(input.actorId, tx);
        await this.opts.audit.append(
          {
            tenantId: input.tenantId,
            action: 'auth.provider.deleted',
            ...actorMeta,
            targetId: existingInstance?.providerNamespaceId ?? providerId,
            targetType: 'auth_provider',
            targetLabel: `${existingConfig.displayName} (${providerId})`,
            outcome: 'info',
            details: { providerId },
          },
          { tx },
        );
      }

      return this.opts.policyRevisions.bumpRevision(input.tenantId, {
        tx,
        expectedRevision: snapshot.snapshotRevision,
        conflictCode: 'KB_AUTH_CONFIG_CONFLICT',
        deferPublish: true,
      });
    });

    await this.opts.policyRevisions.publishRevisionUpdate(input.tenantId, nextRevision);
    const committed: RuntimeAuthSnapshot = {
      tenantId: input.tenantId,
      revision: nextRevision,
      registry: built.registry,
      settings: snapshot.settings,
      effectiveProviders: resolved.effectiveProviders,
      conflicts: resolved.conflicts,
      configDigest: resolved.configDigest,
    };
    this.opts.runtimeManager.applyCommittedSnapshot(input.tenantId, committed);
    return committed;
  }

  async updateProvisioning(input: UpdateProvisioningInput): Promise<{
    configRevision: number;
    settings: AuthTenantSettingsRecord;
  }> {
    const snapshot = await this.readConsistentSnapshot(input.tenantId);
    this.assertExpectedRevision(input.expectedRevision, snapshot.snapshotRevision);

    const resolved = resolveEffectiveAuthState({
      tenantId: input.tenantId,
      declarativeProviders: this.opts.declarativeProviders,
      dbConfigs: snapshot.dbConfigs,
      instances: snapshot.instances,
      settings: snapshot.settings,
      secretCipher: this.opts.secretCipher,
      allowedSecretEnvPrefixes: this.opts.allowedSecretEnvPrefixes,
    });

    if (input.provisioning.defaultOrgRoleId !== undefined) {
      const roleId = input.provisioning.defaultOrgRoleId.trim();
      if (
        !roleId ||
        roleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER ||
        roleId === BUILTIN_ROLE_IDS.ORG_ADMIN ||
        roleId === 'owner' ||
        roleId === 'org-admin'
      ) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'defaultOrgRoleId cannot assign administrative or owner privileges automatically.',
          { details: { field: 'defaultOrgRoleId' } },
        );
      }
      if (this.opts.roles) {
        const targetRole = await this.opts.roles.getRole(input.tenantId, roleId);
        if (!targetRole) {
          throw new GatewayAuthError(
            'KB_RUNTIME_INPUT_INVALID',
            `Unknown defaultOrgRoleId "${roleId}".`,
            { details: { field: 'defaultOrgRoleId' } },
          );
        }
        if (
          targetRole.roleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER ||
          targetRole.roleId === BUILTIN_ROLE_IDS.ORG_ADMIN ||
          targetRole.permissions.some(
            (p) =>
              p === '*' ||
              p.startsWith('iam:') ||
              p.startsWith('auth:providers:') ||
              p === 'users:write',
          )
        ) {
          throw new GatewayAuthError(
            'KB_RUNTIME_INPUT_INVALID',
            `Role "${roleId}" holds administrative permissions and cannot be used as defaultOrgRoleId.`,
            { details: { field: 'defaultOrgRoleId' } },
          );
        }
      }
    }

    const autoRedirectSso = input.autoRedirectSso ?? snapshot.settings.autoRedirectSso;
    if (autoRedirectSso) {
      const emailPwdEnabled =
        resolved.effectiveProviders.find((p) => p.providerId === 'email-password')?.enabled ??
        false;
      const enabledRedirects = resolved.effectiveProviders.filter(
        (p) => p.enabled && p.kind === 'redirect',
      );
      if (emailPwdEnabled || enabledRedirects.length !== 1) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'autoRedirectSso requires email-password disabled and exactly 1 enabled redirect provider.',
          { details: { field: 'autoRedirectSso' } },
        );
      }
    }

    const schemas = await this.listEnsureSchemas();
    let updatedSettings!: AuthTenantSettingsRecord;
    const nextRevision = await runInDocumentTransaction(this.opts.docs, schemas, async (tx) => {
      await this.verifyTxRevisionMatches(input.tenantId, snapshot.snapshotRevision, tx);

      updatedSettings = await this.opts.settings.upsert(
        {
          tenantId: input.tenantId,
          provisioning: input.provisioning,
          autoRedirectSso,
          updatedBy: input.actorId,
        },
        { tx },
      );

      if (this.opts.audit) {
        const actorMeta = await this.resolveAuditActorMeta(input.actorId, tx);
        await this.opts.audit.append(
          {
            tenantId: input.tenantId,
            action: 'auth.provisioning.updated',
            ...actorMeta,
            targetId: input.tenantId,
            targetType: 'auth_provisioning',
            targetLabel: `Provisioning (${updatedSettings.provisioning.mode})`,
            outcome: 'info',
            details: {
              mode: updatedSettings.provisioning.mode,
              autoRedirectSso: updatedSettings.autoRedirectSso,
            },
          },
          { tx },
        );
      }

      return this.opts.policyRevisions.bumpRevision(input.tenantId, {
        tx,
        expectedRevision: snapshot.snapshotRevision,
        conflictCode: 'KB_AUTH_CONFIG_CONFLICT',
        deferPublish: true,
      });
    });

    await this.opts.policyRevisions.publishRevisionUpdate(input.tenantId, nextRevision);
    const currentRuntime = this.opts.runtimeManager.getSnapshot(input.tenantId);
    if (currentRuntime && currentRuntime.revision === snapshot.snapshotRevision) {
      this.opts.runtimeManager.applyCommittedSnapshot(input.tenantId, {
        ...currentRuntime,
        revision: nextRevision,
        settings: updatedSettings,
      });
    } else {
      await this.opts.runtimeManager.ensureFresh(input.tenantId);
    }
    return { configRevision: nextRevision, settings: updatedSettings };
  }

  async testDraftOidcProvider(input: TestDraftOidcInput): Promise<OidcConnectionTestResult> {
    rejectUiForbiddenKeys(input.config);
    if (typeof input.config.clientSecret === 'string' || typeof input.config.clientSecretEnv === 'string') {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'Pass secrets via the structured secret field, not inside config.',
        { details: { field: 'secret' } },
      );
    }

    let existingConfig: AuthProviderConfigRecord | null = null;
    let existingInstance: AuthProviderInstanceRecord | null = null;
    const lookupExistingId =
      input.existingProviderId ??
      (input.secret?.action === 'keep' ? input.providerId : undefined);
    if (lookupExistingId) {
      existingConfig = await this.opts.providerConfigs.get(
        input.tenantId,
        lookupExistingId,
      );
      existingInstance = await this.opts.providerInstances.getByProviderId(
        input.tenantId,
        lookupExistingId,
      );
    }

    const providerId = input.providerId ?? input.existingProviderId ?? 'draft-oidc';
    const normalized = normalizeUiOidcConfigPayload({
      providerId,
      displayName: 'Draft OIDC',
      config: input.config,
      secretInput: input.secret ?? (existingConfig ? { action: 'keep' } : { action: 'none' }),
      existingConfig,
      allowedSecretEnvPrefixes: this.opts.allowedSecretEnvPrefixes,
    });

    let resolvedSecret: string | undefined;
    if (normalized.secretSource === 'env' && normalized.secretEnvVar) {
      resolvedSecret = process.env[normalized.secretEnvVar];
    } else if (normalized.plainSecretToEncrypt !== undefined) {
      resolvedSecret = normalized.plainSecretToEncrypt;
    } else if (normalized.keepExistingEncrypted && existingConfig?.encryptedSecret && existingInstance) {
      resolvedSecret = this.opts.secretCipher.decrypt(existingConfig.encryptedSecret, {
        tenantId: input.tenantId,
        providerId: existingConfig.providerId,
        providerNamespaceId: existingInstance.providerNamespaceId,
        field: 'clientSecret',
      });
    }

    return testOidcProviderConnection(
      {
        type: 'oidc',
        id: providerId,
        ...normalized.sanitizedConfig,
        ...(resolvedSecret ? { clientSecret: resolvedSecret } : {}),
      },
      { fetch: this.opts.testFetch },
    );
  }

  /**
   * Transactionally unlink an external identity while verifying the target user
   * retains at least one live-`operational` sign-in method (`S-507.14`).
   */
  async unlinkUserIdentity(input: UnlinkUserIdentityInput): Promise<{
    deleted: boolean;
    policyRevision: number;
  }> {
    // Phase 1: Consistent read snapshot
    const snapshot = await this.readConsistentSnapshot(input.tenantId);
    if (input.expectedRevision !== undefined) {
      this.assertExpectedRevision(input.expectedRevision, snapshot.snapshotRevision);
    }

    const resolved = resolveEffectiveAuthState({
      tenantId: input.tenantId,
      declarativeProviders: this.opts.declarativeProviders,
      dbConfigs: snapshot.dbConfigs,
      instances: snapshot.instances,
      settings: snapshot.settings,
      secretCipher: this.opts.secretCipher,
      allowedSecretEnvPrefixes: this.opts.allowedSecretEnvPrefixes,
    });
    const built = await buildCandidateProviderRegistry(
      resolved.activeProvidersConfig,
      this.opts.buildProviderDeps(input.tenantId),
      {
        platformRoot: this.opts.platformRoot,
        packagePolicy: this.opts.packagePolicy,
        allowEmpty: true,
        tolerateProviderErrors: true,
      },
    );

    // Phase 2: Pre-tx live probes BEFORE SQLite write lock
    const probes = await this.probeRegistryProviders(built.registry);

    // Phase 3: Single atomic write transaction
    const schemas = await this.listEnsureSchemas();
    const result = await runInDocumentTransaction(this.opts.docs, schemas, async (tx) => {
      await this.verifyTxRevisionMatches(input.tenantId, snapshot.snapshotRevision, tx);

      const targetUser = await this.opts.users.getById(input.targetUserId, tx);
      if (!targetUser || targetUser.tenantId !== input.tenantId) {
        throw new GatewayAuthError('KB_RUNTIME_RESOURCE_NOT_FOUND', 'User not found.');
      }
      const identities = await this.opts.userIdentities.listByUser(
        input.tenantId,
        input.targetUserId,
        tx,
      );
      const targetIdentity = identities.find((i) => i.identityId === input.identityId);
      if (!targetIdentity) {
        return { deleted: false, policyRevision: snapshot.snapshotRevision };
      }

      const remainingIdentities = identities.filter((i) => i.identityId !== input.identityId);
      const passwordCred = await this.opts.credentials.getCredential(
        input.targetUserId,
        'email-password',
        tx,
      );
      const evalResult = evaluateUserSignInMethods({
        user: targetUser,
        credentials: passwordCred ? [passwordCred] : [],
        userIdentities: remainingIdentities,
        effectiveProviders: this.buildSignInProviderStates(resolved.effectiveProviders, probes),
      });

      if (!evalResult.hasUsableMethod) {
        if (targetUser.isOwner) {
          throw new GatewayAuthError(
            'KB_AUTH_OWNER_LOCKOUT_PREVENTED',
            'Cannot unlink the last operational sign-in method for the root Owner.',
          );
        }
        throw new GatewayAuthError(
          'KB_AUTH_LAST_METHOD_LOCKOUT',
          'Cannot unlink your last operational sign-in method.',
        );
      }

      const deleted = await this.opts.userIdentities.unlinkIdentity(
        input.tenantId,
        input.identityId,
        { userId: input.targetUserId, tx },
      );
      if (!deleted) {
        return { deleted: false, policyRevision: snapshot.snapshotRevision };
      }

      if (this.opts.audit) {
        const actorMeta = await this.resolveAuditActorMeta(input.actorId, tx);
        await this.opts.audit.append(
          {
            tenantId: input.tenantId,
            action: 'auth.identity.unlinked',
            ...actorMeta,
            targetId: input.targetUserId,
            targetType: 'user_identity',
            targetLabel: `${targetUser.email} · ${targetIdentity.providerId}`,
            outcome: 'info',
            details: {
              identityId: input.identityId,
              providerId: targetIdentity.providerId,
              providerNamespaceId: targetIdentity.providerNamespaceId,
            },
          },
          { tx },
        );
      }

      const nextRevision = await this.opts.policyRevisions.bumpRevision(input.tenantId, {
        tx,
        expectedRevision: snapshot.snapshotRevision,
        conflictCode: 'KB_AUTH_CONFIG_CONFLICT',
        deferPublish: true,
      });
      return { deleted: true, policyRevision: nextRevision };
    });

    if (result.deleted) {
      await this.opts.policyRevisions.publishRevisionUpdate(input.tenantId, result.policyRevision);
      const currentRuntime = this.opts.runtimeManager.getSnapshot(input.tenantId);
      if (currentRuntime && currentRuntime.revision === snapshot.snapshotRevision) {
        this.opts.runtimeManager.applyCommittedSnapshot(input.tenantId, {
          ...currentRuntime,
          revision: result.policyRevision,
        });
      } else {
        await this.opts.runtimeManager.ensureFresh(input.tenantId);
      }
      this.opts.pdp?.clearCaches();
    }
    return result;
  }
}

function cryptoRandomUuidFallback(): string {
  return globalThis.crypto.randomUUID();
}
