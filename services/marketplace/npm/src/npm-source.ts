/**
 * @module @kb-labs/marketplace-npm/npm-source
 * pnpm-based PackageSource implementation.
 * This is the ONLY place in the marketplace codebase that calls pnpm.
 */

import { execa } from 'execa';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as crypto from 'node:crypto';
import * as os from 'node:os';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { extract, list as listTar } from 'tar';
// Matches pnpm 11.4's published locator API; this is a runtime dependency so
// staged verification uses the same peer and long-path encoding as the installer.
import { depPathToFilename, refToRelative } from '@pnpm/deps.path';
import { cachedArtifactPath, readCachedArtifact, writeCachedArtifact } from './artifact-cache.js';
import { isMap, isScalar, isSeq, parseDocument } from 'yaml';
import type {
  MarketplaceSource,
  MarketplaceInstallOptions,
  MarketplaceBootstrapRuntimeDependency,
  MarketplaceBootstrapRequest,
  ResolvedPackage,
  InstalledPackage,
} from '@kb-labs/marketplace-contracts';

export class PackageMetadataError extends Error {
  readonly code: 'PACKAGE_NOT_FOUND' | 'VERSION_NOT_FOUND' | 'UNKNOWN_ENTITY_KIND' | 'METADATA_FETCH_FAILED' | 'AUTH_FAILED' | 'TRANSPORT_FAILED';
  readonly packageId: string;
  readonly version: string;
  readonly hint: string;

  constructor(code: PackageMetadataError['code'], packageId: string, version: string, message: string) {
    super(message);
    this.name = 'PackageMetadataError';
    this.code = code;
    this.packageId = packageId;
    this.version = version;
    this.hint = `Publish ${packageId}@${version} with a kb.manifest or kb.adapter field, then run "kb marketplace install ${packageId}@${version}".`;
  }
}

export class PlatformArtifactPinsError extends Error {
  readonly code = 'KB_MARKETPLACE_PLATFORM_ARTIFACT_PINS_MISSING';
  readonly hint: string;

  constructor(root: string, packageId: string, version: string) {
    super("The installed platform is missing kb-create's sealed artifact overrides. No package was installed.");
    this.name = 'PlatformArtifactPinsError';
    this.hint = `Run "kb-create update --platform-root ${JSON.stringify(root)}" and retry "kb marketplace install ${packageId}@${version} --scope platform".`;
  }
}

export const DEFAULT_QUARANTINE_MIN_RELEASE_AGE_MINUTES = 10_080;

export type QuarantinePolicyMode = 'off' | 'warn' | 'enforce';

export interface QuarantineWarningEvent {
  packageId: string;
  version: string;
  publishedAt: string;
  ageMinutes: number;
  minReleaseAgeMinutes: number;
  message: string;
}

export interface QuarantinePolicy {
  /** 'off' (local dev UX default), 'warn' (report and allow), or 'enforce' (reject fresh releases). */
  mode: QuarantinePolicyMode;
  /** Minimum release age in minutes when mode is 'warn' or 'enforce'. Defaults to 10080 (7 days). */
  minReleaseAgeMinutes?: number;
  /** Optional callback invoked when mode is 'warn' and a release is younger than the threshold. */
  onWarn?: (event: QuarantineWarningEvent) => void;
}

export interface QuarantineDecision {
  allowed: boolean;
  reason?: string;
  warning?: QuarantineWarningEvent;
}

export function resolveQuarantineMode(value: string | undefined): QuarantinePolicyMode {
  const normalized = value?.trim().toLowerCase();
  if (normalized === 'warn' || normalized === 'enforce' || normalized === 'off') {
    return normalized;
  }
  return 'off';
}

export function evaluateQuarantinePolicy(input: {
  packageId: string;
  version: string;
  publishedAt?: string;
  policy: QuarantinePolicy;
  nowMs?: number;
  hasSealedBootstrapPin?: boolean;
}): QuarantineDecision {
  if (input.policy.mode === 'off' || input.hasSealedBootstrapPin) {
    return { allowed: true };
  }
  const minReleaseAgeMinutes =
    input.policy.minReleaseAgeMinutes !== undefined && Number.isFinite(input.policy.minReleaseAgeMinutes) && input.policy.minReleaseAgeMinutes >= 0
      ? input.policy.minReleaseAgeMinutes
      : DEFAULT_QUARANTINE_MIN_RELEASE_AGE_MINUTES;
  if (!input.publishedAt) {
    if (input.policy.mode === 'enforce') {
      return {
        allowed: false,
        reason: `Cannot verify release age for ${input.packageId}@${input.version}: missing publish timestamp under quarantine policy.`,
      };
    }
    return { allowed: true };
  }
  const publishedMs = Date.parse(input.publishedAt);
  if (!Number.isFinite(publishedMs)) {
    if (input.policy.mode === 'enforce') {
      return {
        allowed: false,
        reason: `Cannot verify release age for ${input.packageId}@${input.version}: invalid publish timestamp under quarantine policy.`,
      };
    }
    return { allowed: true };
  }
  const nowMs = input.nowMs ?? Date.now();
  const ageMinutes = Math.max(0, (nowMs - publishedMs) / 60_000);
  if (ageMinutes >= minReleaseAgeMinutes) {
    return { allowed: true };
  }
  const message =
    `Package ${input.packageId}@${input.version} was published ${Math.floor(ageMinutes)}m ago, below the ${minReleaseAgeMinutes}m quarantine threshold.`;
  if (input.policy.mode === 'warn') {
    return {
      allowed: true,
      warning: {
        packageId: input.packageId,
        version: input.version,
        publishedAt: input.publishedAt,
        ageMinutes,
        minReleaseAgeMinutes,
        message,
      },
    };
  }
  return { allowed: false, reason: message };
}

export interface NpmPackageSourceOptions {
  registryUrl: string;
  redactSensitiveValues?: (value: string) => string;
  artifactCacheRoot?: string;
  /** Trusted platform root used only for platform-scoped adapter mutations. */
  platformRoot?: string;
  /** Reject sha1-only SRI integrity hashes (default: true). */
  requireStrongIntegrity?: boolean;
  /** Release-age quarantine policy. Defaults to env KB_MARKETPLACE_QUARANTINE_MODE or 'off' (local dev UX). */
  quarantinePolicy?: QuarantinePolicy;
}

export interface PackageManagerDiagnostic {
  operation: 'pnpm.add' | 'pnpm.install-repair' | 'pnpm.remove' | 'unknown';
  stream: 'stdout' | 'stderr' | 'none';
  exitCode?: number;
  output: string;
  enoentShape?: string;
  syscall?: PackageManagerSyscall;
  pathCategory?: PackageManagerPathCategory;
}

export type PackageManagerSyscall = 'access' | 'chmod' | 'chown' | 'close' | 'copyfile' | 'fchmod' | 'fchown' | 'fdatasync' | 'fstat' | 'fsync' | 'ftruncate' | 'futimes' | 'lchown' | 'link' | 'lstat' | 'mkdir' | 'mkdtemp' | 'open' | 'opendir' | 'read' | 'readdir' | 'readlink' | 'realpath' | 'rename' | 'rmdir' | 'scandir' | 'spawn' | 'stat' | 'symlink' | 'truncate' | 'unlink' | 'utimes' | 'write';
export type PackageManagerPathCategory = 'package-manager-executable' | 'cache' | 'store' | 'project' | 'native-addon' | 'workspace' | 'unknown';

export type PackageManagerRecoveryFailureCode =
  | 'PNPM_OFFLINE_RECONCILE_FAILED'
  | 'PACKAGE_MANAGER_STATE_RESTORE_FAILED';

export type PackageManagerFailureStage =
  | 'pnpm-add'
  | 'post-add-manifest'
  | 'post-add-lockfile'
  | 'post-add-integrity-check'
  | 'post-add-content-hash';

export type PackageManagerFailureErrno =
  | 'EACCES' | 'EIO' | 'EISDIR' | 'EMFILE' | 'ENFILE' | 'ENOENT'
  | 'ENOSPC' | 'ENOTDIR' | 'EPERM' | 'EROFS';

export interface PackageManagerFailureDiagnostic {
  packageManagerStage: PackageManagerFailureStage;
  packageManagerErrno?: PackageManagerFailureErrno;
  packageManagerSyscall?: PackageManagerSyscall;
  packageManagerPathCategory?: PackageManagerPathCategory;
}

export class PackageInstallError extends Error {
  readonly code: 'NOT_FOUND' | 'INSTALL_FAILED' | 'RELEASE_TOO_FRESH' | 'INTEGRITY_MISMATCH';
  readonly hint = 'Check the configured package source and package-manager diagnostics, then retry the Marketplace operation.';
  readonly details: Record<string, string>;
  readonly spec: string;
  readonly packageManagerDiagnostics: readonly PackageManagerDiagnostic[];
  readonly primaryFailureCode?: PackageInstallError['code'];
  readonly recoveryFailureCode?: PackageManagerRecoveryFailureCode;
  readonly packageManagerStage?: PackageManagerFailureStage;
  readonly packageManagerErrno?: PackageManagerFailureErrno;
  readonly packageManagerSyscall?: PackageManagerSyscall;
  readonly packageManagerPathCategory?: PackageManagerPathCategory;

  constructor(
    code: PackageInstallError['code'],
    spec: string,
    message: string,
    options?: ErrorOptions,
    packageManagerDiagnostics: readonly PackageManagerDiagnostic[] = [],
    failureCodes?: { primaryFailureCode: PackageInstallError['code']; recoveryFailureCode: PackageManagerRecoveryFailureCode },
    failureDiagnostic?: PackageManagerFailureDiagnostic,
  ) {
    super(message, options);
    const shape = packageManagerDiagnostics
      .map(diagnostic => diagnostic.enoentShape)
      .filter((value): value is string => !!value && SAFE_PNPM_ENOENT_SHAPES.has(value))
      .sort((a, b) => Number(b.endsWith('_NDJSON_ERROR')) - Number(a.endsWith('_NDJSON_ERROR')) ||
        Number(b.endsWith('_NDJSON_STACK')) - Number(a.endsWith('_NDJSON_STACK')))[0];
    this.name = 'PackageInstallError';
    this.code = code;
    this.spec = spec;
    this.packageManagerDiagnostics = packageManagerDiagnostics;
    this.primaryFailureCode = failureCodes?.primaryFailureCode;
    this.recoveryFailureCode = failureCodes?.recoveryFailureCode;
    this.packageManagerStage = failureDiagnostic?.packageManagerStage;
    this.packageManagerErrno = failureDiagnostic?.packageManagerErrno;
    this.packageManagerSyscall = failureDiagnostic?.packageManagerSyscall;
    this.packageManagerPathCategory = failureDiagnostic?.packageManagerPathCategory;
    this.details = {
      package: spec,
      ...(failureCodes ? {
        primaryFailureCode: failureCodes.primaryFailureCode,
        recoveryFailureCode: failureCodes.recoveryFailureCode,
      } : {}),
      ...(failureDiagnostic ? {
        packageManagerStage: failureDiagnostic.packageManagerStage,
        ...(failureDiagnostic.packageManagerErrno ? { packageManagerErrno: failureDiagnostic.packageManagerErrno } : {}),
        ...(failureDiagnostic.packageManagerSyscall ? { packageManagerSyscall: failureDiagnostic.packageManagerSyscall } : {}),
        ...(failureDiagnostic.packageManagerPathCategory ? { packageManagerPathCategory: failureDiagnostic.packageManagerPathCategory } : {}),
      } : {}),
      ...(packageManagerDiagnostics[0]?.output && packageManagerDiagnostics[0].output !== 'No output captured'
        ? { packageManagerDiagnostic: [packageManagerDiagnostics[0].output, ...(shape ? [shape] : [])].join('\n').slice(0, 2048) }
        : {}),
    };
  }
}

const SAFE_PNPM_CODES = new Set([
  'ERR_PNPM_ADDING_TO_ROOT',
  'ERR_PNPM_FETCH_404',
  'ERR_PNPM_LOCKFILE_CONFIG_MISMATCH',
  'ERR_PNPM_META_FETCH_FAIL',
  'ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION',
  'ERR_PNPM_NO_MATURE_MATCHING_VERSION',
  'ERR_PNPM_NO_OFFLINE_META',
  'ERR_PNPM_NO_OFFLINE_TARBALL',
  'ERR_PNPM_OUTDATED_LOCKFILE',
  'ERR_PNPM_PEER_DEP_ISSUES',
  'ERR_PNPM_TARBALL_INTEGRITY',
  'ERR_PNPM_TARBALL_INTEGRITY_FAILED',
  'ERR_PNPM_UNEXPECTED_STORE',
]);
const SAFE_PNPM_SIGNALS = new Set([
  'PNPM_OBSERVED_ECONNRESET',
  'PNPM_OBSERVED_ECONNREFUSED',
  'PNPM_OBSERVED_EHOSTUNREACH',
  'PNPM_OBSERVED_ENETUNREACH',
  'PNPM_OBSERVED_ENOTFOUND',
  'PNPM_OBSERVED_EAI_AGAIN',
  'PNPM_OBSERVED_ERRNO_EACCES',
  'PNPM_OBSERVED_ERRNO_EIO',
  'PNPM_OBSERVED_ERRNO_EISDIR',
  'PNPM_OBSERVED_ERRNO_EMFILE',
  'PNPM_OBSERVED_ERRNO_ENFILE',
  'PNPM_OBSERVED_ERRNO_ENOENT',
  'PNPM_OBSERVED_ERRNO_ENOSPC',
  'PNPM_OBSERVED_ERRNO_ENOTDIR',
  'PNPM_OBSERVED_ERRNO_EPERM',
  'PNPM_OBSERVED_ERRNO_EROFS',
  'PNPM_OPERATION_TIMEOUT',
  'PNPM_OBSERVED_TLS_CERTIFICATE_ERROR',
  'PNPM_OBSERVED_HTTP_401',
  'PNPM_OBSERVED_HTTP_403',
  'PNPM_OBSERVED_HTTP_408',
  'PNPM_OBSERVED_HTTP_429',
  'PNPM_OBSERVED_HTTP_500',
  'PNPM_OBSERVED_HTTP_502',
  'PNPM_OBSERVED_HTTP_503',
  'PNPM_OBSERVED_HTTP_504',
]);
const SAFE_PNPM_ENOENT_SHAPES = new Set([
  ...['STDERR', 'STDOUT'].flatMap(stream => ['ERROR_PREFIX', 'CODE_PREFIX', 'STACK_LINE', 'EMBEDDED'].flatMap(prefix => ['SHORT', 'MEDIUM', 'LONG'].map(length => `PNPM_ENOENT_${stream}_PLAIN_${prefix}_${length}`))),
  ...['STDERR', 'STDOUT'].flatMap(stream => ['OPEN', 'STAT', 'LSTAT', 'SCANDIR', 'ACCESS', 'SPAWN', 'READLINK', 'REALPATH', 'MKDIR', 'RENAME', 'ERROR_PREFIX', 'CODE_PREFIX', 'STACK_LINE', 'EMBEDDED'].map(shape => `PNPM_ENOENT_${stream}_PLAIN_${shape}`)),
  'PNPM_ENOENT_STDERR_NDJSON_ERROR', 'PNPM_ENOENT_STDOUT_NDJSON_ERROR',
  'PNPM_ENOENT_STDERR_NDJSON_STACK', 'PNPM_ENOENT_STDOUT_NDJSON_STACK',
  'PNPM_ENOENT_STDERR_PLAINTEXT', 'PNPM_ENOENT_STDOUT_PLAINTEXT',
  'PNPM_ENOENT_STDERR_CWD',
]);
const SAFE_PNPM_OPERATIONS = new Set(['pnpm.add', 'pnpm.install-repair', 'pnpm.remove', 'unknown']);
const SAFE_PNPM_STREAMS = new Set(['stdout', 'stderr', 'none']);
const SAFE_PACKAGE_MANAGER_SYSCALLS = new Set<PackageManagerSyscall>([
  'access', 'chmod', 'chown', 'close', 'copyfile', 'fchmod', 'fchown', 'fdatasync', 'fstat', 'fsync', 'ftruncate', 'futimes',
  'lchown', 'link', 'lstat', 'mkdir', 'mkdtemp', 'open', 'opendir', 'read', 'readdir', 'readlink', 'realpath', 'rename',
  'rmdir', 'scandir', 'spawn', 'stat', 'symlink', 'truncate', 'unlink', 'utimes', 'write',
]);
const SAFE_PACKAGE_MANAGER_PATH_CATEGORIES = new Set<PackageManagerPathCategory>([
  'package-manager-executable', 'cache', 'store', 'project', 'native-addon', 'workspace', 'unknown',
]);

function isPackageManagerSyscall(value: unknown): value is PackageManagerSyscall {
  return typeof value === 'string' && SAFE_PACKAGE_MANAGER_SYSCALLS.has(value as PackageManagerSyscall);
}

function isPackageManagerPathCategory(value: unknown): value is PackageManagerPathCategory {
  return typeof value === 'string' && SAFE_PACKAGE_MANAGER_PATH_CATEGORIES.has(value as PackageManagerPathCategory);
}

export function projectPackageManagerDiagnostics(
  diagnostics: readonly PackageManagerDiagnostic[],
): PackageManagerDiagnostic[] {
  return diagnostics.map(diagnostic => ({
    operation: SAFE_PNPM_OPERATIONS.has(diagnostic.operation) ? diagnostic.operation : 'unknown',
    stream: SAFE_PNPM_STREAMS.has(diagnostic.stream) ? diagnostic.stream : 'none',
    ...(typeof diagnostic.exitCode === 'number' && Number.isInteger(diagnostic.exitCode) && Math.abs(diagnostic.exitCode) <= 255
      ? { exitCode: diagnostic.exitCode }
      : {}),
    output: safePackageManagerOutput(typeof diagnostic.output === 'string' ? diagnostic.output : ''),
    ...(isPackageManagerSyscall(diagnostic.syscall) ? { syscall: diagnostic.syscall } : {}),
    ...(isPackageManagerPathCategory(diagnostic.pathCategory) ? { pathCategory: diagnostic.pathCategory } : {}),
  }));
}

function safePackageManagerOutput(output: string): string {
  const safeCodes = [...new Set(output.match(/\bERR_PNPM_[A-Z0-9_]+\b/g) ?? [])]
    .filter(code => SAFE_PNPM_CODES.has(code));
  if (safeCodes.length > 0) { return safeCodes.join('\n'); }
  const safeCauses = [...new Set(output.match(/\bPNPM_[A-Z0-9_]+\b/g) ?? [])]
    .filter(cause => SAFE_PNPM_SIGNALS.has(cause));
  return safeCauses.length > 0 ? safeCauses.join('\n') : 'No recognized pnpm error code';
}

export class NpmPackageSource implements MarketplaceSource {
  readonly kind = 'npm' as const;
  readonly supportsMixedOfflineBatch = true;
  readonly sourceUrl: string;
  readonly dependencyRegistryUrl: string;
  private readonly registryUrl: string;
  private readonly registrySecrets: readonly string[];
  private readonly redactSensitiveValues?: (value: string) => string;
  private readonly artifactCacheRoot?: string;
  private readonly platformRoot?: string;
  private readonly requireStrongIntegrity: boolean;
  private readonly quarantinePolicy: QuarantinePolicy;
  private readonly publishedAtByVersion = new Map<string, string>();
  private readonly pendingInstalls = new Map<string, { snapshot: PackageManagerFileSnapshot[]; pnpm?: BootstrapPnpmRuntime; storeDir?: string; sharedRollback?: { reconciled: boolean } }>();

  constructor(options: NpmPackageSourceOptions) {
    this.registryUrl = options.registryUrl.replace(/\/$/, '');
    this.registrySecrets = extractRegistrySecrets(this.registryUrl);
    this.redactSensitiveValues = options.redactSensitiveValues;
    this.artifactCacheRoot = options.artifactCacheRoot;
    this.platformRoot = options.platformRoot ? path.resolve(options.platformRoot) : undefined;
    this.requireStrongIntegrity = options.requireStrongIntegrity ?? true;
    this.quarantinePolicy = options.quarantinePolicy ?? {
      mode: resolveQuarantineMode(process.env.KB_MARKETPLACE_QUARANTINE_MODE),
    };
    const dependencyRegistry = new URL(this.registryUrl);
    dependencyRegistry.username = '';
    dependencyRegistry.password = '';
    dependencyRegistry.search = '';
    dependencyRegistry.hash = '';
    this.dependencyRegistryUrl = dependencyRegistry.toString().replace(/\/$/, '');
    this.sourceUrl = sanitizeSourceUrl(this.registryUrl);
  }

  private async canonicalizePath(target: string): Promise<string> {
    const resolved = path.resolve(target);
    return fs.realpath(resolved).catch(() => resolved);
  }

  private async platformPnpmStoreDir(root: string): Promise<string | undefined> {
    if (!this.platformRoot) { return undefined; }
    const [canonicalRoot, canonicalPlatformRoot] = await Promise.all([
      this.canonicalizePath(root),
      this.canonicalizePath(this.platformRoot),
    ]);
    if (canonicalRoot !== canonicalPlatformRoot) { return undefined; }
    const installRoot = await findVersionedPlatformRoot(canonicalPlatformRoot);
    if (!installRoot) { return undefined; }
    return resolvePlatformPnpmStoreDir(installRoot);
  }

  private enforceQuarantine(pkg: ResolvedPackage, opts?: MarketplaceInstallOptions): void {
    const publishedAt = this.publishedAtByVersion.get(`${pkg.id}@${pkg.version}`);
    const decision = evaluateQuarantinePolicy({
      packageId: pkg.id,
      version: pkg.version,
      publishedAt,
      policy: this.quarantinePolicy,
      hasSealedBootstrapPin: Boolean(opts?.bootstrap),
    });
    if (decision.warning) {
      this.quarantinePolicy.onWarn?.(decision.warning);
    }
    if (!decision.allowed) {
      throw new PackageInstallError(
        'RELEASE_TOO_FRESH',
        `${pkg.id}@${pkg.version}`,
        decision.reason ?? `Package ${pkg.id}@${pkg.version} is quarantined.`,
      );
    }
  }

