import { posix as pathPosix } from 'node:path';
import { Minimatch } from 'minimatch';
import type { CodebaseClassification, FileRole } from '../contracts/index.js';
import { toPosixPath } from '../utils/index.js';

const compiledDotGlobCache = new Map<string, Minimatch>();

export function matchCachedDotGlob(normalizedPath: string, glob: string): boolean {
  let matcher = compiledDotGlobCache.get(glob);
  if (!matcher) {
    if (compiledDotGlobCache.size > 2_000) {
      compiledDotGlobCache.clear();
    }
    matcher = new Minimatch(glob, { dot: true });
    compiledDotGlobCache.set(glob, matcher);
  }
  return matcher.match(normalizedPath);
}

const KNOWN_BINARY_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.bmp',
  '.tiff',
  '.avif',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.otf',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.bz2',
  '.xz',
  '.7z',
  '.mp4',
  '.mp3',
  '.wav',
  '.ogg',
  '.webm',
  '.mov',
  '.wasm',
  '.sqlite',
  '.sqlite3',
  '.db',
  '.pyc',
  '.class',
  '.o',
  '.a',
  '.so',
  '.dylib',
  '.dll',
  '.exe',
]);

export function isKnownBinaryPath(relPath: string): boolean {
  const ext = pathPosix.extname(relPath).toLowerCase();
  return ext.length > 0 && KNOWN_BINARY_EXTENSIONS.has(ext);
}

const sharedUtf8Decoder = new TextDecoder('utf-8', { fatal: false });

const HARD_SKIPPED_DIRS = new Set([
  'node_modules',
  '.git',
  '.worktrees',
  'dist',
  'build',
  'out',
  'coverage',
  'vendor',
  'target',
  '.next',
  '.turbo',
  '.venv',
  '__pycache__',
]);

const SECRET_FILE_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.secret$/i,
];

export interface LineMetricsResult {
  isBinary: boolean;
  codeLines: number;
  commentLines: number;
  blankLines: number;
  maxIndent: number;
  p95Indent: number;
  deepLinesCount: number;
}

export function isHardSkippedPath(relPath: string): boolean {
  const normalized = toPosixPath(relPath);
  if (!normalized) {
    return true;
  }
  if (normalized.startsWith('.claude/worktrees/') || normalized.includes('/.claude/worktrees/')) {
    return true;
  }
  const segments = normalized.split('/');
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (HARD_SKIPPED_DIRS.has(segments[i]!)) {
      return true;
    }
  }
  const base = segments[segments.length - 1]!;
  if (HARD_SKIPPED_DIRS.has(base)) {
    return true;
  }
  return SECRET_FILE_PATTERNS.some((re) => re.test(base));
}

export function detectLanguage(relPath: string): string {
  const base = pathPosix.basename(relPath);
  const lowerBase = base.toLowerCase();
  if (lowerBase === 'dockerfile' || lowerBase.startsWith('dockerfile.') || lowerBase === 'makefile') {
    return 'Shell';
  }

  const ext = pathPosix.extname(lowerBase);
  switch (ext) {
    case '.ts':
    case '.tsx':
    case '.mts':
    case '.cts':
    case '.vue':
    case '.svelte':
    case '.astro':
      return 'TypeScript';
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return 'JavaScript';
    case '.go':
      return 'Go';
    case '.py':
      return 'Python';
    case '.rs':
      return 'Rust';
    case '.java':
      return 'Java';
    case '.kt':
    case '.kts':
      return 'Kotlin';
    case '.rb':
      return 'Ruby';
    case '.php':
      return 'PHP';
    case '.cs':
      return 'C#';
    case '.c':
    case '.h':
      return 'C';
    case '.cpp':
    case '.cc':
    case '.cxx':
    case '.hpp':
      return 'C++';
    case '.swift':
      return 'Swift';
    case '.sh':
    case '.bash':
    case '.zsh':
      return 'Shell';
    case '.css':
    case '.scss':
    case '.less':
      return 'CSS';
    case '.html':
    case '.htm':
      return 'HTML';
    case '.sql':
      return 'SQL';
    case '.md':
    case '.mdx':
    case '.rst':
    case '.txt':
      return 'Markdown';
    case '.json':
    case '.jsonc':
    case '.yaml':
    case '.yml':
    case '.toml':
    case '.xml':
    case '.ini':
      return 'Config';
    default:
      return 'Other';
  }
}

