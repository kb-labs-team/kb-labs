/**
 * @module @kb-labs/core-extension-store/pnpm-installer
 * The only place in this package that calls `pnpm` (mirrors
 * `services/marketplace/npm/src/npm-source.ts`).
 *
 * Installs one package into a synthetic single-dependency pnpm project, with
 * `autoInstallPeers: false` (ADR-0048 D2/D5: a store entry carries the package
 * and its own third-party dependencies, never a platform package — those are
 * wired at runtime by the resolve hook, not by installation layout) and a
 * dedicated content-addressed store directory (never the user's default pnpm
 * store, so a broken entry can never corrupt unrelated installs).
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { parse as parseYaml } from 'yaml';
import type { PackageInstallOptions, PackageInstallResult, PackageInstaller } from './types.js';
import { IntegrityMismatchError, StoreInstallError } from './errors.js';

const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const COREPACK_PINNED_PNPM = 'pnpm@11.4.0';

export interface PnpmInstallerOptions {
  /** Overrides the `pnpm` executable, mainly for tests. Defaults to `'pnpm'`. */
  pnpmPath?: string;
  /** Corepack executable used only when `pnpm` is missing. Defaults to `'corepack'`. */
  corepackPath?: string;
  timeoutMs?: number;
  /** Installed platform root that owns `.kb/v2/cache/packages` artifacts. */
  platformRoot?: string;
}

/** Default `PackageInstaller`: a real `pnpm install` into a fresh synthetic project. */
export class PnpmInstaller implements PackageInstaller {
  private readonly pnpmPath: string;
  private readonly corepackPath: string;
  private readonly timeoutMs: number;
  private readonly platformRoot?: string;

  constructor(options: PnpmInstallerOptions = {}) {
    this.pnpmPath = options.pnpmPath ?? 'pnpm';
    this.corepackPath = options.corepackPath ?? 'corepack';
    this.timeoutMs = options.timeoutMs ?? INSTALL_TIMEOUT_MS;
    this.platformRoot = options.platformRoot;
  }

