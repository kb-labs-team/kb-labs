/**
 * @module @kb-labs/marketplace-npm/registry-source
 * KB Labs Registry PackageSource implementation.
 * Resolves/installs packages from the KB Registry (kb:handle/name spec).
 */

import { createHash, randomUUID } from 'node:crypto';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import type { MarketplaceSource, ResolvedPackage, InstalledPackage, MarketplaceInstallOptions, MarketplaceBootstrapRuntimeDependency, MarketplaceBootstrapRequest } from '@kb-labs/marketplace-contracts';
import { assertArchiveMatchesInstalledPackage, assertSealedPlatformOverrides, extractTarballSafely, fetchWithScopedCredentials, isWithinBasePath, materializePackageRuntimeDependencies, preMaterializeRuntimeTarball, verifyInstalledRuntimeDependencyEdges, type VerifiedPhysicalPackageRoot } from './npm-source.js';
import { registryEndpointUrl } from './registry-url.js';
import { readCachedArtifact, writeCachedArtifact } from './artifact-cache.js';

function defaultRegistryPackageErrorHint(code: string, identity: string): string {
  switch (code) {
    case 'INTEGRITY_MISMATCH':
      return `Do not use this version. Verify the Registry publication for "${identity}", then retry installation after correcting it.`;
    case 'SIGNATURE_INVALID':
      return `Verify the Registry signing key and publication signature for "${identity}", then retry installation.`;
    case 'AUTH_FAILED':
      return `Check your Marketplace Registry credentials for "${identity}", then retry the operation.`;
    case 'TRANSPORT_FAILED':
      return `Check network access to the configured Marketplace Registry for "${identity}", then retry the operation.`;
    case 'IDENTITY_RESERVED':
      return `Publish "${identity}" in the Marketplace Registry, then retry installation.`;
    case 'PACKAGE_NOT_FOUND':
      return `Check the package identity "${identity}" and publish it to the Marketplace Registry before retrying.`;
    case 'VERSION_YANKED':
      return `This version of "${identity}" has been yanked and cannot be installed. Select a different non-yanked version from the Registry.`;
    case 'DEPENDENCY_RESOLUTION_FAILED':
      return `Verify the production dependencies declared by "${identity}" and the configured npm registry URL, then retry installation.`;
    default:
      return `Inspect the Marketplace Registry response for "${identity}", then retry the operation.`;
  }
}

export class RegistryPackageError extends Error {
  readonly code: string;
  readonly identity: string;
  readonly hint: string;
  constructor(code: string, message: string, identity: string, hint?: string) {
    super(message);
    this.name = 'RegistryPackageError';
    this.code = code;
    this.identity = identity;
    this.hint = hint ?? defaultRegistryPackageErrorHint(code, identity);
  }
}

export type RegistryReleaseChannel = 'stable' | 'canary' | 'candidate';

export interface RegistrySourceOptions {
  /** Base URL of the registry (e.g. https://registry.kblabs.ru) */
  registryUrl: string;
  /** Bearer token for authenticated (private) package access */
  authToken?: string;
  /** Share token for token-based private access */
  shareToken?: string;
  /** Ed25519 public key (PEM) for signature verification */
  signingPublicKey: string;
  /** Optional default release channel passed to /api/v1/resolve */
  channel?: RegistryReleaseChannel;
  /** Optional npm registry URL used to materialize third-party runtime dependencies. */
  dependencyRegistryUrl?: string;
  artifactCacheRoot?: string;
}

export class RegistryPackageSource implements MarketplaceSource {
  readonly kind = 'registry' as const;
  readonly sourceUrl: string;
  readonly verificationKey: string;
  readonly registrySourceUrl: string;
  readonly dependencyRegistryUrl?: string;
  private readonly baseUrl: string;
  private readonly authToken?: string;
  private readonly shareToken?: string;
  private readonly defaultChannel?: RegistryReleaseChannel;
  private readonly pendingInstalls = new Map<string, { packageRoot: string; backupPath?: string; previousPin?: VerifiedPhysicalPackageRoot }>();
  private readonly verifiedPhysicalRoots = new Map<string, VerifiedPhysicalPackageRoot>();
  private readonly artifactCacheRoot?: string;

