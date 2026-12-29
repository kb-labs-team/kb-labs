import { posix as pathPosix } from 'node:path';
import { minimatch } from 'minimatch';
import type { CodebaseClassification, FileRole } from '../contracts/index.js';
import { toPosixPath } from '../utils/index.js';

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
  if (classification.ignoreGlobs.some((glob) => minimatch(normalized, glob, { dot: true }))) {
    return 'ignored';
  }
  if (classification.testGlobs.some((glob) => minimatch(normalized, glob, { dot: true }))) {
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

export function scanBufferMetrics(
  buffer: Uint8Array,
  language: string,
): LineMetricsResult & { decodedText?: string } {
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
      decodedText: '',
    };
  }

  const text = new TextDecoder('utf-8', { fatal: false }).decode(buffer);
  const rawLines = text.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  const family = commentFamilyForLanguage(language);
  const spacesPerIndent = spacesPerIndentForLanguage(language);
  let inBlockComment = false;
  let codeLines = 0;
  let commentLines = 0;
  let blankLines = 0;
  let maxIndent = 0;
  let deepLinesCount = 0;
  const codeIndents: number[] = [];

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
      codeIndents.push(indent);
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
        codeIndents.push(indent);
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
      codeIndents.push(indent);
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

  let p95Indent = 0;
  if (codeIndents.length > 0) {
    codeIndents.sort((a, b) => a - b);
    const p95Idx = Math.min(codeIndents.length - 1, Math.max(0, Math.ceil(codeIndents.length * 0.95) - 1));
    p95Indent = codeIndents[p95Idx] ?? 0;
  }

  return {
    isBinary: false,
    codeLines,
    commentLines,
    blankLines,
    maxIndent,
    p95Indent,
    deepLinesCount,
    decodedText: text,
  };
}
