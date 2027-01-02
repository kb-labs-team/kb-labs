/**
 * Pure TypeScript unified git diff parser and language detector.
 * Zero external dependencies — safe for both the main UI Kit bundle
 * and the lazy `@kb-labs/studio-ui-kit/code` subpath.
 */

export type DiffLineType = 'add' | 'remove' | 'context' | 'meta';

export interface DiffLine {
  type: DiffLineType;
  content: string;
  raw: string;
  oldLineNumber: number | null;
  newLineNumber: number | null;
  hunkIndex: number;
}

export interface DiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  section?: string;
  lines: DiffLine[];
}

export interface ParsedDiff {
  oldPath?: string;
  newPath?: string;
  isBinary: boolean;
  additions: number;
  deletions: number;
  hunks: DiffHunk[];
  hasStructuredHunks: boolean;
}

export interface InlineRange {
  start: number;
  end: number;
}

export interface SplitDiffCell {
  type: 'add' | 'remove' | 'context' | 'empty';
  content: string;
  lineNumber: number | null;
  oldLineNumber: number | null;
  newLineNumber: number | null;
  highlight?: InlineRange | null;
  hunkIndex: number;
}

export interface SplitDiffRow {
  left: SplitDiffCell;
  right: SplitDiffCell;
  hunkIndex: number;
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(.*)$/;

function stripDiffPrefixPath(raw: string): string | undefined {
  const trimmed = raw.trim().replace(/\t.*$/, '');
  if (!trimmed || trimmed === '/dev/null') {
    return undefined;
  }
  return trimmed.replace(/^[ab]\//, '');
}

/**
 * Compute lightweight common prefix/suffix intra-line change range.
 * O(n) safe even for very long lines.
 */
export function computeInlineDiff(
  oldText: string,
  newText: string,
): { oldRange: InlineRange | null; newRange: InlineRange | null } {
  if (oldText === newText) {
    return { oldRange: null, newRange: null };
  }
  const maxPrefix = Math.min(oldText.length, newText.length);
  let prefix = 0;
  while (prefix < maxPrefix && oldText.charCodeAt(prefix) === newText.charCodeAt(prefix)) {
    prefix += 1;
  }
  let suffix = 0;
  const maxSuffix = Math.min(oldText.length - prefix, newText.length - prefix);
  while (
    suffix < maxSuffix &&
    oldText.charCodeAt(oldText.length - 1 - suffix) ===
      newText.charCodeAt(newText.length - 1 - suffix)
  ) {
    suffix += 1;
  }
  const oldEnd = oldText.length - suffix;
  const newEnd = newText.length - suffix;
  return {
    oldRange: oldEnd > prefix ? { start: prefix, end: oldEnd } : null,
    newRange: newEnd > prefix ? { start: prefix, end: newEnd } : null,
  };
}

/**
 * Parse a unified git diff (or snippet containing +/- lines without `@@` headers).
 */
export function parseUnifiedDiff(diff: string): ParsedDiff {
  if (!diff || diff.trim() === '') {
    return {
      isBinary: false,
      additions: 0,
      deletions: 0,
      hunks: [],
      hasStructuredHunks: false,
    };
  }

  const normalized = diff.replace(/\r\n/g, '\n');
  const rawLines = normalized.split('\n');
  // Drop a single trailing empty line caused by final newline in git output.
  if (rawLines.length > 1 && rawLines[rawLines.length - 1] === '') {
    rawLines.pop();
  }

  let oldPath: string | undefined;
  let newPath: string | undefined;
  let isBinary = false;
  let additions = 0;
  let deletions = 0;
  let hasStructuredHunks = false;
  const hunks: DiffHunk[] = [];

  let currentHunk: DiffHunk | null = null;
  let oldLine = 1;
  let newLine = 1;

  const ensureFallbackHunk = (): DiffHunk => {
    if (!currentHunk) {
      currentHunk = {
        header: '',
        oldStart: 1,
        oldCount: 0,
        newStart: 1,
        newCount: 0,
        lines: [],
      };
      hunks.push(currentHunk);
      oldLine = 1;
      newLine = 1;
    }
    return currentHunk;
  };

  for (const raw of rawLines) {
    if (raw.startsWith('GIT binary patch') || /^Binary files .* differ$/.test(raw)) {
      isBinary = true;
      continue;
    }

    const hunkMatch = HUNK_HEADER_RE.exec(raw);
    if (hunkMatch) {
      hasStructuredHunks = true;
      const oldStart = Number.parseInt(hunkMatch[1] ?? '0', 10);
      const oldCount = hunkMatch[2] !== undefined ? Number.parseInt(hunkMatch[2], 10) : 1;
      const newStart = Number.parseInt(hunkMatch[3] ?? '0', 10);
      const newCount = hunkMatch[4] !== undefined ? Number.parseInt(hunkMatch[4], 10) : 1;
      const section = hunkMatch[5]?.trim() || undefined;
      oldLine = oldStart;
      newLine = newStart;
      currentHunk = {
        header: raw,
        oldStart,
        oldCount,
        newStart,
        newCount,
        section,
        lines: [],
      };
      hunks.push(currentHunk);
      continue;
    }

    // File headers appear outside hunks (before the first `@@` or between files).
    if (!currentHunk || raw.startsWith('diff --git ')) {
      if (raw.startsWith('diff --git ')) {
        const match = /^diff --git a\/(.+?) b\/(.+)$/.exec(raw);
        if (match) {
          oldPath = oldPath ?? match[1];
          newPath = newPath ?? match[2];
        }
        currentHunk = null;
        continue;
      }
      if (raw.startsWith('--- ')) {
        oldPath = stripDiffPrefixPath(raw.slice(4));
        continue;
      }
      if (raw.startsWith('+++ ')) {
        newPath = stripDiffPrefixPath(raw.slice(4));
        continue;
      }
      if (
        raw.startsWith('index ') ||
        raw.startsWith('new file mode ') ||
        raw.startsWith('deleted file mode ') ||
        raw.startsWith('similarity index ') ||
        raw.startsWith('rename from ') ||
        raw.startsWith('rename to ') ||
        raw.startsWith('old mode ') ||
        raw.startsWith('new mode ')
      ) {
        if (raw.startsWith('rename from ')) {
          oldPath = raw.slice('rename from '.length).trim();
        } else if (raw.startsWith('rename to ')) {
          newPath = raw.slice('rename to '.length).trim();
        }
        continue;
      }
    }

    if (raw.startsWith('\\ No newline at end of file')) {
      const target = ensureFallbackHunk();
      target.lines.push({
        type: 'meta',
        content: raw.slice(2),
        raw,
        oldLineNumber: null,
        newLineNumber: null,
        hunkIndex: hunks.length - 1,
      });
      continue;
    }

    const target = ensureFallbackHunk();
    const hunkIndex = hunks.length - 1;

    if (raw.startsWith('+')) {
      additions += 1;
      target.lines.push({
        type: 'add',
        content: raw.slice(1),
        raw,
        oldLineNumber: null,
        newLineNumber: newLine,
        hunkIndex,
      });
      newLine += 1;
    } else if (raw.startsWith('-')) {
      deletions += 1;
      target.lines.push({
        type: 'remove',
        content: raw.slice(1),
        raw,
        oldLineNumber: oldLine,
        newLineNumber: null,
        hunkIndex,
      });
      oldLine += 1;
    } else {
      const content = raw.startsWith(' ') ? raw.slice(1) : raw;
      target.lines.push({
        type: 'context',
        content,
        raw,
        oldLineNumber: oldLine,
        newLineNumber: newLine,
        hunkIndex,
      });
      oldLine += 1;
      newLine += 1;
    }
  }

  return {
    oldPath,
    newPath,
    isBinary,
    additions,
    deletions,
    hunks,
    hasStructuredHunks,
  };
}

/**
 * Convert a parsed hunk's lines into aligned side-by-side Split view rows.
 */
export function buildSplitRows(hunk: DiffHunk, hunkIndex: number): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  const lines = hunk.lines;
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;
    if (line.type === 'context') {
      rows.push({
        hunkIndex,
        left: {
          type: 'context',
          content: line.content,
          lineNumber: line.oldLineNumber,
          oldLineNumber: line.oldLineNumber,
          newLineNumber: line.newLineNumber,
          hunkIndex,
        },
        right: {
          type: 'context',
          content: line.content,
          lineNumber: line.newLineNumber,
          oldLineNumber: line.oldLineNumber,
          newLineNumber: line.newLineNumber,
          hunkIndex,
        },
      });
      i += 1;
      continue;
    }

    if (line.type === 'meta') {
      i += 1;
      continue;
    }

    const removed: DiffLine[] = [];
    const added: DiffLine[] = [];
    while (i < lines.length && lines[i]!.type === 'remove') {
      removed.push(lines[i]!);
      i += 1;
    }
    while (i < lines.length && lines[i]!.type === 'add') {
      added.push(lines[i]!);
      i += 1;
    }

    const pairCount = Math.max(removed.length, added.length);
    for (let j = 0; j < pairCount; j += 1) {
      const rem = removed[j];
      const add = added[j];
      const inline =
        rem && add ? computeInlineDiff(rem.content, add.content) : { oldRange: null, newRange: null };

      rows.push({
        hunkIndex,
        left: rem
          ? {
              type: 'remove',
              content: rem.content,
              lineNumber: rem.oldLineNumber,
              oldLineNumber: rem.oldLineNumber,
              newLineNumber: null,
              highlight: inline.oldRange,
              hunkIndex,
            }
          : {
              type: 'empty',
              content: '',
              lineNumber: null,
              oldLineNumber: null,
              newLineNumber: null,
              hunkIndex,
            },
        right: add
          ? {
              type: 'add',
              content: add.content,
              lineNumber: add.newLineNumber,
              oldLineNumber: null,
              newLineNumber: add.newLineNumber,
              highlight: inline.newRange,
              hunkIndex,
            }
          : {
              type: 'empty',
              content: '',
              lineNumber: null,
              oldLineNumber: null,
              newLineNumber: null,
              hunkIndex,
            },
      });
    }
  }

