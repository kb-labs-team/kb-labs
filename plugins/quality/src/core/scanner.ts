import { createHash } from 'node:crypto';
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
  isKnownBinaryPath,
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
  isKnownBinaryPath,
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
  workspaceFingerprint: string;
}

interface CachedBlobMetricsEntry {
  size: number;
  codeLines: number;
  commentLines: number;
  blankLines: number;
  maxIndent: number;
  p95Indent: number;
  deepLinesCount: number;
  imports: ExtractedImport[];
}

interface CachedFileStatEntry extends CachedBlobMetricsEntry {
  mtime: number;
}

interface CachedFileIndexPayloadV2 {
  version: 2;
  blobs: Record<string, CachedBlobMetricsEntry>;
  entries: Record<string, CachedFileStatEntry>;
}

const MAX_MEMORY_BLOB_ENTRIES = 60_000;
const memoryBlobMetricsByCwd = new Map<string, CachedBlobMetricsEntry>();
const memoryManifestByCwdBlob = new Map<string, DiscoveredPackageInfo | null>();

function setMemoryBlobEntry(key: string, entry: CachedBlobMetricsEntry): void {
  if (memoryBlobMetricsByCwd.size >= MAX_MEMORY_BLOB_ENTRIES) {
    const oldest = memoryBlobMetricsByCwd.keys().next().value;
    if (oldest !== undefined) {
      memoryBlobMetricsByCwd.delete(oldest);
    }
  }
  memoryBlobMetricsByCwd.set(key, entry);
}

interface GitEnumerationResult {
  isGitRepo: boolean;
  paths: string[];
  cleanBlobByPath: Map<string, string>;
}

