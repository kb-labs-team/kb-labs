import { posix as pathPosix } from 'node:path';
import type { ZonePolicyRule } from '../contracts/index.js';
import { toPosixPath } from '../utils/index.js';
import { matchCachedDotGlob } from './buffer-metrics.js';

export {
  detectPackageCycles,
  evaluateBuiltinArchitecture,
  evaluateDiffGuardsOnAddedLines,
  type BuiltinArchitectureEvaluation,
} from './architecture-evaluator.js';

export interface ExtractedImport {
  specifier: string;
  line: number;
}

export interface DiscoveredPackageInfo {
  name: string;
  dir: string;
  kind: 'npm' | 'go' | 'cargo' | 'python';
}

export interface ScannedImportSourceFile {
  path: string;
  language: string;
  role: 'prod' | 'test' | 'docs' | 'config' | 'ignored';
  zoneId: string;
  zoneLabel: string;
  packageName?: string;
  prodLines: number;
  testLines: number;
  imports: ExtractedImport[];
}

const NODE_BUILTINS = new Set([
  'assert',
  'assert/strict',
  'async_hooks',
  'buffer',
  'child_process',
  'cluster',
  'console',
  'constants',
  'crypto',
  'dgram',
  'diagnostics_channel',
  'dns',
  'dns/promises',
  'domain',
  'events',
  'fs',
  'fs/promises',
  'http',
  'http2',
  'https',
  'inspector',
  'inspector/promises',
  'module',
  'net',
  'os',
  'path',
  'path/posix',
  'path/win32',
  'perf_hooks',
  'process',
  'punycode',
  'querystring',
  'readline',
  'readline/promises',
  'repl',
  'sqlite',
  'stream',
  'stream/consumers',
  'stream/promises',
  'stream/web',
  'string_decoder',
  'timers',
  'timers/promises',
  'tls',
  'trace_events',
  'tty',
  'url',
  'util',
  'util/types',
  'v8',
  'vm',
  'wasi',
  'worker_threads',
  'zlib',
]);

export function isNodeBuiltinSpecifier(specifier: string): boolean {
  const trimmed = specifier.trim();
  if (trimmed.startsWith('node:')) {
    return true;
  }
  return NODE_BUILTINS.has(trimmed);
}

function maskRangePreservingNewlines(text: string, start: number, end: number): string {
  let out = '';
  let segStart = start;
  for (let k = start; k < end; k += 1) {
    if (text.charCodeAt(k) === 10) {
      if (k > segStart) {
        out += ' '.repeat(k - segStart);
      }
      out += '\n';
      segStart = k + 1;
    }
  }
  if (end > segStart) {
    out += ' '.repeat(end - segStart);
  }
  return out;
}

function maskCommentsPreservingNewlines(text: string, style: 'c' | 'hash'): string {
  const len = text.length;
  const chunks: string[] = [];
  let untouchedStart = 0;
  let i = 0;

  while (i < len) {
    const code = text.charCodeAt(i);
    // '"' = 34, "'" = 39, '`' = 96
    if (code === 34 || code === 39 || (style === 'c' && code === 96)) {
      const quoteCode = code;
      i += 1;
      while (i < len) {
        const c = text.charCodeAt(i);
        if (c === 92) {
          i += 2;
          continue;
        }
        if (c === quoteCode) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    // '/' = 47, '*' = 42, '#' = 35
    if (style === 'c' && code === 47 && i + 1 < len && text.charCodeAt(i + 1) === 42) {
      if (i > untouchedStart) {
        chunks.push(text.slice(untouchedStart, i));
      }
      const commentStart = i;
      i += 2;
      while (i < len) {
        if (text.charCodeAt(i) === 42 && i + 1 < len && text.charCodeAt(i + 1) === 47) {
          i += 2;
          break;
        }
        i += 1;
      }
      chunks.push(maskRangePreservingNewlines(text, commentStart, i));
      untouchedStart = i;
      continue;
    }

    if (
      (style === 'c' && code === 47 && i + 1 < len && text.charCodeAt(i + 1) === 47) ||
      (style === 'hash' && code === 35)
    ) {
      if (i > untouchedStart) {
        chunks.push(text.slice(untouchedStart, i));
      }
      const commentStart = i;
      while (i < len && text.charCodeAt(i) !== 10) {
        i += 1;
      }
      chunks.push(' '.repeat(i - commentStart));
      untouchedStart = i;
      continue;
    }

    i += 1;
  }

  if (chunks.length === 0) {
    return text;
  }
  if (untouchedStart < len) {
    chunks.push(text.slice(untouchedStart));
  }
  return chunks.join('');
}

function buildLineOffsets(text: string): number[] {
  const offsets = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) {
      offsets.push(i + 1);
    }
  }
  return offsets;
}