  constructor(opts: RegistrySourceOptions) {
    this.baseUrl = opts.registryUrl.replace(/\/$/, '');
    this.registrySourceUrl = this.baseUrl;
    this.sourceUrl = sanitizeSourceUrl(this.baseUrl);
    this.authToken = opts.authToken;
    this.artifactCacheRoot = opts.artifactCacheRoot;
    this.shareToken = opts.shareToken;
    this.defaultChannel = opts.channel;
    this.dependencyRegistryUrl = opts.dependencyRegistryUrl
      ? opts.dependencyRegistryUrl.replace(/\/$/, '')
      : undefined;
    if (!opts.signingPublicKey) {
      throw new RegistryPackageError('KB_CONFIG_SECRET_MISSING', 'Registry signing public key is required by marketplace.sources.', 'unknown');
    }
    this.verificationKey = opts.signingPublicKey;
  }

  async resolveIdentity(identity: string, opts?: { channel?: RegistryReleaseChannel }) {
    const { identity: canonicalIdentity, version } = splitIdentityVersion(identity);
    const query = new URLSearchParams({ identity: canonicalIdentity });
    if (version && version !== 'canary') { query.set('version', version); }
    const channel = version === 'canary' ? 'canary' : opts?.channel ?? this.defaultChannel;
    if (channel) { query.set('channel', channel); }
    const resolveUrl = new URL(registryEndpointUrl(this.baseUrl, 'resolve'));
    resolveUrl.search = query.toString();
    const response = await this.fetch(resolveUrl.toString(), identity, { allowRedirects: false });
    if (!response.ok) {
      await throwIfRegistryYanked(response, identity);
      const code = response.status === 401 || response.status === 403
        ? 'AUTH_FAILED'
        : response.status >= 500 ? 'TRANSPORT_FAILED' : 'RESOLUTION_FAILED';
      throw new RegistryPackageError(code, `Registry identity resolution failed with HTTP ${response.status}`, identity);
    }
    const result = await response.json() as import('@kb-labs/marketplace-contracts').MarketplaceSourceResolution;
    if (result.status !== 'found') { return result; }
    if ((result.package as { yanked?: boolean }).yanked === true) {
      throw new RegistryPackageError('VERSION_YANKED', `Version ${result.package.version} of ${identity} has been yanked`, identity);
    }
    const downloadUrl = this.createTrustedDownloadUrl(result.package.signatureSubject, result.package.version, result.package.id)
      ?? (result.package.downloadUrl ? this.resolveDownloadUrl(result.package.downloadUrl, identity) : undefined);
    return {
      ...result,
      package: {
        ...result.package,
        ...(downloadUrl ? { downloadUrl } : {}),
      },
    };
  }

  async resolve(spec: string): Promise<ResolvedPackage> {
    const result = await this.resolveIdentity(spec);
    if (result.status === 'not-found-owned') { throw new RegistryPackageError('IDENTITY_RESERVED', `Identity ${spec} is owned by the Registry.`, spec); }
    if (result.status !== 'found') { throw new RegistryPackageError('PACKAGE_NOT_FOUND', `Identity ${spec} was not found in the Registry`, spec); }
    return { ...result.package, source: 'marketplace' };
  }

