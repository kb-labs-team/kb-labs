import { posix as pathPosix } from 'node:path';
import { parseJsonc } from '@kb-labs/sdk';
import {
  CACHE_KEYS,
  CACHE_TTLS,
  QUALITY_SCAN_LIMITS,
  type FileRole,
  type QualityPolicy,
} from '../contracts/index.js';
import { isPermissionOrProtectedError, toPosixPath } from '../utils/index.js';
import {
  classifyFileRole,
  detectLanguage,
  isHardSkippedPath,
  scanBufferMetrics,
} from './buffer-metrics.js';
import {
  extractPolyglotImports,
  matchZoneForPath,
  type DiscoveredPackageInfo,
  type ExtractedImport,
} from './polyglot-imports.js';
import type { QualityExecutionEnv } from './runtime-io.js';

export {
  isHardSkippedPath,
  detectLanguage,
  classifyFileRole,
  scanBufferMetrics,
  type LineMetricsResult,
} from './buffer-metrics.js';

export interface ScannedWorkspaceFile {
  path: string;
  language: string;
  role: FileRole;
  zoneId: string;
  zoneLabel: string;
  packageName?: string;
  size: number;
  mtime: number;
  codeLines: number;
  commentLines: number;
  blankLines: number;
  maxIndent: number;
  p95Indent: number;
  deepLinesCount: number;
  imports: ExtractedImport[];
}

export interface WorkspaceScanResult {
  isGitRepo: boolean;
  files: ScannedWorkspaceFile[];
  packages: DiscoveredPackageInfo[];
  skippedProtectedFiles: number;
  truncatedFileScan: boolean;
}

interface CachedFileStatEntry {
  mtime: number;
  size: number;
  codeLines: number;
  commentLines: number;
  blankLines: number;
  maxIndent: number;
  p95Indent: number;
  deepLinesCount: number;
  imports: ExtractedImport[];
}

interface CachedFileIndexPayload {
  version: 1;
  entries: Record<string, CachedFileStatEntry>;
}

async function enumerateGitFiles(
  env: QualityExecutionEnv,
): Promise<{ isGitRepo: boolean; paths: string[] }> {
  try {
    const check = await env.shell.exec('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: env.cwd,
      timeout: 5_000,
    });
    if (!check.ok || check.stdout.trim() !== 'true') {
      return { isGitRepo: false, paths: [] };
    }
  } catch {
    return { isGitRepo: false, paths: [] };
  }

  const fileSet = new Set<string>();

  const stagedRes = await env.shell.exec('git', ['ls-files', '-z', '--stage'], {
    cwd: env.cwd,
    maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
    timeout: 15_000,
  });
  if (stagedRes.ok && stagedRes.stdout) {
    for (const record of stagedRes.stdout.split('\0')) {
      if (!record) {
        continue;
      }
      const tabIdx = record.indexOf('\t');
      if (tabIdx === -1) {
        continue;
      }
      const meta = record.slice(0, tabIdx);
      const mode = meta.split(' ')[0];
      if (mode === '160000') {
        continue;
      }
      const relPath = toPosixPath(record.slice(tabIdx + 1));
      if (relPath && !isHardSkippedPath(relPath)) {
        fileSet.add(relPath);
      }
    }
  }

  const untrackedRes = await env.shell.exec('git', ['ls-files', '-z', '--others', '--exclude-standard'], {
    cwd: env.cwd,
    maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
    timeout: 15_000,
  });
  if (untrackedRes.ok && untrackedRes.stdout) {
    for (const rawPath of untrackedRes.stdout.split('\0')) {
      const relPath = toPosixPath(rawPath);
      if (relPath && !isHardSkippedPath(relPath)) {
        fileSet.add(relPath);
      }
    }
  }

  return {
    isGitRepo: true,
    paths: [...fileSet].sort((a, b) => a.localeCompare(b)),
  };
}

async function enumerateFsWalkFiles(
  env: QualityExecutionEnv,
): Promise<{ paths: string[]; skippedProtected: number; truncated: boolean }> {
  const paths: string[] = [];
  let skippedProtected = 0;
  let truncated = false;
  const queue: string[] = ['.'];

  while (queue.length > 0) {
    const dir = queue.shift()!;
    let entries: Array<{ name: string; isFile: boolean; isDirectory: boolean }>;
    try {
      entries = await env.fs.readdirWithStats(dir);
    } catch (err) {
      if (isPermissionOrProtectedError(err)) {
        skippedProtected += 1;
      }
      continue;
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const relPath = dir === '.' ? entry.name : `${dir}/${entry.name}`;
      const normalized = toPosixPath(relPath);
      if (isHardSkippedPath(normalized)) {
        continue;
      }
      if (entry.isDirectory) {
        queue.push(normalized);
      } else if (entry.isFile) {
        paths.push(normalized);
        if (paths.length >= QUALITY_SCAN_LIMITS.MAX_FILES) {
          truncated = true;
          return { paths: paths.sort((a, b) => a.localeCompare(b)), skippedProtected, truncated };
        }
      }
    }
  }

  return {
    paths: paths.sort((a, b) => a.localeCompare(b)),
    skippedProtected,
    truncated,
  };
}