function lineAtOffset(lineOffsets: number[], offset: number): number {
  let low = 0;
  let high = lineOffsets.length - 1;
  while (low <= high) {
    const mid = (low + high) >>> 1;
    if (lineOffsets[mid]! <= offset) {
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return Math.max(1, high + 1);
}

export function extractPolyglotImports(text: string, language: string): ExtractedImport[] {
  if (!text) {
    return [];
  }

  const results: ExtractedImport[] = [];
  const lineOffsets = buildLineOffsets(text);
  const seen = new Set<string>();
  const add = (specifier: string, offset: number) => {
    const trimmed = specifier.trim();
    if (!trimmed) {
      return;
    }
    const line = lineAtOffset(lineOffsets, offset);
    const key = `${line}:${trimmed}`;
    if (!seen.has(key)) {
      seen.add(key);
      results.push({ specifier: trimmed, line });
    }
  };

  if (language === 'TypeScript' || language === 'JavaScript') {
    const masked = maskCommentsPreservingNewlines(text, 'c');
    const patterns = [
      /\b(?:import|export)\s+(?:type\s+)?[^;]*?\bfrom\s*['"]([^'"]+)['"]/g,
      /\bimport\s*['"]([^'"]+)['"]/g,
      /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
      /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    ];
    for (const regex of patterns) {
      let match: RegExpExecArray | null;
      while ((match = regex.exec(masked)) !== null) {
        if (match[1]) {
          add(match[1], match.index);
        }
      }
    }
    return results.sort((a, b) => a.line - b.line);
  }

  if (language === 'Go') {
    const masked = maskCommentsPreservingNewlines(text, 'c');
    const singleRegex = /\bimport\s+(?:[A-Za-z0-9_.]+\s+)?"([^"]+)"/g;
    let match: RegExpExecArray | null;
    while ((match = singleRegex.exec(masked)) !== null) {
      if (match[1]) {
        add(match[1], match.index);
      }
    }
    const blockRegex = /\bimport\s*\(([\s\S]*?)\)/g;
    while ((match = blockRegex.exec(masked)) !== null) {
      const blockBody = match[1] ?? '';
      const blockStart = match.index + match[0].indexOf('(') + 1;
      const itemRegex = /(?:[A-Za-z0-9_.]+\s+)?"([^"]+)"/g;
      let itemMatch: RegExpExecArray | null;
      while ((itemMatch = itemRegex.exec(blockBody)) !== null) {
        if (itemMatch[1]) {
          add(itemMatch[1], blockStart + itemMatch.index);
        }
      }
    }
    return results.sort((a, b) => a.line - b.line);
  }

  if (language === 'Python') {
    const masked = maskCommentsPreservingNewlines(text, 'hash');
    const fromRegex = /^[ \t]*from\s+([A-Za-z0-9_.]+)\s+import\b/gm;
    const importRegex = /^[ \t]*import\s+([A-Za-z0-9_., \t]+)/gm;
    let match: RegExpExecArray | null;
    while ((match = fromRegex.exec(masked)) !== null) {
      if (match[1]) {
        add(match[1], match.index);
      }
    }
    while ((match = importRegex.exec(masked)) !== null) {
      const list = (match[1] ?? '').split(',');
      for (const part of list) {
        const mod = part.trim().split(/\s+as\s+/)[0]?.trim();
        if (mod) {
          add(mod, match.index);
        }
      }
    }
    return results.sort((a, b) => a.line - b.line);
  }

  if (language === 'Rust') {
    const masked = maskCommentsPreservingNewlines(text, 'c');
    const useRegex = /\buse\s+([A-Za-z0-9_:]+)/g;
    let match: RegExpExecArray | null;
    while ((match = useRegex.exec(masked)) !== null) {
      if (match[1]) {
        add(match[1], match.index);
      }
    }
    return results.sort((a, b) => a.line - b.line);
  }

  return results;
}

export function matchZoneForPath(
  relPath: string,
  zones: ZonePolicyRule[],
): { id: string; label: string; rule?: ZonePolicyRule } {
  const normalized = toPosixPath(relPath);
  for (const rule of zones) {
    if (rule.globs.some((glob) => matchCachedDotGlob(normalized, glob))) {
      return { id: rule.id, label: rule.label, rule };
    }
  }
  if (zones.length === 0) {
    const firstSeg = normalized.includes('/') ? normalized.split('/')[0]! : 'root';
    return {
      id: firstSeg,
      label: firstSeg === 'root' ? 'Root' : firstSeg,
    };
  }
  return { id: 'unassigned', label: 'Unassigned' };
}

function staticGlobPrefix(glob: string): string {
  const parts = toPosixPath(glob).split('/');
  const staticParts: string[] = [];
  for (const part of parts) {
    if (part.includes('*') || part.includes('?') || part.includes('{') || part.includes('[')) {
      break;
    }
    staticParts.push(part);
  }
  return staticParts.join('/');
}