async function enumerateGitFiles(env: QualityExecutionEnv): Promise<GitEnumerationResult> {
  try {
    const check = await env.shell.exec('git', ['rev-parse', '--is-inside-work-tree'], {
      cwd: env.cwd,
      timeout: 5_000,
    });
    if (!check.ok || check.stdout.trim() !== 'true') {
      return { isGitRepo: false, paths: [], cleanBlobByPath: new Map() };
    }
  } catch {
    return { isGitRepo: false, paths: [], cleanBlobByPath: new Map() };
  }

  const [stagedRes, untrackedRes, diffFilesRes] = await Promise.all([
    env.shell.exec('git', ['ls-files', '-z', '--stage'], {
      cwd: env.cwd,
      maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
      timeout: 15_000,
    }),
    env.shell.exec('git', ['ls-files', '-z', '--others', '--exclude-standard'], {
      cwd: env.cwd,
      maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
      timeout: 15_000,
    }),
    env.shell
      .exec('git', ['diff-files', '--name-only', '-z'], {
        cwd: env.cwd,
        maxOutputBytes: QUALITY_SCAN_LIMITS.GIT_SHELL_MAX_OUTPUT_BYTES,
        timeout: 15_000,
      })
      .catch(() => null),
  ]);

  const dirtySet = new Set<string>();
  const canTrustCleanBlobs = Boolean(diffFilesRes?.ok);
  if (diffFilesRes?.ok && diffFilesRes.stdout) {
    for (const rawDirty of diffFilesRes.stdout.split('\0')) {
      const rel = toPosixPath(rawDirty);
      if (rel) {
        dirtySet.add(rel);
      }
    }
  }

  const fileSet = new Set<string>();
  const cleanBlobByPath = new Map<string, string>();

  if (stagedRes.ok && stagedRes.stdout) {
    for (const record of stagedRes.stdout.split('\0')) {
      if (!record) {
        continue;
      }
      const tabIdx = record.indexOf('\t');
      if (tabIdx === -1) {
        continue;
      }
      const metaParts = record.slice(0, tabIdx).trim().split(/\s+/);
      const mode = metaParts[0];
      const blobSha = metaParts[1];
      if (mode === '160000') {
        continue;
      }
      const relPath = toPosixPath(record.slice(tabIdx + 1));
      if (relPath && !isHardSkippedPath(relPath)) {
        fileSet.add(relPath);
        if (canTrustCleanBlobs && blobSha && !dirtySet.has(relPath)) {
          cleanBlobByPath.set(relPath, blobSha);
        }
      }
    }
  }

  if (untrackedRes.ok && untrackedRes.stdout) {
    for (const rawPath of untrackedRes.stdout.split('\0')) {
      const relPath = toPosixPath(rawPath);
      if (relPath && !isHardSkippedPath(relPath)) {
        fileSet.add(relPath);
        cleanBlobByPath.delete(relPath);
      }
    }
  }

  return {
    isGitRepo: true,
    paths: [...fileSet].sort((a, b) => a.localeCompare(b)),
    cleanBlobByPath,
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

function parsePackageManifestContent(
  manifestPath: string,
  content: string,
): DiscoveredPackageInfo | null {
  const base = pathPosix.basename(manifestPath);
  const rawDir = pathPosix.dirname(manifestPath);
  const dir = rawDir === '.' ? '' : rawDir;

  if (base === 'package.json') {
    const parsed = parseJsonc(content) as Record<string, unknown>;
    if (parsed && typeof parsed.name === 'string' && parsed.name.trim().length > 0) {
      return { name: parsed.name.trim(), dir, kind: 'npm' };
    }
    return null;
  }
  if (base === 'go.mod') {
    const m = /^module\s+(\S+)/m.exec(content);
    return m?.[1] ? { name: m[1].trim(), dir, kind: 'go' } : null;
  }
  if (base === 'Cargo.toml') {
    const pkgSection = /\[package\]([\s\S]*?)(?:\n\[|$)/.exec(content);
    const nameMatch = pkgSection?.[1] ? /^\s*name\s*=\s*["']([^"']+)["']/m.exec(pkgSection[1]) : null;
    return nameMatch?.[1] ? { name: nameMatch[1].trim(), dir, kind: 'cargo' } : null;
  }
  if (base === 'pyproject.toml') {
    const projSection = /\[project\]([\s\S]*?)(?:\n\[|$)/.exec(content);
    const nameMatch = projSection?.[1] ? /^\s*name\s*=\s*["']([^"']+)["']/m.exec(projSection[1]) : null;
    return nameMatch?.[1] ? { name: nameMatch[1].trim(), dir, kind: 'python' } : null;
  }
  return null;
}

async function discoverWorkspacePackages(
  env: QualityExecutionEnv,
  candidatePaths: string[],
  cleanBlobByPath: Map<string, string>,
): Promise<DiscoveredPackageInfo[]> {
  const manifestPaths = candidatePaths.filter((p) => {
    const base = pathPosix.basename(p);
    return base === 'package.json' || base === 'go.mod' || base === 'Cargo.toml' || base === 'pyproject.toml';
  });

  const packages: DiscoveredPackageInfo[] = [];
  const batchSize = 64;

  for (let offset = 0; offset < manifestPaths.length; offset += batchSize) {
    const batch = manifestPaths.slice(offset, offset + batchSize);
    const resolvedBatch = await Promise.all(
      batch.map(async (manifestPath): Promise<DiscoveredPackageInfo | null> => {
        const cleanBlob = cleanBlobByPath.get(manifestPath);
        const cacheKey = cleanBlob ? `${env.cwd}\0${manifestPath}\0${cleanBlob}` : undefined;
        if (cacheKey && memoryManifestByCwdBlob.has(cacheKey)) {
          return memoryManifestByCwdBlob.get(cacheKey) ?? null;
        }
        try {
          const content = await env.fs.readFile(manifestPath, 'utf-8');
          const info = parsePackageManifestContent(manifestPath, content);
          if (cacheKey) {
            if (memoryManifestByCwdBlob.size > 5_000) {
              memoryManifestByCwdBlob.clear();
            }
            memoryManifestByCwdBlob.set(cacheKey, info);
          }
          return info;
        } catch {
          return null;
        }
      }),
    );

    for (const item of resolvedBatch) {
      if (item) {
        packages.push(item);
      }
    }
  }

  return packages.sort((a, b) => b.dir.length - a.dir.length || a.name.localeCompare(b.name));
}

type CompactBlobTuple =
  | [number, number, number, number, number, number, number]
  | [number, number, number, number, number, number, number, Array<[string, number]>];

type CompactStatTuple =
  | [number, number, number, number, number, number, number, number]
  | [number, number, number, number, number, number, number, number, Array<[string, number]>];

interface CachedFileIndexManifestV3 {
  version: 3;
  shardCount: number;
  inlineBlobs?: Record<string, CompactBlobTuple>;
  entries: Record<string, CompactStatTuple>;
}

const FILE_INDEX_SHARD_COUNT = 8;
const INLINE_BLOB_THRESHOLD = 1_200;

function encodeBlobEntry(e: CachedBlobMetricsEntry): CompactBlobTuple {
  if (e.imports.length === 0) {
    return [e.size, e.codeLines, e.commentLines, e.blankLines, e.maxIndent, e.p95Indent, e.deepLinesCount];
  }
  return [
    e.size,
    e.codeLines,
    e.commentLines,
    e.blankLines,
    e.maxIndent,
    e.p95Indent,
    e.deepLinesCount,
    e.imports.map((imp) => [imp.specifier, imp.line]),
  ];
}

function decodeBlobEntry(t: CompactBlobTuple): CachedBlobMetricsEntry {
  const rawImports = t[7];
  return {
    size: t[0],
    codeLines: t[1],
    commentLines: t[2],
    blankLines: t[3],
    maxIndent: t[4],
    p95Indent: t[5],
    deepLinesCount: t[6],
    imports: rawImports ? rawImports.map(([specifier, line]) => ({ specifier, line })) : [],
  };
}

function encodeStatEntry(e: CachedFileStatEntry): CompactStatTuple {
  if (e.imports.length === 0) {
    return [e.mtime, e.size, e.codeLines, e.commentLines, e.blankLines, e.maxIndent, e.p95Indent, e.deepLinesCount];
  }
  return [
    e.mtime,
    e.size,
    e.codeLines,
    e.commentLines,
    e.blankLines,
    e.maxIndent,
    e.p95Indent,
    e.deepLinesCount,
    e.imports.map((imp) => [imp.specifier, imp.line]),
  ];
}

function decodeStatEntry(t: CompactStatTuple): CachedFileStatEntry {
  const rawImports = t[8];
  return {
    mtime: t[0],
    size: t[1],
    codeLines: t[2],
    commentLines: t[3],
    blankLines: t[4],
    maxIndent: t[5],
    p95Indent: t[6],
    deepLinesCount: t[7],
    imports: rawImports ? rawImports.map(([specifier, line]) => ({ specifier, line })) : [],
  };
}

function shardIndexForBlob(blobSha: string): number {
  return (blobSha.charCodeAt(0) || 0) & (FILE_INDEX_SHARD_COUNT - 1);
}

async function loadCachedFileIndex(
  env: QualityExecutionEnv,
): Promise<{ blobs: Record<string, CachedBlobMetricsEntry>; entries: Record<string, CachedFileStatEntry> }> {
  const blobs: Record<string, CachedBlobMetricsEntry> = {};
  const entries: Record<string, CachedFileStatEntry> = {};
  if (!env.cache) {
    return { blobs, entries };
  }
  try {
    const manifest = await env.cache.get<CachedFileIndexManifestV3 | CachedFileIndexPayloadV2>(CACHE_KEYS.FILE_INDEX);
    if (!manifest) {
      return { blobs, entries };
    }
    if (manifest.version === 2) {
      return {
        blobs: manifest.blobs && typeof manifest.blobs === 'object' ? manifest.blobs : {},
        entries: manifest.entries && typeof manifest.entries === 'object' ? manifest.entries : {},
      };
    }
    if (manifest.version === 3) {
      if (manifest.entries && typeof manifest.entries === 'object') {
        for (const [relPath, tuple] of Object.entries(manifest.entries)) {
          if (Array.isArray(tuple)) {
            entries[relPath] = decodeStatEntry(tuple);
          }
        }
      }
      if (manifest.inlineBlobs && typeof manifest.inlineBlobs === 'object') {
        for (const [sha, tuple] of Object.entries(manifest.inlineBlobs)) {
          if (Array.isArray(tuple)) {
            blobs[sha] = decodeBlobEntry(tuple);
          }
        }
      } else if (manifest.shardCount > 0) {
        const shards = await Promise.all(
          Array.from({ length: manifest.shardCount }, (_, idx) =>
            env.cache!
              .get<Record<string, CompactBlobTuple>>(`${CACHE_KEYS.FILE_INDEX}:s:${idx}`)
              .catch(() => null),
          ),
        );
        for (const shard of shards) {
          if (!shard || typeof shard !== 'object') {
            continue;
          }
          for (const [sha, tuple] of Object.entries(shard)) {
            if (Array.isArray(tuple)) {
              blobs[sha] = decodeBlobEntry(tuple);
            }
          }
        }
      }
    }
  } catch {
    // Ignore cache deserialization failures
  }
  return { blobs, entries };
}

async function persistCachedFileIndex(
  env: QualityExecutionEnv,
  nextBlobs: Record<string, CachedBlobMetricsEntry>,
  nextStatEntries: Record<string, CachedFileStatEntry>,
): Promise<void> {
  if (!env.cache) {
    return;
  }
  const encodedStats: Record<string, CompactStatTuple> = {};
  for (const [relPath, entry] of Object.entries(nextStatEntries)) {
    encodedStats[relPath] = encodeStatEntry(entry);
  }
  const blobKeys = Object.keys(nextBlobs);
  if (blobKeys.length <= INLINE_BLOB_THRESHOLD) {
    const inlineBlobs: Record<string, CompactBlobTuple> = {};
    for (const sha of blobKeys) {
      inlineBlobs[sha] = encodeBlobEntry(nextBlobs[sha]!);
    }
    await env.cache.set<CachedFileIndexManifestV3>(
      CACHE_KEYS.FILE_INDEX,
      { version: 3, shardCount: 0, inlineBlobs, entries: encodedStats },
      CACHE_TTLS.FILE_INDEX_MS,
    );
    return;
  }

  const shards: Array<Record<string, CompactBlobTuple>> = Array.from(
    { length: FILE_INDEX_SHARD_COUNT },
    () => ({}),
  );
  for (const sha of blobKeys) {
    const idx = shardIndexForBlob(sha);
    shards[idx]![sha] = encodeBlobEntry(nextBlobs[sha]!);
  }
  await Promise.all([
    ...shards.map((shard, idx) =>
      env.cache!.set(`${CACHE_KEYS.FILE_INDEX}:s:${idx}`, shard, CACHE_TTLS.FILE_INDEX_MS),
    ),
    env.cache.set<CachedFileIndexManifestV3>(
      CACHE_KEYS.FILE_INDEX,
      { version: 3, shardCount: FILE_INDEX_SHARD_COUNT, entries: encodedStats },
      CACHE_TTLS.FILE_INDEX_MS,
    ),
  ]);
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

  const packages = await discoverWorkspacePackages(env, candidatePaths, gitEnum.cleanBlobByPath);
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

  const { blobs: cachedBlobs, entries: cachedStatEntries } = await loadCachedFileIndex(env);

  const nextBlobs: Record<string, CachedBlobMetricsEntry> = {};
  const nextStatEntries: Record<string, CachedFileStatEntry> = {};
  let cacheMutated = false;
  const scannedFiles: ScannedWorkspaceFile[] = [];
  const fingerprintParts: string[] = [];
  const concurrency = Math.max(QUALITY_SCAN_LIMITS.FILE_READ_CONCURRENCY, 128);

  // Pre-filter paths that never need disk I/O (known binaries & ignored globs)
  const workItems: Array<{
    relPath: string;
    language: string;
    role: FileRole;
    cleanBlobSha?: string;
  }> = [];

  for (const relPath of candidatePaths) {
    if (isKnownBinaryPath(relPath)) {
      continue;
    }
    const language = detectLanguage(relPath);
    const role = classifyFileRole(relPath, language, policy.classification);
    if (role === 'ignored') {
      continue;
    }
    const cleanBlobSha = gitEnum.cleanBlobByPath.get(relPath);
    workItems.push({
      relPath,
      language,
      role,
      ...(cleanBlobSha ? { cleanBlobSha } : {}),
    });
  }

  for (let offset = 0; offset < workItems.length; offset += concurrency) {
    const batch = workItems.slice(offset, offset + concurrency);
    const batchResults = await Promise.all(
      batch.map(
        async (
          item,
        ): Promise<{ file: ScannedWorkspaceFile; fpToken: string } | 'protected' | null> => {
          const { relPath, language, role, cleanBlobSha } = item;
          const zone = matchZoneForPath(relPath, policy.zones);
          const packageName = resolveOwningPackage(relPath);
          const shouldExtractImports =
            (role === 'prod' || role === 'test') && IMPORT_EXTRACTION_LANGUAGES.has(language);

          // Fast path 1: Clean Git-tracked file with immutable blobSha (ZERO fs.stat syscalls!)
          if (cleanBlobSha) {
            const memKey = `${env.cwd}\0${cleanBlobSha}`;
            const hit = memoryBlobMetricsByCwd.get(memKey) ?? cachedBlobs[cleanBlobSha];
            if (hit) {
              setMemoryBlobEntry(memKey, hit);
              nextBlobs[cleanBlobSha] = hit;
              return {
                fpToken: `${relPath}:${cleanBlobSha}`,
                file: {
                  path: relPath,
                  language,
                  role,
                  zoneId: zone.id,
                  zoneLabel: zone.label,
                  ...(packageName ? { packageName } : {}),
                  size: hit.size,
                  mtime: 0,
                  codeLines: hit.codeLines,
                  commentLines: hit.commentLines,
                  blankLines: hit.blankLines,
                  maxIndent: hit.maxIndent,
                  p95Indent: hit.p95Indent,
                  deepLinesCount: hit.deepLinesCount,
                  imports: hit.imports,
                },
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

            if (buf.byteLength > QUALITY_SCAN_LIMITS.MAX_FILE_BYTES) {
              return null;
            }

            const metrics = scanBufferMetrics(buf, language, {
              retainText: shouldExtractImports,
            });
            if (metrics.isBinary) {
              return null;
            }

            const imports =
              shouldExtractImports && metrics.decodedText !== undefined
                ? extractPolyglotImports(metrics.decodedText, language)
                : [];

            const blobEntry: CachedBlobMetricsEntry = {
              size: buf.byteLength,
              codeLines: metrics.codeLines,
              commentLines: metrics.commentLines,
              blankLines: metrics.blankLines,
              maxIndent: metrics.maxIndent,
              p95Indent: metrics.p95Indent,
              deepLinesCount: metrics.deepLinesCount,
              imports,
            };
            setMemoryBlobEntry(memKey, blobEntry);
            nextBlobs[cleanBlobSha] = blobEntry;
            cacheMutated = true;

            return {
              fpToken: `${relPath}:${cleanBlobSha}`,
              file: {
                path: relPath,
                language,
                role,
                zoneId: zone.id,
                zoneLabel: zone.label,
                ...(packageName ? { packageName } : {}),
                size: buf.byteLength,
                mtime: 0,
                codeLines: metrics.codeLines,
                commentLines: metrics.commentLines,
                blankLines: metrics.blankLines,
                maxIndent: metrics.maxIndent,
                p95Indent: metrics.p95Indent,
                deepLinesCount: metrics.deepLinesCount,
                imports,
              },
            };
          }

          // Path 2: Dirty, untracked, or non-Git working-tree file (stat mtime+size check)
          let stat: Awaited<ReturnType<QualityExecutionEnv['fs']['stat']>>;
          try {
            stat = await env.fs.stat(relPath);
          } catch (err) {
            if (isPermissionOrProtectedError(err)) {
              return 'protected';
            }
            return null;
          }

          if (!stat.isFile() || stat.size > QUALITY_SCAN_LIMITS.MAX_FILE_BYTES) {
            return null;
          }

          const cached = cachedStatEntries[relPath];
          if (cached && cached.mtime === stat.mtime && cached.size === stat.size) {
            nextStatEntries[relPath] = cached;
            return {
              fpToken: `${relPath}:${stat.mtime}:${stat.size}`,
              file: {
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
              },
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

          const metrics = scanBufferMetrics(buf, language, {
            retainText: shouldExtractImports,
          });
          if (metrics.isBinary) {
            return null;
          }

          const imports =
            shouldExtractImports && metrics.decodedText !== undefined
              ? extractPolyglotImports(metrics.decodedText, language)
              : [];

          const statEntry: CachedFileStatEntry = {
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
          nextStatEntries[relPath] = statEntry;
          cacheMutated = true;

          return {
            fpToken: `${relPath}:${stat.mtime}:${stat.size}`,
            file: {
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
            },
          };
        },
      ),
    );

    for (const res of batchResults) {
      if (res === 'protected') {
        skippedProtectedFiles += 1;
      } else if (res !== null) {
        scannedFiles.push(res.file);
        fingerprintParts.push(res.fpToken);
      }
    }
  }

  scannedFiles.sort((a, b) => a.path.localeCompare(b.path));
  fingerprintParts.sort();
  const workspaceFingerprint = createHash('sha256')
    .update(fingerprintParts.join('\n'))
    .digest('hex')
    .slice(0, 24);

  if (cacheMutated) {
    try {
      await persistCachedFileIndex(env, nextBlobs, nextStatEntries);
    } catch {
      // Non-fatal cache write failure
    }
  }

  return {
    isGitRepo: gitEnum.isGitRepo,
    files: scannedFiles,
    packages,
    skippedProtectedFiles,
    truncatedFileScan,
    workspaceFingerprint,
  };
}
