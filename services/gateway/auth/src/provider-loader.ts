/**
 * @module @kb-labs/gateway-auth/provider-loader
 *
 * Privileged config-driven loader for `IAuthAdapter` / `IIdentityProvider`
 * packages (ADR-0020 DD-3, evolved in ADR-0063 §1.1–§1.2).
 *
 * Security & supply-chain gates (`S-398.1`, `S-398.10`, `S-399.8`):
 * - Resolves external adapter packages from `<platformRoot>/node_modules/<pkg>`
 *   via `pathToFileURL` (working cleanly under `pnpm` strict isolation).
 * - Enforces `owner-reauthenticated` authorization when `callerPrincipal` or
 *   `requireOwnerReauthenticated` is supplied.
 * - Runs `verifyAdapterPackagePolicy` (`INV-15` 7-day release-age check, forbidden
 *   lifecycle build scripts unless allowlisted, exotic subdependency blocking,
 *   pinned version & SHA-256/SHA-512 integrity check, and `INV-02` public contract
 *   boundary check) **BEFORE** executing any `import()` or factory code.
 * - Records immutable `providerNamespaceId` bindings in `AuthProviderInstancesStore`.
 * - Preserves any supplied `fallbackRegistry` untouched and operational if
 *   verification, loading, or factory activation fails (`S-398.10`).
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  AuthAdapterFactory,
  AuthenticatedPrincipal,
  IdentityProviderDeps,
  IdentityProviderFactory,
} from '@kb-labs/core-contracts';
import {
  deterministicBuiltInEmailPasswordIssuer,
  deterministicBuiltInEmailPasswordNamespaceId,
  type AuthProviderInstancesStore,
  type ProviderAssurancePolicy,
} from './auth-provider-instances-store.js';
import { assertOwnerMutationAllowed } from './iam-guards.js';
import { ProviderRegistry } from './provider-registry.js';
import { createEmailPasswordProvider } from './providers/email-password.js';
import { createOidcProvider } from './providers/oidc.js';
import { GatewayAuthError } from './rbac-errors.js';
import type { SecurityAuditStore } from './security-audit-store.js';
import type { UsersStore } from './users-store.js';

/** Canonical 7-day release-age cooldown in minutes (`INV-15`). */
export const DEFAULT_MINIMUM_RELEASE_AGE_MINUTES = 10_080;

const ALLOWED_PUBLIC_KB_PACKAGES: ReadonlySet<string> = new Set<string>([
  '@kb-labs/core-contracts',
  '@kb-labs/plugin-contracts',
  '@kb-labs/sdk',
]);

const FORBIDDEN_LIFECYCLE_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'prepare',
  'prepublish',
] as const;

const DEFAULT_EXOTIC_SPECIFIER_PATTERNS: readonly RegExp[] = Object.freeze([
  /^git(?:\+https?|\+ssh)?:\/\//i,
  /^github:/i,
  /^gitlab:/i,
  /^bitbucket:/i,
  /^https?:\/\//i,
  /\.tgz$/i,
  /\.tar\.gz$/i,
  /^file:/i,
  /^link:/i,
]);

export interface ProviderConfigEntry {
  type: string;
  enabled?: boolean;
  providerNamespaceId?: string;
  issuer?: string;
  directoryId?: string;
  assurance?: ProviderAssurancePolicy;
  [key: string]: unknown;
}

export type ProvidersConfig = Record<string, ProviderConfigEntry> | undefined;

export interface AdapterLockMetadata {
  readonly version?: string;
  /** Expected Subresource Integrity digest (`sha512-<base64>` or `sha256-<base64>`) of the resolved entry file or package manifest. */
  readonly integrity?: string;
  /** Package release timestamp (ISO-8601 string or epoch ms) checked against `minimumReleaseAgeMinutes`. */
  readonly publishedAt?: string | number;
  /** Transitive subdependency specifiers from lockfile resolution. */
  readonly resolvedSubdependencies?: Readonly<Record<string, string>>;
}

