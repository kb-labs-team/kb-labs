/**
 * @module @kb-labs/adapters-fs
 * Filesystem adapter implementing IStorage interface.
 *
 * @example
 * ```typescript
 * import { createAdapter } from '@kb-labs/adapters-fs';
 *
 * const storage = createAdapter({
 *   baseDir: '/var/data',
 * });
 *
 * await storage.write('docs/readme.md', Buffer.from('# Hello'));
 * const content = await storage.read('docs/readme.md');
 * const files = await storage.list('docs/');
 * await storage.delete('docs/readme.md');
 * ```
 */

import fs from "fs-extra";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import fg from "fast-glob";
import {
  resolveRuntimeStatePath,
  type IStorage,
  type PlatformDataContext,
  type StorageMetadata,
} from "@kb-labs/sdk/adapters";

// Re-export manifest
export { manifest } from "./manifest.js";

/**
 * Configuration for filesystem storage adapter.
 */
export interface FilesystemStorageConfig {
  /** Base directory for all file operations (default: platform state storage for this project) */
  baseDir?: string;
  workspace?: { cwd: string };
  platformData?: PlatformDataContext;
}

/**
 * Filesystem implementation of IStorage interface.
 */
export class FilesystemStorageAdapter implements IStorage {
  private baseDir: string;

  constructor(config: FilesystemStorageConfig = {}) {
    this.baseDir = config.baseDir ?? resolveRuntimeStatePath(config.workspace?.cwd ?? process.cwd(), ["storage"]);
  }

  /**
   * Resolve relative path to absolute path within baseDir.
   */
  private resolvePath(relativePath: string): string {
    // Normalize path and ensure it's within baseDir (security)
    const normalized = path.normalize(relativePath);
    const absolute = path.isAbsolute(normalized)
      ? normalized
      : path.join(this.baseDir, normalized);

    // Ensure path is within baseDir (prevent directory traversal)
    if (!absolute.startsWith(this.baseDir)) {
      throw new Error(`Path traversal detected: ${relativePath}`);
    }

    return absolute;
  }

