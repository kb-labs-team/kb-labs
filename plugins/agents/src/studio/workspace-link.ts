export interface FileLineRange {
  start: number;
  end: number;
}

export type ClassifiedMarkdownLink =
  | { kind: 'external' }
  | { kind: 'anchor' }
  | { kind: 'studio-route' }
  | { kind: 'viewer'; path: string }
  | { kind: 'workspace-file'; path: string; highlightLines?: FileLineRange };

export interface WorkspaceFileReference {
  raw: string;
  path: string;
  highlightLines?: FileLineRange;
  index: number;
  length: number;
}

const EXTERNAL_SCHEME_RE = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i;
const VIEWABLE_DOC_EXT_RE = /\.(?:md|mdx|mmd|mermaid|pdf|doc|docx)$/i;
const HASH_LINE_RE = /^#L(\d+)(?:-L?(\d+))?$/i;
const COLON_LINE_RE = /^(.+?):(\d+)(?:[-:](\d+))?$/;
const FILE_REF_IN_TEXT_RE = /(?<![A-Za-z0-9_./:-])([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+\.[A-Za-z0-9]{1,10}(?::\d+(?:[-:]\d+)?)?)/g;

function parsePositiveInt(value: string | undefined): number | undefined {
  if (!value) { return undefined; }
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 1 ? n : undefined;
}

function makeRange(startRaw: string | undefined, endRaw: string | undefined): FileLineRange | undefined {
  const start = parsePositiveInt(startRaw);
  if (!start) { return undefined; }
  const endParsed = parsePositiveInt(endRaw);
  const end = endParsed && endParsed >= start ? endParsed : start;
  return { start, end };
}

function normalizeCandidatePath(rawPath: string): string | null {
  const cleaned = rawPath
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0') || cleaned.includes('..')) {
    return null;
  }
  return cleaned;
}

/**
 * Classifies an href emitted from Markdown inside the Agents Studio plugin so
 * relative workspace links open cleanly in RightInspector (`S-511.4`) instead of
 * navigating to a broken root route like `/README.md`.
 */
export function classifyMarkdownLink(rawHref: string | null | undefined): ClassifiedMarkdownLink {
  const href = (rawHref ?? '').trim();
  if (!href || href.startsWith('#')) {
    return { kind: 'anchor' };
  }
  if (EXTERNAL_SCHEME_RE.test(href)) {
    return { kind: 'external' };
  }
  if (/^\/(?:p|settings|login|api)\b/.test(href)) {
    return { kind: 'studio-route' };
  }

  const hashIdx = href.indexOf('#');
  const pathPart = hashIdx >= 0 ? href.slice(0, hashIdx) : href;
  const hashPart = hashIdx >= 0 ? href.slice(hashIdx) : '';

  let rawPath = pathPart;
  let highlightLines: FileLineRange | undefined;

  if (hashPart) {
    const hashMatch = HASH_LINE_RE.exec(hashPart);
    if (hashMatch) {
      highlightLines = makeRange(hashMatch[1], hashMatch[2]);
    }
  }

  const colonMatch = COLON_LINE_RE.exec(rawPath);
  if (colonMatch) {
    rawPath = colonMatch[1]!;
    if (!highlightLines) {
      // Distinguish `file.ts:42:5` (line:column) from `file.ts:10-25` (line range).
      const isRange = /:(\d+)-(\d+)$/.test(pathPart);
      highlightLines = makeRange(colonMatch[2], isRange ? colonMatch[3] : undefined);
    }
  }

  const cleanPath = normalizeCandidatePath(rawPath);
  if (!cleanPath) {
    return { kind: 'anchor' };
  }
  if (cleanPath.startsWith('docs/architecture/') && VIEWABLE_DOC_EXT_RE.test(cleanPath) && !highlightLines) {
    return { kind: 'viewer', path: cleanPath };
  }
  return {
    kind: 'workspace-file',
    path: cleanPath,
    ...(highlightLines ? { highlightLines } : {}),
  };
}

/**
 * Extracts clickable relative workspace file references (including `:line` and
 * `:line:col` stack trace suffixes) from plain tool output such as `shell_exec`.
 */
export function extractWorkspaceFileReferences(text: string): WorkspaceFileReference[] {
  if (!text) { return []; }
  const refs: WorkspaceFileReference[] = [];
  FILE_REF_IN_TEXT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = FILE_REF_IN_TEXT_RE.exec(text)) !== null) {
    const raw = match[1]!;
    if (raw.includes('..') || /^https?:\/\//i.test(raw) || raw.startsWith('node_modules/')) {
      continue;
    }
    const classified = classifyMarkdownLink(raw);
    if (classified.kind !== 'workspace-file') {
      continue;
    }
    refs.push({
      raw,
      path: classified.path,
      ...(classified.highlightLines ? { highlightLines: classified.highlightLines } : {}),
      index: match.index,
      length: raw.length,
    });
    if (refs.length >= 100) {
      break;
    }
  }
  return refs;
}