export interface AdapterPackagePolicyOptions {
  /** Minimum release age in minutes (`10080` = 7 days default per `INV-15`). */
  readonly minimumReleaseAgeMinutes?: number;
  /** Allowlisted package names permitted to declare install lifecycle scripts. */
  readonly lifecycleScriptAllowlist?: readonly string[];
  /** Custom blocked subdependency patterns (defaults to git/http/tarball/file/link exotic specifiers). */
  readonly blockedSubdependencyPatterns?: readonly RegExp[];
  /** Optional pinned lockfile metadata keyed by package name. */
  readonly lockEntries?: Readonly<Record<string, AdapterLockMetadata>>;
  /** Require every loaded external adapter to have an entry in `lockEntries`. */
  readonly requirePinnedLockEntry?: boolean;
  readonly now?: () => number;
}

export interface VerifiedAdapterPackageInfo {
  readonly packageName: string;
  readonly packageVersion: string;
  readonly pkgRoot: string;
  readonly entryFilePath: string;
  readonly entryIntegrity: string;
}

export interface LoadIdentityProvidersOptions {
  /** Root directory of the KB Labs installation containing `node_modules/<adapterPkg>`. */
  readonly platformRoot?: string;
  /** Caller principal when dynamically configuring/activating auth providers (`S-398.10a`). */
  readonly callerPrincipal?: AuthenticatedPrincipal;
  readonly requireOwnerReauthenticated?: boolean;
  readonly users?: UsersStore;
  /** Last known valid `ProviderRegistry` preserved untouched on failure (`S-398.10`). */
  readonly fallbackRegistry?: ProviderRegistry;
  readonly packagePolicy?: AdapterPackagePolicyOptions;
  readonly authProviderInstances?: AuthProviderInstancesStore;
  readonly audit?: SecurityAuditStore;
}

export type ActivateIdentityProvidersResult =
  | { readonly ok: true; readonly registry: ProviderRegistry }
  | {
      readonly ok: false;
      readonly error: Error;
      readonly activeRegistry: ProviderRegistry | undefined;
    };

const emailPasswordFactory: IdentityProviderFactory = (_config, deps) =>
  createEmailPasswordProvider({
    users: deps.users,
    credentials: deps.credentials,
    tenantId: deps.tenantId,
    bcryptCost: deps.bcryptCost,
  });

export const BUILTIN_FACTORIES: Record<string, IdentityProviderFactory> = {
  'email-password': emailPasswordFactory,
  oidc: createOidcProvider,
};

interface PackageJsonShape {
  name?: string;
  version?: string;
  main?: string;
  exports?: unknown;
  scripts?: Record<string, string | undefined>;
  dependencies?: Record<string, string | undefined>;
  optionalDependencies?: Record<string, string | undefined>;
  peerDependencies?: Record<string, string | undefined>;
  kbReleasePublishedAt?: string | number;
}

