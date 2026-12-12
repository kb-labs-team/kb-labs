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
    const preparedArtifact = await prepareVerifiedTarball(projectDir, name, spec, options.expectedIntegrity, options.artifactHeaders);
    const installSpec = preparedArtifact.spec;
    await writeSyntheticProject(projectDir, name, installSpec);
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
    const integrity = options.expectedIntegrity && installSpec !== spec
      ? options.expectedIntegrity
      :
      (await readIntegrityFromLockfile(projectDir, name, version)) ?? (await computeFallbackIntegrity(packageRoot));

    return { integrity, packageRoot, ...(preparedArtifact.artifactSha256 ? { artifactSha256: preparedArtifact.artifactSha256 } : {}) };
  }
}

function isMissingExecutable(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

function safeProcessFailure(err: unknown): string {
  if (!err || typeof err !== 'object') { return 'package manager process failed'; }
  const failure = err as { timedOut?: unknown; exitCode?: unknown; signal?: unknown; code?: unknown };
  if (failure.timedOut === true) { return 'package manager timed out'; }
  if (typeof failure.exitCode === 'number') { return `package manager exited with code ${failure.exitCode}`; }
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

async function prepareVerifiedTarball(
  projectDir: string,
  name: string,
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

  let response: Response;
  const hasArtifactHeaders = Object.keys(artifactHeaders ?? {}).length > 0;
  try {
    response = await fetch(url, {
      ...(hasArtifactHeaders ? { headers: artifactHeaders, redirect: 'manual' as const } : {}),
    });
  } catch {
    throw new StoreInstallError({ plugin: name }, 'Package tarball request failed before an HTTP response.');
  }
  if (hasArtifactHeaders && response.status >= 300 && response.status < 400) {
    throw new StoreInstallError(
      { plugin: name },
      'Package tarball request was redirected; authenticated artifact redirects are refused.',
    );
  }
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
  await rejectPlatformRuntimeDependencies(tarballPath, name);
  return { spec: pathToFileURL(tarballPath).href, artifactSha256 };
}

async function rejectPlatformRuntimeDependencies(tarballPath: string, name: string): Promise<void> {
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

async function writeSyntheticProject(projectDir: string, name: string, spec: string): Promise<void> {
  const pkg = {
    name: 'kb-store-entry',
    private: true,
    version: '0.0.0',
    dependencies: { [name]: spec },
  };
  await fs.writeFile(path.join(projectDir, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`, 'utf-8');
  // autoInstallPeers: false — a store entry never resolves platform peers itself;
  // the host wires them at runtime with a resolve hook (ADR-0048 D5).
  await fs.writeFile(path.join(projectDir, 'pnpm-workspace.yaml'), 'autoInstallPeers: false\n', 'utf-8');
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

/** Fallback for specs with no registry integrity (`file:`/`link:`): hash the installed package.json. */
async function computeFallbackIntegrity(packageRoot: string): Promise<string> {
  const content = await fs.readFile(path.join(packageRoot, 'package.json'));
  const hash = crypto.createHash('sha256').update(content).digest('base64');
  return `sha256-${hash}`;
}