  async read(filepath: string): Promise<Buffer | null> {
    const absolutePath = this.resolvePath(filepath);

    try {
      return await fs.readFile(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  async write(filepath: string, data: Buffer): Promise<void> {
    const absolutePath = this.resolvePath(filepath);

    // Ensure directory exists
    await fs.ensureDir(path.dirname(absolutePath));

    // Keep write-through behavior for symlinks, matching writeFile's semantics.
    const targetInfo = await fs.lstat(absolutePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (targetInfo?.isSymbolicLink()) {
      await fs.writeFile(absolutePath, data);
      return;
    }

    const existingInfo = await fs.stat(absolutePath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (existingInfo && (
      process.platform === "win32"
      || existingInfo.nlink > 1
      || (typeof process.getuid === "function" && existingInfo.uid !== process.getuid())
    )) {
      // Replacing an inode would change Windows ACL inheritance, hard-link
      // behavior, or ownership. Preserve those existing writeFile semantics.
      await fs.writeFile(absolutePath, data);
      return;
    }

    const temporaryDirectory = path.join(path.dirname(this.baseDir), `.kb-tmp-${randomUUID()}`);
    const targetDirectory = path.dirname(absolutePath);
    let stagingDirectory = temporaryDirectory;
    let temporaryPath: string | undefined;
    let temporaryDirectoryCreated = false;
    try {
      let existingMode: number | undefined;
      if (existingInfo) {
        await fs.access(absolutePath, fsConstants.W_OK);
        existingMode = existingInfo.mode & 0o777;
      }
      try {
        await fs.mkdir(stagingDirectory, { mode: 0o700 });
        temporaryDirectoryCreated = true;
      } catch {
        stagingDirectory = targetDirectory;
      }
      if (stagingDirectory === temporaryDirectory
          && (await fs.stat(stagingDirectory)).dev !== (await fs.stat(targetDirectory)).dev) {
        stagingDirectory = targetDirectory;
      }
      temporaryPath = path.join(stagingDirectory, `.kb-write-${process.pid}-${randomUUID()}.tmp`);
      await fs.writeFile(temporaryPath, data, { mode: 0o600, flag: "wx" });
      const finalMode = existingMode ?? (0o666 & ~process.umask());
      await fs.chmod(temporaryPath, finalMode);
      await fs.rename(temporaryPath, absolutePath);
    } catch (error) {
      if (temporaryPath) await fs.remove(temporaryPath).catch(() => undefined);
      throw error;
    } finally {
      if (temporaryDirectoryCreated) await fs.rmdir(temporaryDirectory).catch(() => undefined);
    }
  }

  async delete(filepath: string): Promise<void> {
    const absolutePath = this.resolvePath(filepath);

    try {
      await fs.unlink(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // File doesn't exist - that's okay
        return;
      }
      throw error;
    }
  }

  async list(prefix: string): Promise<string[]> {
    const pattern = `${prefix}**`;
    return fg(pattern, {
      onlyFiles: true,
      absolute: false,
      cwd: this.baseDir,
    });
  }

  async exists(filepath: string): Promise<boolean> {
    const absolutePath = this.resolvePath(filepath);

    try {
      await fs.access(absolutePath);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return false;
      }
      throw error;
    }
  }

  // ============================================================================
  // EXTENDED METHODS (optional - implements IStorage extended interface)
  // ============================================================================

  /**
   * Get file metadata (size, mtime, etc).
   * Optional method - implements IStorage.stat().
   */
  async stat(filepath: string): Promise<StorageMetadata | null> {
    const absolutePath = this.resolvePath(filepath);

    try {
      const stats = await fs.stat(absolutePath);

      return {
        path: filepath,
        size: stats.size,
        lastModified: stats.mtime.toISOString(),
        contentType: this.guessContentType(filepath),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw error;
    }
  }

  /**
   * Copy file within storage.
   * Optional method - implements IStorage.copy().
   */
  async copy(sourcePath: string, destPath: string): Promise<void> {
    const absoluteSource = this.resolvePath(sourcePath);
    const absoluteDest = this.resolvePath(destPath);

    // Ensure destination directory exists
    await fs.ensureDir(path.dirname(absoluteDest));

    await fs.copyFile(absoluteSource, absoluteDest);
  }

  /**
   * Move file within storage.
   * Optional method - implements IStorage.move().
   */
  async move(sourcePath: string, destPath: string): Promise<void> {
    const absoluteSource = this.resolvePath(sourcePath);
    const absoluteDest = this.resolvePath(destPath);

    // Ensure destination directory exists
    await fs.ensureDir(path.dirname(absoluteDest));

    await fs.move(absoluteSource, absoluteDest, { overwrite: true });
  }

  /**
   * List files with metadata.
   * Optional method - implements IStorage.listWithMetadata().
   */
  async listWithMetadata(prefix: string): Promise<StorageMetadata[]> {
    // List files with a given prefix in their name
    const pattern = `${prefix}*`;
    const files = await fg(pattern, {
      onlyFiles: true,
      absolute: true,
      cwd: this.baseDir,
      stats: true,
    });

    const results: StorageMetadata[] = [];

    for (const entry of files) {
      if (typeof entry === "string") {
        continue;
      } // Skip if no stats

      const stats = entry.stats;
      if (!stats) {
        continue;
      }

      // Convert absolute path back to relative
      const relativePath = path.relative(this.baseDir, entry.path);

      results.push({
        path: relativePath,
        size: stats.size,
        lastModified: stats.mtime.toISOString(),
        contentType: this.guessContentType(relativePath),
      });
    }

    return results;
  }

  /**
   * Guess content type from file extension.
   * Simple implementation - can be extended with mime-types library.
   */
  private guessContentType(filepath: string): string {
    const ext = path.extname(filepath).toLowerCase();
    const mimeTypes: Record<string, string> = {
      ".txt": "text/plain",
      ".md": "text/markdown",
      ".json": "application/json",
      ".js": "application/javascript",
      ".ts": "application/typescript",
      ".html": "text/html",
      ".css": "text/css",
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".gif": "image/gif",
      ".svg": "image/svg+xml",
      ".pdf": "application/pdf",
      ".zip": "application/zip",
    };

    return mimeTypes[ext] ?? "application/octet-stream";
  }
}

/**
 * Create filesystem storage adapter.
 * This is the factory function called by initPlatform() when loading adapters.
 */
export function createAdapter(
  config?: FilesystemStorageConfig,
): FilesystemStorageAdapter {
  return new FilesystemStorageAdapter(config);
}

// Default export for direct import
export default createAdapter;