function validatePackageSpecifier(packageName: string): void {
  const validPkgPattern = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
  if (!validPkgPattern.test(packageName) || packageName.includes('..')) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Invalid auth adapter package specifier "${packageName}".`,
      { details: { packageName } },
    );
  }
}

function resolvePackageEntryRelPath(pkgJson: PackageJsonShape): string {
  const exp = pkgJson.exports;
  if (typeof exp === 'string') {
    return exp;
  }
  if (exp && typeof exp === 'object' && !Array.isArray(exp)) {
    const map = exp as Record<string, unknown>;
    const rootExport = map['.'] ?? map;
    if (typeof rootExport === 'string') {
      return rootExport;
    }
    if (rootExport && typeof rootExport === 'object' && !Array.isArray(rootExport)) {
      const cond = rootExport as Record<string, unknown>;
      if (typeof cond.import === 'string') {
        return cond.import;
      }
      if (typeof cond.default === 'string') {
        return cond.default;
      }
    }
  }
  if (typeof pkgJson.main === 'string' && pkgJson.main.trim() !== '') {
    return pkgJson.main;
  }
  return 'dist/index.js';
}

/**
 * Resolve `<platformRoot>/node_modules/<packageName>` safely, preventing directory traversal.
 */
export async function resolveInstalledAdapterPackageRoot(
  platformRoot: string,
  packageName: string,
): Promise<{ pkgRoot: string; pkgJson: PackageJsonShape; entryFilePath: string }> {
  validatePackageSpecifier(packageName);
  const resolvedPlatformRoot = path.resolve(platformRoot);
  const segments = packageName.split('/');
  const pkgRoot = path.resolve(resolvedPlatformRoot, 'node_modules', ...segments);
  const nodeModulesRoot = path.resolve(resolvedPlatformRoot, 'node_modules');

  if (!pkgRoot.startsWith(`${nodeModulesRoot}${path.sep}`)) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Adapter package path escaped platformRoot: "${packageName}".`,
    );
  }

  let rawPkgJson: string;
  try {
    rawPkgJson = await fs.readFile(path.join(pkgRoot, 'package.json'), 'utf8');
  } catch (error) {
    throw new GatewayAuthError(
      'KB_ADAPTER_NOT_INSTALLED',
      `Auth adapter package "${packageName}" is not installed under platformRoot "${resolvedPlatformRoot}".`,
      { details: { packageName }, cause: error },
    );
  }

  let pkgJson: PackageJsonShape;
  try {
    pkgJson = JSON.parse(rawPkgJson) as PackageJsonShape;
  } catch (error) {
    throw new GatewayAuthError(
      'KB_ADAPTER_MANIFEST_LOAD',
      `Auth adapter package "${packageName}" has malformed package.json.`,
      { details: { packageName }, cause: error },
    );
  }

  const relEntry = resolvePackageEntryRelPath(pkgJson);
  const entryFilePath = path.resolve(pkgRoot, relEntry);
  if (!entryFilePath.startsWith(`${pkgRoot}${path.sep}`)) {
    throw new GatewayAuthError(
      'KB_ADAPTER_MANIFEST_LOAD',
      `Auth adapter package "${packageName}" entry point "${relEntry}" escapes package directory.`,
      { details: { packageName } },
    );
  }

  try {
    await fs.access(entryFilePath);
  } catch (error) {
    throw new GatewayAuthError(
      'KB_ADAPTER_NOT_INSTALLED',
      `Auth adapter package "${packageName}" entry file "${relEntry}" is missing.`,
      { details: { packageName }, cause: error },
    );
  }

  return { pkgRoot, pkgJson, entryFilePath };
}

function checkKbPublicBoundaryOnPackageName(depName: string, adapterPkg: string): void {
  if (depName.startsWith('@kb-labs/') && !ALLOWED_PUBLIC_KB_PACKAGES.has(depName)) {
    throw new GatewayAuthError(
      'KB_ADAPTER_SLOT_MISMATCH',
      `INV-02 violation: auth adapter "${adapterPkg}" depends on private platform package "${depName}". Auth adapters may only import public contracts.`,
      { details: { adapterPkg, forbiddenDependency: depName } },
    );
  }
}

function scanSourceForPrivateKbImports(sourceText: string, adapterPkg: string): void {
  const importRegex = /@kb-labs\/([a-z0-9-._~]+)/gi;
  for (const match of sourceText.matchAll(importRegex)) {
    const fullPkg = `@kb-labs/${match[1]}`;
    checkKbPublicBoundaryOnPackageName(fullPkg, adapterPkg);
  }
}

function computeSriIntegrity(content: Buffer, algorithm: 'sha256' | 'sha512'): string {
  return `${algorithm}-${createHash(algorithm).update(content).digest('base64')}`;
}

/**
 * Verify full `INV-15` supply-chain and `INV-02` public contract policy on an installed
 * external `authProvider` package **BEFORE** importing or executing any code (`S-398.10`).
 */