  async verifyArtifact(pkg: ResolvedPackage, expectedSha256: string, options?: { offline?: boolean }): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(expectedSha256)) {
      throw new PackageInstallError('INTEGRITY_MISMATCH', `${pkg.id}@${pkg.version}`, 'Marketplace candidate has an invalid SHA-256 pin.');
    }
    await verifyCatalogTarball(pkg, expectedSha256, this.artifactCacheRoot, options?.offline, undefined, this.requireStrongIntegrity, this.registryUrl);
  }

  async rehydrateArtifactSha256(pkg: ResolvedPackage, installedPackageRoot: string, options?: { offline?: boolean; expectedSha256?: string }): Promise<string> {
    if (!pkg.integrity) {
      throw new PackageInstallError('INTEGRITY_MISMATCH', `${pkg.id}@${pkg.version}`, 'Marketplace source did not provide an integrity pin for verified archive rehydration.');
    }
    return verifyCatalogTarball(pkg, options?.expectedSha256, this.artifactCacheRoot, options?.offline, installedPackageRoot, this.requireStrongIntegrity, this.registryUrl);
  }

  async verifyBootstrapStage(root: string, sealedArtifacts: Array<{ package: string; version: string; sha256: string }>, runtimeDependencies: MarketplaceBootstrapRuntimeDependency[] = [], platformRuntimeArtifacts: MarketplaceBootstrapRequest['platformRuntimeArtifacts'] = [], platformRuntimeCacheRoot = path.join(root, '.kb', 'v2', 'cache')): Promise<void> {
    const first = sealedArtifacts[0];
    if (!first) { throw new PlatformArtifactPinsError(root, 'bootstrap', '0.0.0'); }
    await assertSealedPlatformOverrides(root, first.package, first.version, bootstrapExpectedArtifacts(sealedArtifacts, runtimeDependencies, platformRuntimeArtifacts), platformRuntimeCacheRoot);
    await verifyInstalledRuntimeDependencyEdges(root, runtimeDependencies, platformRuntimeCacheRoot);
  }

  async preMaterializeArtifact(
    pkg: ResolvedPackage,
    expectedSha256: string,
    options: { platformRuntimeCacheRoot: string; offline?: boolean },
  ): Promise<string> {
    const cached = await readCachedArtifact(this.artifactCacheRoot, expectedSha256);
    if (cached) {
      verifyArchiveBytesPin(cached, pkg, expectedSha256);
      const targetDir = path.join(options.platformRuntimeCacheRoot, 'marketplace', 'packages');
      const targetPath = path.join(targetDir, `${expectedSha256}.tgz`);
      await fs.mkdir(targetDir, { recursive: true });
      const tmpPath = path.join(targetDir, `.${expectedSha256}.${crypto.randomUUID()}.tmp`);
      try {
        await fs.writeFile(tmpPath, cached, { mode: 0o600 });
        await fs.rename(tmpPath, targetPath);
      } catch (err) {
        await fs.rm(tmpPath, { force: true }).catch(() => undefined);
        throw err;
      }
      return targetPath;
    }
    const baseRegistry = this.registryUrl.replace(/\/+$/, '');
    const downloadUrl = pkg.downloadUrl ?? `${baseRegistry}/${encodeURIComponent(pkg.id).replace('%40', '@')}/-/${encodeURIComponent(pkg.id.split('/').pop()!)}-${encodeURIComponent(pkg.version)}.tgz`;
    const targetPath = await preMaterializeRuntimeTarball({
      url: downloadUrl,
      baseUrl: this.registryUrl,
      expectedSha256,
      expectedIntegrity: pkg.integrity,
      platformRuntimeCacheRoot: options.platformRuntimeCacheRoot,
      offline: options.offline,
    });
    const bytes = await fs.readFile(targetPath);
    await writeCachedArtifact(this.artifactCacheRoot, expectedSha256, bytes);
    return targetPath;
  }

  async prepareRuntimeDependency(dependency: MarketplaceBootstrapRuntimeDependency, root: string, options: { offline: boolean; pnpm: BootstrapPnpmRuntime; platformRuntimeCacheRoot: string; materializeProvider?: boolean }): Promise<void> {
    if (dependency.owner !== 'marketplace' || dependency.source?.kind !== 'npm' ||
      sanitizeSourceUrl(dependency.source.url) !== this.sourceUrl) {
      throw new PackageInstallError('INTEGRITY_MISMATCH', `${dependency.package}@${dependency.version}`, 'This package source cannot materialize the pinned runtime dependency.');
    }
    const resolved = await this.resolveRuntimeDependencyArchive(dependency, options.offline, options.platformRuntimeCacheRoot);
    await fs.mkdir(options.pnpm.cacheDir, { recursive: true });
    const tempRoot = await fs.mkdtemp(path.join(options.pnpm.cacheDir, 'marketplace-runtime-'));
    try {
      await extractTarballSafely(resolved, tempRoot, { strip: 0, filter: entry => entry === 'package/package.json' });
      const manifest = JSON.parse(await fs.readFile(path.join(tempRoot, 'package', 'package.json'), 'utf8')) as { name?: unknown; version?: unknown };
      if (manifest.name !== dependency.package || manifest.version !== dependency.version) {
        throw new PackageInstallError('INTEGRITY_MISMATCH', `${dependency.package}@${dependency.version}`, 'Runtime dependency archive identity does not match its pin.');
      }
    } finally { await fs.rm(tempRoot, { recursive: true, force: true }); }
    await mergeMinimumReleaseAgeExclude(root, dependency.package, dependency.version);
    await installRuntimeDependencyOverride(root, dependency, resolved, options.platformRuntimeCacheRoot, options.materializeProvider ?? dependency.dependencyType === 'peer');
  }

  async resolveIdentity(identity: string) {
    try {
      const resolved = await this.resolve(identity);
      return { status: 'found' as const, package: resolved };
    } catch (error) {
      if (error instanceof PackageMetadataError && error.code === 'PACKAGE_NOT_FOUND') {
        return { status: 'not-found-unowned' as const };
      }
      throw error;
    }
  }

  async resolve(spec: string): Promise<ResolvedPackage> {
    const id = extractPackageName(spec);
    if (!id) {
      throw new Error(`Invalid package spec: ${spec}`);
    }

    const requestedVersion = extractVersion(spec);
    const packageURL = `${this.registryUrl}/${encodeURIComponent(id).replace('%40', '@')}`;
    let response: Response;
    try {
      response = await fetchWithScopedCredentials(packageURL, { baseUrl: this.registryUrl });
    } catch (error) {
      throw new PackageMetadataError('TRANSPORT_FAILED', id, requestedVersion ?? 'latest',
        `Could not read package metadata for ${id}: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (response.status === 404) {
      throw new PackageMetadataError('PACKAGE_NOT_FOUND', id, requestedVersion ?? 'latest', `Package ${id} was not found in ${this.registryUrl}`);
    }
    if (!response.ok) {
      const code = response.status === 401 || response.status === 403 ? 'AUTH_FAILED'
        : response.status >= 500 ? 'TRANSPORT_FAILED' : 'METADATA_FETCH_FAILED';
      throw new PackageMetadataError(code, id, requestedVersion ?? 'latest', `Registry returned HTTP ${response.status} while reading ${id}`);
    }
    const packument = await response.json() as {
      'dist-tags'?: Record<string, string>;
      time?: Record<string, string>;
      versions?: Record<string, {
        kb?: { manifest?: string; adapter?: unknown };
        dist?: { integrity?: string; tarball?: string };
      }>;
    };
    const version = requestedVersion === 'canary' ? packument['dist-tags']?.canary : requestedVersion ?? packument['dist-tags']?.latest;
    const metadata = version ? packument.versions?.[version] : undefined;
    const manifest = metadata?.kb;
    if (!version || !manifest) {
      throw new PackageMetadataError('VERSION_NOT_FOUND', id, requestedVersion ?? 'latest',
        `Package ${id} has no published metadata for ${requestedVersion ?? 'latest'}`);
    }
    const primaryKind = manifest.adapter ? 'adapter' : manifest.manifest ? 'plugin' : undefined;
    if (!primaryKind) {
      throw new PackageMetadataError('UNKNOWN_ENTITY_KIND', id, version,
        `Package ${id}@${version} does not declare kb.manifest or kb.adapter metadata`);
    }
    const publishedAt = packument.time?.[version];
    if (typeof publishedAt === 'string' && publishedAt.trim()) {
      this.publishedAtByVersion.set(`${id}@${version}`, publishedAt);
    }

    const rawIntegrity = metadata?.dist?.integrity;
    if (
      typeof rawIntegrity === 'string' &&
      rawIntegrity.trim().length > 0 &&
      !isSRIIntegrity(rawIntegrity, { requireStrong: this.requireStrongIntegrity })
    ) {
      throw new PackageInstallError(
        'INTEGRITY_MISMATCH',
        `${id}@${version}`,
        `Package ${id}@${version} provides a weak or malformed dist.integrity hash`,
      );
    }

    return {
      id,
      version,
      integrity: isSRIIntegrity(rawIntegrity, { requireStrong: this.requireStrongIntegrity })
        ? rawIntegrity
        : '',
      source: 'marketplace',
      primaryKind,
      ...(metadata?.dist?.tarball ? { downloadUrl: metadata.dist.tarball } : {}),
    };
  }

  async install(
    pkg: ResolvedPackage,
    root: string,
    opts?: MarketplaceInstallOptions,
  ): Promise<InstalledPackage> {
    const expectedArtifacts = opts?.bootstrap
      ? bootstrapExpectedArtifacts(opts.bootstrap.sealedArtifacts, opts.bootstrap.runtimeDependencies, opts.bootstrap.platformRuntimeArtifacts)
      : undefined;
    if (opts?.bootstrap) { validateBootstrapPeerPins(opts.bootstrap.runtimeDependencies ?? [], expectedArtifacts ?? []); }
    const managedPlatformStoreDir = !opts?.bootstrap
      ? await this.platformPnpmStoreDir(root)
      : undefined;
    const storeDir = opts?.bootstrap?.pnpm.storeDir ?? managedPlatformStoreDir;
    await assertSealedPlatformOverrides(root, pkg.id, pkg.version, expectedArtifacts, opts?.bootstrap?.platformRuntimeCacheRoot);
    const bootstrap = opts?.bootstrap;
    const runtimeCacheArchivePath = bootstrap
      ? path.join(bootstrap.platformRuntimeCacheRoot, 'marketplace', 'packages', `${bootstrap.sha256}.tgz`)
      : undefined;
    const runtimeCachedBytes = runtimeCacheArchivePath ? await fs.readFile(runtimeCacheArchivePath).catch(() => undefined) : undefined;
    const cached = runtimeCachedBytes ?? (bootstrap ? await readCachedArtifact(this.artifactCacheRoot, bootstrap.sha256) : undefined);
    const useCachedArchive = Boolean(cached && bootstrap && (bootstrap.pnpm.offline || bootstrap.preferCachedArchive));
    const artifactSha256 = bootstrap
      ? (runtimeCachedBytes && pkg.integrity
          ? verifyArchiveBytesPin(runtimeCachedBytes, pkg, bootstrap.sha256)
          : await this.verifyArtifact(pkg, bootstrap.sha256, { offline: bootstrap.pnpm.offline || useCachedArchive }),
        bootstrap.sha256)
      : pkg.integrity ? await verifyCatalogTarball(pkg, undefined, this.artifactCacheRoot, false, undefined, this.requireStrongIntegrity, this.registryUrl) : undefined;
    this.enforceQuarantine(pkg, opts);
    const specPath = runtimeCachedBytes && runtimeCacheArchivePath
      ? runtimeCacheArchivePath
      : bootstrap && this.artifactCacheRoot ? cachedArtifactPath(this.artifactCacheRoot, bootstrap.sha256) : undefined;
    const spec = useCachedArchive && specPath
      ? pathToFileURL(specPath).href
      : pkg.version === 'latest' ? pkg.id : `${pkg.id}@${pkg.version}`;
    // Keep local artifact-cache paths out of public errors. The pnpm invocation still
    // receives `spec`; diagnostics identify the resolved package independently.
    const errorSpec = pkg.version === 'latest' ? pkg.id : `${pkg.id}@${pkg.version}`;
    // audit: INV-15 — disable lifecycle scripts on Marketplace pnpm installs.
    const args = ['add', spec, `--registry=${this.registryUrl}`, '--ignore-scripts'];
    if (storeDir) { args.push(`--store-dir=${storeDir}`); }
    if (opts?.bootstrap?.pnpm.offline) {args.push('--offline');}
    if (opts?.dev) {args.push('--save-dev');}
    // Bypass the pnpm workspace-root guard: kb-create projects are flat (single-package),
    // so adding to the project root is intentional. Without this flag pnpm throws
    // ERR_PNPM_ADDING_TO_ROOT when a pnpm-workspace.yaml exists in the project directory.
    args.push('--ignore-workspace-root-check');
    // Bootstrap captures subprocess output. Structured pnpm events preserve
    // filesystem error fields for safe diagnostics without changing CLI output.
    if (opts?.bootstrap) { args.push('--reporter=ndjson'); }

    const state = await snapshotPackageManagerState(root);
    let pnpmStarted = false;
    let postAddStage: PackageManagerFailureStage | undefined;
    try {
      if (pkg.integrity) { await mergeMinimumReleaseAgeExclude(root, pkg.id, pkg.version); }
      pnpmStarted = true;
      try {
        if (opts?.bootstrap) {
          await ensureOfflineBootstrapWorkspacePolicy(root);
          await execa(opts.bootstrap.pnpm.node, [opts.bootstrap.pnpm.script, ...args], {
            cwd: root, timeout: 5 * 60 * 1000, extendEnv: false, env: bootstrapPnpmEnv(opts.bootstrap.pnpm),
          });
        } else {
          await runPnpmWithFallback(args, {
            cwd: root,
            timeout: 5 * 60 * 1000,
            platformRoot: this.platformRoot,
            ...(storeDir ? { env: pnpmStoreEnvironment(storeDir) } : {}),
          });
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const diagnostics = this.packageManagerDiagnostics('pnpm.add', err, {
          root,
          cacheDir: opts?.bootstrap?.pnpm.cacheDir ?? this.artifactCacheRoot,
          storeDir,
          nodePath: opts?.bootstrap?.pnpm.node,
          pnpmScript: opts?.bootstrap?.pnpm.script,
        });
        const streams = err !== null && typeof err === 'object'
          ? err as { stdout?: unknown; stderr?: unknown } : {};
        const captured = [streams.stderr, streams.stdout].filter((value): value is string => typeof value === 'string' && !!value).join('\n');
        const failureText = `${packageManagerFailureOutput(captured || msg)}\n${diagnostics.map(diagnostic => diagnostic.output).join('\n')}`;
        const code = failureText.includes('ERR_PNPM_FETCH_404') || failureText.includes('Not Found - 404')
          ? 'NOT_FOUND'
          : failureText.includes('ERR_PNPM_NO_MATURE_MATCHING_VERSION') || failureText.includes('ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION')
            ? 'RELEASE_TOO_FRESH'
            : failureText.includes('ERR_PNPM_TARBALL_INTEGRITY') || failureText.includes('ERR_PNPM_TARBALL_INTEGRITY_FAILED')
              ? 'INTEGRITY_MISMATCH'
              : 'INSTALL_FAILED';
        const errno = safePackageManagerErrno(err) ?? (diagnostics[0]?.syscall ? 'ENOENT' : undefined);
        throw new PackageInstallError(
          code,
          errorSpec,
          `pnpm add ${errorSpec} failed (${code}).`,
          { cause: safePackageManagerError(err) },
          diagnostics,
          undefined,
          {
            packageManagerStage: 'pnpm-add',
            ...(errno ? { packageManagerErrno: errno } : {}),
            ...(diagnostics[0]?.syscall ? { packageManagerSyscall: diagnostics[0].syscall } : {}),
            ...(diagnostics[0]?.pathCategory ? { packageManagerPathCategory: diagnostics[0].pathCategory } : {}),
          },
        );
      }

      const packageRoot = path.join(root, 'node_modules', pkg.id);
      postAddStage = 'post-add-manifest';
      const packageJson = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf-8')) as { version?: unknown };
      const version = typeof packageJson.version === 'string' ? packageJson.version : pkg.version;
      postAddStage = 'post-add-lockfile';
      const lockIntegrity = pkg.integrity
        ? await readInstalledTarballIntegrity(root, pkg.id, pkg.version)
        : undefined;
      const verifiedOfflinePin = opts?.bootstrap?.pnpm.offline || useCachedArchive ? pkg.integrity : undefined;
      postAddStage = 'post-add-integrity-check';
      if (pkg.integrity && lockIntegrity !== pkg.integrity && !(verifiedOfflinePin && !lockIntegrity)) {
        throw new PackageInstallError('INTEGRITY_MISMATCH', errorSpec,
          `Installed tarball integrity did not match the Marketplace catalog pin for ${errorSpec}.`);
      }
      postAddStage = 'post-add-content-hash';
      const treeIntegrity = await computeIntegrity(packageRoot);
      const integrity = lockIntegrity ?? verifiedOfflinePin ?? treeIntegrity;
      postAddStage = undefined;

      this.pendingInstalls.set(installKey(root, pkg.id), { snapshot: state, ...(opts?.bootstrap ? { pnpm: opts.bootstrap.pnpm } : {}), ...(storeDir ? { storeDir } : {}) });
      return {
        id: pkg.id,
        version,
        packageRoot,
        integrity,
        treeIntegrity,
        ...(artifactSha256 ? { artifactSha256 } : {}),
      };
    } catch (error) {
      const postAddFailure = postAddStage ? asPostAddFailure(error, errorSpec, postAddStage) : error;
      try {
        if (pnpmStarted) {await reconcileRestoredPackageGraph(root, state, opts?.bootstrap?.pnpm, storeDir);}
        else {await restorePackageManagerState(root, state);}
      } catch (rollbackError) {
        const packageManagerDiagnostics = [
          ...(postAddFailure instanceof PackageInstallError ? postAddFailure.packageManagerDiagnostics : []),
          ...this.packageManagerDiagnostics('pnpm.install-repair', rollbackError),
        ];
        const primaryFailureCode = postAddFailure instanceof PackageInstallError ? postAddFailure.code : 'INSTALL_FAILED';
        const recoveryFailureCode = pnpmStarted
          ? 'PNPM_OFFLINE_RECONCILE_FAILED'
          : 'PACKAGE_MANAGER_STATE_RESTORE_FAILED';
        throw new PackageInstallError(
          'INSTALL_FAILED',
          errorSpec,
          `Marketplace install failed (${primaryFailureCode}); package-manager recovery failed (${recoveryFailureCode}).`,
          undefined,
          packageManagerDiagnostics,
          { primaryFailureCode, recoveryFailureCode },
          postAddFailure instanceof PackageInstallError && postAddFailure.packageManagerStage
            ? {
              packageManagerStage: postAddFailure.packageManagerStage,
              ...(postAddFailure.packageManagerErrno ? { packageManagerErrno: postAddFailure.packageManagerErrno } : {}),
              ...(postAddFailure.packageManagerSyscall ? { packageManagerSyscall: postAddFailure.packageManagerSyscall } : {}),
              ...(postAddFailure.packageManagerPathCategory ? { packageManagerPathCategory: postAddFailure.packageManagerPathCategory } : {}),
            }
            : undefined,
        );
      }
      throw postAddFailure;
    }
  }

  private async resolveRuntimeDependencyArchive(
    dependency: MarketplaceBootstrapRuntimeDependency,
    offline: boolean,
    platformRuntimeCacheRoot?: string,
  ): Promise<string> {
    const runtimeCacheTarget = platformRuntimeCacheRoot
      ? path.join(platformRuntimeCacheRoot, 'marketplace', 'packages', `${dependency.sha256}.tgz`)
      : undefined;
    if (runtimeCacheTarget) {
      const existingRuntime = await fs.readFile(runtimeCacheTarget).catch(() => undefined);
      if (existingRuntime) {
        verifyRuntimeBytes(existingRuntime, dependency);
        return runtimeCacheTarget;
      }
    }
    const cachedPath = cachedArtifactPath(this.artifactCacheRoot ?? '', dependency.sha256);
    const cached = await readCachedArtifact(this.artifactCacheRoot, dependency.sha256);
    if (cached) {
      verifyRuntimeBytes(cached, dependency);
      return cachedPath;
    }
    if (offline) {
      throw new PackageInstallError('INTEGRITY_MISMATCH', `${dependency.package}@${dependency.version}`, 'Verified runtime dependency archive is missing from the offline cache.');
    }
    const packageURL = `${this.registryUrl}/${encodeURIComponent(dependency.package).replace('%40', '@')}`;
    let response: Response;
    try { response = await fetchWithScopedCredentials(packageURL, { baseUrl: this.registryUrl }); }
    catch (error) {
      throw new PackageInstallError('INSTALL_FAILED', `${dependency.package}@${dependency.version}`, `Could not read runtime dependency metadata: ${error instanceof Error ? error.message : String(error)}.`);
    }
    if (!response.ok) {
      throw new PackageInstallError('INSTALL_FAILED', `${dependency.package}@${dependency.version}`, `Could not read runtime dependency metadata: HTTP ${response.status}.`);
    }
    const packument = await response.json() as { versions?: Record<string, { dist?: { integrity?: string; tarball?: string } }> };
    const dist = packument.versions?.[dependency.version]?.dist;
    if (!dist?.integrity || !dist.tarball || dist.integrity !== dependency.integrity) {
      throw new PackageInstallError('INTEGRITY_MISMATCH', `${dependency.package}@${dependency.version}`, 'Runtime dependency registry metadata does not match the sealed version and integrity.');
    }
    const tarballURL = new URL(dist.tarball, `${this.registryUrl}/`);
    if (tarballURL.origin !== new URL(this.registryUrl).origin) {
      throw new PackageInstallError('INTEGRITY_MISMATCH', `${dependency.package}@${dependency.version}`, 'Runtime dependency archive URL is outside the configured package registry.');
    }
    if (platformRuntimeCacheRoot) {
      const targetPath = await preMaterializeRuntimeTarball({
        url: tarballURL.toString(),
        baseUrl: this.registryUrl,
        expectedSha256: dependency.sha256,
        expectedIntegrity: dependency.integrity,
        platformRuntimeCacheRoot,
        offline,
      });
      const bytes = await fs.readFile(targetPath);
      verifyRuntimeBytes(bytes, dependency);
      await writeCachedArtifact(this.artifactCacheRoot, dependency.sha256, bytes);
      return targetPath;
    }
    const archiveResponse = await fetchWithScopedCredentials(tarballURL, { baseUrl: this.registryUrl });
    if (!archiveResponse.ok) {
      throw new PackageInstallError('INSTALL_FAILED', `${dependency.package}@${dependency.version}`, `Could not download runtime dependency archive: HTTP ${archiveResponse.status}.`);
    }
    const bytes = Buffer.from(await archiveResponse.arrayBuffer());
    verifyRuntimeBytes(bytes, dependency);
    await writeCachedArtifact(this.artifactCacheRoot, dependency.sha256, bytes);
    return cachedPath;
  }

  async commitInstall(packageId: string, root: string): Promise<void> {
    this.pendingInstalls.delete(installKey(root, packageId));
  }

  async installBatch(
    items: Array<{ pkg: ResolvedPackage; opts?: MarketplaceInstallOptions }>,
    root: string,
  ): Promise<InstalledPackage[]> {
    if (items.length === 0) { return []; }
    if (items.length === 1) {
      const only = items[0]!;
      return [await this.install(only.pkg, root, only.opts)];
    }

    const firstBootstrap = items[0]?.opts?.bootstrap;
    const sharedPnpm = firstBootstrap?.pnpm;
    const sharedCacheRoot = firstBootstrap?.platformRuntimeCacheRoot;
    const allSameBootstrap = Boolean(
      firstBootstrap
      && sharedPnpm
      && items.every(item =>
        item.opts?.bootstrap
        && item.opts.bootstrap.pnpm.offline === sharedPnpm.offline
        && item.opts.bootstrap.pnpm.storeDir === sharedPnpm.storeDir
        && item.opts.bootstrap.pnpm.node === sharedPnpm.node
        && item.opts.bootstrap.pnpm.script === sharedPnpm.script
        && item.opts.bootstrap.platformRuntimeCacheRoot === sharedCacheRoot,
      ),
    );
    if (!allSameBootstrap) {
      const results: InstalledPackage[] = [];
      for (const item of items) {
        results.push(await this.install(item.pkg, root, item.opts));
      }
      return results;
    }

    // 1. Validate sealed overrides and peer pins for EVERY item before touching disk or spawning pnpm.
    const prepared = await Promise.all(items.map(async ({ pkg, opts }) => {
      const bootstrap = opts!.bootstrap!;
      const expectedArtifacts = bootstrapExpectedArtifacts(
        bootstrap.sealedArtifacts,
        bootstrap.runtimeDependencies,
        bootstrap.platformRuntimeArtifacts,
      );
      validateBootstrapPeerPins(bootstrap.runtimeDependencies ?? [], expectedArtifacts ?? []);
      await assertSealedPlatformOverrides(root, pkg.id, pkg.version, expectedArtifacts, bootstrap.platformRuntimeCacheRoot);
      const runtimeCacheArchivePath = path.join(bootstrap.platformRuntimeCacheRoot, 'marketplace', 'packages', `${bootstrap.sha256}.tgz`);
      const runtimeCachedBytes = await fs.readFile(runtimeCacheArchivePath).catch(() => undefined);
      const cached = runtimeCachedBytes ?? await readCachedArtifact(this.artifactCacheRoot, bootstrap.sha256);
      const useCachedArchive = Boolean(cached && (bootstrap.pnpm.offline || bootstrap.preferCachedArchive));
      if (runtimeCachedBytes && pkg.integrity) {
        verifyArchiveBytesPin(runtimeCachedBytes, pkg, bootstrap.sha256);
      } else {
        await this.verifyArtifact(pkg, bootstrap.sha256, { offline: bootstrap.pnpm.offline || useCachedArchive });
      }
      this.enforceQuarantine(pkg, opts);
      const specPath = runtimeCachedBytes
        ? runtimeCacheArchivePath
        : this.artifactCacheRoot ? cachedArtifactPath(this.artifactCacheRoot, bootstrap.sha256) : undefined;
      const spec = useCachedArchive && specPath
        ? pathToFileURL(specPath).href
        : pkg.version === 'latest' ? pkg.id : `${pkg.id}@${pkg.version}`;
      const errorSpec = pkg.version === 'latest' ? pkg.id : `${pkg.id}@${pkg.version}`;
      return { pkg, bootstrap, useCachedArchive, spec, errorSpec, artifactSha256: bootstrap.sha256 };
    }));

    const storeDir = sharedPnpm!.storeDir;
    // audit: INV-15 — disable lifecycle scripts on Marketplace pnpm batch installs.
    const args = ['add', ...prepared.map(item => item.spec), `--registry=${this.registryUrl}`, '--ignore-scripts'];
    if (storeDir) { args.push(`--store-dir=${storeDir}`); }
    if (sharedPnpm!.offline) { args.push('--offline'); }
    args.push('--ignore-workspace-root-check', '--reporter=ndjson');
    const batchErrorSpec = prepared.map(item => item.errorSpec).join(', ');

    // 2. Snapshot package-manager state ONCE, run ONE `pnpm add`.
    const state = await snapshotPackageManagerState(root);
    let pnpmStarted = false;
    let postAddStage: PackageManagerFailureStage | undefined;
    let failingErrorSpec = batchErrorSpec;
    try {
      await ensureOfflineBootstrapWorkspacePolicy(root);
      for (const item of prepared) {
        if (item.pkg.integrity) {
          await mergeMinimumReleaseAgeExclude(root, item.pkg.id, item.pkg.version);
        }
      }
      pnpmStarted = true;
      try {
        await execa(sharedPnpm!.node, [sharedPnpm!.script, ...args], {
          cwd: root,
          timeout: 5 * 60 * 1000,
          extendEnv: false,
          env: bootstrapPnpmEnv(sharedPnpm!),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const diagnostics = this.packageManagerDiagnostics('pnpm.add', err, {
          root,
          cacheDir: sharedPnpm!.cacheDir ?? this.artifactCacheRoot,
          storeDir,
          nodePath: sharedPnpm!.node,
          pnpmScript: sharedPnpm!.script,
        });
        const streams = err !== null && typeof err === 'object'
          ? err as { stdout?: unknown; stderr?: unknown } : {};
        const captured = [streams.stderr, streams.stdout].filter((value): value is string => typeof value === 'string' && !!value).join('\n');
        const failureText = `${packageManagerFailureOutput(captured || msg)}\n${diagnostics.map(diagnostic => diagnostic.output).join('\n')}`;
        const code = failureText.includes('ERR_PNPM_FETCH_404') || failureText.includes('Not Found - 404')
          ? 'NOT_FOUND'
          : failureText.includes('ERR_PNPM_NO_MATURE_MATCHING_VERSION') || failureText.includes('ERR_PNPM_MINIMUM_RELEASE_AGE_VIOLATION')
            ? 'RELEASE_TOO_FRESH'
            : failureText.includes('ERR_PNPM_TARBALL_INTEGRITY') || failureText.includes('ERR_PNPM_TARBALL_INTEGRITY_FAILED')
              ? 'INTEGRITY_MISMATCH'
              : 'INSTALL_FAILED';
        const errno = safePackageManagerErrno(err) ?? (diagnostics[0]?.syscall ? 'ENOENT' : undefined);
        throw new PackageInstallError(
          code,
          batchErrorSpec,
          `pnpm add batch failed (${code}).`,
          { cause: safePackageManagerError(err) },
          diagnostics,
          undefined,
          {
            packageManagerStage: 'pnpm-add',
            ...(errno ? { packageManagerErrno: errno } : {}),
            ...(diagnostics[0]?.syscall ? { packageManagerSyscall: diagnostics[0].syscall } : {}),
            ...(diagnostics[0]?.pathCategory ? { packageManagerPathCategory: diagnostics[0].pathCategory } : {}),
          },
        );
      }

      // 3. Run exact same post-add verification for EVERY package in the batch.
      const results: InstalledPackage[] = [];
      for (const item of prepared) {
        failingErrorSpec = item.errorSpec;
        const packageRoot = path.join(root, 'node_modules', item.pkg.id);
        postAddStage = 'post-add-manifest';
        const packageJson = JSON.parse(await fs.readFile(path.join(packageRoot, 'package.json'), 'utf-8')) as { version?: unknown };
        const version = typeof packageJson.version === 'string' ? packageJson.version : item.pkg.version;
        postAddStage = 'post-add-lockfile';
        const lockIntegrity = item.pkg.integrity
          ? await readInstalledTarballIntegrity(root, item.pkg.id, item.pkg.version)
          : undefined;
        const verifiedOfflinePin = sharedPnpm!.offline || item.useCachedArchive ? item.pkg.integrity : undefined;
        postAddStage = 'post-add-integrity-check';
        if (item.pkg.integrity && lockIntegrity !== item.pkg.integrity && !(verifiedOfflinePin && !lockIntegrity)) {
          throw new PackageInstallError('INTEGRITY_MISMATCH', item.errorSpec,
            `Installed tarball integrity did not match the Marketplace catalog pin for ${item.errorSpec}.`);
        }
        postAddStage = 'post-add-content-hash';
        const treeIntegrity = await computeIntegrity(packageRoot);
        const integrity = lockIntegrity ?? verifiedOfflinePin ?? treeIntegrity;
        results.push({
          id: item.pkg.id,
          version,
          packageRoot,
          integrity,
          treeIntegrity,
          artifactSha256: item.artifactSha256,
        });
      }
      postAddStage = undefined;

      const sharedRollback = { reconciled: false };
      for (const item of prepared) {
        this.pendingInstalls.set(installKey(root, item.pkg.id), {
          snapshot: state,
          pnpm: sharedPnpm!,
          ...(storeDir ? { storeDir } : {}),
          sharedRollback,
        });
      }
      return results;
    } catch (error) {
      const postAddFailure = postAddStage ? asPostAddFailure(error, failingErrorSpec, postAddStage) : error;
      try {
        if (pnpmStarted) { await reconcileRestoredPackageGraph(root, state, sharedPnpm, storeDir); }
        else { await restorePackageManagerState(root, state); }
      } catch (rollbackError) {
        const packageManagerDiagnostics = [
          ...(postAddFailure instanceof PackageInstallError ? postAddFailure.packageManagerDiagnostics : []),
          ...this.packageManagerDiagnostics('pnpm.install-repair', rollbackError),
        ];
        const primaryFailureCode = postAddFailure instanceof PackageInstallError ? postAddFailure.code : 'INSTALL_FAILED';
        const recoveryFailureCode = pnpmStarted
          ? 'PNPM_OFFLINE_RECONCILE_FAILED'
          : 'PACKAGE_MANAGER_STATE_RESTORE_FAILED';
        throw new PackageInstallError(
          'INSTALL_FAILED',
          failingErrorSpec,
          `Marketplace batch install failed (${primaryFailureCode}); package-manager recovery failed (${recoveryFailureCode}).`,
          undefined,
          packageManagerDiagnostics,
          { primaryFailureCode, recoveryFailureCode },
          postAddFailure instanceof PackageInstallError && postAddFailure.packageManagerStage
            ? {
              packageManagerStage: postAddFailure.packageManagerStage,
              ...(postAddFailure.packageManagerErrno ? { packageManagerErrno: postAddFailure.packageManagerErrno } : {}),
              ...(postAddFailure.packageManagerSyscall ? { packageManagerSyscall: postAddFailure.packageManagerSyscall } : {}),
              ...(postAddFailure.packageManagerPathCategory ? { packageManagerPathCategory: postAddFailure.packageManagerPathCategory } : {}),
            }
            : undefined,
        );
      }
      throw postAddFailure;
    }
  }

  async rollbackInstall(packageId: string, root: string): Promise<void> {
    const key = installKey(root, packageId);
    const pending = this.pendingInstalls.get(key);
    if (!pending) {return;}
    if (pending.sharedRollback?.reconciled) {
      this.pendingInstalls.delete(key);
      return;
    }
    try {
      await reconcileRestoredPackageGraph(root, pending.snapshot, pending.pnpm, pending.storeDir);
      if (pending.sharedRollback) { pending.sharedRollback.reconciled = true; }
      this.pendingInstalls.delete(key);
    } catch (error) {
      throw new PackageInstallError(
        'INSTALL_FAILED',
        packageId,
        `pnpm install repair failed for ${packageId}.`,
        { cause: safePackageManagerError(error) },
        this.packageManagerDiagnostics('pnpm.install-repair', error),
      );
    }
  }

  async remove(packageId: string, root: string): Promise<void> {
    try {
      const storeDir = await this.platformPnpmStoreDir(root);
      await execa('pnpm', ['remove', packageId, ...(storeDir ? [`--store-dir=${storeDir}`] : [])], {
        cwd: root, timeout: 2 * 60 * 1000, ...(storeDir ? { env: pnpmStoreEnvironment(storeDir) } : {}),
      });
    } catch (error) {
      throw new PackageInstallError(
        'INSTALL_FAILED', packageId, `pnpm remove failed for ${packageId}.`,
        { cause: safePackageManagerError(error) }, this.packageManagerDiagnostics('pnpm.remove', error),
      );
    }
  }

  private packageManagerDiagnostics(operation: PackageManagerDiagnostic['operation'], error: unknown, pathContext?: PackageManagerPathContext): PackageManagerDiagnostic[] {
    const result = error !== null && typeof error === 'object'
      ? error as { exitCode?: unknown; stderr?: unknown; stdout?: unknown; timedOut?: unknown }
      : {};
    const stderr = typeof result.stderr === 'string' ? result.stderr : '';
    const stdout = typeof result.stdout === 'string' ? result.stdout : '';
    const timedOut = result.timedOut === true;
    const exitCode = typeof result.exitCode === 'number' ? result.exitCode : undefined;
    const streams: Array<PackageManagerDiagnostic['stream']> = [];
    if (stderr) { streams.push('stderr'); }
    if (stdout) { streams.push('stdout'); }
    if (streams.length === 0) { streams.push('none'); }
    const shapes = operation === 'pnpm.add' ? {
      stderr: packageManagerEnoentShape(stderr, 'STDERR'),
      stdout: packageManagerEnoentShape(stdout, 'STDOUT'),
    } : { stderr: undefined, stdout: undefined };
    const nodeFailure = operation === 'pnpm.add' && pathContext
      ? classifyNodeEnoent(error, `${stderr}\n${stdout}`, pathContext)
      : undefined;
    return streams.map(stream => {
      const output = stream === 'stderr'
        ? redactPackageManagerOutput(stderr, this.registrySecrets, this.redactSensitiveValues, timedOut)
        : stream === 'stdout'
          ? redactPackageManagerOutput(stdout, this.registrySecrets, this.redactSensitiveValues, timedOut)
          : timedOut ? 'PNPM_OPERATION_TIMEOUT' : 'No output captured';
      const shape = stream === 'stderr' || stream === 'stdout' ? shapes[stream] : undefined;
      return {
        operation,
        stream,
        ...(exitCode === undefined ? {} : { exitCode }),
        output,
        ...(shape ? { enoentShape: shape } : {}),
        ...(nodeFailure ? { syscall: nodeFailure.syscall, pathCategory: nodeFailure.pathCategory } : {}),
      };
    });
  }
}

const MAX_PACKAGE_MANAGER_STDERR_LENGTH = 8 * 1024;
const CREDENTIAL_NAME = /(?:auth|token|password|passwd|secret|credential|api[_-]?key)/i;

// Export only the source and representation of an ENOENT signal. The event,
// message and stack remain local and are never included in the projection.
function packageManagerEnoentShape(output: string, stream: 'STDERR' | 'STDOUT'): string | undefined {
  let plaintext = false;
  let stack = false;
  let cwd = false;
  let plainShape: string | undefined;
  for (const line of packageManagerFailureOutput(output).split(/\r?\n/)) {
    if (!line.trimStart().startsWith('{')) {
      if (stream === 'STDERR' && /^(?:Error: )?ENOENT: no such file or directory, uv_cwd$/.test(line)) { cwd = true; }
      if (/\bENOENT\b/.test(line)) {
        plaintext = true;
        if (!plainShape) {
          const syscall = line.match(/ENOENT: no such file or directory, (open|stat|lstat|scandir|access|spawn|readlink|realpath|mkdir|rename)(?: |$)/)?.[1];
          const prefix = /^Error: ENOENT(?:[: ]|$)/.test(line) ? 'ERROR_PREFIX'
            : /^ENOENT(?:[: ]|$)/.test(line) ? 'CODE_PREFIX'
            : line.startsWith('at ') || line.trimStart().startsWith('at ') ? 'STACK_LINE' : 'EMBEDDED';
          const length = line.length <= 80 ? 'SHORT' : line.length <= 256 ? 'MEDIUM' : 'LONG';
          plainShape = syscall ? `PNPM_ENOENT_${stream}_PLAIN_${syscall.toUpperCase()}` : `PNPM_ENOENT_${stream}_PLAIN_${prefix}_${length}`;
        }
      }
      continue;
    }
    let event: { level?: unknown; name?: unknown; code?: unknown; err?: unknown };
    try { event = JSON.parse(line) as typeof event; } catch { continue; }
    if (!event || event.level !== 'error' || event.name !== 'pnpm') { continue; }
    const err = event.err !== null && typeof event.err === 'object' ? event.err as Record<string, unknown> : {};
    if (event.code !== undefined && err.code !== undefined && event.code !== err.code) { continue; }
    const code = event.code ?? err.code;
    if (code !== undefined && code !== 'ENOENT') { continue; }
    if (err.code === 'ENOENT') {
      return `PNPM_ENOENT_${stream}_NDJSON_ERROR`;
    }
    if (typeof err.stack === 'string' && /\bENOENT\b/.test(err.stack)) { stack = true; }
  }
  return stack ? `PNPM_ENOENT_${stream}_NDJSON_STACK` : cwd ? 'PNPM_ENOENT_STDERR_CWD' : plaintext ? plainShape : undefined;
}

type PackageManagerPathContext = { root: string; cacheDir?: string; storeDir?: string; nodePath?: string; pnpmScript?: string };

function classifyNodeEnoent(
  error: unknown,
  output: string,
  context: PackageManagerPathContext,
): { syscall: PackageManagerSyscall; pathCategory: PackageManagerPathCategory } | undefined {
  output = packageManagerFailureOutput(output);
  const record = error !== null && typeof error === 'object' ? error as Record<string, unknown> : {};
  const code = record.code;
  if (code !== undefined && code !== 'ENOENT') { return undefined; }
  // Execa copies the system error code onto its wrapper and retains the
  // original syscall/path on cause. Only inspect a matching ENOENT cause.
  const cause = record.cause !== null && typeof record.cause === 'object'
    ? record.cause as Record<string, unknown> : {};
  const systemError: Record<string, unknown> = code === 'ENOENT' && cause.code === 'ENOENT' ? cause : {};
  const rawSyscall = code === 'ENOENT' && typeof record.syscall === 'string' ? record.syscall
    : typeof systemError.syscall === 'string' ? systemError.syscall : undefined;
  let syscall = rawSyscall?.trim().split(/\s+/, 1)[0];
  let missingPath = code === 'ENOENT' && typeof record.path === 'string' ? record.path
    : typeof systemError.path === 'string' ? systemError.path : undefined;
  if (!syscall || !missingPath) {
    // pnpm's ndjson reporter emits the error as separate fields. Only accept
    // its error records and allowlisted syscalls. Paths remain transient.
    const plain = output.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
    for (const line of plain.split(/\r?\n/)) {
      if (!line.trimStart().startsWith('{')) { continue; }
      let event: Record<string, unknown>;
      try { event = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      const reported = event?.err !== null && typeof event?.err === 'object'
        ? event.err as Record<string, unknown> : undefined;
      if (event?.code !== undefined && reported?.code !== undefined && event.code !== reported.code) { continue; }
      if (!event || event.level !== 'error' || event.name !== 'pnpm') { continue; }
      if (event.code === 'ENOENT' && isPackageManagerSyscall(event.syscall) &&
          typeof event.path === 'string' && event.path) {
        return { syscall: event.syscall, pathCategory: classifyMissingPath(event.path, event.syscall, context) };
      }
      // pnpm 11's bole reporter serializes Error instances under `err`,
      // retaining code/message but omitting the native syscall and path.
      // Parse only the known ENOENT message shape; never inspect its stack.
      if (!syscall && !missingPath && reported) {
        if (reported.code === 'ENOENT' && typeof reported.message === 'string') {
          const match = reported.message.match(/^ENOENT: no such file or directory, (access|chmod|chown|close|copyfile|fchmod|fchown|fdatasync|fstat|fsync|ftruncate|futimes|lchown|link|lstat|mkdir|mkdtemp|open|opendir|read|readdir|readlink|realpath|rename|rmdir|scandir|spawn|stat|symlink|truncate|unlink|utimes|write) (?:'([^'\r\n]+)'|"([^"\r\n]+)")$/);
          if (match && isPackageManagerSyscall(match[1])) {
            return { syscall: match[1], pathCategory: classifyMissingPath(match[2] ?? match[3]!, match[1], context) };
          }
        }
      }
    }
    if (syscall && missingPath && isPackageManagerSyscall(syscall)) {
      return { syscall, pathCategory: classifyMissingPath(missingPath, syscall, context) };
    }
    // The path is never returned or retained.
    const unstructured = plain.split(/\r?\n/).filter(line => !line.trimStart().startsWith('{')).join('\n');
    const match = unstructured.match(/\bENOENT: no such file or directory, (access|chmod|chown|close|copyfile|fchmod|fchown|fdatasync|fstat|fsync|ftruncate|futimes|lchown|link|lstat|mkdir|mkdtemp|open|opendir|read|readdir|readlink|realpath|rename|rmdir|scandir|spawn|stat|symlink|truncate|unlink|utimes|write) (?:'([^'\r\n]+)'|"([^"\r\n]+)")$/m);
    if (!match) { return undefined; }
    syscall ??= match[1];
    missingPath ??= match[2] ?? match[3];
  }
  if (!isPackageManagerSyscall(syscall) || !missingPath) { return undefined; }
  return { syscall, pathCategory: classifyMissingPath(missingPath, syscall, context) };
}

function classifyMissingPath(missingPath: string, syscall: PackageManagerSyscall, context: PackageManagerPathContext): PackageManagerPathCategory {
  const normalized = path.resolve(context.root, missingPath);
  const matches = (base: string | undefined) => {
    if (!base) { return false; }
    const relative = path.relative(path.resolve(base), normalized);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
  };
  if (syscall === 'spawn' || [context.nodePath, context.pnpmScript].some(value => value && normalized === path.resolve(value))) {
    return 'package-manager-executable';
  }
  if (/\.node$/i.test(normalized)) { return 'native-addon'; }
  if (/pnpm-workspace\.yaml$/i.test(normalized)) { return 'workspace'; }
  if (matches(context.storeDir)) { return 'store'; }
  if (matches(context.cacheDir)) { return 'cache'; }
  if (matches(context.root)) { return 'project'; }
  return 'unknown';
}

function extractRegistrySecrets(registryUrl: string): string[] {
  let parsed: URL;
  try {
    parsed = new URL(registryUrl);
  } catch {
    return [];
  }
  const values = [parsed.username, parsed.password]
    .filter(Boolean)
    .flatMap(value => {
      try { return [value, decodeURIComponent(value)]; } catch { return [value]; }
    });
  for (const [name, value] of parsed.searchParams) {
    if (CREDENTIAL_NAME.test(name) && value) { values.push(value); }
  }
  return [...new Set(values)];
}

function redactPackageManagerOutput(
  output: string,
  registrySecrets: readonly string[],
  redactSensitiveValues?: (value: string) => string,
  timedOut = false,
): string {
  const plain = packageManagerFailureOutput(output);
  const configuredRedacted = registrySecrets
    .filter(Boolean)
    .sort((left, right) => right.length - left.length)
    .reduce((value, secret) => value.split(secret).join('[REDACTED]'), plain);
  const platformRedacted = redactSensitiveValues?.(configuredRedacted) ?? configuredRedacted;
  const safeOutput = safePackageManagerOutput(platformRedacted);
  if (safeOutput !== 'No recognized pnpm error code') { return safeOutput.slice(-MAX_PACKAGE_MANAGER_STDERR_LENGTH); }
  return classifyPackageManagerFailure(platformRedacted, timedOut);
}

// pnpm's ndjson stream also contains progress and warnings. They must not
// determine the cause of a failed command. Preserve legacy unstructured output.
function packageManagerFailureOutput(output: string): string {
  const plain = output.replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '');
  return plain.split(/\r?\n/).filter(line => {
    if (!line.trimStart().startsWith('{')) { return true; }
    try {
      const event = JSON.parse(line) as { level?: unknown };
      return !event || typeof event !== 'object' || typeof event.level !== 'string' ||
        event.level === 'error' || event.level === 'fatal';
    } catch { return true; }
  }).join('\n');
}

function classifyPackageManagerFailure(output: string, timedOut: boolean): string {
  if (timedOut || /\b(?:ERR_SOCKET_TIMEOUT|ESOCKETTIMEDOUT|ETIMEDOUT)\b/.test(output)) { return 'PNPM_OPERATION_TIMEOUT'; }
  const httpStatus = output.match(/\bERR_PNPM_FETCH_(401|403|408|429|500|502|503|504)\b/);
  if (httpStatus) { return `PNPM_OBSERVED_HTTP_${httpStatus[1]}`; }
  const filesystemErrno = output.match(/\b(EACCES|EIO|EISDIR|EMFILE|ENFILE|ENOENT|ENOSPC|ENOTDIR|EPERM|EROFS)\b/);
  if (filesystemErrno) { return `PNPM_OBSERVED_ERRNO_${filesystemErrno[1]}`; }
  const signals: Array<[RegExp, string]> = [
    [/\bECONNRESET\b/, 'PNPM_OBSERVED_ECONNRESET'],
    [/\bECONNREFUSED\b/, 'PNPM_OBSERVED_ECONNREFUSED'],
    [/\bEHOSTUNREACH\b/, 'PNPM_OBSERVED_EHOSTUNREACH'],
    [/\bENETUNREACH\b/, 'PNPM_OBSERVED_ENETUNREACH'],
    [/\bENOTFOUND\b/, 'PNPM_OBSERVED_ENOTFOUND'],
    [/\bEAI_AGAIN\b/, 'PNPM_OBSERVED_EAI_AGAIN'],
    [/\b(?:CERT_HAS_EXPIRED|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE)\b/, 'PNPM_OBSERVED_TLS_CERTIFICATE_ERROR'],
  ];
  return signals.find(([pattern]) => pattern.test(output))?.[1] ?? 'No recognized pnpm error code';
}

function safePackageManagerError(error: unknown): Error {
  const result = error !== null && typeof error === 'object' ? error as { exitCode?: unknown } : {};
  const exitCode = typeof result.exitCode === 'number' ? ` (exit ${result.exitCode})` : '';
  return new Error(`Package-manager command failed${exitCode}.`);
}

const SAFE_PACKAGE_MANAGER_ERRNOS = new Set<PackageManagerFailureErrno>([
  'EACCES', 'EIO', 'EISDIR', 'EMFILE', 'ENFILE', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'EPERM', 'EROFS',
]);

function safePackageManagerErrno(error: unknown): PackageManagerFailureErrno | undefined {
  if (error === null || typeof error !== 'object' || !('code' in error)) { return undefined; }
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && SAFE_PACKAGE_MANAGER_ERRNOS.has(code as PackageManagerFailureErrno)
    ? code as PackageManagerFailureErrno
    : undefined;
}

function asPostAddFailure(
  error: unknown,
  spec: string,
  stage: PackageManagerFailureStage,
): PackageInstallError {
  const code = error instanceof PackageInstallError ? error.code : 'INSTALL_FAILED';
  const errno = safePackageManagerErrno(error);
  const message = error instanceof PackageInstallError
    ? `Marketplace install failed (${code}).`
    : `Marketplace package verification failed during ${stage}.`;
  return new PackageInstallError(
    code,
    spec,
    message,
    { cause: new Error('Post-add package verification failed.') },
    error instanceof PackageInstallError ? error.packageManagerDiagnostics : [],
    undefined,
    {
      packageManagerStage: stage,
      ...(errno ? { packageManagerErrno: errno } : {}),
    },
  );
}

function installKey(root: string, packageId: string): string {
  return `${path.resolve(root)}\0${packageId}`;
}

type BootstrapPnpmRuntime = { node: string; script: string; corepackHome: string; offline: boolean; cacheDir: string; storeDir: string };

const ALLOWED_PNPM_ENV_KEYS = new Set([
  'PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'LANG', 'LC_ALL',
  'SystemRoot', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
]);

/**
 * Construct a strict-allowlist environment for the isolated pnpm resolver
 * subprocess. Never spreads process.env, so ambient or custom Registry token
 * variables cannot leak into pnpm.
 */
export function bootstrapPnpmEnv(
  pnpm: BootstrapPnpmRuntime,
  sourceEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const packageManagerRoot = path.dirname(pnpm.corepackHome);
  const devNull = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const env: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_PNPM_ENV_KEYS) {
    const value = sourceEnv[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return {
    ...env,
    COREPACK_HOME: pnpm.corepackHome,
    XDG_CACHE_HOME: path.join(packageManagerRoot, 'xdg-cache'),
    XDG_DATA_HOME: path.join(packageManagerRoot, 'xdg-data'),
    XDG_STATE_HOME: path.join(packageManagerRoot, 'xdg-state'),
    npm_config_cache: path.join(packageManagerRoot, 'npm-cache'),
    npm_config_devdir: path.join(packageManagerRoot, 'node-gyp'),
    npm_config_store_dir: pnpm.storeDir,
    NPM_CONFIG_STORE_DIR: pnpm.storeDir,
    npm_config_offline: String(pnpm.offline),
    npm_config_ignore_scripts: 'true',
    npm_config_userconfig: devNull,
    npm_config_globalconfig: devNull,
    npm_config_auto_install_peers: 'false',
    PNPM_STORE_DIR: pnpm.storeDir,
    PNPM_HOME: pnpm.cacheDir,
  };
}

/**
 * Ensure the staged pnpm-workspace.yaml enforces blockExoticSubdeps=true and
 * autoInstallPeers=false before running an isolated bootstrap pnpm pass.
 */
export async function ensureOfflineBootstrapWorkspacePolicy(root: string): Promise<void> {
  const workspacePath = path.join(root, 'pnpm-workspace.yaml');
  let source: string;
  try {
    source = await fs.readFile(workspacePath, 'utf8');
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') { throw error; }
    source = '{}\n';
  }
  const document = parseDocument(source);
  if (document.errors.length > 0 || !isMap(document.contents)) {
    throw new Error(`Invalid ${workspacePath} while applying offline bootstrap policy.`);
  }
  let changed = false;
  if (document.get('blockExoticSubdeps') !== true) {
    document.set('blockExoticSubdeps', true);
    changed = true;
  }
  if (document.get('autoInstallPeers') !== false) {
    document.set('autoInstallPeers', false);
    changed = true;
  }
  if (changed) {
    await fs.writeFile(workspacePath, document.toString(), { mode: 0o600 });
  }
}

function verifyArchiveBytesPin(bytes: Buffer, pkg: ResolvedPackage, expectedSha256: string): void {
  const actualSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  if (actualSha256 !== expectedSha256) {
    throw new PackageInstallError('INTEGRITY_MISMATCH', `${pkg.id}@${pkg.version}`, 'Pre-materialized archive SHA-256 does not match pin.');
  }
  if (pkg.integrity) {
    const tokens = pkg.integrity.split(/\s+/).filter(Boolean);
    const matched = tokens.some(token => {
      const sep = token.indexOf('-');
      if (sep <= 0) { return false; }
      const algo = token.slice(0, sep);
      if (algo !== 'sha256' && algo !== 'sha384' && algo !== 'sha512') { return false; }
      return crypto.createHash(algo).update(bytes).digest('base64') === token.slice(sep + 1);
    });
    if (!matched) {
      throw new PackageInstallError('INTEGRITY_MISMATCH', `${pkg.id}@${pkg.version}`, 'Pre-materialized archive SRI integrity does not match pin.');
    }
  }
}

/**
 * Pre-materialize a tarball via fetchWithScopedCredentials into
 * `<platformRuntimeCacheRoot>/marketplace/packages/<sha256>.tgz`, verifying
 * both SHA-256 and SRI integrity before atomically committing the cache file.
 */
export async function preMaterializeRuntimeTarball(opts: {
  url: string;
  baseUrl: string;
  headers?: Record<string, string>;
  expectedSha256: string;
  expectedIntegrity?: string;
  platformRuntimeCacheRoot: string;
  offline?: boolean;
}): Promise<string> {
  if (!/^[a-f0-9]{64}$/.test(opts.expectedSha256)) {
    throw new Error('preMaterializeRuntimeTarball requires a valid lowercase 64-hex SHA-256.');
  }
  const targetDir = path.join(opts.platformRuntimeCacheRoot, 'marketplace', 'packages');
  const targetPath = path.join(targetDir, `${opts.expectedSha256}.tgz`);
  const existing = await fs.readFile(targetPath).catch(() => undefined);
  if (existing) {
    verifyArchiveBytesPin(existing, { id: opts.expectedSha256, version: '0.0.0', integrity: opts.expectedIntegrity ?? '', source: 'marketplace' }, opts.expectedSha256);
    return targetPath;
  }
  if (opts.offline) {
    throw new Error(`Offline bootstrap archive ${opts.expectedSha256}.tgz is missing from the local cache.`);
  }
  const response = await fetchWithScopedCredentials(opts.url, {
    baseUrl: opts.baseUrl,
    headers: opts.headers,
    allowRedirects: true,
  });
  if (!response.ok) {
    throw new Error(`Failed to pre-materialize tarball: HTTP ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  verifyArchiveBytesPin(bytes, { id: opts.expectedSha256, version: '0.0.0', integrity: opts.expectedIntegrity ?? '', source: 'marketplace' }, opts.expectedSha256);
  await fs.mkdir(targetDir, { recursive: true });
  const tmpPath = path.join(targetDir, `.${opts.expectedSha256}.${crypto.randomUUID()}.tmp`);
  try {
    await fs.writeFile(tmpPath, bytes, { mode: 0o600 });
    await fs.rename(tmpPath, targetPath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
  return targetPath;
}

/** Check that kb-create owns and has written every sealed archive override. */
export async function assertSealedPlatformOverrides(
  root: string,
  packageId: string,
  version: string,
  expectedArtifacts?: readonly { package: string; version: string; sha256: string; integrity?: string; cacheScope?: 'packages' | 'marketplace/packages' }[],
  platformRuntimeCacheRoot = path.join(root, '.kb', 'v2', 'cache'),
): Promise<void> {
  const receiptPath = path.join(root, '.kb', 'v2', 'receipt.json');
  const workspacePath = path.join(root, 'pnpm-workspace.yaml');
  const sealed = new Map<string, string>();
  if (expectedArtifacts) {
    if (expectedArtifacts.length === 0 || expectedArtifacts.some(item => !item.package || typeof item.version !== 'string' || !item.version || !/^[a-f0-9]{64}$/.test(item.sha256))) {
      throw new PlatformArtifactPinsError(root, packageId, version);
    }
    for (const item of expectedArtifacts) { sealed.set(item.package, item.sha256); }
  } else {
    try {
      await fs.access(receiptPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return; }
      throw error;
    }
    const receipt = JSON.parse(await fs.readFile(receiptPath, 'utf8')) as { plan?: { artifacts?: Array<{ package?: unknown; sha256?: unknown; tarball?: unknown; kind?: unknown }> } };
    for (const artifact of receipt.plan?.artifacts ?? []) {
      if (artifact.kind === 'binary' || typeof artifact.tarball !== 'string' || !artifact.tarball) { continue; }
      if (typeof artifact.package !== 'string' || typeof artifact.sha256 !== 'string' || !artifact.sha256) {
        throw new Error('Installed platform receipt contains an invalid sealed artifact identity. Run "kb-create doctor --platform-root <platform-root>".');
      }
      sealed.set(artifact.package, artifact.sha256);
    }
  }
  if (sealed.size === 0) { throw new PlatformArtifactPinsError(root, packageId, version); }
  let workspace;
  try {
    workspace = await fs.readFile(workspacePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new PlatformArtifactPinsError(root, packageId, version);
    }
    throw error;
  }
  const document = parseDocument(workspace);
  if (document.errors.length > 0) {
    throw new PlatformArtifactPinsError(root, packageId, version);
  }
  if (!isMap(document.contents)) {
    throw new PlatformArtifactPinsError(root, packageId, version);
  }
  const overrides = document.get('overrides', true);
  if (!isMap(overrides)) {
    throw new PlatformArtifactPinsError(root, packageId, version);
  }
  let cacheRoot: string;
  try {
    cacheRoot = await fs.realpath(platformRuntimeCacheRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new PlatformArtifactPinsError(root, packageId, version);
    }
    throw error;
  }
  for (const [name, sha256] of sealed) {
    const override = overrides.get(name, true);
    const expected = expectedArtifacts?.find(item => item.package === name);
    const scope = expected?.cacheScope ?? 'packages';
    const expectedArchive = path.join(cacheRoot, scope, `${sha256}.tgz`);
    const spec = `file:${expectedArchive.split(path.sep).join('/')}`;
    const matchesOverride = isScalar(override) && typeof override.value === 'string' && (
      override.value === spec || await fileOverrideMatchesCanonicalArchive(override.value, root, expectedArchive)
    );
    if (!matchesOverride) {
      throw new PlatformArtifactPinsError(root, packageId, version);
    }
    if (expectedArtifacts) {
      const archivePath = expectedArchive;
      const archiveBytes = await fs.readFile(archivePath).catch(() => undefined);
      const expectedIntegrity = expected?.integrity;
      const actualIntegrity = archiveBytes ? `sha512-${crypto.createHash('sha512').update(archiveBytes).digest('base64')}` : '';
      if (!archiveBytes || crypto.createHash('sha256').update(archiveBytes).digest('hex') !== sha256 ||
        (expectedIntegrity !== undefined && actualIntegrity !== expectedIntegrity)) {
        throw new PlatformArtifactPinsError(root, packageId, version);
      }
    }
  }
}

async function fileOverrideMatchesCanonicalArchive(
  overrideValue: string,
  root: string,
  canonicalExpectedArchive: string,
): Promise<boolean> {
  if (!overrideValue.startsWith('file:')) {
    return false;
  }
  const rawTarget = overrideValue.slice('file:'.length);
  if (!rawTarget || rawTarget.includes('?') || rawTarget.includes('#')) {
    return false;
  }
  const candidatePath = path.isAbsolute(rawTarget) ? rawTarget : path.resolve(root, rawTarget);
  const resolvedCandidate = await fs.realpath(candidatePath).catch(() => undefined);
  return resolvedCandidate !== undefined && resolvedCandidate === canonicalExpectedArchive;
}

function validateBootstrapPeerPins(
  runtimeDependencies: readonly MarketplaceBootstrapRuntimeDependency[],
  expectedArtifacts: readonly { package: string; version: string; sha256: string; integrity?: string }[],
): void {
  for (const dependency of runtimeDependencies.filter(item => item.dependencyType === 'peer')) {
    const pin = expectedArtifacts.find(item => item.package === dependency.package && item.version === dependency.version &&
      item.sha256 === dependency.sha256 && item.integrity === dependency.integrity);
    if (!pin || !/^[a-f0-9]{64}$/.test(dependency.sha256) || !dependency.integrity) {
      throw new PackageInstallError('INTEGRITY_MISMATCH', `${dependency.package}@${dependency.version}`,
        'A Marketplace peer dependency is missing its exact sealed artifact and integrity pin.');
    }
  }
}

function bootstrapExpectedArtifacts(
  sealed: readonly { package: string; version: string; sha256: string }[],
  runtimeDependencies: readonly MarketplaceBootstrapRuntimeDependency[] = [],
  platformRuntimeArtifacts: MarketplaceBootstrapRequest['platformRuntimeArtifacts'] = [],
): Array<{ package: string; version: string; sha256: string; integrity?: string; cacheScope?: 'packages' | 'marketplace/packages' }> {
  const expected = new Map<string, { package: string; version: string; sha256: string; integrity?: string; cacheScope: 'packages' | 'marketplace/packages' }>(
    sealed.map(item => [item.package, { ...item, cacheScope: 'packages' as const }]),
  );
  for (const artifact of platformRuntimeArtifacts) {
    const prior = expected.get(artifact.package);
    if (prior && (prior.version !== artifact.version || prior.sha256 !== artifact.sha256 ||
      (prior.integrity !== undefined && prior.integrity !== artifact.integrity))) {
      throw new Error(`Conflicting sealed identity for ${artifact.package}.`);
    }
    expected.set(artifact.package, { ...artifact, cacheScope: 'packages' });
  }
  for (const dependency of runtimeDependencies) {
    if (dependency.owner !== 'marketplace' && dependency.owner !== 'platform') { continue; }
    const prior = expected.get(dependency.package);
    if (prior && (prior.version !== dependency.version || prior.sha256 !== dependency.sha256 ||
      (prior.integrity !== undefined && prior.integrity !== dependency.integrity))) {
      throw new Error(`Conflicting sealed identity for ${dependency.package}.`);
    }
    if (!prior) {
      expected.set(dependency.package, { package: dependency.package, version: dependency.version, sha256: dependency.sha256, integrity: dependency.integrity,
        cacheScope: dependency.owner === 'platform' ? 'packages' : 'marketplace/packages' });
    } else if (prior.integrity === undefined) {
      expected.set(dependency.package, { ...prior, integrity: dependency.integrity });
    }
  }
  return [...expected.values()];
}

function verifyRuntimeBytes(bytes: Buffer, dependency: MarketplaceBootstrapRuntimeDependency): void {
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const sri = `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`;
  if (sha256 !== dependency.sha256 || sri !== dependency.integrity) {
    throw new PackageInstallError('INTEGRITY_MISMATCH', `${dependency.package}@${dependency.version}`, 'Runtime dependency archive does not match its exact SHA-256 and SRI pins.');
  }
}

type InstalledRuntimePackage = { root: string; realRoot: string; manifest: Record<string, unknown> };

function isWithinDirectory(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function storeLocatorMatchesReference(packageName: string, reference: string, realRoot: string, virtualStore: string, maxLength: number): boolean {
  const relative = path.relative(virtualStore, realRoot);
  const segments = relative.split(path.sep);
  const packageSegments = packageName.split('/');
  if (segments.length !== packageSegments.length + 2 || segments[1] !== 'node_modules' ||
    segments.slice(2).join('/') !== packageName) { return false; }
  return segments[0] === depPathToFilename(`${packageName}@${reference}`, maxLength);
}

function exactPnpmSnapshot(
  snapshots: ReadonlyMap<string, Array<{ packageName: string; reference: string; snapshot: Record<string, unknown> }>>,
  packageName: string,
  realRoot: string,
  virtualStore: string,
  maxLength: number,
): { reference: string; snapshot: Record<string, unknown> } | undefined {
  const locator = path.relative(virtualStore, realRoot).split(path.sep)[0];
  if (!locator) { return undefined; }
  const matches = (snapshots.get(locator) ?? []).filter(match => match.packageName === packageName &&
    depPathToFilename(refToRelative(match.reference, packageName) ?? '', maxLength) === locator);
  return matches.length === 1 ? matches[0] : undefined;
}

function indexPnpmSnapshots(snapshots: Record<string, unknown> | undefined, maxLength: number) {
  const index = new Map<string, Array<{ packageName: string; reference: string; snapshot: Record<string, unknown> }>>();
  for (const [rawKey, value] of Object.entries(snapshots ?? {})) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) { continue; }
    const key = rawKey.startsWith('/') ? rawKey.slice(1) : rawKey;
    const separator = key.startsWith('@') ? key.indexOf('@', key.indexOf('/') + 1) : key.indexOf('@');
    if (separator <= 0 || separator === key.length - 1) { continue; }
    const packageName = key.slice(0, separator);
    const reference = key.slice(separator + 1);
    const relative = refToRelative(reference, packageName);
    if (!relative) { continue; }
    const locator = depPathToFilename(relative, maxLength);
    const matches = index.get(locator) ?? [];
    matches.push({ packageName, reference, snapshot: value as Record<string, unknown> });
    index.set(locator, matches);
  }
  return index;
}

function packageNameFromLockKey(rawKey: string): string | undefined {
  const key = rawKey.startsWith('/') ? rawKey.slice(1) : rawKey;
  const separator = key.startsWith('@') ? key.indexOf('@', key.indexOf('/') + 1) : key.indexOf('@');
  return separator > 0 ? key.slice(0, separator) : undefined;
}

export interface VerifiedPhysicalPackageRoot {
  package: string;
  version: string;
  root: string;
  sha256: string;
}

async function findReachablePackagePaths(
  root: string,
  selectedOwnerNames: ReadonlySet<string>,
  rootImporter: Record<string, unknown> | undefined,
  lockPackages: Record<string, unknown>,
  snapshotIndex: ReadonlyMap<string, Array<{ packageName: string; reference: string; snapshot: Record<string, unknown> }>>,
  canonicalStore: string,
  virtualStoreDirMaxLength: number,
  verifiedPhysicalRoots: readonly VerifiedPhysicalPackageRoot[],
): Promise<InstalledRuntimePackage[]> {
  const modulesRoot = await fs.realpath(path.join(root, 'node_modules'));
  const visited = new Map<string, InstalledRuntimePackage>();
  const queue: Array<{ name: string; reference?: string }> = [];

  const resolveInstalled = async (parentRoot: string, packageName: string): Promise<InstalledRuntimePackage | undefined> => {
    let searchPaths: string[];
    try { searchPaths = createRequire(path.join(parentRoot, 'package.json')).resolve.paths(packageName) ?? []; }
    catch { return undefined; }
    for (const searchPath of searchPaths) {
      const candidateRoot = path.join(searchPath, ...packageName.split('/'));
      try {
        const stat = await fs.lstat(candidateRoot);
        if (!stat.isDirectory() && !stat.isSymbolicLink()) { continue; }
        const realRoot = await fs.realpath(candidateRoot);
        if (!isWithinDirectory(modulesRoot, realRoot)) { continue; }
        if (stat.isSymbolicLink()) {
          if (!isWithinDirectory(canonicalStore, realRoot)) { continue; }
        }
        const manifest = JSON.parse(await fs.readFile(path.join(realRoot, 'package.json'), 'utf8')) as Record<string, unknown>;
        if (manifest.name !== packageName) { continue; }
        return { root: candidateRoot, realRoot, manifest };
      } catch { /* Continue Node's ordered lookup. */ }
    }
    return undefined;
  };

  const rootReferences = new Map<string, string>();
  const physicalPins = new Map(verifiedPhysicalRoots.map(pin => [pin.package, pin]));
  for (const field of ['dependencies', 'optionalDependencies', 'devDependencies']) {
    const declarations = rootImporter?.[field];
    if (!declarations || typeof declarations !== 'object' || Array.isArray(declarations)) { continue; }
    for (const [packageName, raw] of Object.entries(declarations as Record<string, unknown>)) {
      const reference = typeof raw === 'string' ? raw
        : raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).version === 'string'
          ? String((raw as Record<string, unknown>).version) : undefined;
      if (reference) { rootReferences.set(packageName, reference); }
    }
  }
  if (rootImporter) {
    // The lock importer is the anchor for pnpm's active graph. Never promote
    // unrelated top-level symlinks or stale virtual-store owners to roots.
    for (const [packageName, reference] of rootReferences) { queue.push({ name: packageName, reference }); }
    for (const name of selectedOwnerNames) {
      const selectedOwnerPath = path.join(modulesRoot, ...name.split('/'));
      if ((await fs.lstat(selectedOwnerPath).catch(() => undefined))?.isDirectory() && !rootReferences.has(name)) {
        queue.push({ name });
      }
    }
  } else {
    // RegistryPackageSource can materialize a flat tree without a pnpm
    // importer. Anchor only the selected physical owner, never arbitrary
    // top-level packages or symlinks.
    for (const name of selectedOwnerNames) {
      const selectedOwnerPath = path.join(modulesRoot, ...name.split('/'));
      if ((await fs.lstat(selectedOwnerPath).catch(() => undefined))?.isDirectory()) {
        queue.push({ name });
      }
    }
  }
  const pending: Array<{ parentRoot: string; name: string; reference?: string }> = queue.map(item => ({ parentRoot: root, ...item }));
  while (pending.length > 0) {
    const item = pending.shift()!;
    const installed = await resolveInstalled(item.parentRoot, item.name);
    if (!installed || visited.has(installed.realRoot)) { continue; }
    const installedVersion = typeof installed.manifest.version === 'string' ? installed.manifest.version : undefined;
    const directStat = item.parentRoot === root ? await fs.lstat(installed.root).catch(() => undefined) : undefined;
    const selectedPhysicalOwner = item.parentRoot === root && selectedOwnerNames.has(item.name) &&
      directStat?.isDirectory() === true && !directStat.isSymbolicLink();
    if (item.parentRoot === root) {
      const physicalPin = physicalPins.get(item.name);
      const reference = rootReferences.get(item.name) ?? item.reference;
      if (!reference && !selectedPhysicalOwner) { continue; }
      if (!reference && selectedPhysicalOwner) {
        const pin = physicalPin;
        if (!pin || !/^[a-f0-9]{64}$/.test(pin.sha256) || installedVersion !== pin.version ||
          path.resolve(installed.realRoot) !== path.resolve(pin.root)) { continue; }
      }
      if (reference) {
        const baseReference = reference.split('(')[0]!;
        const packageKey = `${item.name}@${reference}`;
        const basePackageKey = `${item.name}@${baseReference}`;
        const lockRecord = lockPackages[packageKey] ?? lockPackages[`/${packageKey}`] ??
          lockPackages[basePackageKey] ?? lockPackages[`/${basePackageKey}`];
        const lockVersion = lockRecord && typeof lockRecord === 'object'
          ? (typeof (lockRecord as Record<string, unknown>).version === 'string'
            ? (lockRecord as Record<string, unknown>).version : baseReference)
          : baseReference;
        if (typeof lockVersion !== 'string' || installed.manifest.version !== lockVersion) { continue; }
        if (item.parentRoot === root && (!isWithinDirectory(canonicalStore, installed.realRoot) ||
          !storeLocatorMatchesReference(item.name, reference, installed.realRoot, canonicalStore, virtualStoreDirMaxLength))) { continue; }
        if (directStat?.isSymbolicLink() && !storeLocatorMatchesReference(item.name, reference,
          installed.realRoot, canonicalStore, virtualStoreDirMaxLength)) { continue; }
        if (item.parentRoot !== root && isWithinDirectory(canonicalStore, installed.realRoot) &&
          !storeLocatorMatchesReference(item.name, reference, installed.realRoot, canonicalStore, virtualStoreDirMaxLength)) {
          throw new Error(`Staged dependency ${item.name} does not match the exact parent lock snapshot.`);
        }
      }
    }
    if (item.parentRoot !== root && item.reference) {
      const baseReference = item.reference.split('(')[0]!;
      const packageKey = `${item.name}@${item.reference}`;
      const basePackageKey = `${item.name}@${baseReference}`;
      const lockRecord = lockPackages[packageKey] ?? lockPackages[`/${packageKey}`] ??
        lockPackages[basePackageKey] ?? lockPackages[`/${basePackageKey}`];
      const lockVersion = lockRecord && typeof lockRecord === 'object' && typeof (lockRecord as Record<string, unknown>).version === 'string'
        ? String((lockRecord as Record<string, unknown>).version) : baseReference;
      if (installed.manifest.version !== lockVersion) {
        throw new Error(`Staged dependency ${item.name} does not match its parent lock snapshot version.`);
      }
      if (isWithinDirectory(canonicalStore, installed.realRoot) && !storeLocatorMatchesReference(item.name,
        item.reference, installed.realRoot, canonicalStore, virtualStoreDirMaxLength)) {
        throw new Error(`Staged dependency ${item.name} does not match the exact parent lock snapshot.`);
      }
    }
    visited.set(installed.realRoot, installed);
    const installedSnapshot = isWithinDirectory(canonicalStore, installed.realRoot)
      ? exactPnpmSnapshot(snapshotIndex, item.name, installed.realRoot, canonicalStore, virtualStoreDirMaxLength)?.snapshot
      : undefined;
    // The lock snapshot is the resolved graph. package.json can contain
    // unresolved optional peers, while a resolved optional peer may only be
    // recorded in optionalDependencies.
    for (const field of ['dependencies', 'optionalDependencies']) {
      const snapshotDependencies = installedSnapshot?.[field];
      if (!snapshotDependencies || typeof snapshotDependencies !== 'object' || Array.isArray(snapshotDependencies)) { continue; }
      for (const [packageName, rawReference] of Object.entries(snapshotDependencies as Record<string, unknown>)) {
        const reference = typeof rawReference === 'string' ? rawReference
          : rawReference && typeof rawReference === 'object' && typeof (rawReference as Record<string, unknown>).version === 'string'
            ? String((rawReference as Record<string, unknown>).version) : undefined;
        if (reference) { pending.push({ parentRoot: installed.realRoot, name: packageName, reference }); }
      }
    }
  }
  return [...visited.values()];
}

export async function verifyInstalledRuntimeDependencyEdges(
  root: string,
  dependencies: readonly MarketplaceBootstrapRuntimeDependency[],
  platformRuntimeCacheRoot = path.join(root, '.kb', 'v2', 'cache'),
  verifiedPhysicalRoots: readonly VerifiedPhysicalPackageRoot[] = [],
): Promise<void> {
  if (dependencies.length === 0) { return; }
  const marketplacePeerProviderNames = new Set(dependencies
    .filter(dependency => dependency.owner === 'marketplace' && dependency.dependencyType === 'peer')
    .map(dependency => dependency.package));
  const virtualStore = path.join(root, 'node_modules', '.pnpm');
  const entries = await fs.readdir(virtualStore).catch(() => []);
  const canonicalVirtualStore = await fs.realpath(virtualStore).catch(() => virtualStore);
  const canonicalModulesRoot = await fs.realpath(path.join(root, 'node_modules')).catch(() => path.join(root, 'node_modules'));
  const installedByName = new Map<string, Array<{ root: string; manifest: Record<string, unknown> }>>();
  const addInstalledRoot = async (candidateRoot: string, fromVirtualStore: boolean): Promise<void> => {
    try {
      const manifest = JSON.parse(await fs.readFile(path.join(candidateRoot, 'package.json'), 'utf8')) as Record<string, unknown>;
      if (typeof manifest.name !== 'string') { return; }
      const realRoot = await fs.realpath(candidateRoot);
      if (!isWithinDirectory(canonicalModulesRoot, realRoot)) { return; }
      if (fromVirtualStore && !isWithinDirectory(canonicalVirtualStore, realRoot)) { return; }
      const stat = await fs.lstat(candidateRoot);
      if (stat.isSymbolicLink() && !isWithinDirectory(canonicalVirtualStore, realRoot)) { return; }
      const packages = installedByName.get(manifest.name) ?? [];
      if (!packages.some(item => item.root === candidateRoot)) { packages.push({ root: candidateRoot, manifest }); }
      installedByName.set(manifest.name, packages);
    } catch { /* Ignore broken, stale, or malformed package entries. */ }
  };
  // Read each staged virtual-store package manifest once. Subsequent edge
  // checks use this validated index instead of rescanning every locator.
  for (const entry of entries) {
    const nodeModules = path.join(virtualStore, entry, 'node_modules');
    for (const packageEntry of await fs.readdir(nodeModules, { withFileTypes: true }).catch(() => [])) {
      if (packageEntry.name.startsWith('.')) { continue; }
      if (packageEntry.name.startsWith('@') && packageEntry.isDirectory()) {
        const scopePath = path.join(nodeModules, packageEntry.name);
        for (const scopedEntry of await fs.readdir(scopePath, { withFileTypes: true }).catch(() => [])) {
          if (scopedEntry.isDirectory() || scopedEntry.isSymbolicLink()) {
            await addInstalledRoot(path.join(scopePath, scopedEntry.name), true);
          }
        }
      } else if (packageEntry.isDirectory() || packageEntry.isSymbolicLink()) {
        await addInstalledRoot(path.join(nodeModules, packageEntry.name), true);
      }
    }
  }
  const packagePaths = async (name: string, version?: string): Promise<Array<{ root: string; manifest: Record<string, unknown> }>> => {
    const result = (installedByName.get(name) ?? []).filter(candidate => !version || candidate.manifest.version === version);
    // RegistryPackageSource materializes package roots directly under
    // node_modules, while NpmPackageSource uses pnpm's virtual store. Accept
    // both layouts and deduplicate pnpm's top-level symlink by real path.
    const directManifestPath = path.join(root, 'node_modules', ...name.split('/'), 'package.json');
    try {
      const manifest = JSON.parse(await fs.readFile(directManifestPath, 'utf8')) as Record<string, unknown>;
      if (manifest.name === name && (!version || manifest.version === version)) {
        const directRoot = path.dirname(directManifestPath);
        if (!result.some(candidate => candidate.root === directRoot)) { result.push({ root: directRoot, manifest }); }
      }
    } catch { /* Package may only exist in the pnpm virtual store. */ }
    const unique = new Map<string, { root: string; manifest: Record<string, unknown> }>();
    for (const candidate of result) {
      try {
        const realRoot = await fs.realpath(candidate.root);
        if (!isWithinDirectory(canonicalModulesRoot, realRoot)) { continue; }
        const candidateFromVirtualStore = isWithinDirectory(virtualStore, candidate.root);
        if (candidateFromVirtualStore && !isWithinDirectory(canonicalVirtualStore, realRoot)) { continue; }
        const stat = await fs.lstat(candidate.root);
        if (stat.isSymbolicLink() && !isWithinDirectory(canonicalVirtualStore, realRoot)) { continue; }
        if (!unique.has(realRoot)) { unique.set(realRoot, candidate); }
      }
      catch { /* Ignore broken/stale package links. */ }
    }
    return [...unique.values()];
  };
  const lockPath = path.join(root, 'pnpm-lock.yaml');
  const lockText = await fs.readFile(lockPath, 'utf8').catch(() => undefined);
  if (!lockText) { throw new Error('Staged pnpm lockfile is missing runtime dependency closure entries.'); }
  const lockDocument = parseDocument(lockText);
  if (lockDocument.errors.length > 0) { throw new Error('Staged pnpm lockfile is malformed.'); }
  const lockData = lockDocument.toJS() as {
    packages?: Record<string, unknown>;
    snapshots?: Record<string, unknown>;
    importers?: Record<string, Record<string, unknown>>;
  };
  if (!lockData.packages || typeof lockData.packages !== 'object') { throw new Error('Staged pnpm lockfile has no package inventory.'); }
  const modulesDocument = parseDocument(await fs.readFile(path.join(root, 'node_modules', '.modules.yaml'), 'utf8').catch(() => ''));
  const modulesData = (modulesDocument.toJS() ?? {}) as { virtualStoreDirMaxLength?: unknown };
  const virtualStoreDirMaxLength = Number.isInteger(modulesData.virtualStoreDirMaxLength) && Number(modulesData.virtualStoreDirMaxLength) > 0
    ? Number(modulesData.virtualStoreDirMaxLength) : 120;
  const snapshotIndex = indexPnpmSnapshots(lockData.snapshots, virtualStoreDirMaxLength);
  const snapshotsByPackage = new Map<string, Array<{ reference: string; snapshot: Record<string, unknown> }>>();
  for (const [snapshotKey, rawSnapshot] of Object.entries(lockData.snapshots ?? {})) {
    const packageName = packageNameFromLockKey(snapshotKey);
    if (!packageName) { continue; }
    const normalizedKey = snapshotKey.startsWith('/') ? snapshotKey.slice(1) : snapshotKey;
    const reference = normalizedKey.slice(packageName.length + 1);
    const list = snapshotsByPackage.get(packageName) ?? [];
    const snapshot = rawSnapshot && typeof rawSnapshot === 'object' && !Array.isArray(rawSnapshot)
      ? rawSnapshot as Record<string, unknown> : {};
    list.push({ reference, snapshot });
    snapshotsByPackage.set(packageName, list);
  }
  const lockPackagesByPackage = new Map<string, Array<[string, unknown]>>();
  for (const entry of Object.entries(lockData.packages)) {
    const packageName = packageNameFromLockKey(entry[0]);
    if (!packageName) { continue; }
    const list = lockPackagesByPackage.get(packageName) ?? [];
    list.push(entry);
    lockPackagesByPackage.set(packageName, list);
  }
  const selectedOwnerNames = new Set(dependencies.map(dependency => dependency.from));
  const activePackages = await findReachablePackagePaths(root, selectedOwnerNames,
    lockData.importers?.['.'], lockData.packages, snapshotIndex, canonicalVirtualStore,
    virtualStoreDirMaxLength, verifiedPhysicalRoots);
  const reachableByName = new Map<string, InstalledRuntimePackage[]>();
  for (const installed of activePackages) {
    const name = String(installed.manifest.name ?? '');
    const packages = reachableByName.get(name) ?? [];
    packages.push(installed);
    reachableByName.set(name, packages);
  }
  for (const dependency of dependencies) {
    const targetPackages = await packagePaths(dependency.package, dependency.version);
    if (targetPackages.length === 0) { throw new Error(`Staged pnpm graph is missing ${dependency.package}@${dependency.version}.`); }
    const parents = reachableByName.get(dependency.from) ?? [];
    if (parents.length === 0) { throw new Error(`Staged pnpm graph does not have a reachable runtime owner ${dependency.from}.`); }
    const selectedRuntimeRoots = new Set<string>();
    const mapName = dependency.dependencyType === 'dependency' ? 'dependencies'
      : dependency.dependencyType === 'optional' ? 'optionalDependencies' : 'peerDependencies';
    for (const parent of parents) {
      const declarations = parent.manifest[mapName];
      if (!declarations || typeof declarations !== 'object' || Array.isArray(declarations) ||
        (declarations as Record<string, unknown>)[dependency.package] !== dependency.range) {
        throw new Error(`Staged package ${dependency.from} does not match the sealed ${mapName} edge to ${dependency.package}.`);
      }
      let selectedPackageRoot: string | undefined;
      try {
        const requireFromParent = createRequire(path.join(parent.realRoot, 'package.json'));
        const searchPaths = requireFromParent.resolve.paths(dependency.package) ?? [];
        for (const searchPath of searchPaths) {
          const candidatePath = path.join(searchPath, ...dependency.package.split('/'));
          try {
            const stat = await fs.stat(candidatePath);
            if (!stat.isDirectory()) { continue; }
            selectedPackageRoot = await fs.realpath(candidatePath);
            break;
          } catch { /* Continue Node's ordered node_modules lookup. */ }
        }
      } catch {
        throw new Error(`Staged runtime edge ${dependency.from} → ${dependency.package} cannot be resolved.`);
      }
      const resolvesToPinnedPayload = await Promise.all(targetPackages.map(async candidate => {
        const targetRoot = await fs.realpath(candidate.root);
        return selectedPackageRoot === targetRoot;
      }));
      if (!resolvesToPinnedPayload.some(Boolean)) {
        throw new Error(`Staged runtime edge ${dependency.from} → ${dependency.package} resolves to an unpinned package instance.`);
      }
      if (isWithinDirectory(canonicalVirtualStore, parent.realRoot)) {
        const ownerSnapshot = exactPnpmSnapshot(snapshotIndex, dependency.from,
          parent.realRoot, canonicalVirtualStore, virtualStoreDirMaxLength);
        if (!ownerSnapshot) { throw new Error(`Staged pnpm owner ${dependency.from} is not bound to an exact lock snapshot.`); }
        const snapshotFields = dependency.dependencyType === 'optional' ? ['optionalDependencies']
          : dependency.dependencyType === 'peer' ? ['dependencies', 'peerDependencies'] : ['dependencies'];
        let expectedReference: string | undefined;
        for (const field of snapshotFields) {
          const snapshotDependencies = ownerSnapshot.snapshot[field];
          if (!snapshotDependencies || typeof snapshotDependencies !== 'object' || Array.isArray(snapshotDependencies)) { continue; }
          const rawReference = (snapshotDependencies as Record<string, unknown>)[dependency.package];
          expectedReference = typeof rawReference === 'string' ? rawReference
            : rawReference && typeof rawReference === 'object' && typeof (rawReference as Record<string, unknown>).version === 'string'
              ? String((rawReference as Record<string, unknown>).version) : undefined;
          if (expectedReference) { break; }
        }
        const expectedRelative = expectedReference ? refToRelative(expectedReference, dependency.package) : null;
        const selectedRelative = selectedPackageRoot ? path.relative(canonicalVirtualStore, selectedPackageRoot) : '';
        const selectedSegments = selectedRelative.split(path.sep);
        if (!expectedRelative || !selectedPackageRoot || selectedSegments.length !== dependency.package.split('/').length + 2 ||
          selectedSegments[1] !== 'node_modules' || selectedSegments.slice(2).join('/') !== dependency.package ||
          selectedSegments[0] !== depPathToFilename(expectedRelative, virtualStoreDirMaxLength)) {
          throw new Error(`Staged runtime edge ${dependency.from} → ${dependency.package} does not match its exact pnpm snapshot.`);
        }
      }
      if (selectedPackageRoot) { selectedRuntimeRoots.add(selectedPackageRoot); }
    }
    const packagePrefix = `${dependency.package}@`;
    const lockEntries = (lockPackagesByPackage.get(dependency.package) ?? []).filter(([key]) => {
      const normalizedKey = key.startsWith('/') ? key.slice(1) : key;
      if (!normalizedKey.startsWith(packagePrefix)) { return false; }
      const suffix = normalizedKey.slice(packagePrefix.length);
      if (suffix.startsWith('file:')) { return true; }
      const record = lockData.packages?.[key];
      const recordVersion = record && typeof record === 'object' ? (record as Record<string, unknown>).version : undefined;
      return recordVersion === dependency.version || suffix === dependency.version ||
        suffix.startsWith(`${dependency.version}(`) || suffix.startsWith(`${dependency.version}_`);
    });
    const cacheScope = dependency.owner === 'marketplace' ? 'marketplace/packages' : 'packages';
    const exactArchivePath = `${cacheScope}/${dependency.sha256}.tgz`;
    const expectedArchive = path.resolve(platformRuntimeCacheRoot, ...exactArchivePath.split('/'));
    const expectedArchiveRealPath = await fs.realpath(expectedArchive).catch(() => undefined);
    const expectedArchiveBytes = await fs.readFile(expectedArchive).catch(() => undefined);
    if (!expectedArchiveBytes) { throw new Error(`Staged runtime archive cache is missing ${dependency.package}@${dependency.version}.`); }
    verifyRuntimeBytes(expectedArchiveBytes, dependency);
    const lockFilePathMatches = async (value: string): Promise<boolean> => {
      if (!value.startsWith('file:')) { return false; }
      let rawPath = value.slice('file:'.length);
      try { rawPath = decodeURIComponent(rawPath); } catch { return false; }
      const actualPath = await fs.realpath(resolveBootstrapFileReference(root, platformRuntimeCacheRoot, rawPath)).catch(() => undefined);
      return actualPath === expectedArchiveRealPath;
    };
    const exactLockPin = lockEntries.length > 0 && expectedArchiveRealPath !== undefined && await Promise.all(lockEntries.map(async ([key, value]) => {
      const normalizedKey = key.startsWith('/') ? key.slice(1) : key;
      const keyReference = normalizedKey.slice(packagePrefix.length);
      const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
      const resolution = record.resolution && typeof record.resolution === 'object'
        ? record.resolution as Record<string, unknown> : {};
      const fileReferences = [keyReference.startsWith('file:') ? keyReference : undefined,
        typeof resolution.tarball === 'string' ? resolution.tarball : undefined,
        typeof resolution.directory === 'string' ? `file:${resolution.directory}` : undefined]
        .filter((reference): reference is string => typeof reference === 'string' && reference.startsWith('file:'));
      if (fileReferences.length > 0) {
        if (!(await Promise.all(fileReferences.map(lockFilePathMatches))).every(Boolean)) { return false; }
        return resolution.integrity === undefined || resolution.integrity === dependency.integrity;
      }
      // Some registries key lock records by the exact tarball URL and carry
      // the package version as a value. Bind that URL record to the verified
      // archive cache through SRI; the cache bytes above also match SHA-256.
      const versionFromKey = keyReference.split('(')[0];
      return (record.version === dependency.version || versionFromKey === dependency.version) && typeof resolution.tarball === 'string' &&
        /^https?:\/\//.test(resolution.tarball) && resolution.integrity === dependency.integrity;
    })).then(results => results.every(Boolean));
    const selectedLocatorIsLocked = [...selectedRuntimeRoots].every(selectedRoot => !isWithinDirectory(canonicalVirtualStore, selectedRoot) || lockEntries.some(([key, value]) => {
      const normalizedKey = key.startsWith('/') ? key.slice(1) : key;
      const baseReference = normalizedKey.slice(packagePrefix.length);
      const record = value && typeof value === 'object' ? value as Record<string, unknown> : {};
      const references = new Set<string>([baseReference]);
      if (typeof record.version === 'string') { references.add(record.version); }
      for (const snapshotEntry of snapshotsByPackage.get(dependency.package) ?? []) {
        const snapshotReference = snapshotEntry.reference;
        const snapshotBase = snapshotReference.split('(')[0]!;
        if (snapshotBase === baseReference || (typeof record.version === 'string' && snapshotBase === record.version)) {
          references.add(snapshotReference);
        }
      }
      return [...references].some(reference => storeLocatorMatchesReference(dependency.package, reference,
        selectedRoot, canonicalVirtualStore, virtualStoreDirMaxLength));
    }));
    if (!exactLockPin || !selectedLocatorIsLocked) {
      throw new Error(`Staged pnpm lockfile has a missing or conflicting archive identity for ${dependency.package}@${dependency.version}.`);
    }
    if (dependency.owner === 'marketplace' && marketplacePeerProviderNames.has(dependency.package)) {
      const packageJson = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')) as { dependencies?: Record<string, unknown> };
      const expectedProvider = await fs.realpath(path.join(platformRuntimeCacheRoot, 'marketplace', 'packages', `${dependency.sha256}.tgz`));
      const actualProvider = typeof packageJson.dependencies?.[dependency.package] === 'string'
        ? await fs.realpath(resolveBootstrapFileReference(root, platformRuntimeCacheRoot, String(packageJson.dependencies[dependency.package]).replace(/^file:/, ''))).catch(() => undefined)
        : undefined;
      if (!actualProvider || actualProvider !== expectedProvider) {
        throw new Error(`Staged package manifest is missing the exact runtime provider for ${dependency.package}.`);
      }
    }
  }
}

const marketplaceRuntimeProviderMetadataKey = 'kbCreateMarketplaceRuntimeProviders';
const marketplaceRuntimeOverrideMetadataKey = 'kbCreateMarketplaceRuntimeOverrides';

async function isCanonicalMarketplaceRuntimePath(value: string, root: string, cacheRoot: string): Promise<boolean> {
  const filename = path.basename(value.slice('file:'.length));
  if (!value.startsWith('file:') || !/^[a-f0-9]{64}\.tgz$/.test(filename)) { return false; }
  const canonicalCache = await fs.realpath(path.join(cacheRoot, 'marketplace', 'packages')).catch(() => undefined);
  if (!canonicalCache) { return false; }
  const candidatePath = resolveBootstrapFileReference(root, cacheRoot, value.slice('file:'.length));
  const candidateDirectory = await fs.realpath(path.dirname(candidatePath)).catch(() => undefined);
  if (candidateDirectory !== canonicalCache) { return false; }
  const resolvedFile = await fs.realpath(candidatePath).catch(error => {
    if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') { return undefined; }
    throw error;
  });
  return resolvedFile === undefined || resolvedFile === path.join(canonicalCache, filename);
}

async function sameCanonicalMarketplaceRuntimePath(left: string, right: string, root: string, cacheRoot: string): Promise<boolean> {
  if (!(await isCanonicalMarketplaceRuntimePath(left, root, cacheRoot)) ||
    !(await isCanonicalMarketplaceRuntimePath(right, root, cacheRoot))) { return false; }
  const canonicalPath = async (value: string): Promise<string> => {
    const candidate = resolveBootstrapFileReference(root, cacheRoot, value.slice('file:'.length));
    const directory = await fs.realpath(path.dirname(candidate));
    const normalized = path.join(directory, path.basename(candidate));
    const existing = await fs.realpath(normalized).catch(error => {
      if (error !== null && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') { return undefined; }
      throw error;
    });
    return existing ?? normalized;
  };
  const [leftPath, rightPath] = await Promise.all([canonicalPath(left), canonicalPath(right)]);
  return leftPath === rightPath;
}

async function sameWorkingMarketplaceRuntimePath(left: string, right: string, root: string, cacheRoot: string): Promise<boolean> {
  if (!(await isCanonicalMarketplaceRuntimePath(left, root, cacheRoot)) ||
    !(await isCanonicalMarketplaceRuntimePath(right, root, cacheRoot))) { return false; }
  const [leftPath, rightPath] = await Promise.all([
    fs.realpath(path.resolve(root, left.slice('file:'.length))).catch(() => undefined),
    fs.realpath(path.resolve(root, right.slice('file:'.length))).catch(() => undefined),
  ]);
  return leftPath !== undefined && leftPath === rightPath;
}

async function installRuntimeDependencyOverride(
  root: string,
  dependency: MarketplaceBootstrapRuntimeDependency,
  sourceArchive: string,
  platformRuntimeCacheRoot: string,
  materializeProvider: boolean,
): Promise<void> {
  const cacheRoot = platformRuntimeCacheRoot;
  const targetDir = path.join(cacheRoot, 'marketplace', 'packages');
  await fs.mkdir(targetDir, { recursive: true });
  const target = path.join(targetDir, `${dependency.sha256}.tgz`);
  if (path.resolve(sourceArchive) !== path.resolve(target)) {
    await fs.copyFile(sourceArchive, target);
  }
  const bytes = await fs.readFile(target);
  verifyRuntimeBytes(bytes, dependency);
  const workspacePath = path.join(root, 'pnpm-workspace.yaml');
  const source = await fs.readFile(workspacePath, 'utf8');
  const document = parseDocument(source);
  if (document.errors.length > 0 || !isMap(document.contents)) { throw new Error('Invalid pnpm workspace while applying Marketplace runtime pins.'); }
  let overrides = document.get('overrides', true);
  if (overrides !== undefined && !isMap(overrides)) { throw new Error('Invalid pnpm overrides while applying Marketplace runtime pins.'); }
  if (overrides === undefined) {
    document.set('overrides', {});
    overrides = document.get('overrides', true);
  }
  const realCache = await fs.realpath(cacheRoot);
  const overridePath = path.join(realCache, 'marketplace', 'packages', `${dependency.sha256}.tgz`).split(path.sep).join('/');
  const providerSpec = `file:${overridePath}`;
  const existing = isMap(overrides) ? overrides.get(dependency.package, true) : undefined;
  const packageJsonPath = path.join(root, 'package.json');
  const packageJson = JSON.parse(await fs.readFile(packageJsonPath, 'utf8')) as Record<string, unknown>;
  const rawProviderOwnership = packageJson[marketplaceRuntimeProviderMetadataKey];
  const rawOverrideOwnership = packageJson[marketplaceRuntimeOverrideMetadataKey];
  if (rawProviderOwnership !== undefined && (!rawProviderOwnership || typeof rawProviderOwnership !== 'object' || Array.isArray(rawProviderOwnership))) {
    throw new Error('Marketplace runtime provider ownership metadata is malformed.');
  }
  if (rawOverrideOwnership !== undefined && (!rawOverrideOwnership || typeof rawOverrideOwnership !== 'object' || Array.isArray(rawOverrideOwnership))) {
    throw new Error('Marketplace runtime override ownership metadata is malformed.');
  }
  const providerOwnership = (rawProviderOwnership ?? {}) as Record<string, unknown>;
  const overrideOwnership = (rawOverrideOwnership ?? {}) as Record<string, unknown>;
  if (Object.values(providerOwnership).some(value => typeof value !== 'string')) {
    throw new Error('Marketplace runtime provider ownership metadata is malformed.');
  }
  if (Object.values(overrideOwnership).some(value => typeof value !== 'string')) {
    throw new Error('Marketplace runtime override ownership metadata is malformed.');
  }
  const previousProvider = providerOwnership[dependency.package];
  const previousOverride = overrideOwnership[dependency.package];
  let ownsOverride = existing === undefined;
  let overrideValue = providerSpec;
  if (existing !== undefined) {
    if (!isScalar(existing) || typeof existing.value !== 'string') {
      throw new Error(`Marketplace runtime override conflicts with a non-string existing pin for ${dependency.package}.`);
    }
    ownsOverride = typeof previousOverride === 'string' && existing.value === previousOverride &&
      await sameWorkingMarketplaceRuntimePath(existing.value, previousOverride, root, cacheRoot);
    const matchesCurrentArtifact = existing.value === providerSpec ||
      await sameWorkingMarketplaceRuntimePath(existing.value, providerSpec, root, cacheRoot);
    if (!matchesCurrentArtifact && !ownsOverride) {
      throw new PackageInstallError('INTEGRITY_MISMATCH', `${dependency.package}@${dependency.version}`,
        `The existing pnpm override for ${dependency.package} is not the exact working Marketplace archive pin.`);
    }
    if (matchesCurrentArtifact) { overrideValue = existing.value; }
    if (matchesCurrentArtifact && !ownsOverride && previousOverride !== undefined) {
      delete overrideOwnership[dependency.package];
    }
  }
  if (!isMap(overrides)) { throw new Error('Invalid pnpm workspace overrides.'); }
  overrides.set(dependency.package, overrideValue);
  let dependencies = packageJson.dependencies;
  if (dependencies === undefined) { dependencies = {}; }
  if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) {
    throw new Error('Package manifest dependencies must be a mapping for Marketplace runtime providers.');
  }
  let exactProviderExists = false;
  for (const section of ['dependencies', 'optionalDependencies', 'devDependencies', 'peerDependencies']) {
    const rawSection = section === 'dependencies' ? dependencies : packageJson[section];
    if (rawSection === undefined) { continue; }
    if (!rawSection || typeof rawSection !== 'object' || Array.isArray(rawSection)) {
      throw new Error(`Package manifest ${section} must be a mapping before Marketplace runtime providers can be installed.`);
    }
    const currentProvider = (rawSection as Record<string, unknown>)[dependency.package];
    if (currentProvider === undefined) { continue; }
    if (typeof currentProvider === 'string' && await sameCanonicalMarketplaceRuntimePath(currentProvider, providerSpec, root, cacheRoot)) {
      exactProviderExists = true;
      continue;
    }
    if (section === 'dependencies' && typeof previousProvider === 'string' && currentProvider === previousProvider &&
      await sameCanonicalMarketplaceRuntimePath(currentProvider, previousProvider, root, cacheRoot)) { continue; }
    throw new Error(`Marketplace runtime provider conflicts with an existing package.json ${section} entry for ${dependency.package}.`);
  }
  const currentDependency = (dependencies as Record<string, unknown>)[dependency.package];
  if (!materializeProvider) {
    if (typeof previousProvider === 'string' && currentDependency === previousProvider &&
      await sameCanonicalMarketplaceRuntimePath(currentDependency, previousProvider, root, cacheRoot)) {
      delete (dependencies as Record<string, unknown>)[dependency.package];
      delete providerOwnership[dependency.package];
      if (Object.keys(providerOwnership).length === 0) { delete packageJson[marketplaceRuntimeProviderMetadataKey]; }
      else { packageJson[marketplaceRuntimeProviderMetadataKey] = providerOwnership; }
      packageJson.dependencies = dependencies;
    }
    if (ownsOverride) {
      overrideOwnership[dependency.package] = overrideValue;
      packageJson[marketplaceRuntimeOverrideMetadataKey] = overrideOwnership;
    } else if (Object.keys(overrideOwnership).length === 0) {
      delete packageJson[marketplaceRuntimeOverrideMetadataKey];
    }
    await fs.writeFile(workspacePath, document.toString(), 'utf8');
    await fs.writeFile(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8');
    return;
  }
  if (packageJson.dependencies === undefined) { packageJson.dependencies = dependencies; }
  if (currentDependency === undefined || (typeof previousProvider === 'string' && currentDependency === previousProvider &&
    !(await sameCanonicalMarketplaceRuntimePath(currentDependency, providerSpec, root, cacheRoot)))) {
    (dependencies as Record<string, unknown>)[dependency.package] = providerSpec;
    providerOwnership[dependency.package] = providerSpec;
    packageJson[marketplaceRuntimeProviderMetadataKey] = providerOwnership;
  } else if (exactProviderExists && currentDependency !== undefined && previousProvider === providerSpec) {
    providerOwnership[dependency.package] = providerSpec;
    packageJson[marketplaceRuntimeProviderMetadataKey] = providerOwnership;
  }
  if (ownsOverride) {
    overrideOwnership[dependency.package] = overrideValue;
    packageJson[marketplaceRuntimeOverrideMetadataKey] = overrideOwnership;
  } else if (Object.keys(overrideOwnership).length === 0) {
    delete packageJson[marketplaceRuntimeOverrideMetadataKey];
  }
  await fs.writeFile(workspacePath, document.toString(), 'utf8');
  await fs.writeFile(packageJsonPath, `${JSON.stringify(packageJson, null, 2)}\n`, 'utf8');
}

function resolveBootstrapFileReference(root: string, cacheRoot: string, value: string): string {
  const resolvedPath = path.resolve(root, value);
  const stageProjection = path.resolve(root, '.kb', 'v2', 'cache');
  const relativeToProjection = path.relative(stageProjection, resolvedPath);
  const isWithinStageProjection = relativeToProjection === '' ||
    (relativeToProjection !== '..' && !relativeToProjection.startsWith(`..${path.sep}`) && !path.isAbsolute(relativeToProjection));
  return isWithinStageProjection ? path.resolve(cacheRoot, relativeToProjection) : resolvedPath;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function extractPackageName(spec: string): string | null {
  if (!spec || spec.startsWith('.') || spec.startsWith('/')) {return null;}

  if (spec.startsWith('@')) {
    const slashIndex = spec.indexOf('/');
    if (slashIndex === -1) {return null;}
    const versionSep = spec.lastIndexOf('@');
    return versionSep > slashIndex ? spec.slice(0, versionSep) : spec;
  }

  const versionSep = spec.indexOf('@');
  return versionSep > 0 ? spec.slice(0, versionSep) : spec;
}

function extractVersion(spec: string): string | null {
  if (spec.startsWith('@')) {
    const slashIndex = spec.indexOf('/');
    const lastAt = spec.lastIndexOf('@');
    return lastAt > slashIndex ? spec.slice(lastAt + 1) : null;
  }
  const atIndex = spec.indexOf('@');
  return atIndex > 0 ? spec.slice(atIndex + 1) : null;
}

const TREE_IGNORED_DIRS = new Set(['node_modules', '.git']);

interface TreeEntry {
  relPath: string;
  kind: 'file' | 'symlink';
  absPath: string;
}

function isTargetWithinRoot(rootReal: string, resolvedTarget: string): boolean {
  const rel = path.relative(rootReal, resolvedTarget);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function collectPackageTreeEntries(
  dirPath: string,
  relativePrefix: string,
  rootReal: string,
  output: TreeEntry[],
): Promise<void> {
  const entries = await fs.readdir(dirPath);
  entries.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of entries) {
    if (TREE_IGNORED_DIRS.has(name)) { continue; }
    const absPath = path.join(dirPath, name);
    const relPath = relativePrefix ? path.posix.join(relativePrefix, name) : name;
    const info = await fs.lstat(absPath);
    if (info.isSymbolicLink()) {
      const target = await fs.readlink(absPath);
      const resolvedTarget = path.isAbsolute(target)
        ? path.resolve(target)
        : path.resolve(rootReal, relativePrefix, target);
      if (!isTargetWithinRoot(rootReal, resolvedTarget)) {
        throw new Error(`Package symlink "${relPath}" escapes package root: ${target}`);
      }
      output.push({ relPath, kind: 'symlink', absPath });
    } else if (info.isDirectory()) {
      await collectPackageTreeEntries(absPath, relPath, rootReal, output);
    } else if (info.isFile()) {
      output.push({ relPath, kind: 'file', absPath });
    }
  }
}

async function computeIntegrity(packageRoot: string): Promise<string> {
  const pkgJsonPath = path.join(packageRoot, 'package.json');
  const pkgJsonStat = await fs.lstat(pkgJsonPath);
  if (!pkgJsonStat.isFile() || pkgJsonStat.isSymbolicLink()) {
    throw new Error(`Package root "${packageRoot}" is missing a regular package.json file`);
  }
  const rootReal = await fs.realpath(packageRoot);
  const entries: TreeEntry[] = [];
  await collectPackageTreeEntries(packageRoot, '', rootReal, entries);
  entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  const outer = crypto.createHash('sha256');
  for (const entry of entries) {
    if (entry.kind === 'symlink') {
      const target = await fs.readlink(entry.absPath);
      outer.update(`symlink:${entry.relPath}\0${target}\n`);
    } else {
      const content = await fs.readFile(entry.absPath);
      const fileDigest = crypto.createHash('sha256').update(content).digest('hex');
      outer.update(`file:${entry.relPath}\0${fileDigest}\n`);
    }
  }
  return `sha256-${outer.digest('base64')}`;
}

interface PackageManagerFileSnapshot {
  name: string;
  contents?: Buffer;
  mode?: number;
}

interface PlatformLayoutContract {
  schema?: string;
  packageManagerStateDirectories?: {
    installer?: { base?: string; path?: string };
  };
}

const PACKAGE_MANAGER_STATE_FILES = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'];

async function snapshotPackageManagerState(root: string): Promise<PackageManagerFileSnapshot[]> {
  return Promise.all(PACKAGE_MANAGER_STATE_FILES.map(async name => {
    const file = path.join(root, name);
    try {
      const [contents, info] = await Promise.all([fs.readFile(file), fs.stat(file)]);
      return { name, contents, mode: info.mode & 0o777 };
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') { return { name }; }
      throw error;
    }
  }));
}

async function restorePackageManagerState(root: string, snapshot: PackageManagerFileSnapshot[]): Promise<void> {
  for (const entry of snapshot) {
    const file = path.join(root, entry.name);
    if (entry.contents === undefined) {
      await fs.rm(file, { force: true });
      continue;
    }
    await fs.writeFile(file, entry.contents, { mode: entry.mode });
    if (entry.mode !== undefined) { await fs.chmod(file, entry.mode); }
  }
}

async function reconcileRestoredPackageGraph(
  root: string,
  snapshot: PackageManagerFileSnapshot[],
  pnpm?: BootstrapPnpmRuntime,
  storeDir?: string,
): Promise<void> {
  const workspace = snapshot.find(entry => entry.name === 'pnpm-workspace.yaml');
  await restorePackageManagerState(root, snapshot.filter(entry => entry.name !== 'pnpm-workspace.yaml'));
  try {
    // Keep the install's exact-version age exclusion active until pnpm removes
    // the candidate from its virtual store, then restore the prior policy file.
    await reconcilePackageManagerState(root, snapshot, pnpm, storeDir);
  } finally {
    if (workspace) {await restorePackageManagerState(root, [workspace]);}
  }
}

async function reconcilePackageManagerState(
  root: string,
  snapshot: PackageManagerFileSnapshot[],
  pnpm?: BootstrapPnpmRuntime,
  storeDir?: string,
): Promise<void> {
  const hasLock = snapshot.some(entry => entry.name === 'pnpm-lock.yaml' && entry.contents !== undefined);
  const args = ['install', '--offline', '--ignore-scripts', hasLock ? '--frozen-lockfile' : '--lockfile=false'];
  const resolvedStoreDir = pnpm?.storeDir ?? storeDir;
  if (resolvedStoreDir) { args.push(`--store-dir=${resolvedStoreDir}`); }
  if (pnpm) {
    await execa(pnpm.node, [pnpm.script, ...args], { cwd: root, timeout: 5 * 60 * 1000, extendEnv: false, env: bootstrapPnpmEnv(pnpm) });
  } else {
    await runPnpmWithFallback(args, {
      cwd: root,
      timeout: 5 * 60 * 1000,
      platformRoot: root,
      ...(resolvedStoreDir ? { extendEnv: false, env: pnpmStoreEnvironment(resolvedStoreDir) } : {}),
    });
  }
}

function isSpawnEnoentFor(error: unknown, executable: string): boolean {
  if (error === null || typeof error !== 'object') { return false; }
  const matches = (obj: unknown): boolean => {
    if (obj === null || typeof obj !== 'object') { return false; }
    const record = obj as { code?: unknown; syscall?: unknown; path?: unknown };
    return record.code === 'ENOENT' && (record.syscall === `spawn ${executable}` || record.path === executable);
  };
  const cause = (error as { cause?: unknown }).cause;
  return matches(error) || matches(cause);
}

interface FallbackPnpmCandidate {
  command: string;
  argsPrefix: string[];
}

function compareVersionsDesc(a: string, b: string): number {
  const pa = a.split('.').map(part => Number.parseInt(part, 10));
  const pb = b.split('.').map(part => Number.parseInt(part, 10));
  const maxLen = Math.max(pa.length, pb.length);
  for (let i = 0; i < maxLen; i += 1) {
    const na = Number.isFinite(pa[i]) ? pa[i]! : -1;
    const nb = Number.isFinite(pb[i]) ? pb[i]! : -1;
    if (na !== nb) { return nb - na; }
  }
  return b.localeCompare(a);
}

export async function resolveFallbackPnpmCandidates(cwd: string, platformRoot?: string): Promise<FallbackPnpmCandidate[]> {
  const exe = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm';
  const candidates: string[] = [];
  const corepackScripts: string[] = [];
  const addCandidate = (value: string | undefined) => {
    if (!value) { return; }
    if (!candidates.includes(value)) { candidates.push(value); }
  };
  const collectCorepackScripts = async (corepackPnpmDir: string) => {
    let entries: string[];
    try {
      entries = await fs.readdir(corepackPnpmDir);
    } catch {
      return;
    }
    const sorted = [...entries].sort(compareVersionsDesc);
    for (const ver of sorted) {
      const scriptPath = path.join(corepackPnpmDir, ver, 'bin', 'pnpm.cjs');
      if (!corepackScripts.includes(scriptPath)) {
        try {
          await fs.access(scriptPath, fs.constants.R_OK);
          corepackScripts.push(scriptPath);
        } catch {
          // Ignore missing or unreadable corepack pnpm.cjs.
        }
      }
    }
  };

  if (process.env.PNPM_HOME) {
    addCandidate(path.join(process.env.PNPM_HOME, exe));
  }
  addCandidate(path.join(path.dirname(process.execPath), exe));
  if (process.env.COREPACK_HOME) {
    addCandidate(path.join(process.env.COREPACK_HOME, 'shims', exe));
    await collectCorepackScripts(path.join(process.env.COREPACK_HOME, 'v1', 'pnpm'));
  }
  const searchRoots = [platformRoot, cwd].filter((value): value is string => Boolean(value));
  for (const searchRoot of searchRoots) {
    const resolved = path.resolve(searchRoot);
    const canonical = await fs.realpath(resolved).catch(() => resolved);
    const installRoot = await findVersionedPlatformRoot(canonical);
    if (installRoot) {
      addCandidate(path.join(installRoot, 'state', 'package-manager', 'bin', exe));
      addCandidate(path.join(installRoot, 'state', 'package-manager', 'corepack', 'shims', exe));
      addCandidate(path.join(installRoot, 'state', 'package-manager', exe));
      addCandidate(path.join(installRoot, 'current', '.kb', 'v2', 'package-manager', 'bin', exe));
      addCandidate(path.join(installRoot, 'current', '.kb', 'v2', 'package-manager', exe));
      await collectCorepackScripts(path.join(installRoot, 'state', 'package-manager', 'corepack', 'v1', 'pnpm'));
    }
  }
  const home = os.homedir();
  if (home) {
    addCandidate(path.join(home, '.cache', 'node', 'corepack', 'shims', exe));
    addCandidate(path.join(home, '.local', 'share', 'pnpm', exe));
  }

  const executable: FallbackPnpmCandidate[] = [];
  for (const candidate of candidates) {
    try {
      await fs.access(candidate, fs.constants.X_OK);
      executable.push({ command: candidate, argsPrefix: [] });
    } catch {
      // Ignore missing or non-executable candidates.
    }
  }
  for (const scriptPath of corepackScripts) {
    executable.push({ command: process.execPath, argsPrefix: [scriptPath] });
  }
  return executable;
}

export async function runPnpmWithFallback(
  args: string[],
  options: { cwd: string; timeout: number; env?: NodeJS.ProcessEnv; extendEnv?: boolean; platformRoot?: string },
): Promise<void> {
  const execOpts = {
    cwd: options.cwd,
    timeout: options.timeout,
    ...(options.extendEnv !== undefined ? { extendEnv: options.extendEnv } : {}),
    ...(options.env ? { env: options.env } : {}),
  };
  try {
    await execa('pnpm', args, execOpts);
    return;
  } catch (error) {
    if (!isSpawnEnoentFor(error, 'pnpm')) {
      throw error;
    }
    const candidates = await resolveFallbackPnpmCandidates(options.cwd, options.platformRoot);
    if (candidates.length === 0) {
      throw error;
    }
    let lastError: unknown = error;
    for (const candidate of candidates) {
      try {
        await execa(candidate.command, [...candidate.argsPrefix, ...args], execOpts);
        return;
      } catch (candidateError) {
        if (isSpawnEnoentFor(candidateError, candidate.command)) {
          lastError = candidateError;
          continue;
        }
        throw candidateError;
      }
    }
    throw lastError;
  }
}

function pnpmStoreEnvironment(storeDir: string, sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const devNull = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const environment: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_PNPM_ENV_KEYS) {
    const value = sourceEnv[key];
    if (value !== undefined) {
      environment[key] = value;
    }
  }
  return {
    ...environment,
    npm_config_store_dir: storeDir,
    NPM_CONFIG_STORE_DIR: storeDir,
    PNPM_STORE_DIR: storeDir,
    npm_config_userconfig: devNull,
    npm_config_globalconfig: devNull,
    npm_config_ignore_scripts: 'true',
  };
}

async function resolvePlatformPnpmStoreDir(installRoot: string): Promise<string> {
  const contractRoot = path.join(installRoot, 'current');
  const contractPath = path.join(contractRoot, '.kb', 'v2', 'platform-layout.json');
  await fs.access(contractPath);

  const layout = JSON.parse(await fs.readFile(contractPath, 'utf8')) as PlatformLayoutContract;
  const installer = layout.packageManagerStateDirectories?.installer;
  if (layout.schema !== 'kb.create.platform-layout/v2' || installer?.base !== 'root' || !installer.path || path.isAbsolute(installer.path)) {
    throw new Error('The trusted platform layout has an invalid installer package-manager state path.');
  }
  const packageManagerRoot = path.resolve(installRoot, installer.path);
  const relative = path.relative(installRoot, packageManagerRoot);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('The trusted platform package-manager state path escapes its platform root.');
  }
  return path.join(packageManagerRoot, 'pnpm-store');
}

async function findVersionedPlatformRoot(platformRoot: string): Promise<string | undefined> {
  let candidate = path.resolve(platformRoot);
  while (true) {
    const hasVersions = await fs.access(path.join(candidate, 'versions')).then(() => true, error => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') { return false; }
      throw error;
    });
    const hasCurrent = await fs.access(path.join(candidate, 'current')).then(() => true, error => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') { return false; }
      throw error;
    });
    if (hasVersions && hasCurrent) { return candidate; }
    const parent = path.dirname(candidate);
    if (parent === candidate) { return undefined; }
    candidate = parent;
  }
}