  async verifyArtifact(pkg: ResolvedPackage, expectedSha256: string, options?: { offline?: boolean }): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(expectedSha256) || !pkg.integrity) {
      throw new RegistryPackageError('INTEGRITY_MISMATCH', 'Candidate artifact pins are incomplete', pkg.id);
    }
    const cached = await readCachedArtifact(this.artifactCacheRoot, expectedSha256);
    let tarball = cached;
    if (!tarball) {
      if (options?.offline) { throw new RegistryPackageError('INTEGRITY_MISMATCH', 'Verified Marketplace archive is missing from the offline cache.', pkg.id); }
      if (!pkg.downloadUrl) {
        throw new RegistryPackageError('INTEGRITY_MISMATCH', 'Candidate artifact pins are incomplete', pkg.id);
      }
      const url = this.resolveDownloadUrl(pkg.downloadUrl, pkg.id);
      const response = await this.fetch(url, pkg.id, { allowRedirects: true });
      if (!response.ok) {
        await throwIfRegistryYanked(response, pkg.id);
        throw new RegistryPackageError(response.status === 401 || response.status === 403 ? 'AUTH_FAILED' : 'TRANSPORT_FAILED', `Failed to download ${pkg.id}@${pkg.version}: ${response.status}`, pkg.id);
      }
      tarball = Buffer.from(await response.arrayBuffer());
    }
    verifyArchivePins(tarball, pkg, expectedSha256);
    await writeCachedArtifact(this.artifactCacheRoot, expectedSha256, tarball);
  }

  async preMaterializeArtifact(
    pkg: ResolvedPackage,
    expectedSha256: string,
    options: { platformRuntimeCacheRoot: string; offline?: boolean },
  ): Promise<string> {
    if (!/^[a-f0-9]{64}$/.test(expectedSha256) || !pkg.integrity) {
      throw new RegistryPackageError('INTEGRITY_MISMATCH', 'Candidate artifact pins are incomplete', pkg.id);
    }
    const cached = await readCachedArtifact(this.artifactCacheRoot, expectedSha256);
    if (cached) {
      verifyArchivePins(cached, pkg, expectedSha256);
      const targetDir = path.join(options.platformRuntimeCacheRoot, 'marketplace', 'packages');
      const targetPath = path.join(targetDir, `${expectedSha256}.tgz`);
      await fs.mkdir(targetDir, { recursive: true });
      const tmpPath = path.join(targetDir, `.${expectedSha256}.${randomUUID()}.tmp`);
      try {
        await fs.writeFile(tmpPath, cached, { mode: 0o600 });
        await fs.rename(tmpPath, targetPath);
      } catch (err) {
        await fs.rm(tmpPath, { force: true }).catch(() => undefined);
        throw err;
      }
      return targetPath;
    }
    if (!pkg.downloadUrl) {
      throw new RegistryPackageError('INTEGRITY_MISMATCH', 'Candidate artifact pins are incomplete', pkg.id);
    }
    const url = this.resolveDownloadUrl(pkg.downloadUrl, pkg.id);
    const targetPath = await preMaterializeRuntimeTarball({
      url,
      baseUrl: this.baseUrl,
      headers: this.getArtifactRequestHeaders(url),
      expectedSha256,
      expectedIntegrity: pkg.integrity,
      platformRuntimeCacheRoot: options.platformRuntimeCacheRoot,
      offline: options.offline,
    });
    const tarball = await fs.readFile(targetPath);
    verifyArchivePins(tarball, pkg, expectedSha256);
    await writeCachedArtifact(this.artifactCacheRoot, expectedSha256, tarball);
    return targetPath;
  }

  async rehydrateArtifactSha256(pkg: ResolvedPackage, installedPackageRoot: string, options?: { offline?: boolean; expectedSha256?: string }): Promise<string> {
    if (!pkg.integrity || !pkg.downloadUrl) {
      throw new RegistryPackageError('INTEGRITY_MISMATCH', 'Source integrity or archive URL is unavailable for verified digest rehydration', pkg.id);
    }
    const expectedSha256 = options?.expectedSha256;
    if (expectedSha256 !== undefined && !/^[a-f0-9]{64}$/.test(expectedSha256)) {
      throw new RegistryPackageError('INTEGRITY_MISMATCH', 'The expected Marketplace artifact SHA-256 is invalid', pkg.id);
    }
    const cached = expectedSha256 ? await readCachedArtifact(this.artifactCacheRoot, expectedSha256) : undefined;
    let tarball = cached;
    if (!tarball) {
      if (options?.offline) {
        throw new RegistryPackageError('INTEGRITY_MISMATCH', 'Verified Marketplace archive is missing from the offline cache.', pkg.id);
      }
      const url = this.resolveDownloadUrl(pkg.downloadUrl, pkg.id);
      const response = await this.fetch(url, pkg.id, { allowRedirects: true });
      if (!response.ok) {
        await throwIfRegistryYanked(response, pkg.id);
        throw new RegistryPackageError(response.status === 401 || response.status === 403 ? 'AUTH_FAILED' : 'TRANSPORT_FAILED', `Failed to download ${pkg.id}@${pkg.version}: ${response.status}`, pkg.id);
      }
      tarball = Buffer.from(await response.arrayBuffer());
    }
    verifyArchivePins(tarball, pkg, expectedSha256);
    await assertArchiveMatchesInstalledPackage(tarball, installedPackageRoot, `${pkg.id}@${pkg.version}`);
    const sha256 = createHash('sha256').update(tarball).digest('hex');
    await writeCachedArtifact(this.artifactCacheRoot, sha256, tarball);
    return sha256;
  }

  async verifyBootstrapStage(root: string, sealedArtifacts: Array<{ package: string; version: string; sha256: string }>, runtimeDependencies: MarketplaceBootstrapRuntimeDependency[] = [], platformRuntimeArtifacts: MarketplaceBootstrapRequest['platformRuntimeArtifacts'] = [], platformRuntimeCacheRoot = path.join(root, '.kb', 'v2', 'cache')): Promise<void> {
    const first = sealedArtifacts[0];
    if (!first) { throw new RegistryPackageError('INTEGRITY_MISMATCH', 'Candidate has no sealed platform artifacts', 'bootstrap'); }
    const expected = [...sealedArtifacts, ...platformRuntimeArtifacts.map(item => ({ ...item, cacheScope: 'packages' as const }))];
    await assertSealedPlatformOverrides(root, first.package, first.version, expected, platformRuntimeCacheRoot);
    const rootPrefix = `${path.resolve(root)}\0`;
    const verifiedRoots = [...this.verifiedPhysicalRoots.entries()]
      .filter(([key]) => key.startsWith(rootPrefix))
      .map(([, pin]) => pin);
    await verifyInstalledRuntimeDependencyEdges(root, runtimeDependencies, platformRuntimeCacheRoot, verifiedRoots);
  }

  private async resolveVerifiedPackageRoot(root: string, packageRoot: string): Promise<string> {
    const modulesRoot = await fs.realpath(path.join(root, 'node_modules'));
    const realPackageRoot = await fs.realpath(packageRoot);
    const relativeRoot = path.relative(modulesRoot, realPackageRoot);
    if (relativeRoot === '..' || relativeRoot.startsWith(`..${path.sep}`) || path.isAbsolute(relativeRoot)) {
      throw new RegistryPackageError('INTEGRITY_MISMATCH', 'Installed Registry package root escaped node_modules.', packageRoot);
    }
    return realPackageRoot;
  }

  async install(pkg: ResolvedPackage, root: string, opts?: MarketplaceInstallOptions): Promise<InstalledPackage> {
    const runtimeCachedPath = opts?.bootstrap?.platformRuntimeCacheRoot
      ? path.join(opts.bootstrap.platformRuntimeCacheRoot, 'marketplace', 'packages', `${opts.bootstrap.sha256}.tgz`)
      : undefined;
    const runtimeCached = runtimeCachedPath ? await fs.readFile(runtimeCachedPath).catch(() => undefined) : undefined;
    const cached = runtimeCached ?? (opts?.bootstrap ? await readCachedArtifact(this.artifactCacheRoot, opts.bootstrap.sha256) : undefined);
    const useCachedArchive = Boolean(cached && (opts?.bootstrap?.pnpm.offline || opts?.bootstrap?.preferCachedArchive));
    if (!useCachedArchive && opts?.bootstrap?.pnpm.offline) {
      throw new RegistryPackageError('INTEGRITY_MISMATCH', 'Verified Marketplace archive is missing from the offline cache.', pkg.id);
    }
    if (!pkg.downloadUrl && !cached) {
      throw new RegistryPackageError('RESOLUTION_FAILED', 'Missing downloadUrl in ResolvedPackage', pkg.id);
    }

    let tarball = cached;
    if (!tarball) {
      const downloadUrl = this.resolveDownloadUrl(pkg.downloadUrl!, pkg.id);
      const resp = await this.fetch(downloadUrl, pkg.id, { allowRedirects: true });
      if (!resp.ok) {
        await throwIfRegistryYanked(resp, pkg.id);
        throw new RegistryPackageError(resp.status === 401 || resp.status === 403 ? 'AUTH_FAILED' : 'TRANSPORT_FAILED', `Failed to download ${pkg.id}@${pkg.version}: ${resp.status}`, pkg.id);
      }
      tarball = Buffer.from(await resp.arrayBuffer());
    }

    const actualIntegrity = verifyArchivePins(tarball, pkg, opts?.bootstrap?.sha256);
    await writeCachedArtifact(this.artifactCacheRoot, createHash('sha256').update(tarball).digest('hex'), tarball);

    // Stage extraction + dependency closure alongside packageRoot so the live
    // directory is never modified until everything is verified, then swap atomically.
    const packageRoot = path.join(root, 'node_modules', pkg.id);
    const parentDir = path.dirname(packageRoot);
    await fs.mkdir(parentDir, { recursive: true });
    const key = `${path.resolve(root)}\0${pkg.id}`;
    const swapToken = randomUUID();
    const stagePackageRoot = path.join(parentDir, `.kb-stage-${swapToken}`);
    const backupPath = path.join(parentDir, `.kb-backup-${swapToken}`);
    const previousPin = this.verifiedPhysicalRoots.get(key);
    const tmpFile = path.join(os.tmpdir(), `kb-registry-${Date.now()}-${swapToken}.tgz`);
    const archiveSha256 = createHash('sha256').update(tarball).digest('hex');
    let hadPrevious = false;
    let swapped = false;
    try {
      await fs.mkdir(stagePackageRoot, { recursive: true });
      await fs.writeFile(tmpFile, tarball);
      // audit: INV-15 — validate all tar entries (path traversal, absolute paths, symlinks/hardlinks) before extract.
      try {
        await extractTarballSafely(tmpFile, stagePackageRoot, { strip: 1 });
      } catch (extractError) {
        throw new RegistryPackageError(
          'INTEGRITY_MISMATCH',
          extractError instanceof Error ? extractError.message : `Unsafe archive contents for ${pkg.id}@${pkg.version}`,
          pkg.id,
        );
      }
      try {
        if (!opts?.bootstrap?.pnpm.offline && !opts?.bootstrap?.preferCachedArchive) {
          await materializePackageRuntimeDependencies({
            packageRoot: stagePackageRoot,
            installRoot: root,
            replacedPackageRoot: packageRoot,
            expectedPackageId: pkg.id,
            expectedVersion: pkg.version,
            dependencyRegistryUrl: this.dependencyRegistryUrl,
            storeDir: opts?.bootstrap?.pnpm.storeDir,
            offline: opts?.bootstrap?.pnpm.offline,
            bootstrapPnpm: opts?.bootstrap?.pnpm,
          });
        }
      } catch (depError) {
        if (depError instanceof RegistryPackageError) { throw depError; }
        throw new RegistryPackageError(
          'DEPENDENCY_RESOLUTION_FAILED',
          depError instanceof Error ? depError.message : `Failed to install runtime dependencies for ${pkg.id}@${pkg.version}`,
          pkg.id,
        );
      }
      // Verify staged root containment before moving live package aside.
      await this.resolveVerifiedPackageRoot(root, stagePackageRoot);
      try {
        await fs.access(packageRoot);
        await fs.rename(packageRoot, backupPath);
        hadPrevious = true;
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') { throw error; }
      }
      await fs.rename(stagePackageRoot, packageRoot);
      swapped = true;
      this.pendingInstalls.set(key, { packageRoot, ...(hadPrevious ? { backupPath } : {}), ...(previousPin ? { previousPin } : {}) });
      this.verifiedPhysicalRoots.set(key, {
        package: pkg.id,
        version: pkg.version,
        root: await this.resolveVerifiedPackageRoot(root, packageRoot),
        sha256: archiveSha256,
      });
    } catch (error) {
      await fs.rm(stagePackageRoot, { recursive: true, force: true }).catch(() => undefined);
      if (swapped) {
        try {
          await this.rollbackInstall(pkg.id, root);
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], `Marketplace could not restore package files after installing ${pkg.id}.`);
        }
      } else if (hadPrevious) {
        try {
          await fs.rename(backupPath, packageRoot);
        } catch (rollbackError) {
          throw new AggregateError([error, rollbackError], `Marketplace could not restore package files after installing ${pkg.id}.`);
        }
      }
      throw error;
    } finally {
      await fs.rm(tmpFile, { force: true });
    }

    return { id: pkg.id, version: pkg.version, packageRoot, integrity: actualIntegrity, artifactSha256: archiveSha256 };
  }

  /** Resolve path references at the configured source and refuse cross-origin tarball targets. */
  private resolveDownloadUrl(downloadUrl: string, identity: string): string {
    let resolved: URL;
    let source: URL;
    try {
      source = new URL(this.baseUrl);
      resolved = new URL(downloadUrl, source);
    } catch {
      throw new RegistryPackageError('RESOLUTION_FAILED', 'Registry returned an invalid tarball URL', identity);
    }
    if (resolved.origin !== source.origin) {
      throw new RegistryPackageError(
        'RESOLUTION_FAILED', 'Registry tarball URL must use the configured source origin', identity,
      );
    }
    return resolved.toString();
  }

  private createTrustedDownloadUrl(signatureSubject: string | undefined, version: string, identity: string): string | undefined {
    if (!signatureSubject) { return undefined; }
    const separator = signatureSubject.indexOf('/');
    if (separator <= 0 || separator === signatureSubject.length - 1) { return undefined; }
    const handle = signatureSubject.slice(0, separator);
    const name = signatureSubject.slice(separator + 1);
    const packageParts = name.startsWith('@') ? name.slice(1).split('/') : name.split('/');
    if (!/^[a-z0-9-]{2,32}$/.test(handle) ||
      packageParts.length !== (name.startsWith('@') ? 2 : 1) ||
      packageParts.some(part => !/^[A-Za-z0-9._-]+$/.test(part) || part === '.' || part === '..')) {
      return undefined;
    }
    const endpoint = `packages/${encodeURIComponent(handle)}/${encodeURIComponent(name)}/${encodeURIComponent(version)}/tarball`;
    return this.resolveDownloadUrl(registryEndpointUrl(this.baseUrl, endpoint), identity);
  }

  withShareToken(token: string): RegistryPackageSource {
    return new RegistryPackageSource({
      registryUrl: this.baseUrl,
      authToken: this.authToken,
      shareToken: token,
      signingPublicKey: this.verificationKey,
      channel: this.defaultChannel,
      dependencyRegistryUrl: this.dependencyRegistryUrl,
      artifactCacheRoot: this.artifactCacheRoot,
    });
  }

  getArtifactRequestHeaders(downloadUrl: string): Record<string, string> {
    const resolved = this.resolveDownloadUrl(downloadUrl, 'artifact');
    if (!isWithinBasePath(resolved, this.baseUrl)) {
      return {};
    }
    const headers: Record<string, string> = {};
    if (this.authToken) { headers['Authorization'] = `Bearer ${this.authToken}`; }
    if (this.shareToken) { headers['X-Share-Token'] = this.shareToken; }
    return headers;
  }

  async remove(packageId: string, root: string): Promise<void> {
    await fs.rm(path.join(root, 'node_modules', packageId), { recursive: true, force: true });
    this.verifiedPhysicalRoots.delete(`${path.resolve(root)}\0${packageId}`);
  }

  async commitInstall(packageId: string, root: string): Promise<void> {
    const key = `${path.resolve(root)}\0${packageId}`;
    const pending = this.pendingInstalls.get(key);
    if (pending?.backupPath) {await fs.rm(pending.backupPath, { recursive: true, force: true });}
    this.pendingInstalls.delete(key);
  }

  async rollbackInstall(packageId: string, root: string): Promise<void> {
    const key = `${path.resolve(root)}\0${packageId}`;
    const pending = this.pendingInstalls.get(key);
    if (!pending) {return;}
    const discardPath = path.join(path.dirname(pending.packageRoot), `.kb-discard-${randomUUID()}`);
    let movedAside = false;
    try {
      await fs.rename(pending.packageRoot, discardPath);
      movedAside = true;
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'ENOENT') {
        throw error;
      }
    }
    if (pending.backupPath) {
      await fs.mkdir(path.dirname(pending.packageRoot), { recursive: true });
      try {
        await fs.rename(pending.backupPath, pending.packageRoot);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EXDEV') {
          await fs.cp(pending.backupPath, pending.packageRoot, { recursive: true, dereference: false });
          await fs.rm(pending.backupPath, { recursive: true, force: true });
        } else {
          if (movedAside) {
            await fs.rename(discardPath, pending.packageRoot).catch(() => undefined);
          }
          throw error;
        }
      }
    }
    if (movedAside) {
      await fs.rm(discardPath, { recursive: true, force: true });
    }
    if (pending.previousPin) { this.verifiedPhysicalRoots.set(key, pending.previousPin); }
    else { this.verifiedPhysicalRoots.delete(key); }
    this.pendingInstalls.delete(key);
  }

  // ── Private helpers ────────────────────────────────────────────────────────

  private async fetch(url: string, identity: string, opts?: { allowRedirects?: boolean }): Promise<Response> {
    const headers: Record<string, string> = {};
    if (isWithinBasePath(url, this.baseUrl)) {
      if (this.authToken) { headers['Authorization'] = `Bearer ${this.authToken}`; }
      if (this.shareToken) { headers['X-Share-Token'] = this.shareToken; }
    }
    try {
      // Registry credentials are scoped to the configured (origin + basePath) boundary.
      // Authenticated metadata resolution rejects redirects; artifact fetches follow
      // bounded 30x redirects with credentials stripped upon leaving the boundary.
      const allowRedirects = opts?.allowRedirects ?? false;
      const response = await fetchWithScopedCredentials(url, {
        baseUrl: this.baseUrl,
        headers,
        allowRedirects,
      });
      if (!allowRedirects && response.status >= 300 && response.status < 400) {
        throw new RegistryPackageError(
          'TRANSPORT_FAILED', 'Registry redirects are not followed for authenticated requests', identity,
        );
      }
      return response;
    } catch (error) {
      if (error instanceof RegistryPackageError) { throw error; }
      throw new RegistryPackageError('TRANSPORT_FAILED', `Registry request failed: ${error instanceof Error ? error.message : String(error)}`, identity);
    }
  }

}

