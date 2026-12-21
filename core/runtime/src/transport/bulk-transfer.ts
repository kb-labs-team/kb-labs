/**
 * @module @kb-labs/core-runtime/transport/bulk-transfer
 * Smart IPC transfer: inline for small payloads, temp files for large payloads.
 *
 * Problem:
 * - Unix Socket IPC has backpressure issues with large JSON payloads (>100KB)
 * - Serializing 50 vectors × 1536 floats causes 120s+ timeout
 *
 * Solution:
 * - Small payloads (< 1MB): inline JSON through IPC
 * - Large payloads (> 1MB): write to temp file, send only file ID through IPC
 *
 * Performance:
 * - Inline: ~1ms IPC overhead
 * - Temp file: ~50ms write + 1ms IPC + 30ms read = ~81ms total
 * - Qdrant upsert: 77ms
 * - Total: ~158ms per batch (vs 120s+ timeout)
 */

import { writeFile, readFile, unlink, lstat, realpath, mkdir, chmod } from 'fs/promises';
import { unlinkSync, mkdirSync, chmodSync, lstatSync } from 'fs';
import { randomBytes } from 'crypto';
import { tmpdir } from 'os';
import { basename, dirname, join, resolve } from 'path';

const BULK_FILENAME_RE = /^bulk-[0-9]+-[a-z0-9]{8,64}\.json$/;

function getPrivateBulkTempDirSync(): string {
  const uid = typeof process.getuid === 'function' ? process.getuid() : 'local';
  const dir = join(tmpdir(), `kb-bulk-${uid}`);
  try {
    const existing = lstatSync(dir);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`Unsafe bulk transfer directory: ${dir}`);
    }
    if (typeof process.getuid === 'function' && existing.uid !== process.getuid()) {
      throw new Error(`Bulk transfer directory owned by unexpected uid: ${dir}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw error;
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  chmodSync(dir, 0o700);
  return dir;
}

async function ensurePrivateBulkTempDir(dir?: string): Promise<string> {
  const target = dir ? resolve(dir) : getPrivateBulkTempDirSync();
  try {
    const existing = await lstat(target);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error(`Unsafe bulk transfer directory: ${target}`);
    }
    if (typeof process.getuid === 'function' && existing.uid !== process.getuid()) {
      throw new Error(`Bulk transfer directory owned by unexpected uid: ${target}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      throw error;
    }
    await mkdir(target, { recursive: true, mode: 0o700 });
  }
  if (process.platform !== 'win32') {
    await chmod(target, 0o700);
  }
  return target;
}

/**
 * Transfer protocol: inline JSON or temp file reference
 */
export interface BulkTransfer {
  type: 'inline' | 'file';
  payload: string; // JSON string if inline, absolute temp file path if file
}

/**
 * Configuration for bulk transfer behavior
 */
export interface BulkTransferOptions {
  /** Threshold: payloads larger than this use temp files (default: 1MB) */
  maxInlineSize: number;
  /** Directory for temp files (default: per-UID 0700 subdir under os.tmpdir()) */
  tempDir: string;
}

export interface BulkTransferDeserializeOptions {
  /** Trusted directory from which `type: 'file'` transfers may be read and unlinked. */
  allowedDir?: string;
}

/**
 * Helper for smart IPC transfer with automatic inline/file decision
 */
export class BulkTransferHelper {
  /** Map of temp file IDs to file paths (for cleanup) */
  private static tempFiles = new Map<string, string>();

  /** Default max inline threshold (1MB) */
  private static defaultMaxInlineSize = 1_000_000;

  static getDefaultTempDir(): string {
    return getPrivateBulkTempDirSync();
  }