export async function mergeMinimumReleaseAgeExclude(root: string, packageId: string, version: string): Promise<void> {
  const workspacePath = path.join(root, 'pnpm-workspace.yaml');
  let source: string;
  try {
    source = await fs.readFile(workspacePath, 'utf8');
  } catch (error) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') { throw error; }
    source = '{}\n';
  }
  const document = parseDocument(source);
  if (document.errors.length > 0) {
    throw new Error(`Could not parse ${workspacePath}: ${document.errors[0]?.message ?? 'invalid YAML'}`);
  }
  if (!isMap(document.contents)) {
    throw new Error(`${workspacePath} must contain a YAML mapping`);
  }

  const existing = document.get('minimumReleaseAgeExclude', true);
  if (existing !== undefined && !isSeq(existing)) {
    throw new Error(`${workspacePath} minimumReleaseAgeExclude must be a list`);
  }
  const selectors: string[] = [];
  for (const item of existing?.items ?? []) {
    if (!isScalar(item) || typeof item.value !== 'string') {
      throw new Error(`${workspacePath} minimumReleaseAgeExclude entries must be strings`);
    }
    selectors.push(item.value);
  }

  const packagePrefix = `${packageId}@`;
  const samePackage = selectors.filter(selector => selector.startsWith(packagePrefix));
  const versions = new Set<string>([version]);
  for (const selector of samePackage) {
    for (const alternative of selector.slice(packagePrefix.length).split('||')) {
      const value = alternative.trim();
      if (value) { versions.add(value); }
    }
  }
  const mergedSelector = `${packagePrefix}${[...versions].sort().join(' || ')}`;
  const output = selectors.filter(selector => !selector.startsWith(packagePrefix));
  output.push(mergedSelector);
  document.set('minimumReleaseAgeExclude', output);
  await fs.writeFile(workspacePath, document.toString(), { mode: 0o600 });
}

