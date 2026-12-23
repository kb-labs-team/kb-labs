/**
 * @module @kb-labs/marketplace-core/local-package
 * Helpers for installing local plugin directories and `.tgz` archives in local topology.
 */

import * as crypto from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export function isLocalInstallSpec(spec: string): boolean {
  const trimmed = spec.trim();
  if (!trimmed) { return false; }
  return (
    trimmed.startsWith('file:') ||
    trimmed.startsWith('./') ||
    trimmed.startsWith('../') ||
    trimmed.startsWith('/') ||
    trimmed.startsWith('~/') ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    trimmed.toLowerCase().endsWith('.tgz') ||
    trimmed.toLowerCase().endsWith('.tar.gz')
  );
}

export function resolveLocalSpecPath(spec: string): string {
  const trimmed = spec.trim();
  let raw = trimmed;
  if (raw.startsWith('file:')) {
    raw = raw.slice('file:'.length);
  }
  if (raw.startsWith('~/')) {
    raw = path.join(os.homedir(), raw.slice(2));
  }
  return path.resolve(raw);
}

export function slugifyPackageIdentity(id: string): string {
  return id.replaceAll('/', '+').replace(/[^A-Za-z0-9@+._-]/g, '_');
}

export interface PreparedLocalArchive {
  archivePath: string;
  tempDir?: string;
  id: string;
  version: string;
  integrity: string;
  artifactSha256: string;
  packageRoot: string;
  hasRuntimeDeps: boolean;
}

async function packDirectory(dirPath: string, destDir: string): Promise<string> {
  try {
    await execFileAsync('pnpm', ['pack', '--pack-destination', destDir], { cwd: dirPath });
  } catch {
    await execFileAsync('npm', ['pack', '--pack-destination', destDir], { cwd: dirPath });
  }
  const files = await fs.readdir(destDir);
  const tgz = files.find((name) => name.endsWith('.tgz'));
  if (!tgz) {
    throw new Error(`Packing local package directory "${dirPath}" did not produce a .tgz archive.`);
  }
  return path.join(destDir, tgz);
}

export async function prepareLocalPackageInstall(
  spec: string,
  targetStoreRoot: string,
): Promise<PreparedLocalArchive> {
  const resolvedSource = resolveLocalSpecPath(spec);
  const stat = await fs.stat(resolvedSource);
  let tempDir: string | undefined;
  let archivePath: string;

  try {
    if (stat.isDirectory()) {
      tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-local-pack-'));
      archivePath = await packDirectory(resolvedSource, tempDir);
    } else if (stat.isFile() && /\.(tgz|tar\.gz)$/i.test(resolvedSource)) {
      archivePath = resolvedSource;
    } else {
      throw new Error(`Local install spec "${spec}" must point to a package directory or .tgz archive.`);
    }

    const bytes = await fs.readFile(archivePath);
    const artifactSha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    const integrity = `sha512-${crypto.createHash('sha512').update(bytes).digest('base64')}`;

    const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-local-extract-'));
    try {
      await execFileAsync('tar', ['-xzf', archivePath, '-C', stageDir, '--strip-components=1']);
      const pkgJson = JSON.parse(await fs.readFile(path.join(stageDir, 'package.json'), 'utf-8')) as {
        name?: unknown;
        version?: unknown;
        dependencies?: Record<string, string>;
      };
      if (typeof pkgJson.name !== 'string' || !pkgJson.name.trim()) {
        throw new Error(`Local package "${spec}" is missing a valid package.json "name".`);
      }
      const id = pkgJson.name.trim();
      const version = typeof pkgJson.version === 'string' && pkgJson.version.trim()
        ? pkgJson.version.trim()
        : '0.0.0';
      const hasRuntimeDeps = Boolean(pkgJson.dependencies && Object.keys(pkgJson.dependencies).length > 0);

      await fs.mkdir(targetStoreRoot, { recursive: true });
      const packageRoot = path.join(targetStoreRoot, `${slugifyPackageIdentity(id)}@${version}`);
      await fs.rm(packageRoot, { recursive: true, force: true });
      await fs.cp(stageDir, packageRoot, { recursive: true });

      if (hasRuntimeDeps) {
        try {
          await execFileAsync('pnpm', ['install', '--prod', '--ignore-scripts', '--no-lockfile'], { cwd: packageRoot });
        } catch {
          // Leave extracted package intact if offline or pnpm unavailable; callers surface missing deps if any.
        }
      }

      return { archivePath, tempDir, id, version, integrity, artifactSha256, packageRoot, hasRuntimeDeps };
    } finally {
      await fs.rm(stageDir, { recursive: true, force: true });
    }
  } finally {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  }
}
