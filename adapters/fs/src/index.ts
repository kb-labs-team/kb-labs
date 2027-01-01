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
import { randomBytes, randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { link, open, unlink } from "node:fs/promises";
import path from "node:path";
import fg from "fast-glob";
import {
  resolveRuntimeStatePath,
  type IStorage,
  type PlatformDataContext,
  type StorageMetadata,
} from "@kb-labs/sdk/adapters";
import {
  QuotaByteCountingTransform,
  resolveEffectiveByteLimit,
  type EffectiveByteLimit,
  type QuotaStreamLimits,
} from "./quota-stream.js";

// Re-export manifest
export { manifest } from "./manifest.js";
export {
  QuotaByteCountingTransform,
  resolveEffectiveByteLimit,
  type EffectiveByteLimit,
  type QuotaStreamLimits,
};

export interface FSAccountingCapabilities {
  storedBytes: "hard";
  maxObjectBytes: "hard";
  writeBytes: "hard";
}

export interface FSWriteStreamOptions {
  quota?: QuotaStreamLimits;
}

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
    this.baseDir = path.resolve(
      config.baseDir ?? resolveRuntimeStatePath(config.workspace?.cwd ?? process.cwd(), ["storage"]),
    );
  }

  /**
   * Declare authoritative hard quota enforcement capabilities for local
   * filesystem storage.
   */
  getAccountingCapabilities(): FSAccountingCapabilities {
    return {
      storedBytes: "hard",
      maxObjectBytes: "hard",
      writeBytes: "hard",
    };
  }

  private isWithin(base: string, candidate: string): boolean {
    const relative = path.relative(base, candidate);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  }

  /**
   * Resolve relative path to absolute path within baseDir.
   */
  private resolvePath(relativePath: string): string {
    if (
      typeof relativePath !== "string" ||
      relativePath.includes("\0") ||
      relativePath.includes("\\")
    ) {
      throw new Error(`Path traversal detected: ${String(relativePath)}`);
    }

    // Compare path components: a sibling such as `/data/storage-evil` shares
    // the `/data/storage` string prefix but is outside the configured root.
    const absolute = path.resolve(this.baseDir, relativePath);
    if (!this.isWithin(this.baseDir, absolute)) {
      throw new Error(`Path traversal detected: ${relativePath}`);
    }

    return absolute;
  }

  /**
   * Verify that the real target path (or nearest existing ancestor for new files)
   * stays inside the realpath of baseDir, including across dangling symlinks.
   */
  private async assertRealpathContained(absolutePath: string, rawPath: string): Promise<void> {
    let canonicalBase: string;
    try {
      canonicalBase = await fs.realpath(this.baseDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return;
      }
      throw error;
    }

    const MAX_SYMLINK_HOPS = 40;
    let current = absolutePath;
    let hops = 0;

    while (true) {
      try {
        const realTarget = await fs.realpath(current);
        if (!this.isWithin(canonicalBase, realTarget)) {
          throw new Error(`Path traversal detected: ${rawPath}`);
        }
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }

      let stats: Stats | undefined;
      try {
        stats = await fs.lstat(current);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          throw error;
        }
      }

      if (stats?.isSymbolicLink()) {
        if (++hops > MAX_SYMLINK_HOPS) {
          throw new Error(`Path traversal detected: ${rawPath}`);
        }
        const linkTarget = await fs.readlink(current);
        const resolvedTarget = path.resolve(path.dirname(current), linkTarget);
        if (!this.isWithin(canonicalBase, resolvedTarget) && !this.isWithin(this.baseDir, resolvedTarget)) {
          throw new Error(`Path traversal detected: ${rawPath}`);
        }
        current = resolvedTarget;
        continue;
      }

      if (current === this.baseDir || current === canonicalBase) {
        return;
      }
      const parent = path.dirname(current);
      if (parent === current) {
        throw new Error(`Path traversal detected: ${rawPath}`);
      }
      current = parent;
    }
  }

  async read(filepath: string): Promise<Buffer | null> {
    const absolutePath = this.resolvePath(filepath);
    await this.assertRealpathContained(absolutePath, filepath);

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
    await this.assertRealpathContained(absolutePath, filepath);
    const directory = path.dirname(absolutePath);
    const temporaryPath = path.join(directory, `.kb-${randomUUID()}.tmp`);

    await fs.ensureDir(directory);
    await this.assertRealpathContained(absolutePath, filepath);

    let existingStats: Stats | undefined;
    try {
      existingStats = await fs.lstat(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") { throw error; }
    }

    // Preserve the existing follow-through behavior for links and special files.
    // Regular files can be replaced atomically with a same-directory rename.
    if (existingStats && !existingStats.isFile()) {
      await fs.writeFile(absolutePath, data);
      return;
    }

    // fs.writeFile keeps an existing file's permission bits. Match that behavior
    // while publishing a new inode; for a new file, open() applies the process umask.
    const mode = existingStats ? existingStats.mode & 0o777 : 0o666;
    let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
    let ownsTemporary = false;
    try {
      fileHandle = await open(temporaryPath, "wx", mode);
      ownsTemporary = true;
      if (existingStats) { await fileHandle.chmod(mode); }
      await fileHandle.writeFile(data);
      await fileHandle.sync();
      await fileHandle.close();
      fileHandle = undefined;

      await fs.rename(temporaryPath, absolutePath);
      ownsTemporary = false;

      // Best-effort sync of the rename and any newly-created nested directory entries.
      await this.syncDirectoryChain(directory);
    } finally {
      try {
        await fileHandle?.close();
      } finally {
        if (ownsTemporary) { await fs.remove(temporaryPath); }
      }
    }
  }

  private async syncDirectoryChain(startDirectory: string): Promise<void> {
    let currentDirectory = startDirectory;
    while (true) {
      let directoryHandle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        directoryHandle = await open(currentDirectory, "r");
        await directoryHandle.sync();
      } catch {
        break;
      } finally {
        await directoryHandle?.close().catch(() => undefined);
      }
      if (currentDirectory === this.baseDir) { break; }
      const parentDirectory = path.dirname(currentDirectory);
      if (parentDirectory === currentDirectory) { break; }
      currentDirectory = parentDirectory;
    }
  }

  async readStream(filepath: string): Promise<NodeJS.ReadableStream | null> {
    const absolutePath = this.resolvePath(filepath);
    await this.assertRealpathContained(absolutePath, filepath);

    try {
      await fs.access(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return null;
      }
      throw error;
    }

    return fs.createReadStream(absolutePath);
  }

  async writeStream(
    filepath: string,
    stream: NodeJS.ReadableStream,
    opts?: FSWriteStreamOptions,
  ): Promise<void> {
    const absolutePath = this.resolvePath(filepath);
    await this.assertRealpathContained(absolutePath, filepath);
    const directory = path.dirname(absolutePath);
    const temporaryPath = path.join(directory, `.kb-${randomUUID()}.tmp`);

    await fs.ensureDir(directory);
    await this.assertRealpathContained(absolutePath, filepath);

    let existingStats: Stats | undefined;
    try {
      existingStats = await fs.lstat(absolutePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") { throw error; }
    }

    const quotaTransform = opts?.quota ? new QuotaByteCountingTransform(opts.quota) : undefined;
    const destroySource = (err?: Error) => {
      const destroyable = stream as { destroy?: (error?: Error) => void };
      if (typeof destroyable.destroy === "function") {
        destroyable.destroy(err);
      }
    };

    // Preserve the existing follow-through behavior for links and special files.
    if (existingStats && !existingStats.isFile()) {
      const targetStream = fs.createWriteStream(absolutePath);
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (err: Error) => {
          if (settled) { return; }
          settled = true;
          quotaTransform?.destroy();
          targetStream.destroy();
          destroySource();
          reject(err);
        };
        stream.once("error", fail);
        quotaTransform?.once("error", fail);
        targetStream.once("error", fail);
        targetStream.once("finish", () => {
          if (settled) { return; }
          settled = true;
          stream.off("error", fail);
          resolve();
        });
        if (quotaTransform) {
          stream.pipe(quotaTransform).pipe(targetStream);
        } else {
          stream.pipe(targetStream);
        }
      });
      return;
    }

    const mode = existingStats ? existingStats.mode & 0o777 : 0o666;
    let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
    let ownsTemporary = false;
    try {
      fileHandle = await open(temporaryPath, "wx", mode);
      ownsTemporary = true;
      if (existingStats) { await fileHandle.chmod(mode); }

      const source: NodeJS.ReadableStream = quotaTransform
        ? (() => {
            stream.once("error", (err: Error) => {
              quotaTransform.destroy(err);
            });
            stream.pipe(quotaTransform);
            return quotaTransform;
          })()
        : stream;

      try {
        for await (const chunk of source) {
          const buffer = Buffer.isBuffer(chunk)
            ? chunk
            : typeof chunk === "string"
              ? Buffer.from(chunk, "utf8")
              : Buffer.from(chunk as Uint8Array);
          let offset = 0;
          while (offset < buffer.length) {
            const { bytesWritten } = await fileHandle.write(
              buffer,
              offset,
              buffer.length - offset,
            );
            if (bytesWritten <= 0) {
              throw new Error(`Short write while streaming to "${filepath}" (bytesWritten=${bytesWritten})`);
            }
            offset += bytesWritten;
          }
        }
      } catch (err) {
        quotaTransform?.destroy();
        destroySource();
        throw err;
      }

      await fileHandle.sync();
      await fileHandle.close();
      fileHandle = undefined;

      await fs.rename(temporaryPath, absolutePath);
      ownsTemporary = false;

      await this.syncDirectoryChain(directory);
    } finally {
      try {
        await fileHandle?.close();
      } finally {
        if (ownsTemporary) { await fs.remove(temporaryPath); }
      }
    }
  }

  /**
   * Atomically create a file only if it does not already exist.
   * Writes and fsyncs the full payload to a unique sibling temp file, then publishes it
   * via POSIX hard link (`link`), which is atomic and fails with `EEXIST` without
   * replacing an existing file or exposing an empty/partial destination pathname.
   * Returns `true` if created, or `false` if the file already existed without overwriting it.
   */
  async writeIfNotExists(filepath: string, data: Buffer | string): Promise<boolean> {
    const absolutePath = this.resolvePath(filepath);
    await this.assertRealpathContained(absolutePath, filepath);
    const directory = path.dirname(absolutePath);

    await fs.ensureDir(directory);
    await this.assertRealpathContained(absolutePath, filepath);

    const baseName = path.basename(absolutePath).slice(0, 80);
    const tempPath = path.join(
      directory,
      `.tmp-${baseName}-${process.pid}-${randomBytes(8).toString("hex")}`,
    );
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, "utf8");
    let fileHandle: Awaited<ReturnType<typeof open>> | undefined;
    let hasTemp = false;
    try {
      fileHandle = await open(tempPath, "wx");
      hasTemp = true;
      await fileHandle.writeFile(buffer);
      await fileHandle.sync();
      await fileHandle.close();
      fileHandle = undefined;

      try {
        await link(tempPath, absolutePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") {
          return false;
        }
        throw error;
      }

      // Best-effort fsync of the parent directory chain after successful link.
      await this.syncDirectoryChain(directory);
      return true;
    } finally {
      try {
        await fileHandle?.close();
      } catch {
        // Preserve the primary error while ensuring temp cleanup always runs.
      } finally {
        if (hasTemp) {
          await unlink(tempPath).catch(() => undefined);
        }
      }
    }
  }

  async delete(filepath: string): Promise<void> {
    const absolutePath = this.resolvePath(filepath);
    await this.assertRealpathContained(absolutePath, filepath);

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
    const absolutePrefix = this.resolvePath(prefix);
    await this.assertRealpathContained(absolutePrefix, prefix);
    const pattern = `${fg.escapePath(prefix)}**`;
    return fg(pattern, {
      onlyFiles: true,
      absolute: false,
      cwd: this.baseDir,
      followSymbolicLinks: false,
    });
  }

  async exists(filepath: string): Promise<boolean> {
    const absolutePath = this.resolvePath(filepath);
    await this.assertRealpathContained(absolutePath, filepath);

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
    await this.assertRealpathContained(absolutePath, filepath);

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
    await this.assertRealpathContained(absoluteSource, sourcePath);
    await this.assertRealpathContained(absoluteDest, destPath);

    // Ensure destination directory exists
    await fs.ensureDir(path.dirname(absoluteDest));
    await this.assertRealpathContained(absoluteDest, destPath);

    await fs.copyFile(absoluteSource, absoluteDest);
  }

  /**
   * Move file within storage.
   * Optional method - implements IStorage.move().
   */
  async move(sourcePath: string, destPath: string): Promise<void> {
    const absoluteSource = this.resolvePath(sourcePath);
    const absoluteDest = this.resolvePath(destPath);
    await this.assertRealpathContained(absoluteSource, sourcePath);
    await this.assertRealpathContained(absoluteDest, destPath);

    // Ensure destination directory exists
    await fs.ensureDir(path.dirname(absoluteDest));
    await this.assertRealpathContained(absoluteDest, destPath);

    await fs.move(absoluteSource, absoluteDest, { overwrite: true });
  }

  /**
   * List files with metadata.
   * Optional method - implements IStorage.listWithMetadata().
   */
  async listWithMetadata(prefix: string): Promise<StorageMetadata[]> {
    const absolutePrefix = this.resolvePath(prefix);
    await this.assertRealpathContained(absolutePrefix, prefix);
    // List files with a given prefix in their name
    const pattern = `${fg.escapePath(prefix)}**`;
    const files = await fg(pattern, {
      onlyFiles: true,
      absolute: true,
      cwd: this.baseDir,
      stats: true,
      followSymbolicLinks: false,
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

export { FilesystemStorageAdapter as FSStorage };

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