async function readInstalledTarballIntegrity(root: string, packageId: string, version: string): Promise<string | undefined> {
  const lockPath = path.join(root, 'pnpm-lock.yaml');
  const source = await fs.readFile(lockPath, 'utf8');
  const document = parseDocument(source);
  if (document.errors.length > 0) {
    throw new Error(`Could not parse ${lockPath}: ${document.errors[0]?.message ?? 'invalid YAML'}`);
  }
  const lock = document.toJS() as { packages?: Record<string, { resolution?: { integrity?: unknown } }> };
  const packagePrefix = `${packageId}@${version}`;
  const entry = Object.entries(lock.packages ?? {}).find(([key]) => key === packagePrefix || key.startsWith(`${packagePrefix}(`))?.[1];
  const integrity = entry?.resolution?.integrity;
  return typeof integrity === 'string' ? integrity : undefined;
}

function isSRIIntegrity(value: unknown, options: { requireStrong?: boolean } = {}): value is string {
  if (typeof value !== 'string' || value.trim() === '') { return false; }
  const tokens = value.split(/\s+/);
  let hasStrong = false;
  const allValid = tokens.every(token => {
    const separator = token.indexOf('-');
    if (separator <= 0) { return false; }
    const algorithm = token.slice(0, separator);
    const digest = token.slice(separator + 1);
    if (!['sha1', 'sha256', 'sha384', 'sha512'].includes(algorithm) || !/^[A-Za-z0-9+/]+={0,2}$/.test(digest)) {
      return false;
    }
    if (algorithm !== 'sha1') { hasStrong = true; }
    return Buffer.from(digest, 'base64').length === crypto.createHash(algorithm).digest().length;
  });
  return allValid && (!options.requireStrong || hasStrong);
}