  async install(options: PackageInstallOptions): Promise<PackageInstallResult> {
    const { name, version, projectDir, casDir, registryUrl, usePlatformNpmrc } = options;
    const spec = options.spec ?? version;

    await fs.mkdir(projectDir, { recursive: true });
    await fs.mkdir(casDir, { recursive: true });
    const preparedArtifact = await prepareVerifiedTarball(projectDir, name, version, spec, options.expectedIntegrity, options.artifactHeaders);
    const installSpec = preparedArtifact.spec;
    await writeSyntheticProject(projectDir, name, version, installSpec, {
      requestedSpec: spec,
      verified: preparedArtifact.artifactSha256 !== undefined,
    });
    const platformRoot = options.platformRoot ?? this.platformRoot;
    const platformKbDir = platformRoot ? path.join(platformRoot, '.kb') : undefined;
    const syntheticKbDir = path.join(projectDir, '.kb');
    const syntheticNpmrc = path.join(projectDir, '.npmrc');
    let linkedPlatformCache = false;
    let linkedPlatformNpmrc = false;
    if (platformKbDir) {
      try {
        await fs.access(platformKbDir);
        await fs.symlink(platformKbDir, syntheticKbDir, process.platform === 'win32' ? 'junction' : 'dir');
        linkedPlatformCache = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {throw err;}
      }
    }

    if (usePlatformNpmrc && platformRoot) {
      const platformNpmrc = path.join(platformRoot, '.npmrc');
      try {
        const config = await fs.stat(platformNpmrc);
        if (config.isFile()) {
          // A project-level symlink lets pnpm merge platform routing with the
          // normal user config without copying credential-bearing config.
          await fs.symlink(platformNpmrc, syntheticNpmrc, 'file');
          linkedPlatformNpmrc = true;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { throw error; }
      }
    }

    const installArgs = [
      'install',
      '--ignore-scripts',
      '--store-dir',
      casDir,
      ...(registryUrl ? [`--registry=${registryUrl}`] : []),
    ];
    const { execa } = await import('execa');
    const env: NodeJS.ProcessEnv = { ...process.env };
    try {
      await execa(this.pnpmPath, installArgs, {
        cwd: projectDir,
        timeout: this.timeoutMs,
        env,
      });
    } catch (err) {
      if (this.pnpmPath === 'pnpm' && isMissingExecutable(err)) {
        try {
          await pinSyntheticProjectPackageManager(projectDir);
          const corepackEnv = { ...env, COREPACK_HOME: path.join(casDir, '.corepack') };
          await execa(this.corepackPath, ['pnpm', ...installArgs], {
            cwd: projectDir,
            timeout: this.timeoutMs,
            env: corepackEnv,
          });
        } catch (corepackErr) {
          throw new StoreInstallError(
            { plugin: `${name}@${version}` },
            `pnpm install failed via Corepack: ${safeProcessFailure(corepackErr)}`,
          );
        }
      } else {
        throw new StoreInstallError({ plugin: `${name}@${version}` }, `pnpm install failed: ${safeProcessFailure(err)}`);
      }
    } finally {
      if (linkedPlatformNpmrc) {
        await fs.unlink(syntheticNpmrc);
      }
    }

    if (linkedPlatformCache) {
      await fs.unlink(syntheticKbDir);
    }

    const packageRoot = await resolveInstalledPackageRoot(projectDir, name, version);
    const treeIntegrity = await computePackageTreeIntegrity(packageRoot);
    const integrity = options.expectedIntegrity && installSpec !== spec
      ? options.expectedIntegrity
      :
      (await readIntegrityFromLockfile(projectDir, name, version)) ?? treeIntegrity;

    return {
      integrity,
      treeIntegrity,
      packageRoot,
      ...(preparedArtifact.artifactSha256 ? { artifactSha256: preparedArtifact.artifactSha256 } : {}),
    };
  }
}

function isMissingExecutable(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

const PNPM_ERROR_CODE_RE = /ERR_PNPM_[A-Z0-9_]+/;

function extractPnpmErrorCode(...streams: unknown[]): string | undefined {
  for (const stream of streams) {
    if (typeof stream !== 'string') { continue; }
    const match = PNPM_ERROR_CODE_RE.exec(stream);
    if (match) { return match[0]; }
  }
  return undefined;
}

function safeProcessFailure(err: unknown): string {
  if (!err || typeof err !== 'object') { return 'package manager process failed'; }
  const failure = err as {
    timedOut?: unknown;
    exitCode?: unknown;
    signal?: unknown;
    code?: unknown;
    stdout?: unknown;
    stderr?: unknown;
  };
  if (failure.timedOut === true) { return 'package manager timed out'; }
  if (typeof failure.exitCode === 'number') {
    const pnpmErrorCode = extractPnpmErrorCode(failure.stdout, failure.stderr);
    return pnpmErrorCode
      ? `package manager exited with code ${failure.exitCode} (${pnpmErrorCode})`
      : `package manager exited with code ${failure.exitCode}`;
  }
  if (typeof failure.signal === 'string' && /^[A-Z0-9]+$/.test(failure.signal)) {
    return `package manager was interrupted by ${failure.signal}`;
  }
  if (failure.code === 'ENOENT') { return 'package manager executable was not found'; }
  return 'package manager process failed';
}

async function pinSyntheticProjectPackageManager(projectDir: string): Promise<void> {
  const packageJsonPath = path.join(projectDir, 'package.json');
  const raw = await fs.readFile(packageJsonPath, 'utf8');
  const pkg = JSON.parse(raw) as Record<string, unknown>;
  pkg.packageManager = COREPACK_PINNED_PNPM;
  await fs.writeFile(packageJsonPath, `${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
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

function normalizeUrlPath(pathname: string): string | null {
  if (pathname.includes('\0') || pathname.includes('\\')) {
    return null;
  }
  const resolved = path.posix.normalize(pathname);
  const withLeadingSlash = resolved.startsWith('/') ? resolved : `/${resolved}`;
  const trimmed = withLeadingSlash.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

/**
 * Returns true iff `targetUrl` shares the exact normalized scheme, hostname,
 * default-normalized port, and path-segment boundary of `baseUrl`
 * (`targetPath === basePath || targetPath.startsWith(basePath + '/')`).
 * Rejects prefix traps such as `/registry/private-other` for `/registry/private`
 * and dot-segment escapes including percent-encoded `%2e%2e` / `%2f` / `%5c`.
 */
export function isWithinBasePath(targetUrl: string | URL, baseUrl: string | URL): boolean {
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
  const rawBasePath = normalizeUrlPath(base.pathname);
  const rawTargetPath = normalizeUrlPath(target.pathname);
  if (rawBasePath === null || rawTargetPath === null) {
    return false;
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
  const matchesBoundary = (targetPath: string, basePath: string): boolean =>
    basePath === '/' || targetPath === basePath || targetPath.startsWith(`${basePath}/`);
  return matchesBoundary(rawTargetPath, rawBasePath) && matchesBoundary(decodedTargetPath, decodedBasePath);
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

function deriveArtifactBaseUrl(initialUrl: URL): URL {
  const baseUrl = new URL(initialUrl.toString());
  baseUrl.search = '';
  baseUrl.hash = '';
  const lastSlash = baseUrl.pathname.lastIndexOf('/');
  baseUrl.pathname = lastSlash <= 0 ? '/' : baseUrl.pathname.slice(0, lastSlash);
  return baseUrl;
}

async function fetchTarballWithScopedRedirects(
  initialUrl: URL,
  name: string,
  artifactHeaders?: Record<string, string>,
): Promise<Response> {
  const baseUrl = deriveArtifactBaseUrl(initialUrl);
  let currentUrl = initialUrl;
  let currentHeaders: Record<string, string> = artifactHeaders
    ? (isWithinBasePath(currentUrl, baseUrl) ? { ...artifactHeaders } : stripCredentialHeaders(artifactHeaders))
    : {};

  for (let hop = 0; hop <= MAX_REDIRECT_HOPS; hop += 1) {
    let response: Response;
    try {
      const hasHeaders = Object.keys(currentHeaders).length > 0;
      response = await fetch(currentUrl, {
        ...(hasHeaders ? { headers: currentHeaders } : {}),
        redirect: 'manual',
      });
    } catch {
      throw new StoreInstallError({ plugin: name }, 'Package tarball request failed before an HTTP response.');
    }
    if (!REDIRECT_STATUSES.has(response.status)) {
      return response;
    }
    const location = response.headers.get('location');
    if (!location) {
      return response;
    }
    await response.body?.cancel().catch(() => undefined);
    if (hop >= MAX_REDIRECT_HOPS) {
      throw new StoreInstallError(
        { plugin: name },
        `Package tarball request exceeded ${MAX_REDIRECT_HOPS} HTTP redirects.`,
      );
    }
    let nextUrl: URL;
    try {
      nextUrl = new URL(location, currentUrl);
    } catch {
      throw new StoreInstallError(
        { plugin: name },
        'Package tarball redirect returned an invalid Location URL.',
      );
    }
    if (nextUrl.protocol !== 'https:' && nextUrl.protocol !== 'http:') {
      throw new StoreInstallError(
        { plugin: name },
        'Package tarball redirect to an unsupported URL scheme was refused.',
      );
    }
    if (!isWithinBasePath(nextUrl, baseUrl)) {
      currentHeaders = stripCredentialHeaders(currentHeaders);
    }
    currentUrl = nextUrl;
  }

  throw new StoreInstallError(
    { plugin: name },
    `Package tarball request exceeded ${MAX_REDIRECT_HOPS} HTTP redirects.`,
  );
}

async function prepareVerifiedTarball(
  projectDir: string,
  name: string,
  version: string,
  spec: string,
  expectedIntegrity: string | undefined,
  artifactHeaders?: Record<string, string>,
): Promise<{ spec: string; artifactSha256?: string }> {
  if (!expectedIntegrity) { return { spec }; }

  let url: URL;
  try {
    url = new URL(spec);
  } catch {
    return { spec };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') { return { spec }; }

  const response = await fetchTarballWithScopedRedirects(url, name, artifactHeaders);
  if (!response.ok) {
    throw new StoreInstallError({ plugin: name }, `Package tarball request failed with HTTP ${response.status}.`);
  }

  const tarball = Buffer.from(await response.arrayBuffer());
  const artifactSha256 = crypto.createHash('sha256').update(tarball).digest('hex');
  const separator = expectedIntegrity.indexOf('-');
  if (separator <= 0 || separator === expectedIntegrity.length - 1) {
    throw new StoreInstallError({ plugin: name }, 'Registry returned an invalid package integrity value.');
  }
  const algorithm = expectedIntegrity.slice(0, separator);
  const actualIntegrity = `${algorithm}-${crypto.createHash(algorithm).update(tarball).digest('base64')}`;
  if (actualIntegrity !== expectedIntegrity) {
    throw new IntegrityMismatchError({ plugin: name, expected: expectedIntegrity, actual: actualIntegrity });
  }

  const tarballPath = path.join(projectDir, `${name.replaceAll('/', '-')}.tgz`);
  await fs.writeFile(tarballPath, tarball);
  await rejectPlatformRuntimeDependencies(tarballPath, name, version);
  return { spec: pathToFileURL(tarballPath).href, artifactSha256 };
}

async function rejectPlatformRuntimeDependencies(tarballPath: string, name: string, version: string): Promise<void> {
  let manifest: Record<string, unknown>;
  try {
    const { execa } = await import('execa');
    const { stdout } = await execa('tar', ['-xOf', tarballPath, 'package/package.json']);
    const parsed: unknown = JSON.parse(stdout);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('package manifest must be an object');
    }
    manifest = parsed as Record<string, unknown>;
  } catch (err) {
    throw new StoreInstallError(
      { plugin: name },
      `Unable to read package manifest from verified tarball: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (manifest.name !== name || manifest.version !== version) {
    throw new StoreInstallError(
      { plugin: name },
      `Verified tarball manifest identity mismatch: expected ${name}@${version}, got ${String(manifest.name)}@${String(manifest.version)}.`,
    );
  }

  for (const field of ['dependencies', 'optionalDependencies'] as const) {
    const dependencies = manifest[field];
    if (!dependencies || typeof dependencies !== 'object' || Array.isArray(dependencies)) { continue; }
    const platformDependency = Object.keys(dependencies).find((dependency) => dependency.startsWith('@kb-labs/'));
    if (platformDependency) {
      throw new StoreInstallError(
        { plugin: name },
        `Package manifest declares platform runtime dependency "${platformDependency}" in ${field}.`,
      );
    }
  }
}

const EXACT_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const BASE_MINIMUM_RELEASE_AGE_EXCLUDE = ['fastq@1.20.5'] as const;

function formatYamlSequenceItem(value: string): string {
  // Scoped npm package names start with '@', which is reserved at the start of
  // an unquoted YAML 1.2 plain scalar. Quote safely whenever special chars appear.
  if (/^[A-Za-z0-9._/-]+@[A-Za-z0-9.+-]+$/.test(value)) {
    return value;
  }
  return `'${value.replaceAll("'", "''")}'`;
}

function buildMinimumReleaseAgeExclude(
  name: string,
  version: string,
  options: { requestedSpec: string; verified: boolean },
): string[] {
  const entries: string[] = [...BASE_MINIMUM_RELEASE_AGE_EXCLUDE];
  const isPinnedExactRequest =
    EXACT_SEMVER_RE.test(version) &&
    !/[\r\n]/.test(name) &&
    name.length > 0 &&
    (options.verified || options.requestedSpec === version);
  if (isPinnedExactRequest) {
    const exactEntry = `${name}@${version}`;
    if (!entries.includes(exactEntry)) {
      entries.push(exactEntry);
    }
  }
  return entries;
}

async function writeSyntheticProject(
  projectDir: string,
  name: string,
  version: string,
  spec: string,
  options: { requestedSpec: string; verified: boolean },
): Promise<void> {
  const pkg = {
    name: 'kb-store-entry',
    private: true,
    version: '0.0.0',
    packageManager: COREPACK_PINNED_PNPM,
    dependencies: { [name]: spec },
  };
  await fs.writeFile(path.join(projectDir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf-8');
  // autoInstallPeers: false — a store entry never resolves platform peers itself;
  // the host wires them at runtime with a resolve hook (ADR-0048 D5).
  // Preserve minimumReleaseAge: 10080 for transitive/unpinned packages while
  // excluding fastq@1.20.5 (GitHub Actions OIDC SLSA v1 attested, 2026-12-14T20:01Z)
  // and the exact requested/verified pkg@version being installed.
  const excluded = buildMinimumReleaseAgeExclude(name, version, options);
  await fs.writeFile(
    path.join(projectDir, 'pnpm-workspace.yaml'),
    [
      'autoInstallPeers: false',
      'minimumReleaseAge: 10080',
      'strictDepBuilds: true',
      'blockExoticSubdeps: true',
      'trustPolicy: no-downgrade',
      'allowBuilds: {}',
      'minimumReleaseAgeExclude:',
      ...excluded.map((entry) => `  - ${formatYamlSequenceItem(entry)}`),
      '',
    ].join('\n'),
    'utf-8',
  );
}

async function resolveInstalledPackageRoot(projectDir: string, name: string, version: string): Promise<string> {
  const installedPath = path.join(projectDir, 'node_modules', ...name.split('/'));
  try {
    return await fs.realpath(installedPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new StoreInstallError(
      { plugin: `${name}@${version}` },
      `pnpm install did not produce ${installedPath}: ${message}`,
    );
  }
}

/**
 * Reads the tarball integrity pnpm recorded for `name@version` in the synthetic
 * project's own `pnpm-lock.yaml`. Registry installs get a `sha512-...` value
 * this way; `file:`/`link:` specs (tests, local tarballs) typically have none,
 * in which case the caller falls back to hashing the installed package.
 */
async function readIntegrityFromLockfile(
  projectDir: string,
  name: string,
  version: string,
): Promise<string | undefined> {
  let raw: string;
  try {
    raw = await fs.readFile(path.join(projectDir, 'pnpm-lock.yaml'), 'utf-8');
  } catch {
    return undefined;
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(raw);
  } catch {
    return undefined;
  }
  const packages = (parsed as { packages?: Record<string, unknown> } | undefined)?.packages;
  if (!packages || typeof packages !== 'object') {return undefined;}

  const prefix = `${name}@${version}`;
  for (const [key, value] of Object.entries(packages)) {
    // A key is the exact "name@version" or that prefix followed by a peer suffix
    // like "name@version(peer@1.0.0)" — never a different version's prefix.
    if (key !== prefix && !key.startsWith(`${prefix}(`)) {continue;}
    const integrity = (value as { resolution?: { integrity?: unknown } } | undefined)?.resolution?.integrity;
    if (typeof integrity === 'string' && integrity.length > 0) {
      return integrity;
    }
  }
  return undefined;
}

const TREE_IGNORED_DIRS = new Set(['node_modules', '.git']);

interface TreeIntegrityEntry {
  relPath: string;
  kind: 'file' | 'symlink';
  absPath: string;
}

function isTargetWithinRoot(rootReal: string, resolvedTarget: string): boolean {
  const rel = path.relative(rootReal, resolvedTarget);
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

async function collectTreeEntries(
  baseDir: string,
  relativePrefix: string,
  rootReal: string,
  output: TreeIntegrityEntry[],
): Promise<void> {
  const entries = await fs.readdir(baseDir);
  entries.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  for (const name of entries) {
    if (TREE_IGNORED_DIRS.has(name)) { continue; }
    const absPath = path.join(baseDir, name);
    const relPath = relativePrefix ? path.posix.join(relativePrefix, name) : name;
    const stat = await fs.lstat(absPath);
    if (stat.isSymbolicLink()) {
      const target = await fs.readlink(absPath);
      const resolvedTarget = path.isAbsolute(target)
        ? path.resolve(target)
        : path.resolve(rootReal, relativePrefix, target);
      if (!isTargetWithinRoot(rootReal, resolvedTarget)) {
        throw new Error(`Package symlink "${relPath}" escapes package root: ${target}`);
      }
      output.push({ relPath, kind: 'symlink', absPath });
    } else if (stat.isDirectory()) {
      await collectTreeEntries(absPath, relPath, rootReal, output);
    } else if (stat.isFile()) {
      output.push({ relPath, kind: 'file', absPath });
    }
  }
}

/**
 * Deterministic whole-package tree SRI integrity matching
 * `@kb-labs/core-discovery`'s `computePackageIntegrity` and Go's `packageIntegrity`.
 */
export async function computePackageTreeIntegrity(packageRoot: string): Promise<string> {
  const pkgJsonPath = path.join(packageRoot, 'package.json');
  const pkgJsonStat = await fs.lstat(pkgJsonPath);
  if (!pkgJsonStat.isFile() || pkgJsonStat.isSymbolicLink()) {
    throw new Error(`Package root "${packageRoot}" is missing a regular package.json file`);
  }

  const rootReal = await fs.realpath(packageRoot);
  const entries: TreeIntegrityEntry[] = [];
  await collectTreeEntries(packageRoot, '', rootReal, entries);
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