function verifyArchivePins(tarball: Buffer, pkg: ResolvedPackage, expectedSha256?: string): string {
  if (!pkg.integrity) { throw new RegistryPackageError('INTEGRITY_MISMATCH', `Registry did not provide an integrity pin for ${pkg.id}@${pkg.version}`, pkg.id); }
  const expected = pkg.integrity.split(/\s+/).map(token => {
    const separator = token.indexOf('-');
    return [token.slice(0, separator), token.slice(separator + 1)] as const;
  });
  const strengths: Record<string, number> = { sha1: 1, sha256: 2, sha384: 3, sha512: 4 };
  const strongest = Math.max(...expected.map(([algorithm]) => strengths[algorithm] ?? 0));
  if (strongest < 2) {
    throw new RegistryPackageError(
      'INTEGRITY_MISMATCH',
      `SHA-1-only integrity hash is rejected for ${pkg.id}@${pkg.version}; sha256, sha384, or sha512 is required`,
      pkg.id,
    );
  }
  const integrityMatches = expected.some(([algorithm, digest]) =>
    strengths[algorithm] === strongest && createHash(algorithm).update(tarball).digest('base64') === digest);
  const actualSha256 = createHash('sha256').update(tarball).digest('hex');
  if (!integrityMatches || (expectedSha256 && actualSha256 !== expectedSha256)) {
    throw new RegistryPackageError('INTEGRITY_MISMATCH', `Integrity mismatch for ${pkg.id}@${pkg.version}`, pkg.id);
  }
  return pkg.integrity;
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

function splitIdentityVersion(spec: string): { identity: string; version?: string } {
  if (spec.startsWith('@')) {
    const slashIndex = spec.indexOf('/');
    const versionSeparator = spec.lastIndexOf('@');
    if (slashIndex >= 0 && versionSeparator > slashIndex) {
      return { identity: spec.slice(0, versionSeparator), version: spec.slice(versionSeparator + 1) };
    }
    return { identity: spec };
  }
  const versionSeparator = spec.indexOf('@');
  return versionSeparator > 0
    ? { identity: spec.slice(0, versionSeparator), version: spec.slice(versionSeparator + 1) }
    : { identity: spec };
}

async function throwIfRegistryYanked(response: Response, identity: string): Promise<void> {
  if (response.status !== 403 && response.status !== 409 && response.status !== 410) {
    return;
  }
  const payload = await response.clone().json().catch(() => null) as { code?: unknown; message?: unknown; error?: { code?: unknown; message?: unknown } } | null;
  const code = typeof payload?.code === 'string'
    ? payload.code
    : typeof payload?.error?.code === 'string'
      ? payload.error.code
      : undefined;
  if (code === 'VERSION_YANKED') {
    const message = typeof payload?.message === 'string'
      ? payload.message
      : typeof payload?.error?.message === 'string'
        ? payload.error.message
        : `Requested version of ${identity} has been yanked`;
    throw new RegistryPackageError('VERSION_YANKED', message, identity);
  }
}