async function verifyCatalogTarball(
  pkg: ResolvedPackage,
  expectedSha256?: string,
  artifactCacheRoot?: string,
  offline = false,
  installedPackageRoot?: string,
  requireStrongIntegrity = true,
  baseUrl?: string,
): Promise<string> {
  let content = expectedSha256 ? await readCachedArtifact(artifactCacheRoot, expectedSha256) : undefined;
  if (!content) {
    if (offline) { throw new PackageInstallError('INTEGRITY_MISMATCH', `${pkg.id}@${pkg.version}`, 'Verified Marketplace archive is missing from the offline cache.'); }
    if (!pkg.downloadUrl) {
      throw new PackageInstallError('INTEGRITY_MISMATCH', `${pkg.id}@${pkg.version}`,
        `Marketplace catalog provided an integrity pin without a tarball URL for ${pkg.id}@${pkg.version}.`);
    }
    const response = await fetchWithScopedCredentials(pkg.downloadUrl, { baseUrl: baseUrl ?? pkg.downloadUrl });
    if (!response.ok) {
      throw new PackageInstallError('INSTALL_FAILED', `${pkg.id}@${pkg.version}`,
        `Could not verify the catalog tarball for ${pkg.id}@${pkg.version}: HTTP ${response.status}.`);
    }
    content = Buffer.from(await response.arrayBuffer());
  }
  if (expectedSha256 && crypto.createHash('sha256').update(content).digest('hex') !== expectedSha256) {
    throw new PackageInstallError('INTEGRITY_MISMATCH', `${pkg.id}@${pkg.version}`,
      `Marketplace tarball SHA-256 does not match the candidate pin for ${pkg.id}@${pkg.version}.`);
  }
  const expected: Array<[string, string]> = pkg.integrity.split(/\s+/).map(token => {
    const separator = token.indexOf('-');
    return [token.slice(0, separator), token.slice(separator + 1)];
  });
  const strengths: Record<string, number> = { sha1: 1, sha256: 2, sha384: 3, sha512: 4 };
  const strongest = Math.max(...expected.map(([algorithm]) => strengths[algorithm] ?? 0));
  if (strongest <= 0) {
    throw new PackageInstallError('INTEGRITY_MISMATCH', `${pkg.id}@${pkg.version}`,
      `Registry tarball integrity uses an unsupported hash algorithm for ${pkg.id}@${pkg.version}.`);
  }
  // audit: INV-15 — reject sha1-only integrity pins when strong integrity is required.
  if (requireStrongIntegrity && strongest < 2) {
    throw new PackageInstallError('INTEGRITY_MISMATCH', `${pkg.id}@${pkg.version}`,
      `SHA-1-only integrity hash is rejected for ${pkg.id}@${pkg.version}; sha256, sha384, or sha512 is required.`);
  }
  const matches = expected
    .filter(([algorithm]) => strengths[algorithm] === strongest)
    .some(([algorithm, digest]) => crypto.createHash(algorithm).update(content).digest('base64') === digest);
  if (!matches) {
    throw new PackageInstallError('INTEGRITY_MISMATCH', `${pkg.id}@${pkg.version}`,
      `Registry tarball integrity does not match the Marketplace catalog pin for ${pkg.id}@${pkg.version}.`);
  }
  if (installedPackageRoot) {
    await assertArchiveMatchesInstalledPackage(content, installedPackageRoot, `${pkg.id}@${pkg.version}`);
  }
  const actualSha256 = crypto.createHash('sha256').update(content).digest('hex');
  await writeCachedArtifact(artifactCacheRoot, actualSha256, content);
  return actualSha256;
}