const CODE_LANGUAGES = new Set([
  'TypeScript',
  'JavaScript',
  'Go',
  'Python',
  'Rust',
  'Java',
  'Kotlin',
  'Ruby',
  'PHP',
  'C#',
  'C',
  'C++',
  'Swift',
  'Shell',
  'CSS',
  'HTML',
  'SQL',
]);

const CONFIG_FILE_RE =
  /(?:^|\/)(?:tsconfig(?:\.[^/]+)?\.json|(?:\.eslintrc|eslint\.config|vitest(?:\.[^/]+)?\.config|vite\.config|rspack(?:\.[^/]+)?\.config|tsup\.config|knip(?:\.config)?|playwright\.config|jest\.config)\.[cm]?[jt]s)$/i;

export function classifyFileRole(
  relPath: string,
  language: string,
  classification: CodebaseClassification,
): FileRole {
  const normalized = toPosixPath(relPath);
  if (isHardSkippedPath(normalized)) {
    return 'ignored';
  }
  if (classification.ignoreGlobs.some((glob) => matchCachedDotGlob(normalized, glob))) {
    return 'ignored';
  }
  if (classification.testGlobs.some((glob) => matchCachedDotGlob(normalized, glob))) {
    return 'test';
  }
  const base = pathPosix.basename(normalized).toLowerCase();
  if (language === 'Markdown' || base.startsWith('license') || base === 'notice') {
    return 'docs';
  }
  if (
    language === 'Config' ||
    CONFIG_FILE_RE.test(normalized) ||
    base === '.gitignore' ||
    base === '.editorconfig' ||
    base === '.npmrc' ||
    base === 'dockerfile' ||
    base === 'makefile'
  ) {
    return 'config';
  }
  if (CODE_LANGUAGES.has(language)) {
    return 'prod';
  }
  return 'config';
}

type CommentFamily = 'c' | 'hash' | 'sql' | 'none';

function commentFamilyForLanguage(language: string): CommentFamily {
  switch (language) {
    case 'TypeScript':
    case 'JavaScript':
    case 'Go':
    case 'Rust':
    case 'Java':
    case 'Kotlin':
    case 'PHP':
    case 'C#':
    case 'C':
    case 'C++':
    case 'Swift':
    case 'CSS':
      return 'c';
    case 'Python':
    case 'Ruby':
    case 'Shell':
    case 'Config':
      return 'hash';
    case 'SQL':
      return 'sql';
    default:
      return 'none';
  }
}

function spacesPerIndentForLanguage(language: string): number {
  switch (language) {
    case 'TypeScript':
    case 'JavaScript':
    case 'CSS':
    case 'HTML':
    case 'Ruby':
    case 'Config':
    case 'Markdown':
      return 2;
    default:
      return 4;
  }
}

const INDENT_HIST_BUCKETS = 129;
const INDENT_HIST_MAX = INDENT_HIST_BUCKETS - 1;

function computeP95FromHistogram(indentHist: Int32Array, totalCodeLines: number): number {
  if (totalCodeLines <= 0) {
    return 0;
  }
  const targetRank = Math.max(1, Math.ceil(totalCodeLines * 0.95));
  let cumulative = 0;
  for (let b = 0; b < INDENT_HIST_BUCKETS; b += 1) {
    cumulative += indentHist[b]!;
    if (cumulative >= targetRank) {
      return b;
    }
  }
  return INDENT_HIST_MAX;
}