export async function verifyAdapterPackagePolicy(
  platformRoot: string,
  packageName: string,
  policy: AdapterPackagePolicyOptions = {},
): Promise<VerifiedAdapterPackageInfo> {
  const { pkgRoot, pkgJson, entryFilePath } = await resolveInstalledAdapterPackageRoot(
    platformRoot,
    packageName,
  );
  const nowFn = policy.now ?? Date.now;
  const minAgeMs =
    (policy.minimumReleaseAgeMinutes ?? DEFAULT_MINIMUM_RELEASE_AGE_MINUTES) * 60_000;
  const scriptAllowlist = new Set(policy.lifecycleScriptAllowlist ?? []);
  const exoticPatterns = policy.blockedSubdependencyPatterns ?? DEFAULT_EXOTIC_SPECIFIER_PATTERNS;
  const lockMeta = policy.lockEntries?.[packageName];

  if (policy.requirePinnedLockEntry && !lockMeta) {
    throw new GatewayAuthError(
      'KB_ADAPTER_MANIFEST_LOAD',
      `INV-15 violation: auth adapter "${packageName}" is missing a pinned platform lock entry.`,
      { details: { packageName } },
    );
  }

  const pkgVersion = pkgJson.version ?? '0.0.0';
  if (lockMeta?.version !== undefined && lockMeta.version !== pkgVersion) {
    throw new GatewayAuthError(
      'KB_ADAPTER_MANIFEST_LOAD',
      `INV-15 violation: auth adapter "${packageName}" version "${pkgVersion}" does not match pinned version "${lockMeta.version}".`,
      { details: { packageName, expectedVersion: lockMeta.version, actualVersion: pkgVersion } },
    );
  }

  // 1. INV-15 7-day release-age cooldown check
  const rawPublishedAt = lockMeta?.publishedAt ?? pkgJson.kbReleasePublishedAt;
  if (rawPublishedAt !== undefined) {
    const publishedMs =
      typeof rawPublishedAt === 'number' ? rawPublishedAt : Date.parse(rawPublishedAt);
    if (!Number.isFinite(publishedMs) || nowFn() - publishedMs < minAgeMs) {
      throw new GatewayAuthError(
        'KB_ADAPTER_MANIFEST_LOAD',
        `INV-15 violation: auth adapter "${packageName}@${pkgVersion}" violates minimum release-age cooldown (${policy.minimumReleaseAgeMinutes ?? DEFAULT_MINIMUM_RELEASE_AGE_MINUTES}m).`,
        { details: { packageName, version: pkgVersion } },
      );
    }
  }

  // 2. INV-15 install lifecycle script ban unless explicitly allowlisted
  if (!scriptAllowlist.has(packageName) && pkgJson.scripts) {
    for (const hook of FORBIDDEN_LIFECYCLE_SCRIPTS) {
      const cmd = pkgJson.scripts[hook];
      if (typeof cmd === 'string' && cmd.trim() !== '') {
        throw new GatewayAuthError(
          'KB_ADAPTER_MANIFEST_LOAD',
          `INV-15 violation: auth adapter "${packageName}" declares unallowlisted lifecycle script "${hook}".`,
          { details: { packageName, scriptHook: hook } },
        );
      }
    }
  }

  // 3. INV-02 private `@kb-labs/*` dependency check + INV-15 exotic subdependency check
  const allDeclaredDeps: Array<[string, string]> = [
    ...Object.entries(pkgJson.dependencies ?? {}).filter(
      (e): e is [string, string] => typeof e[1] === 'string',
    ),
    ...Object.entries(pkgJson.optionalDependencies ?? {}).filter(
      (e): e is [string, string] => typeof e[1] === 'string',
    ),
    ...Object.entries(pkgJson.peerDependencies ?? {}).filter(
      (e): e is [string, string] => typeof e[1] === 'string',
    ),
  ];

  for (const [depName, spec] of allDeclaredDeps) {
    checkKbPublicBoundaryOnPackageName(depName, packageName);
    if (exoticPatterns.some((re) => re.test(spec.trim()))) {
      throw new GatewayAuthError(
        'KB_ADAPTER_MANIFEST_LOAD',
        `INV-15 violation: auth adapter "${packageName}" declares exotic dependency specifier "${depName}: ${spec}".`,
        { details: { packageName, dependency: depName } },
      );
    }
  }

  for (const [subName, subSpec] of Object.entries(lockMeta?.resolvedSubdependencies ?? {})) {
    checkKbPublicBoundaryOnPackageName(subName, packageName);
    if (exoticPatterns.some((re) => re.test(subSpec.trim()))) {
      throw new GatewayAuthError(
        'KB_ADAPTER_MANIFEST_LOAD',
        `INV-15 violation: auth adapter "${packageName}" resolves exotic transitive subdependency "${subName}: ${subSpec}".`,
        { details: { packageName, subdependency: subName } },
      );
    }
  }

  // 4. Entry bytes read, SRI integrity check (`INV-15`), and static `INV-02` import scan BEFORE `import()`!
  const entryBytes = await fs.readFile(entryFilePath);
  const computedSha512 = computeSriIntegrity(entryBytes, 'sha512');
  const computedSha256 = computeSriIntegrity(entryBytes, 'sha256');

  if (lockMeta?.integrity !== undefined) {
    const expected = lockMeta.integrity.trim();
    const matches =
      (expected.startsWith('sha512-') && expected === computedSha512) ||
      (expected.startsWith('sha256-') && expected === computedSha256);
    if (!matches) {
      throw new GatewayAuthError(
        'KB_ADAPTER_MANIFEST_LOAD',
        `INV-15 violation: integrity mismatch for auth adapter "${packageName}@${pkgVersion}".`,
        { details: { packageName, version: pkgVersion } },
      );
    }
  }

  scanSourceForPrivateKbImports(entryBytes.toString('utf8'), packageName);

  return {
    packageName,
    packageVersion: pkgVersion,
    pkgRoot,
    entryFilePath,
    entryIntegrity: computedSha512,
  };
}