const DISALLOWED_TAR_ENTRY_TYPES = new Set([
  'SymbolicLink',
  'Link',
  'BlockDevice',
  'CharacterDevice',
  'FIFO',
]);

function assertSafeTarEntry(
  entryPath: string,
  entryType: string | undefined,
  linkpath: string | undefined,
  resolvedRoot: string,
  strip: number,
): void {
  if ((entryType && DISALLOWED_TAR_ENTRY_TYPES.has(entryType)) || (linkpath !== undefined && linkpath !== '')) {
    throw new Error(`Tarball contains unsafe entry type "${entryType ?? 'link'}" at "${entryPath}".`);
  }
  if (entryPath.includes('\0')) {
    throw new Error(`Tarball contains null byte in entry path "${entryPath}".`);
  }
  const normalized = entryPath.replaceAll('\\', '/');
  if (path.posix.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) {
    throw new Error(`Tarball contains absolute path entry "${entryPath}".`);
  }
  const segments = normalized.split('/').filter(segment => segment.length > 0 && segment !== '.');
  if (segments.includes('..')) {
    throw new Error(`Tarball contains path traversal entry "${entryPath}".`);
  }
  if (strip > 0 && segments.length <= strip) {
    return;
  }
  const stripped = segments.slice(strip).join('/');
  if (!stripped) {
    return;
  }
  const destination = path.resolve(resolvedRoot, stripped);
  if (destination !== resolvedRoot && !destination.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error(`Tarball entry "${entryPath}" escapes extraction root.`);
  }
}