  /**
   * Serialize data: inline for small, temp file for large
   */
  static async serialize<T>(
    data: T,
    options: Partial<BulkTransferOptions> = {}
  ): Promise<BulkTransfer> {
    const maxInlineSize = options.maxInlineSize ?? this.defaultMaxInlineSize;
    const json = JSON.stringify(data);

    // Small payload: use inline IPC (fast path)
    if (json.length < maxInlineSize) {
      return { type: 'inline', payload: json };
    }

    // Large payload: write to private 0700 dir with 0600 mode and random name
    const tempDir = await ensurePrivateBulkTempDir(options.tempDir);
    const tempId = `bulk-${Date.now()}-${randomBytes(16).toString('hex')}`;
    const tempPath = join(tempDir, `${tempId}.json`);

    await writeFile(tempPath, json, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    this.tempFiles.set(tempPath, tempPath);

    return { type: 'file', payload: tempPath };
  }

  /**
   * Deserialize from inline JSON or validated temp file inside allowedDir
   */
  static async deserialize<T>(
    transfer: BulkTransfer,
    options: BulkTransferDeserializeOptions = {},
  ): Promise<T> {
    if (transfer.type === 'inline') {
      return JSON.parse(transfer.payload);
    }

    const tempPath = transfer.payload;
    if (typeof tempPath !== 'string' || tempPath.length === 0 || tempPath.includes('\0')) {
      throw new Error('Invalid bulk transfer file path');
    }

    const name = basename(tempPath);
    if (!BULK_FILENAME_RE.test(name)) {
      throw new Error('Rejected bulk transfer with disallowed filename');
    }

    const allowedDir = options.allowedDir ? resolve(options.allowedDir) : getPrivateBulkTempDirSync();
    const allowedDirStat = await lstat(allowedDir);
    if (allowedDirStat.isSymbolicLink() || !allowedDirStat.isDirectory()) {
      throw new Error('Unsafe bulk transfer directory');
    }
    const allowedRoot = await realpath(allowedDir);

    const candidate = resolve(tempPath);
    if (dirname(candidate) !== allowedDir && dirname(candidate) !== allowedRoot) {
      throw new Error('Rejected bulk transfer outside allowed temp directory');
    }

    const fileStat = await lstat(candidate);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new Error('Rejected non-regular or symlinked bulk transfer file');
    }
    if (typeof process.getuid === 'function' && fileStat.uid !== process.getuid()) {
      throw new Error('Rejected bulk transfer file owned by another user');
    }

    const realCandidate = await realpath(candidate);
    if (dirname(realCandidate) !== allowedRoot || basename(realCandidate) !== name) {
      throw new Error('Rejected bulk transfer symlink escape');
    }

    try {
      const json = await readFile(realCandidate, 'utf8');
      return JSON.parse(json);
    } finally {
      await unlink(realCandidate).catch(() => {
        // Ignore errors (file might already be deleted)
      });
      this.tempFiles.delete(tempPath);
      this.tempFiles.delete(realCandidate);
    }
  }

  /**
   * Check if object is a BulkTransfer
   */
  static isBulkTransfer(obj: unknown): obj is BulkTransfer {
    return (
      typeof obj === 'object' &&
      obj !== null &&
      'type' in obj &&
      'payload' in obj &&
      (obj.type === 'inline' || obj.type === 'file')
    );
  }

  /**
   * Cleanup all temp files (call on process exit)
   */
  static async cleanup(): Promise<void> {
    const cleanupPromises = Array.from(this.tempFiles.values()).map((path) =>
      unlink(path).catch(() => {
        // Ignore errors
      })
    );
    await Promise.all(cleanupPromises);
    this.tempFiles.clear();
  }

  /**
   * Get statistics about temp files
   */
  static getStats(): { tempFilesCount: number; tempFilePaths: string[] } {
    return {
      tempFilesCount: this.tempFiles.size,
      tempFilePaths: Array.from(this.tempFiles.values()),
    };
  }

  static registerSignalHandlers(): void {
    process.on('SIGINT', async () => {
      await BulkTransferHelper.cleanup();
      process.exit(0);
    });

    process.on('SIGTERM', async () => {
      await BulkTransferHelper.cleanup();
      process.exit(0);
    });
  }
}

// Sync fallback cleanup on normal exit (no async, no logging)
process.on('exit', () => {
  for (const path of BulkTransferHelper.getStats().tempFilePaths) {
    try {
      unlinkSync(path);
    } catch {
      // ignore
    }
  }
});