interface ExternalProviderModule {
  createAuthAdapter?: AuthAdapterFactory;
  createIdentityProvider?: IdentityProviderFactory;
  createAdapter?: AuthAdapterFactory;
  default?: AuthAdapterFactory;
}

async function resolveFactory(
  id: string,
  type: string,
  options: LoadIdentityProvidersOptions,
): Promise<{
  factory: AuthAdapterFactory;
  verifiedPackage?: VerifiedAdapterPackageInfo;
}> {
  const builtin = BUILTIN_FACTORIES[type];
  if (builtin) {
    return { factory: builtin };
  }

  let mod: ExternalProviderModule;
  let verifiedPackage: VerifiedAdapterPackageInfo | undefined;

  if (options.platformRoot) {
    verifiedPackage = await verifyAdapterPackagePolicy(
      options.platformRoot,
      type,
      options.packagePolicy,
    );
    try {
      mod = (await import(pathToFileURL(verifiedPackage.entryFilePath).href)) as ExternalProviderModule;
    } catch (err) {
      throw new GatewayAuthError(
        'KB_ADAPTER_OPERATION_FAILED',
        `identity provider "${id}": failed to load verified package "${type}": ${(err as Error).message}`,
        { details: { providerId: id, packageName: type }, cause: err },
      );
    }
  } else {
    validatePackageSpecifier(type);
    checkKbPublicBoundaryOnPackageName(type, type);
    try {
      mod = (await import(type)) as ExternalProviderModule;
    } catch (err) {
      throw new Error(
        `identity provider "${id}": failed to load package "${type}": ${(err as Error).message}`,
      );
    }
  }

  const factory =
    mod.createAuthAdapter ??
    mod.createIdentityProvider ??
    mod.createAdapter ??
    mod.default;
  if (typeof factory !== 'function') {
    throw new GatewayAuthError(
      'KB_ADAPTER_SLOT_MISMATCH',
      `identity provider "${id}": package "${type}" exports neither createAuthAdapter, createIdentityProvider, nor a default factory`,
      { details: { providerId: id, packageName: type } },
    );
  }
  return { factory, verifiedPackage };
}

export interface ResolvedProviderMetadata {
  readonly providerId: string;
  readonly type: string;
  readonly adapterPackageId: string;
  readonly adapterVersion?: string;
  readonly adapterIntegrity?: string;
  readonly issuerOrDirectoryId: string;
  readonly requestedNamespaceId?: string;
  readonly assurancePolicy?: ProviderAssurancePolicy;
}

export interface BuildCandidateRegistryResult {
  readonly registry: ProviderRegistry;
  readonly resolvedProviders: ResolvedProviderMetadata[];
}