/**
 * audit: INV-15 — Validate every tar entry before extraction and enforce path containment,
 * rejecting path traversal, absolute paths, symlinks, hardlinks, and special devices.
 */
export async function extractTarballSafely(
  tarballPath: string,
  targetRoot: string,
  options: { strip?: number; filter?: (entryPath: string) => boolean } = {},
): Promise<void> {
  const strip = options.strip ?? 1;
  const resolvedRoot = path.resolve(targetRoot);
  let unsafeError: Error | undefined;
  await listTar({
    file: tarballPath,
    onReadEntry(entry) {
      if (!unsafeError) {
        try {
          assertSafeTarEntry(entry.path, entry.type, entry.linkpath, resolvedRoot, strip);
        } catch (err) {
          unsafeError = err instanceof Error ? err : new Error(String(err));
        }
      }
      entry.resume();
    },
  });
  if (unsafeError) {
    throw unsafeError;
  }
  await extract({
    file: tarballPath,
    cwd: resolvedRoot,
    strip,
    preservePaths: false,
    filter(entryPath, stat) {
      const entryType = 'type' in stat && typeof stat.type === 'string' ? stat.type : undefined;
      const linkpath = 'linkpath' in stat && typeof stat.linkpath === 'string' ? stat.linkpath : undefined;
      assertSafeTarEntry(entryPath, entryType, linkpath, resolvedRoot, strip);
      return options.filter ? options.filter(entryPath) : true;
    },
  });
}