function scanByteMetricsFastPath(
  buffer: Uint8Array,
  family: 'none' | 'hash',
  spacesPerIndent: number,
): LineMetricsResult {
  const len = buffer.length;
  // Match text.split('\n') trailing empty-line pop semantics
  const effectiveLen = len > 0 && buffer[len - 1] === 10 ? len - 1 : len;
  if (effectiveLen === 0) {
    if (len === 1 && buffer[0] === 10) {
      return {
        isBinary: false,
        codeLines: 0,
        commentLines: 0,
        blankLines: 1,
        maxIndent: 0,
        p95Indent: 0,
        deepLinesCount: 0,
      };
    }
    return {
      isBinary: false,
      codeLines: 0,
      commentLines: 0,
      blankLines: 0,
      maxIndent: 0,
      p95Indent: 0,
      deepLinesCount: 0,
    };
  }

  let codeLines = 0;
  let commentLines = 0;
  let blankLines = 0;
  let maxIndent = 0;
  let deepLinesCount = 0;
  const indentHist = new Int32Array(INDENT_HIST_BUCKETS);

  let lineStart = 0;
  while (lineStart <= effectiveLen) {
    let lineEnd = lineStart;
    while (lineEnd < effectiveLen && buffer[lineEnd] !== 10) {
      lineEnd += 1;
    }
    const nextLineStart = lineEnd + 1;
    if (lineEnd > lineStart && buffer[lineEnd - 1] === 13) {
      lineEnd -= 1;
    }

    let tabs = 0;
    let spaces = 0;
    let cursor = lineStart;
    while (cursor < lineEnd) {
      const b = buffer[cursor]!;
      if (b === 9) {
        tabs += 1;
        cursor += 1;
      } else if (b === 32) {
        spaces += 1;
        cursor += 1;
      } else {
        break;
      }
    }

    if (cursor === lineEnd) {
      blankLines += 1;
    } else if (family === 'hash' && buffer[cursor] === 35) {
      commentLines += 1;
    } else {
      codeLines += 1;
      const indent = tabs + Math.floor(spaces / spacesPerIndent);
      const bucket = indent < INDENT_HIST_MAX ? indent : INDENT_HIST_MAX;
      indentHist[bucket] = (indentHist[bucket] ?? 0) + 1;
      if (indent > maxIndent) {
        maxIndent = indent;
      }
      if (indent >= 5) {
        deepLinesCount += 1;
      }
    }

    if (nextLineStart > effectiveLen) {
      break;
    }
    lineStart = nextLineStart;
  }

  return {
    isBinary: false,
    codeLines,
    commentLines,
    blankLines,
    maxIndent,
    p95Indent: computeP95FromHistogram(indentHist, codeLines),
    deepLinesCount,
  };
}