export interface BuildCandidateRegistryOptions
  extends Pick<LoadIdentityProvidersOptions, 'platformRoot' | 'packagePolicy'> {
  /**
   * When `true`, an empty `config` (`{}`) leaves the registry empty instead of
   * silently falling back to `email-password` (`H1`, `S-507.8` SSO-only tenants).
   */
  readonly allowEmpty?: boolean;
  /**
   * When `true` (used during startup/replica reconciliation), individual provider
   * factory failures invoke `onProviderError` and quarantine only that provider
   * instead of taking the entire tenant offline (`H2`).
   */
  readonly tolerateProviderErrors?: boolean;
  /**
   * Provider IDs that must fail fast even when `tolerateProviderErrors` is `true`
   * (used for the target provider being created or enabled in an admin mutation).
   */
  readonly strictProviderIds?: ReadonlySet<string>;
  readonly onProviderError?: (providerId: string, error: unknown) => void;
}

/**
 * Pure, side-effect-free candidate `ProviderRegistry` builder (`S-507.6`, `S-507.9`).
 * Validates schemas, `INV-15` package policy, and constructs adapters without
 * writing to `auth_provider_instances` or `policyRevisions`.
 */
export async function buildCandidateProviderRegistry(
  config: ProvidersConfig,
  deps: IdentityProviderDeps,
  options: BuildCandidateRegistryOptions = {},
): Promise<BuildCandidateRegistryResult> {
  const candidateRegistry = new ProviderRegistry();
  const resolvedProviders: ResolvedProviderMetadata[] = [];
  const rawEntries = Object.entries(config ?? {});
  const entries = rawEntries.filter(([, entry]) => entry.enabled !== false);

  if (!options.allowEmpty && (config === undefined || rawEntries.length === 0)) {
    const provider = await emailPasswordFactory(
      { type: 'email-password', id: 'email-password' },
      deps,
    );
    candidateRegistry.register(provider);
    resolvedProviders.push({
      providerId: 'email-password',
      type: 'email-password',
      adapterPackageId: 'builtin:email-password',
      issuerOrDirectoryId: deterministicBuiltInEmailPasswordIssuer(deps.tenantId),
      requestedNamespaceId: deterministicBuiltInEmailPasswordNamespaceId(deps.tenantId),
    });
    return { registry: candidateRegistry, resolvedProviders };
  }

  for (const [id, entry] of entries) {
    try {
      const { factory, verifiedPackage } = await resolveFactory(id, entry.type, options);
      const rawAdapter = await factory({ ...entry, id }, deps);

      // Stamp platform-controlled `id` if adapter omitted/mismatched it (ADR-0063 §1.2:
      // Gateway stamps `providerId` / `providerNamespaceId` itself and never trusts adapter claims).
      if (rawAdapter.id !== id && !Object.prototype.hasOwnProperty.call(BUILTIN_FACTORIES, entry.type)) {
        throw new GatewayAuthError(
          'KB_ADAPTER_SLOT_MISMATCH',
          `Auth adapter "${entry.type}" returned mismatched id "${rawAdapter.id}" for configured slot "${id}".`,
          { details: { configuredId: id, returnedId: rawAdapter.id } },
        );
      }

      candidateRegistry.register(rawAdapter);

      const issuerOrDirectoryId =
        typeof entry.issuer === 'string' && entry.issuer.trim() !== ''
          ? entry.issuer
        : typeof entry.directoryId === 'string' && entry.directoryId.trim() !== ''
          ? entry.directoryId
          : entry.type === 'email-password'
            ? deterministicBuiltInEmailPasswordIssuer(deps.tenantId)
            : `${entry.type}:${id}:${deps.tenantId}`;

    const requestedNamespaceId =
      typeof entry.providerNamespaceId === 'string'
        ? entry.providerNamespaceId
        : entry.type === 'email-password'
          ? deterministicBuiltInEmailPasswordNamespaceId(deps.tenantId)
          : undefined;

      resolvedProviders.push({
        providerId: id,
        type: entry.type,
        adapterPackageId: verifiedPackage
          ? verifiedPackage.packageName
          : BUILTIN_FACTORIES[entry.type]
            ? `builtin:${entry.type}`
            : entry.type,
        ...(verifiedPackage ? { adapterVersion: verifiedPackage.packageVersion } : {}),
        ...(verifiedPackage ? { adapterIntegrity: verifiedPackage.entryIntegrity } : {}),
        issuerOrDirectoryId,
        ...(requestedNamespaceId !== undefined ? { requestedNamespaceId } : {}),
        ...(entry.assurance ? { assurancePolicy: entry.assurance } : {}),
      });
    } catch (err) {
      if (options.tolerateProviderErrors && !options.strictProviderIds?.has(id)) {
        options.onProviderError?.(id, err);
        continue;
      }
      await candidateRegistry.dispose().catch(() => undefined);
      throw err;
    }
  }

  return { registry: candidateRegistry, resolvedProviders };
}