export function resolveSiblingUnit(
  relPath: string,
  zoneRule: ZonePolicyRule | undefined,
  packageName?: string,
): string {
  if (packageName) {
    return `pkg:${packageName}`;
  }
  const normalized = toPosixPath(relPath);
  if (zoneRule) {
    for (const glob of zoneRule.globs) {
      if (matchCachedDotGlob(normalized, glob)) {
        const prefix = staticGlobPrefix(glob);
        const rest = prefix && normalized.startsWith(`${prefix}/`) ? normalized.slice(prefix.length + 1) : normalized;
        const firstSub = rest.split('/')[0];
        if (firstSub) {
          return `dir:${prefix ? `${prefix}/` : ''}${firstSub}`;
        }
      }
    }
  }
  const parts = normalized.split('/');
  return parts.length >= 2 ? `dir:${parts[0]}/${parts[1]}` : `file:${normalized}`;
}

export function resolveImportTargetInfo(
  sourceFile: ScannedImportSourceFile,
  specifier: string,
  zones: ZonePolicyRule[],
  packagesByName: Map<string, DiscoveredPackageInfo>,
  sortedPackagesByDir: DiscoveredPackageInfo[],
): {
  targetZoneId?: string;
  targetZoneLabel?: string;
  targetZoneRule?: ZonePolicyRule;
  targetPackage?: string;
  targetPath?: string;
} {
  if (specifier.startsWith('./') || specifier.startsWith('../')) {
    const baseDir = pathPosix.dirname(sourceFile.path);
    const joined = toPosixPath(pathPosix.normalize(pathPosix.join(baseDir, specifier)));
    if (joined.startsWith('..')) {
      return {};
    }
    const stripped = joined.replace(/\.(?:[cm]?[jt]sx?)$/, '');
    const pkg = sortedPackagesByDir.find(
      (p) => p.dir === '' || stripped === p.dir || stripped.startsWith(`${p.dir}/`) || joined.startsWith(`${p.dir}/`),
    );
    const zoneMatch = matchZoneForPath(joined, zones);
    return {
      targetZoneId: zoneMatch.id,
      targetZoneLabel: zoneMatch.label,
      targetZoneRule: zoneMatch.rule,
      targetPackage: pkg?.name,
      targetPath: joined,
    };
  }

  if (sourceFile.language === 'Python' && specifier.startsWith('.')) {
    let dots = 0;
    while (dots < specifier.length && specifier[dots] === '.') {
      dots += 1;
    }
    let dir = pathPosix.dirname(sourceFile.path);
    for (let i = 1; i < dots; i += 1) {
      dir = pathPosix.dirname(dir);
    }
    const modRest = specifier.slice(dots).replace(/\./g, '/');
    const joined = toPosixPath(pathPosix.normalize(modRest ? `${dir}/${modRest}.py` : dir));
    const pkg = sortedPackagesByDir.find((p) => p.dir !== '' && joined.startsWith(`${p.dir}/`));
    const zoneMatch = matchZoneForPath(joined, zones);
    return {
      targetZoneId: zoneMatch.id,
      targetZoneLabel: zoneMatch.label,
      targetZoneRule: zoneMatch.rule,
      targetPackage: pkg?.name,
      targetPath: joined,
    };
  }

  let matchedPkg: DiscoveredPackageInfo | undefined;
  for (const [pkgName, pkgInfo] of packagesByName.entries()) {
    if (specifier === pkgName || specifier.startsWith(`${pkgName}/`) || specifier.startsWith(`${pkgName}::`)) {
      if (!matchedPkg || pkgName.length > matchedPkg.name.length) {
        matchedPkg = pkgInfo;
      }
    }
  }
  if (matchedPkg) {
    const representativePath = matchedPkg.dir ? `${matchedPkg.dir}/index` : 'index';
    const zoneMatch = matchZoneForPath(representativePath, zones);
    return {
      targetZoneId: zoneMatch.id,
      targetZoneLabel: zoneMatch.label,
      targetZoneRule: zoneMatch.rule,
      targetPackage: matchedPkg.name,
      targetPath: representativePath,
    };
  }

  if (sourceFile.language === 'Rust' && specifier.startsWith('crate::')) {
    const relRust = specifier.slice('crate::'.length).replace(/::/g, '/');
    const candidate = sourceFile.packageName
      ? `${packagesByName.get(sourceFile.packageName)?.dir ?? 'src'}/src/${relRust}.rs`
      : `src/${relRust}.rs`;
    const zoneMatch = matchZoneForPath(candidate, zones);
    if (zoneMatch.id !== 'unassigned') {
      return {
        targetZoneId: zoneMatch.id,
        targetZoneLabel: zoneMatch.label,
        targetZoneRule: zoneMatch.rule,
        targetPackage: sourceFile.packageName,
        targetPath: candidate,
      };
    }
  }

  if (sourceFile.language === 'Python' && !specifier.startsWith('.')) {
    const relPy = `${specifier.replace(/\./g, '/')}.py`;
    const zoneMatch = matchZoneForPath(relPy, zones);
    if (zoneMatch.id !== 'unassigned') {
      return {
        targetZoneId: zoneMatch.id,
        targetZoneLabel: zoneMatch.label,
        targetZoneRule: zoneMatch.rule,
        targetPath: relPy,
      };
    }
  }

  return {};
}
