/**
 * Artifacts API implementation
 */

import * as fs from 'node:fs/promises';
import * as fsSync from 'node:fs';
import * as path from 'node:path';
import type { ArtifactsAPI, ArtifactInfo } from '@kb-labs/plugin-contracts';
import { PermissionError } from '@kb-labs/plugin-contracts';

const MAX_SYMLINK_DEPTH = 40;

export interface CreateArtifactsAPIOptions {
  outdir: string;
  pluginId?: string;
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}

function isContainedPath(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root + path.sep);
}

/**
 * Create ArtifactsAPI for managing output files
 */
export function createArtifactsAPI(options: CreateArtifactsAPIOptions): ArtifactsAPI {
  const { outdir } = options;
  const resolvedOut = path.resolve(outdir);
  const permissionDetails = { permission: 'artifacts', plugin: options.pluginId ?? 'unknown' };

  function escapeError(): PermissionError {
    return new PermissionError('Artifact path escapes output directory', permissionDetails);
  }

  // Ensure outdir exists
  async function ensureOutdir(): Promise<void> {
    await fs.mkdir(resolvedOut, { recursive: true });
  }

  function resolveContainedTargetSync(
    candidate: string,
    realOut: string,
    depth: number = 0,
  ): void {
    if (depth > MAX_SYMLINK_DEPTH) {
      throw escapeError();
    }

    let current = candidate;
    const missingSuffix: string[] = [];

    while (true) {
      let stats;
      try {
        stats = fsSync.lstatSync(current);
      } catch (error) {
        if (isErrnoCode(error, 'ENOENT')) {
          const parent = path.dirname(current);
          if (parent === current) {
            throw escapeError();
          }
          missingSuffix.unshift(path.basename(current));
          current = parent;
          continue;
        }
        throw error;
      }

      if (stats.isSymbolicLink()) {
        try {
          const realCurrent = fsSync.realpathSync(current);
          const resolvedWithSuffix = missingSuffix.length > 0
            ? path.resolve(realCurrent, ...missingSuffix)
            : realCurrent;
          if (!isContainedPath(realOut, realCurrent) || !isContainedPath(realOut, resolvedWithSuffix)) {
            throw escapeError();
          }
          return;
        } catch (error) {
          if (error instanceof PermissionError) {
            throw error;
          }
          if (!isErrnoCode(error, 'ENOENT')) {
            throw error;
          }
          const linkTarget = fsSync.readlinkSync(current);
          const nextTarget = path.resolve(path.dirname(current), linkTarget);
          resolveContainedTargetSync(nextTarget, realOut, depth + 1);
          const resolvedWithSuffix = missingSuffix.length > 0
            ? path.resolve(nextTarget, ...missingSuffix)
            : nextTarget;
          if (!isContainedPath(realOut, resolvedWithSuffix)) {
            throw escapeError();
          }
          return;
        }
      }

      const realCurrent = fsSync.realpathSync(current);
      const resolvedWithSuffix = missingSuffix.length > 0
        ? path.resolve(realCurrent, ...missingSuffix)
        : realCurrent;
      if (!isContainedPath(realOut, resolvedWithSuffix)) {
        throw escapeError();
      }
      if (!isContainedPath(realOut, realCurrent) && !isContainedPath(realCurrent, realOut)) {
        throw escapeError();
      }
      return;
    }
  }

  function nearestExistingRealpathSync(targetPath: string): string {
    let current = path.resolve(targetPath);
    const missing: string[] = [];
    while (true) {
      try {
        const real = fsSync.realpathSync(current);
        return missing.length > 0 ? path.resolve(real, ...missing) : real;
      } catch (error) {
        if (isErrnoCode(error, 'ENOENT')) {
          const parent = path.dirname(current);
          if (parent === current) {
            return path.resolve(targetPath);
          }
          missing.unshift(path.basename(current));
          current = parent;
          continue;
        }
        throw error;
      }
    }
  }

  function artifactPath(name: string): string {
    if (
      typeof name !== 'string' ||
      name.length === 0 ||
      name.includes('\0') ||
      name.includes('\\') ||
      path.isAbsolute(name)
    ) {
      throw escapeError();
    }

    const target = path.resolve(resolvedOut, name);
    if (!isContainedPath(resolvedOut, target)) {
      throw escapeError();
    }
    return target;
  }

  async function resolveContainedTarget(
    candidate: string,
    realOut: string,
    depth: number = 0,
  ): Promise<void> {
    if (depth > MAX_SYMLINK_DEPTH) {
      throw escapeError();
    }

    let current = candidate;
    const missingSuffix: string[] = [];

    while (true) {
      let stats;
      try {
        stats = await fs.lstat(current);
      } catch (error) {
        if (isErrnoCode(error, 'ENOENT')) {
          const parent = path.dirname(current);
          if (parent === current) {
            throw escapeError();
          }
          missingSuffix.unshift(path.basename(current));
          current = parent;
          continue;
        }
        throw error;
      }

      if (stats.isSymbolicLink()) {
        try {
          const realCurrent = await fs.realpath(current);
          if (!isContainedPath(realOut, realCurrent)) {
            throw escapeError();
          }
          const resolvedWithSuffix = missingSuffix.length > 0
            ? path.resolve(realCurrent, ...missingSuffix)
            : realCurrent;
          if (!isContainedPath(realOut, resolvedWithSuffix)) {
            throw escapeError();
          }
          return;
        } catch (error) {
          if (error instanceof PermissionError) {
            throw error;
          }
          if (!isErrnoCode(error, 'ENOENT')) {
            throw error;
          }
          // Dangling symlink: resolve its link target and verify containment before returning.
          const linkTarget = await fs.readlink(current);
          const nextTarget = path.resolve(path.dirname(current), linkTarget);
          await resolveContainedTarget(nextTarget, realOut, depth + 1);
          const resolvedWithSuffix = missingSuffix.length > 0
            ? path.resolve(nextTarget, ...missingSuffix)
            : nextTarget;
          if (!isContainedPath(realOut, resolvedWithSuffix)) {
            throw escapeError();
          }
          return;
        }
      }

      const realCurrent = await fs.realpath(current);
      if (!isContainedPath(realOut, realCurrent)) {
        throw escapeError();
      }
      const resolvedWithSuffix = missingSuffix.length > 0
        ? path.resolve(realCurrent, ...missingSuffix)
        : realCurrent;
      if (!isContainedPath(realOut, resolvedWithSuffix)) {
        throw escapeError();
      }
      return;
    }
  }

  async function assertRealpathContained(target: string): Promise<boolean> {
    let realOut: string;
    try {
      realOut = await fs.realpath(resolvedOut);
    } catch (error) {
      if (isErrnoCode(error, 'ENOENT')) {
        return false;
      }
      throw error;
    }

    await resolveContainedTarget(target, realOut, 0);
    return true;
  }

  return {
    async write(name: string, content: string | Uint8Array): Promise<string> {
      const filePath = artifactPath(name);
      await ensureOutdir();
      await assertRealpathContained(filePath);

      // Ensure parent directory exists (for nested paths like "subdir/file.txt")
      await fs.mkdir(path.dirname(filePath), { recursive: true });
      await assertRealpathContained(filePath);

      await fs.writeFile(filePath, content);
      return filePath;
    },

    async list(): Promise<ArtifactInfo[]> {
      try {
        await ensureOutdir();
        const artifacts: ArtifactInfo[] = [];

        const walk = async (dir: string, relPrefix: string): Promise<void> => {
          const entries = await fs.readdir(dir, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.isSymbolicLink()) {
              continue;
            }
            const entryPath = path.join(dir, entry.name);
            const relName = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
            if (entry.isDirectory()) {
              await walk(entryPath, relName);
            } else if (entry.isFile()) {
              const stats = await fs.lstat(entryPath);
              artifacts.push({
                name: relName,
                path: entryPath,
                size: stats.size,
                createdAt: stats.ctimeMs,
              });
            }
          }
        };

        await walk(resolvedOut, '');
        return artifacts;
      } catch {
        return [];
      }
    },

    async read(name: string): Promise<string> {
      const filePath = artifactPath(name);
      await assertRealpathContained(filePath);
      return fs.readFile(filePath, 'utf-8');
    },

    async readBuffer(name: string): Promise<Uint8Array> {
      const filePath = artifactPath(name);
      await assertRealpathContained(filePath);
      const buffer = await fs.readFile(filePath);
      return new Uint8Array(buffer);
    },

    async exists(name: string): Promise<boolean> {
      const filePath = artifactPath(name);
      const outdirExists = await assertRealpathContained(filePath);
      if (!outdirExists) {
        return false;
      }
      try {
        await fs.access(filePath);
        return true;
      } catch {
        return false;
      }
    },

    path(name: string): string {
      const target = artifactPath(name);
      const realOut = nearestExistingRealpathSync(resolvedOut);
      resolveContainedTargetSync(target, realOut, 0);
      return target;
    },
  };
}