/**
 * Build a {@link ProviderRegistry} from `auth.providers` config.
 *
 * When `options.fallbackRegistry` is supplied and loading fails, `fallbackRegistry`
 * is never mutated and is attached as `error.fallbackRegistry` (or use
 * {@link activateIdentityProviders} for a non-throwing result envelope, `S-398.10`).
 */
export async function loadIdentityProviders(
  config: ProvidersConfig,
  deps: IdentityProviderDeps,
  options: LoadIdentityProvidersOptions = {},
): Promise<ProviderRegistry> {
  if (options.callerPrincipal || options.requireOwnerReauthenticated) {
    if (!options.callerPrincipal) {
      throw new GatewayAuthError(
        'KB_AUTH_FORBIDDEN',
        'Configuring auth providers requires an authenticated root Owner step-up session.',
      );
    }
    await assertOwnerMutationAllowed(
      options.callerPrincipal,
      null,
      'auth-provider-trust',
      {
        audit: options.audit,
        users: options.users,
      },
    );
  }

  try {
    const { registry, resolvedProviders } = await buildCandidateProviderRegistry(
      config,
      deps,
      options,
    );

    if (options.authProviderInstances) {
      for (const meta of resolvedProviders) {
        if (config === undefined || Object.keys(config).length === 0) {
          continue;
        }
        await options.authProviderInstances.registerOrVerifyInstance({
          ...(meta.requestedNamespaceId !== undefined
            ? { providerNamespaceId: meta.requestedNamespaceId }
            : {}),
          tenantId: deps.tenantId,
          providerId: meta.providerId,
          adapterPackageId: meta.adapterPackageId,
          ...(meta.adapterVersion !== undefined ? { adapterVersion: meta.adapterVersion } : {}),
          ...(meta.adapterIntegrity !== undefined ? { adapterIntegrity: meta.adapterIntegrity } : {}),
          issuerOrDirectoryId: meta.issuerOrDirectoryId,
          ...(meta.assurancePolicy ? { assurancePolicy: meta.assurancePolicy } : {}),
          ...(options.callerPrincipal && 'userId' in options.callerPrincipal
            ? { actorId: options.callerPrincipal.userId }
            : {}),
        });
      }
    }

    return registry;
  } catch (error) {
    if (options.audit) {
      await options.audit.append({
        tenantId: deps.tenantId,
        action: 'auth.provider.activation_failed',
        ...(options.callerPrincipal && 'userId' in options.callerPrincipal
          ? { actorId: options.callerPrincipal.userId }
          : {}),
        outcome: 'deny',
        ...(error instanceof GatewayAuthError ? { code: error.code } : {}),
        details: {
          reason: error instanceof Error ? error.message : String(error),
          preservedFallback: Boolean(options.fallbackRegistry),
        },
      });
    }
    if (options.fallbackRegistry && error instanceof Error) {
      Object.assign(error, { fallbackRegistry: options.fallbackRegistry });
    }
    throw error;
  }
}

/**
 * Activate a new `ProvidersConfig` atomically, returning `fallbackRegistry` untouched
 * if policy verification, package loading, or adapter construction fails (`S-398.10`).
 */
export async function activateIdentityProviders(
  config: ProvidersConfig,
  deps: IdentityProviderDeps,
  options: LoadIdentityProvidersOptions = {},
): Promise<ActivateIdentityProvidersResult> {
  try {
    const registry = await loadIdentityProviders(config, deps, options);
    return { ok: true, registry };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err : new Error(String(err)),
      activeRegistry: options.fallbackRegistry,
    };
  }
}