async function discoverWorkspacePackages(
  env: QualityExecutionEnv,
  candidatePaths: string[],
): Promise<DiscoveredPackageInfo[]> {
  const manifestPaths = candidatePaths.filter((p) => {
    const base = pathPosix.basename(p);
    return base === 'package.json' || base === 'go.mod' || base === 'Cargo.toml' || base === 'pyproject.toml';
  });

  const packages: DiscoveredPackageInfo[] = [];

  for (const manifestPath of manifestPaths) {
    const base = pathPosix.basename(manifestPath);
    const rawDir = pathPosix.dirname(manifestPath);
    const dir = rawDir === '.' ? '' : rawDir;
    try {
      const content = await env.fs.readFile(manifestPath, 'utf-8');
      if (base === 'package.json') {
        const parsed = parseJsonc(content) as Record<string, unknown>;
        if (parsed && typeof parsed.name === 'string' && parsed.name.trim().length > 0) {
          packages.push({ name: parsed.name.trim(), dir, kind: 'npm' });
        }
      } else if (base === 'go.mod') {
        const m = /^module\s+(\S+)/m.exec(content);
        if (m?.[1]) {
          packages.push({ name: m[1].trim(), dir, kind: 'go' });
        }
      } else if (base === 'Cargo.toml') {
        const pkgSection = /\[package\]([\s\S]*?)(?:\n\[|$)/.exec(content);
        const nameMatch = pkgSection?.[1] ? /^\s*name\s*=\s*["']([^"']+)["']/m.exec(pkgSection[1]) : null;
        if (nameMatch?.[1]) {
          packages.push({ name: nameMatch[1].trim(), dir, kind: 'cargo' });
        }
      } else if (base === 'pyproject.toml') {
        const projSection = /\[project\]([\s\S]*?)(?:\n\[|$)/.exec(content);
        const nameMatch = projSection?.[1] ? /^\s*name\s*=\s*["']([^"']+)["']/m.exec(projSection[1]) : null;
        if (nameMatch?.[1]) {
          packages.push({ name: nameMatch[1].trim(), dir, kind: 'python' });
        }
      }
    } catch {
      // Ignore unreadable or malformed package manifests
    }
  }

  return packages.sort((a, b) => b.dir.length - a.dir.length || a.name.localeCompare(b.name));
}

const IMPORT_EXTRACTION_LANGUAGES = new Set(['TypeScript', 'JavaScript', 'Go', 'Python', 'Rust']);

export async function scanWorkspaceFiles(
  env: QualityExecutionEnv,
  policy: QualityPolicy,
): Promise<WorkspaceScanResult> {
  const gitEnum = await enumerateGitFiles(env);
  let candidatePaths: string[];
  let skippedProtectedFiles = 0;
  let truncatedFileScan = false;

  if (gitEnum.isGitRepo) {
    if (gitEnum.paths.length > QUALITY_SCAN_LIMITS.MAX_FILES) {
      candidatePaths = gitEnum.paths.slice(0, QUALITY_SCAN_LIMITS.MAX_FILES);
      truncatedFileScan = true;
    } else {
      candidatePaths = gitEnum.paths;
    }
  } else {
    const fsWalk = await enumerateFsWalkFiles(env);
    candidatePaths = fsWalk.paths;
    skippedProtectedFiles += fsWalk.skippedProtected;
    truncatedFileScan = fsWalk.truncated;
  }

  const packages = await discoverWorkspacePackages(env, candidatePaths);
  const nonRootPackages = packages.filter((p) => p.dir !== '');
  const rootPackage = packages.find((p) => p.dir === '');

  const resolveOwningPackage = (relPath: string): string | undefined => {
    for (const pkg of nonRootPackages) {
      if (relPath === pkg.dir || relPath.startsWith(`${pkg.dir}/`)) {
        return pkg.name;
      }
    }
    return rootPackage?.name;
  };

  let cachedIndex: Record<string, CachedFileStatEntry> = {};
  try {
    const rawCache = await env.cache?.get<CachedFileIndexPayload>(CACHE_KEYS.FILE_INDEX);
    if (rawCache && rawCache.version === 1 && rawCache.entries && typeof rawCache.entries === 'object') {
      cachedIndex = rawCache.entries;
    }
  } catch {
    cachedIndex = {};
  }

  const nextIndex: Record<string, CachedFileStatEntry> = {};
  const scannedFiles: ScannedWorkspaceFile[] = [];
  const concurrency = QUALITY_SCAN_LIMITS.FILE_READ_CONCURRENCY;

  for (let offset = 0; offset < candidatePaths.length; offset += concurrency) {
    const batch = candidatePaths.slice(offset, offset + concurrency);
    const batchResults = await Promise.all(
      batch.map(async (relPath): Promise<ScannedWorkspaceFile | 'protected' | null> => {
        const language = detectLanguage(relPath);
        const role = classifyFileRole(relPath, language, policy.classification);

        let stat: Awaited<ReturnType<QualityExecutionEnv['fs']['stat']>>;
        try {
          stat = await env.fs.stat(relPath);
        } catch (err) {
          if (isPermissionOrProtectedError(err)) {
            return 'protected';
          }
          return null;
        }

        if (!stat.isFile() || stat.size > QUALITY_SCAN_LIMITS.MAX_FILE_BYTES || role === 'ignored') {
          return null;
        }

        const zone = matchZoneForPath(relPath, policy.zones);
        const packageName = resolveOwningPackage(relPath);
        const cached = cachedIndex[relPath];

        if (cached && cached.mtime === stat.mtime && cached.size === stat.size) {
          nextIndex[relPath] = cached;
          return {
            path: relPath,
            language,
            role,
            zoneId: zone.id,
            zoneLabel: zone.label,
            ...(packageName ? { packageName } : {}),
            size: stat.size,
            mtime: stat.mtime,
            codeLines: cached.codeLines,
            commentLines: cached.commentLines,
            blankLines: cached.blankLines,
            maxIndent: cached.maxIndent,
            p95Indent: cached.p95Indent,
            deepLinesCount: cached.deepLinesCount,
            imports: cached.imports,
          };
        }

        let buf: Uint8Array;
        try {
          buf = await env.fs.readFileBuffer(relPath);
        } catch (err) {
          if (isPermissionOrProtectedError(err)) {
            return 'protected';
          }
          return null;
        }

        const metrics = scanBufferMetrics(buf, language);
        if (metrics.isBinary) {
          return null;
        }

        const imports =
          (role === 'prod' || role === 'test') &&
          IMPORT_EXTRACTION_LANGUAGES.has(language) &&
          metrics.decodedText !== undefined
            ? extractPolyglotImports(metrics.decodedText, language)
            : [];

        const cacheEntry: CachedFileStatEntry = {
          mtime: stat.mtime,
          size: stat.size,
          codeLines: metrics.codeLines,
          commentLines: metrics.commentLines,
          blankLines: metrics.blankLines,
          maxIndent: metrics.maxIndent,
          p95Indent: metrics.p95Indent,
          deepLinesCount: metrics.deepLinesCount,
          imports,
        };
        nextIndex[relPath] = cacheEntry;

        return {
          path: relPath,
          language,
          role,
          zoneId: zone.id,
          zoneLabel: zone.label,
          ...(packageName ? { packageName } : {}),
          size: stat.size,
          mtime: stat.mtime,
          codeLines: metrics.codeLines,
          commentLines: metrics.commentLines,
          blankLines: metrics.blankLines,
          maxIndent: metrics.maxIndent,
          p95Indent: metrics.p95Indent,
          deepLinesCount: metrics.deepLinesCount,
          imports,
        };
      }),
    );

    for (const item of batchResults) {
      if (item === 'protected') {
        skippedProtectedFiles += 1;
      } else if (item !== null) {
        scannedFiles.push(item);
      }
    }
  }

  scannedFiles.sort((a, b) => a.path.localeCompare(b.path));

  try {
    await env.cache?.set<CachedFileIndexPayload>(
      CACHE_KEYS.FILE_INDEX,
      { version: 1, entries: nextIndex },
      CACHE_TTLS.FILE_INDEX_MS,
    );
  } catch {
    // Non-fatal cache write failure
  }

  return {
    isGitRepo: gitEnum.isGitRepo,
    files: scannedFiles,
    packages,
    skippedProtectedFiles,
    truncatedFileScan,
  };
}
