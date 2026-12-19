/**
 * @module @kb-labs/plugin-execution-factory/backends/worker-pool/plugin-fingerprint
 *
 * Computes a fast build fingerprint for a plugin's compiled JS output so warm
 * worker processes are recycled when a local plugin is rebuilt on disk.
 */

import { createHash } from 'node:crypto';
import { readdir, stat } from 'node:fs/promises';
import * as path from 'node:path';

const MAX_SCAN_DEPTH = 6;
const MAX_SCAN_FILES = 512;
const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

async function collectJsFiles(
  dir: string,
  rootDir: string,
  depth: number,
  out: string[],
): Promise<void> {
  if (depth > MAX_SCAN_DEPTH || out.length >= MAX_SCAN_FILES) {
    return;
  }

  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of entries) {
    if (out.length >= MAX_SCAN_FILES) {
      return;
    }
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) {
      continue;
    }

    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectJsFiles(fullPath, rootDir, depth + 1, out);
    } else if (entry.isFile() && JS_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(path.relative(rootDir, fullPath));
    }
  }
}

/**
 * Compute a lightweight fingerprint covering a plugin's `dist/` JS outputs
 * (including nested chunk files). Falls back to `handlerRef` if `dist/` does
 * not exist. Returns `undefined` when no readable JS files are found.
 */
export async function computePluginBuildFingerprint(
  pluginRoot: string,
  handlerRef?: string,
): Promise<string | undefined> {
  if (!pluginRoot) {
    return undefined;
  }

  const distDir = path.join(pluginRoot, 'dist');
  let baseDir = distDir;
  const relFiles: string[] = [];

  await collectJsFiles(distDir, distDir, 0, relFiles);

  if (relFiles.length === 0 && handlerRef) {
    const cleanRef = handlerRef.split('#')[0] ?? '';
    if (cleanRef) {
      baseDir = pluginRoot;
      const entryPath = path.resolve(pluginRoot, cleanRef);
      try {
        const entryStat = await stat(entryPath, { bigint: true });
        if (entryStat.isFile()) {
          return createHash('sha1')
            .update(`${path.relative(baseDir, entryPath)}:${entryStat.size}:${entryStat.mtimeNs}:${entryStat.ino}\n`)
            .digest('hex')
            .slice(0, 16);
        }
      } catch {
        return undefined;
      }
    }
  }

  if (relFiles.length === 0) {
    return undefined;
  }

  relFiles.sort();
  const hash = createHash('sha1');
  let hashedCount = 0;

  for (const rel of relFiles) {
    try {
      const fileStat = await stat(path.join(baseDir, rel), { bigint: true });
      hash.update(`${rel}:${fileStat.size}:${fileStat.mtimeNs}:${fileStat.ino}\n`);
      hashedCount++;
    } catch {
      // File removed mid-scan; remaining entries still distinguish rebuilds.
    }
  }

  return hashedCount > 0 ? hash.digest('hex').slice(0, 16) : undefined;
}