export async function assertArchiveMatchesInstalledPackage(archive: Buffer, installedPackageRoot: string, identity: string): Promise<void> {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-marketplace-archive-check-'));
  const extractedRoot = path.join(tempRoot, 'package');
  const archivePath = path.join(tempRoot, 'artifact.tgz');
  try {
    await fs.mkdir(extractedRoot, { recursive: true });
    await fs.writeFile(archivePath, archive);
    await extractTarballSafely(archivePath, extractedRoot, { strip: 1 });
    await assertPackageTreesMatch(extractedRoot, installedPackageRoot);
  } catch (error) {
    if (error instanceof Error && error.message.includes('does not match')) { throw error; }
    throw new Error(`Verified archive contents for ${identity} could not be compared with the immutable extension-store entry.`, { cause: error });
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
}

async function assertPackageTreesMatch(archiveRoot: string, installedRoot: string, rootPackage = true): Promise<void> {
  const archiveNames = (await fs.readdir(archiveRoot)).sort();
  if (rootPackage && archiveNames.includes('node_modules')) {
    throw new Error('Verified archive contents do not match the immutable extension-store entry.');
  }
  const installedNames = (await fs.readdir(installedRoot))
    .filter(name => !(rootPackage && name === 'node_modules')).sort();
  if (archiveNames.length !== installedNames.length || archiveNames.some((name, index) => name !== installedNames[index])) {
    throw new Error('Verified archive contents do not match the immutable extension-store entry.');
  }
  for (const name of archiveNames) {
    const archivePath = path.join(archiveRoot, name);
    const installedPath = path.join(installedRoot, name);
    const [archiveStat, installedStat] = await Promise.all([fs.lstat(archivePath), fs.lstat(installedPath)]);
    if (archiveStat.isSymbolicLink() || installedStat.isSymbolicLink()) {
      if (!archiveStat.isSymbolicLink() || !installedStat.isSymbolicLink() || await fs.readlink(archivePath) !== await fs.readlink(installedPath)) {
        throw new Error('Verified archive contents do not match the immutable extension-store entry.');
      }
    } else if (archiveStat.isDirectory() || installedStat.isDirectory()) {
      if (!archiveStat.isDirectory() || !installedStat.isDirectory()) {
        throw new Error('Verified archive contents do not match the immutable extension-store entry.');
      }
      await assertPackageTreesMatch(archivePath, installedPath, false);
    } else if (archiveStat.isFile() && installedStat.isFile()) {
      const [archiveBytes, installedBytes] = await Promise.all([fs.readFile(archivePath), fs.readFile(installedPath)]);
      if (!archiveBytes.equals(installedBytes)) {
        throw new Error('Verified archive contents do not match the immutable extension-store entry.');
      }
    } else {
      throw new Error('Verified archive contents do not match the immutable extension-store entry.');
    }
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECT_HOPS = 5;
const CREDENTIAL_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'x-share-token',
  'x-kb-share-token',
  'cookie',
]);

const ENCODED_PATH_DELIMITER_RE = /%(?:2f|5c|2e)/i;
const ENCODED_BACKSLASH_OR_DOT_RE = /%(?:5c|2e)/i;
const SCOPED_PACKAGE_SEGMENT_RE = /^%40[A-Za-z0-9._-]+%2f[A-Za-z0-9._-]+$/i;

function hasDotOrEmptyTraversal(pathname: string): boolean {
  const segments = pathname.split('/');
  return segments.some(segment => segment === '.' || segment === '..');
}

function hasUnsafeRawUrlPath(raw: string, isBase: boolean): boolean {
  const schemeEnd = raw.indexOf('://');
  if (schemeEnd < 0) { return false; }
  const afterScheme = raw.slice(schemeEnd + 3);
  const queryIdx = afterScheme.search(/[?#]/);
  const authorityAndPath = queryIdx >= 0 ? afterScheme.slice(0, queryIdx) : afterScheme;
  if (authorityAndPath.includes('\0') || authorityAndPath.includes('\\')) {
    return true;
  }
  const pathStart = authorityAndPath.indexOf('/');
  if (pathStart < 0) { return false; }
  const rawPath = authorityAndPath.slice(pathStart);
  if (isBase && ENCODED_PATH_DELIMITER_RE.test(rawPath)) {
    return true;
  }
  if (!isBase && ENCODED_BACKSLASH_OR_DOT_RE.test(rawPath)) {
    return true;
  }
  return hasDotOrEmptyTraversal(rawPath);
}

function normalizeUrlPath(pathname: string): string | null {
  if (pathname.includes('\0') || pathname.includes('\\') || hasDotOrEmptyTraversal(pathname)) {
    return null;
  }
  const resolved = path.posix.normalize(pathname);
  const withLeadingSlash = resolved.startsWith('/') ? resolved : `/${resolved}`;
  const trimmed = withLeadingSlash.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

/**
 * Returns true iff `targetUrl` shares the exact normalized scheme, hostname,
 * default-normalized port, AND path-segment boundary of `baseUrl`
 * (`targetPath === basePath || targetPath.startsWith(basePath + '/')`).
 * Rejects prefix traps such as `/registry/private-other` for `/registry/private`,
 * raw/decoded dot-segment escapes, and percent-encoded path delimiters/dots
 * (`%2f`, `%5c`, `%2e`, case-insensitive) — allowing `%2f` only inside a
 * canonical scoped-package segment (`%40scope%2Fname`) strictly after `basePath/`.
 */
export function isWithinBasePath(targetUrl: string | URL, baseUrl: string | URL): boolean {
  const rawBaseStr = baseUrl instanceof URL ? baseUrl.toString() : baseUrl;
  const rawTargetStr = targetUrl instanceof URL ? targetUrl.toString() : targetUrl;
  if (hasUnsafeRawUrlPath(rawBaseStr, true) || hasUnsafeRawUrlPath(rawTargetStr, false)) {
    return false;
  }
  let target: URL;
  let base: URL;
  try {
    base = baseUrl instanceof URL ? new URL(baseUrl.toString()) : new URL(baseUrl);
    target = targetUrl instanceof URL ? new URL(targetUrl.toString()) : new URL(targetUrl, base);
  } catch {
    return false;
  }
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    return false;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return false;
  }
  if (target.origin !== base.origin) {
    return false;
  }
  if (ENCODED_PATH_DELIMITER_RE.test(base.pathname) || ENCODED_BACKSLASH_OR_DOT_RE.test(target.pathname)) {
    return false;
  }
  const rawBasePath = normalizeUrlPath(base.pathname);
  const rawTargetPath = normalizeUrlPath(target.pathname);
  if (rawBasePath === null || rawTargetPath === null) {
    return false;
  }
  const matchesBoundary = (targetPath: string, basePath: string): boolean =>
    basePath === '/' || targetPath === basePath || targetPath.startsWith(`${basePath}/`);
  if (!matchesBoundary(rawTargetPath, rawBasePath)) {
    return false;
  }
  const relativeSuffix = rawBasePath === '/'
    ? rawTargetPath.slice(1)
    : rawTargetPath === rawBasePath ? '' : rawTargetPath.slice(rawBasePath.length + 1);
  if (relativeSuffix) {
    for (const segment of relativeSuffix.split('/')) {
      if (/%2f/i.test(segment) && !SCOPED_PACKAGE_SEGMENT_RE.test(segment)) {
        return false;
      }
    }
  }
  let decodedBasePath: string | null;
  let decodedTargetPath: string | null;
  try {
    decodedBasePath = normalizeUrlPath(decodeURIComponent(base.pathname));
    decodedTargetPath = normalizeUrlPath(decodeURIComponent(target.pathname));
  } catch {
    return false;
  }
  if (decodedBasePath === null || decodedTargetPath === null) {
    return false;
  }
  return matchesBoundary(decodedTargetPath, decodedBasePath);
}

export interface ScopedFetchOptions {
  baseUrl: string;
  headers?: Record<string, string>;
  maxRedirects?: number;
  allowRedirects?: boolean;
}

function stripCredentialHeaders(headers: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!CREDENTIAL_HEADER_NAMES.has(key.toLowerCase())) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

/**
 * Performs HTTP(S) requests with `redirect: 'manual'`, bounded hop count, and
 * path-segment credential scoping. Credential headers are omitted on the primary
 * request and permanently stripped on redirects whenever the target leaves
 * `isWithinBasePath(target, baseUrl)`.
 */
export async function fetchWithScopedCredentials(
  initialUrl: string | URL,
  options: ScopedFetchOptions,
): Promise<Response> {
  const baseUrl = new URL(options.baseUrl);
  let currentUrl = new URL(initialUrl.toString(), baseUrl);
  if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
    throw new Error(`Unsupported HTTP request scheme: ${currentUrl.protocol}`);
  }
  let currentHeaders: Record<string, string> = isWithinBasePath(currentUrl, baseUrl)
    ? { ...(options.headers ?? {}) }
    : stripCredentialHeaders(options.headers ?? {});
  const maxRedirects = options.maxRedirects ?? MAX_REDIRECT_HOPS;
  const allowRedirects = options.allowRedirects ?? true;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const response = await globalThis.fetch(currentUrl.toString(), {
      headers: currentHeaders,
      redirect: 'manual',
    });
    if (!REDIRECT_STATUSES.has(response.status) || !allowRedirects) {
      return response;
    }
    const location = response.headers.get('location');
    if (!location) {
      return response;
    }
    await response.body?.cancel().catch(() => undefined);
    if (hop >= maxRedirects) {
      throw new Error(`Too many HTTP redirects (exceeded ${maxRedirects} hops)`);
    }
    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      throw new Error('HTTP redirect returned an invalid Location URL');
    }
    if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
      throw new Error(`HTTP redirect to unsupported scheme is rejected: ${nextUrl.protocol}`);
    }
    if (!isWithinBasePath(nextUrl, baseUrl)) {
      currentHeaders = stripCredentialHeaders(currentHeaders);
    }
    currentUrl = nextUrl;
  }
  throw new Error(`Too many HTTP redirects (exceeded ${maxRedirects} hops)`);
}

function sanitizeSourceUrl(value: string): string {
  const url = new URL(value);
  url.username = '';
  url.password = '';
  url.search = '';
  url.hash = '';
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString().replace(/\/$/, '');
}

const SAFE_NPM_PACKAGE_NAME_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const SAFE_SEMVER_VERSION_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const DISALLOWED_DEP_PROTOCOL_RE = /^(?:file|link|portal|workspace|patch|git|git\+[a-z0-9]+|https?|github|bitbucket|gitlab):/i;
const SAFE_DEP_RANGE_RE = /^(?:[v=^~<>]*\d+(?:\.(?:\d+|x|X|\*))?(?:\.(?:\d+|x|X|\*))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?|\*|[xX])(?:\s+(?:[v=^~<>]*\d+(?:\.(?:\d+|x|X|\*))?(?:\.(?:\d+|x|X|\*))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?|\|\|))*$/;

function parseCoreSemver(version: string): [number, number, number, string | undefined] | null {
  const match = SAFE_SEMVER_VERSION_RE.exec(version.trim());
  if (!match) { return null; }
  return [Number(match[1]), Number(match[2]), Number(match[3]), match[4]];
}

function comparePrerelease(a: string, b: string): number {
  const left = a.split('.');
  const right = b.split('.');
  const length = Math.min(left.length, right.length);
  for (let i = 0; i < length; i++) {
    const x = left[i]!;
    const y = right[i]!;
    if (x === y) { continue; }
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      const bx = BigInt(x);
      const by = BigInt(y);
      return bx < by ? -1 : bx > by ? 1 : 0;
    }
    if (xNum) { return -1; }
    if (yNum) { return 1; }
    return x < y ? -1 : 1;
  }
  return left.length - right.length;
}

function compareCoreSemver(a: [number, number, number, string | undefined], b: [number, number, number, string | undefined]): number {
  if (a[0] !== b[0]) { return a[0] - b[0]; }
  if (a[1] !== b[1]) { return a[1] - b[1]; }
  if (a[2] !== b[2]) { return a[2] - b[2]; }
  if (a[3] === b[3]) { return 0; }
  if (!a[3]) { return 1; }
  if (!b[3]) { return -1; }
  return comparePrerelease(a[3], b[3]);
}

/**
 * Conservative check whether an already-installed root dependency version satisfies
 * a declared range. Returns false on complex/unknown ranges so pnpm resolves them.
 */
function satisfiesInstalledRange(installedVersion: string, rawRange: string): boolean {
  const range = rawRange.trim();
  const installed = parseCoreSemver(installedVersion);
  if (!installed) { return false; }
  const hasPrerelease = installed[3] !== undefined;
  if (range === 'workspace:*' || range === 'workspace:^' || range === 'workspace:~') {
    return true;
  }
  if (range === '*') {
    return !hasPrerelease;
  }
  const sameTuple = (target: [number, number, number, string | undefined]) =>
    installed[0] === target[0] && installed[1] === target[1] && installed[2] === target[2];
  const prereleaseAllowed = (target: [number, number, number, string | undefined]) =>
    !hasPrerelease || (target[3] !== undefined && sameTuple(target));
  if (range.startsWith('^')) {
    const target = parseCoreSemver(range.slice(1));
    if (!target || !prereleaseAllowed(target) || compareCoreSemver(installed, target) < 0) { return false; }
    if (target[0] > 0) { return installed[0] === target[0]; }
    if (target[1] > 0) { return installed[0] === 0 && installed[1] === target[1]; }
    return installed[0] === 0 && installed[1] === 0 && installed[2] === target[2];
  }
  if (range.startsWith('~')) {
    const target = parseCoreSemver(range.slice(1));
    if (!target || !prereleaseAllowed(target) || compareCoreSemver(installed, target) < 0) { return false; }
    return installed[0] === target[0] && installed[1] === target[1];
  }
  if (range.startsWith('>=')) {
    const target = parseCoreSemver(range.slice(2));
    if (!target || !prereleaseAllowed(target)) { return false; }
    return compareCoreSemver(installed, target) >= 0;
  }
  const exact = parseCoreSemver(range);
  if (exact) {
    return compareCoreSemver(installed, exact) === 0;
  }
  return false;
}

async function resolveSatisfiedRootPackage(
  realInstallRoot: string,
  excludedRoots: readonly string[],
  depName: string,
  rawRange: string,
): Promise<boolean> {
  // Never satisfy a dependency from the package's own node_modules (previous or
  // staged copy); only accept packages hosted by the install root itself.
  const manifestPath = path.join(realInstallRoot, 'node_modules', ...depName.split('/'), 'package.json');
  try {
    const realManifestPath = await fs.realpath(manifestPath);
    const realDepRoot = path.dirname(realManifestPath);
    if (!isWithinDirectory(realInstallRoot, realDepRoot)) { return false; }
    if (excludedRoots.some((excluded) => realDepRoot === excluded || isWithinDirectory(excluded, realDepRoot))) {
      return false;
    }
    const raw = await fs.readFile(realManifestPath, 'utf8');
    const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown };
    return parsed.name === depName && typeof parsed.version === 'string' && satisfiesInstalledRange(parsed.version, rawRange);
  } catch {
    return false;
  }
}

function sanitizeDependencyEnv(sourceEnv: NodeJS.ProcessEnv, stageNpmrc: string, storeDir?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    const upper = key.toUpperCase();
    if (
      upper === 'NODE_OPTIONS'
      || upper === 'NPM_CONFIG_REGISTRY'
      || upper === 'NPM_CONFIG_STORE_DIR'
      || upper === 'NPM_CONFIG_USERCONFIG'
      || upper === 'NPM_CONFIG_GLOBALCONFIG'
      || upper === 'PNPM_STORE_DIR'
      || upper.startsWith('KB_REGISTRY_')
      || upper.endsWith('_TOKEN')
      || upper.includes('AUTH_TOKEN')
      || upper.includes('SECRET')
    ) {
      continue;
    }
    env[key] = value;
  }
  env.npm_config_ignore_scripts = 'true';
  env.npm_config_userconfig = stageNpmrc;
  env.npm_config_globalconfig = stageNpmrc;
  if (storeDir) {
    env.npm_config_store_dir = storeDir;
    env.PNPM_STORE_DIR = storeDir;
  }
  return env;
}

export interface MaterializeRuntimeDependenciesOptions {
  packageRoot: string;
  installRoot: string;
  /** Optional live package root being replaced during an upgrade (excluded from root satisfaction). */
  replacedPackageRoot?: string;
  expectedPackageId: string;
  expectedVersion: string;
  dependencyRegistryUrl?: string;
  storeDir?: string;
  offline?: boolean;
  bootstrapPnpm?: MarketplaceBootstrapRequest['pnpm'];
}

/**
 * Materialize missing production dependencies of an extracted Registry package
 * into `<packageRoot>/node_modules` without mutating `<installRoot>/package.json`.
 * All pnpm invocations in Marketplace stay inside `npm-source.ts`.
 */
export async function materializePackageRuntimeDependencies(
  options: MaterializeRuntimeDependenciesOptions,
): Promise<{ installed: string[] }> {
  const realInstallRoot = await fs.realpath(options.installRoot);
  const realPackageRoot = await fs.realpath(options.packageRoot);
  const excludedRoots = [realPackageRoot];
  if (options.replacedPackageRoot) {
    const realReplaced = await fs.realpath(options.replacedPackageRoot).catch(() => path.resolve(options.replacedPackageRoot!));
    excludedRoots.push(realReplaced);
  }
  const packageJsonPath = path.join(realPackageRoot, 'package.json');
  let rawManifest: string;
  try {
    rawManifest = await fs.readFile(packageJsonPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { installed: [] };
    }
    throw error;
  }
  const manifest = JSON.parse(rawManifest) as {
    name?: unknown;
    version?: unknown;
    dependencies?: Record<string, unknown>;
  };
  if (manifest.dependencies === undefined || manifest.dependencies === null) {
    return { installed: [] };
  }
  if (typeof manifest.dependencies !== 'object' || Array.isArray(manifest.dependencies)) {
    throw new Error(`Invalid dependencies map in ${options.expectedPackageId}@${options.expectedVersion}.`);
  }

  const rootSatisfiedNames: string[] = [];
  const missingDependencies: Record<string, string> = {};
  for (const [depName, rawRange] of Object.entries(manifest.dependencies)) {
    if (!SAFE_NPM_PACKAGE_NAME_RE.test(depName)) {
      throw new Error(`Invalid dependency package name "${depName}" in ${options.expectedPackageId}@${options.expectedVersion}.`);
    }
    if (typeof rawRange !== 'string' || rawRange.trim().length === 0) {
      throw new Error(`Invalid dependency range for "${depName}" in ${options.expectedPackageId}@${options.expectedVersion}.`);
    }
    const range = rawRange.trim();
    if (await resolveSatisfiedRootPackage(realInstallRoot, excludedRoots, depName, range)) {
      rootSatisfiedNames.push(depName);
      continue;
    }
    if (range.startsWith('-') || DISALLOWED_DEP_PROTOCOL_RE.test(range) || range.includes(':') || !SAFE_DEP_RANGE_RE.test(range)) {
      throw new Error(`Disallowed dependency protocol or invalid range "${depName}@${range}" in ${options.expectedPackageId}@${options.expectedVersion}.`);
    }
    missingDependencies[depName] = range;
  }

  const missingNames = Object.keys(missingDependencies);
  if (missingNames.length === 0 || !options.dependencyRegistryUrl) {
    return { installed: [] };
  }

  const isOffline = Boolean(options.bootstrapPnpm?.offline ?? options.offline);
  if (isOffline) {
    // Offline bootstrap must never spawn a network pnpm install in os.tmpdir().
    // Every missing production dependency must already be satisfied from the
    // install root or pre-materialized by the single offline bootstrap pass.
    throw new Error(
      `Offline bootstrap cannot resolve missing runtime dependencies for ${options.expectedPackageId}@${options.expectedVersion} (${missingNames.join(', ')}) without pre-materialized cache tarballs.`,
    );
  }

  const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-registry-deps-'));
  try {
    const stageNpmrc = path.join(stageDir, '.npmrc');
    await fs.writeFile(
      path.join(stageDir, 'package.json'),
      JSON.stringify({ name: 'kb-registry-deps-stage', private: true, dependencies: missingDependencies }),
      'utf8',
    );
    await fs.writeFile(
      stageNpmrc,
      [
        'node-linker=hoisted',
        'ignore-scripts=true',
        'lockfile=false',
        'strict-peer-dependencies=false',
        '',
      ].join('\n'),
      'utf8',
    );

    const args = ['install', '--prod', '--ignore-scripts', '--ignore-workspace'];
    const parsed = new URL(options.dependencyRegistryUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`Unsupported dependency registry protocol "${parsed.protocol}".`);
    }
    args.push(`--registry=${options.dependencyRegistryUrl}`);
    const resolvedStoreDir = options.bootstrapPnpm?.storeDir ?? options.storeDir;
    if (resolvedStoreDir) {
      args.push(`--store-dir=${resolvedStoreDir}`);
    }
    if (options.bootstrapPnpm?.offline ?? options.offline) {
      args.push('--offline');
    }

    if (options.bootstrapPnpm) {
      await execa(options.bootstrapPnpm.node, [options.bootstrapPnpm.script, ...args], {
        cwd: stageDir,
        timeout: 5 * 60 * 1000,
        extendEnv: false,
        env: sanitizeDependencyEnv(bootstrapPnpmEnv(options.bootstrapPnpm), stageNpmrc, resolvedStoreDir),
      });
    } else {
      await execa('pnpm', args, {
        cwd: stageDir,
        timeout: 5 * 60 * 1000,
        extendEnv: false,
        env: sanitizeDependencyEnv(process.env, stageNpmrc, resolvedStoreDir),
      });
    }

    const stageModules = path.join(stageDir, 'node_modules');
    const targetModules = path.join(realPackageRoot, 'node_modules');
    await fs.rm(targetModules, { recursive: true, force: true });
    try {
      await fs.rename(stageModules, targetModules);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EXDEV') {
        await fs.cp(stageModules, targetModules, { recursive: true, dereference: false });
      } else {
        throw error;
      }
    }

    // Post-install verification (fail closed): check identity and COMPLETE dependency closure.
    const postManifest = JSON.parse(await fs.readFile(packageJsonPath, 'utf8')) as { name?: unknown; version?: unknown };
    if (postManifest.name !== options.expectedPackageId || postManifest.version !== options.expectedVersion) {
      throw new Error(`Package identity changed during dependency installation for ${options.expectedPackageId}@${options.expectedVersion}.`);
    }
    const postRequire = createRequire(packageJsonPath);
    const realTargetModules = await fs.realpath(targetModules);
    for (const depName of missingNames) {
      let resolvedPath: string;
      try {
        resolvedPath = postRequire.resolve(`${depName}/package.json`);
      } catch {
        resolvedPath = postRequire.resolve(depName);
      }
      const realResolved = await fs.realpath(resolvedPath);
      if (!isWithinDirectory(realTargetModules, realResolved)) {
        throw new Error(`Resolved dependency "${depName}" escaped package node_modules for ${options.expectedPackageId}@${options.expectedVersion}.`);
      }
    }
    for (const depName of rootSatisfiedNames) {
      // Ensure pnpm did not hoist a shadowing copy into targetModules.
      const shadowPath = path.join(realTargetModules, ...depName.split('/'));
      const shadowed = await fs.lstat(shadowPath).then(() => true, () => false);
      if (shadowed) {
        throw new Error(`Dependency "${depName}" was shadowed inside package node_modules for ${options.expectedPackageId}@${options.expectedVersion}.`);
      }
      const rootManifest = path.join(realInstallRoot, 'node_modules', ...depName.split('/'), 'package.json');
      const realRootManifest = await fs.realpath(rootManifest);
      if (!isWithinDirectory(realInstallRoot, path.dirname(realRootManifest))) {
        throw new Error(`Root dependency "${depName}" missing after installation for ${options.expectedPackageId}@${options.expectedVersion}.`);
      }
    }
    return { installed: missingNames };
  } finally {
    await fs.rm(stageDir, { recursive: true, force: true });
  }
}