export function scanBufferMetrics(
  buffer: Uint8Array,
  language: string,
  options?: { retainText?: boolean },
): LineMetricsResult & { decodedText?: string } {
  const retainText = options?.retainText !== false;
  const probeLen = Math.min(buffer.length, 8192);
  for (let i = 0; i < probeLen; i += 1) {
    if (buffer[i] === 0) {
      return {
        isBinary: true,
        codeLines: 0,
        commentLines: 0,
        blankLines: 0,
        maxIndent: 0,
        p95Indent: 0,
        deepLinesCount: 0,
      };
    }
  }

  if (buffer.length === 0) {
    return {
      isBinary: false,
      codeLines: 0,
      commentLines: 0,
      blankLines: 0,
      maxIndent: 0,
      p95Indent: 0,
      deepLinesCount: 0,
      ...(retainText ? { decodedText: '' } : {}),
    };
  }

  const family = commentFamilyForLanguage(language);
  const spacesPerIndent = spacesPerIndentForLanguage(language);

  if (!retainText && (family === 'none' || family === 'hash')) {
    return scanByteMetricsFastPath(buffer, family, spacesPerIndent);
  }

  const text = sharedUtf8Decoder.decode(buffer);
  const rawLines = text.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  let inBlockComment = false;
  let codeLines = 0;
  let commentLines = 0;
  let blankLines = 0;
  let maxIndent = 0;
  let deepLinesCount = 0;
  const indentHist = new Int32Array(INDENT_HIST_BUCKETS);

  for (const rawLine of rawLines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    let tabs = 0;
    let spaces = 0;
    let idx = 0;
    while (idx < line.length) {
      const ch = line.charCodeAt(idx);
      if (ch === 9) {
        tabs += 1;
        idx += 1;
      } else if (ch === 32) {
        spaces += 1;
        idx += 1;
      } else {
        break;
      }
    }

    if (idx === line.length) {
      blankLines += 1;
      continue;
    }

    const trimmed = line.slice(idx);

    if (family === 'none') {
      codeLines += 1;
      const indent = tabs + Math.floor(spaces / spacesPerIndent);
      const bucket = indent < INDENT_HIST_MAX ? indent : INDENT_HIST_MAX;
      indentHist[bucket] = (indentHist[bucket] ?? 0) + 1;
      if (indent > maxIndent) {
        maxIndent = indent;
      }
      if (indent >= 5) {
        deepLinesCount += 1;
      }
      continue;
    }

    if (family === 'hash') {
      if (trimmed.startsWith('#')) {
        commentLines += 1;
      } else {
        codeLines += 1;
        const indent = tabs + Math.floor(spaces / spacesPerIndent);
        const bucket = indent < INDENT_HIST_MAX ? indent : INDENT_HIST_MAX;
        indentHist[bucket] = (indentHist[bucket] ?? 0) + 1;
        if (indent > maxIndent) {
          maxIndent = indent;
        }
        if (indent >= 5) {
          deepLinesCount += 1;
        }
      }
      continue;
    }

    let cursor = 0;
    let hasCodeOnLine = false;
    let hasCommentOnLine = inBlockComment;

    while (cursor < trimmed.length) {
      if (inBlockComment) {
        const endIdx = trimmed.indexOf('*/', cursor);
        if (endIdx === -1) {
          cursor = trimmed.length;
          break;
        }
        inBlockComment = false;
        cursor = endIdx + 2;
        continue;
      }

      const ch = trimmed[cursor];
      const next = cursor + 1 < trimmed.length ? trimmed[cursor + 1] : '';

      if (ch === ' ' || ch === '\t') {
        cursor += 1;
        continue;
      }

      if (ch === '/' && next === '*') {
        hasCommentOnLine = true;
        inBlockComment = true;
        cursor += 2;
        continue;
      }

      if ((family === 'c' && ch === '/' && next === '/') || (family === 'sql' && ch === '-' && next === '-')) {
        hasCommentOnLine = true;
        break;
      }

      if (ch === '"' || ch === "'" || (family === 'c' && ch === '`')) {
        hasCodeOnLine = true;
        const quote = ch;
        cursor += 1;
        while (cursor < trimmed.length) {
          if (trimmed[cursor] === '\\') {
            cursor += 2;
            continue;
          }
          if (trimmed[cursor] === quote) {
            cursor += 1;
            break;
          }
          cursor += 1;
        }
        continue;
      }

      hasCodeOnLine = true;
      cursor += 1;
    }

    if (hasCodeOnLine) {
      codeLines += 1;
      const indent = tabs + Math.floor(spaces / spacesPerIndent);
      const bucket = indent < INDENT_HIST_MAX ? indent : INDENT_HIST_MAX;
      indentHist[bucket] = (indentHist[bucket] ?? 0) + 1;
      if (indent > maxIndent) {
        maxIndent = indent;
      }
      if (indent >= 5) {
        deepLinesCount += 1;
      }
    } else if (hasCommentOnLine) {
      commentLines += 1;
    } else {
      blankLines += 1;
    }
  }

  return {
    isBinary: false,
    codeLines,
    commentLines,
    blankLines,
    maxIndent,
    p95Indent: computeP95FromHistogram(indentHist, codeLines),
    deepLinesCount,
    ...(retainText ? { decodedText: text } : {}),
  };
}