  return rows;
}

/**
 * Compute inline emphasis map for unified view lines by pairing adjacent
 * equal-count or overlapping `-` / `+` runs.
 */
export function computeUnifiedInlineHighlights(
  hunk: DiffHunk,
): Map<number, InlineRange> {
  const map = new Map<number, InlineRange>();
  const lines = hunk.lines;
  let i = 0;

  while (i < lines.length) {
    if (lines[i]!.type !== 'remove') {
      i += 1;
      continue;
    }
    const remStart = i;
    while (i < lines.length && lines[i]!.type === 'remove') {
      i += 1;
    }
    const addStart = i;
    while (i < lines.length && lines[i]!.type === 'add') {
      i += 1;
    }
    const remCount = addStart - remStart;
    const addCount = i - addStart;
    const pairs = Math.min(remCount, addCount);
    for (let j = 0; j < pairs; j += 1) {
      const rem = lines[remStart + j]!;
      const add = lines[addStart + j]!;
      const { oldRange, newRange } = computeInlineDiff(rem.content, add.content);
      if (oldRange) {
        map.set(remStart + j, oldRange);
      }
      if (newRange) {
        map.set(addStart + j, newRange);
      }
    }
  }

  return map;
}

const EXTENSION_TO_LANG: Record<string, string> = {
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'tsx',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'jsx',
  json: 'json',
  jsonc: 'jsonc',
  json5: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  md: 'markdown',
  mdx: 'mdx',
  css: 'css',
  scss: 'scss',
  less: 'less',
  html: 'html',
  htm: 'html',
  xml: 'xml',
  svg: 'xml',
  sh: 'shellscript',
  bash: 'shellscript',
  zsh: 'shellscript',
  fish: 'shellscript',
  go: 'go',
  rs: 'rust',
  py: 'python',
  sql: 'sql',
  diff: 'diff',
  patch: 'diff',
  graphql: 'graphql',
  gql: 'graphql',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'swift',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  php: 'php',
  rb: 'ruby',
  tf: 'hcl',
  hcl: 'hcl',
  prisma: 'prisma',
  ini: 'ini',
  env: 'ini',
  dockerfile: 'dockerfile',
  makefile: 'makefile',
};

const BASENAME_TO_LANG = new Map<string, string>([
  ['dockerfile', 'dockerfile'],
  ['makefile', 'makefile'],
  ['.env', 'ini'],
  ['.env.local', 'ini'],
  ['.env.example', 'ini'],
  ['.gitignore', 'ini'],
  ['.dockerignore', 'ini'],
]);

export function detectLanguageFromPath(filePath?: string): string | undefined {
  if (!filePath) {
    return undefined;
  }
  const clean = filePath.split(/[?#]/, 1)[0] ?? '';
  const base = clean.split(/[/\\]/).pop()?.toLowerCase() ?? '';
  if (!base) {
    return undefined;
  }
  const byBase = BASENAME_TO_LANG.get(base);
  if (byBase) {
    return byBase;
  }
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) {
    return undefined;
  }
  const ext = base.slice(dot + 1);
  return EXTENSION_TO_LANG[ext];
}

export function isMarkdownPath(filePath?: string): boolean {
  if (!filePath) {
    return false;
  }
  const clean = filePath.split(/[?#]/, 1)[0] ?? '';
  const lower = clean.toLowerCase();
  return lower.endsWith('.md') || lower.endsWith('.mdx') || lower.endsWith('.markdown');
}

export function isImagePath(filePath?: string): boolean {
  if (!filePath) {
    return false;
  }
  const clean = filePath.split(/[?#]/, 1)[0] ?? '';
  return /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(clean);
}
