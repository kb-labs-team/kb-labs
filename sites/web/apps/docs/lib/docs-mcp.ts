import fs from 'node:fs';
import path from 'node:path';
import matter from 'gray-matter';
import {
  KB_CREATE_ERRORS,
  findKbCreateError,
  type KbCreateErrorEntry,
} from './kb-create-errors';
import { syncDocSources, type DocSnapshots, type GeneratedDocSources } from './expand-doc-sources.mjs';
import { parseSearchLocale } from './search-safety';
import { createHeadingSlugger, stripInlineMarkdown } from './slugify.mjs';
import generatedDocSources from '../generated/doc-source-snippets.json' with { type: 'json' };
import generatedErrorsCatalog from '../generated/errors-catalog.json' with { type: 'json' };
import generatedCliReference from '../generated/cli-reference.json' with { type: 'json' };
import generatedSdkExports from '../generated/sdk-exports.json' with { type: 'json' };

export const MAX_BODY_BYTES = 16_384;
export const MAX_QUERY_LEN = 200;
export const MAX_LIMIT = 10;
export const MAX_DOC_CHARS = 32_000;

const mcpDocSnapshots: DocSnapshots = {
  errorsCatalog: generatedErrorsCatalog as DocSnapshots['errorsCatalog'],
  cliReference: generatedCliReference as DocSnapshots['cliReference'],
  sdkExports: generatedSdkExports as DocSnapshots['sdkExports'],
};
const mcpGeneratedSources = generatedDocSources as GeneratedDocSources;

export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const MCP_SERVER_INFO = {
  name: 'kb-labs-docs',
  version: '1.0.0',
} as const;
export const MCP_TOOL_NAMES = ['search_docs', 'get_doc', 'lookup_error'] as const;

const DEFAULT_BASE_URL = 'https://docs.kblabs.ru';
const DEFAULT_SEARCH_LIMIT = 5;
const MAX_EXCERPT_CHARS = 240;
const MAX_ERROR_CODE_LEN = 120;
const LOG_PATH_GUIDANCE = '<dataDir>/logs/kb-create.jsonl';
const LOG_INSPECTION_NOTE =
  'Inspect structured installer logs at <dataDir>/logs/kb-create.jsonl (typically ${XDG_DATA_HOME:-$HOME/.local/share}/kb-create/logs/kb-create.jsonl) for the matching event and correlationId.';

export type JsonRpcId = string | number | null;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  error: JsonRpcErrorObject;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;

export interface DocsMcpOptions {
  contentRoot?: string;
  baseUrl?: string;
}

export interface DocSearchResultItem {
  title: string;
  url: string;
  excerpt: string;
  kind: 'doc' | 'error';
}

interface McpToolDefinition {
  name: (typeof MCP_TOOL_NAMES)[number];
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: {
    readOnlyHint: true;
    destructiveHint: false;
    idempotentHint: true;
    openWorldHint: false;
  };
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

const TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: 'search_docs',
    description: 'Search KB Labs documentation pages and kb-create error catalog entries.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_QUERY_LEN,
          description: 'Search query text.',
        },
        locale: {
          type: 'string',
          enum: ['en', 'ru'],
          description: 'Documentation locale (defaults to "en").',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_LIMIT,
          description: `Maximum number of results to return (1..${MAX_LIMIT}, defaults to ${DEFAULT_SEARCH_LIMIT}).`,
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'get_doc',
    description: 'Fetch a single KB Labs documentation markdown page by relative slug (optionally filtered to a specific H2/H3 section).',
    inputSchema: {
      type: 'object',
      properties: {
        slug: {
          type: 'string',
          minLength: 1,
          description: 'Relative documentation slug (e.g. "build/first-plugin" or "use/quick-start").',
        },
        locale: {
          type: 'string',
          enum: ['en', 'ru'],
          description: 'Documentation locale (defaults to "en").',
        },
        section: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description: 'Optional H2/H3 heading slug or heading title substring to fetch only one section.',
        },
      },
      required: ['slug'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: 'lookup_error',
    description: 'Look up a kb-create KB_* error code with cause, fix steps, and log guidance.',
    inputSchema: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_ERROR_CODE_LEN,
          description: 'Error code to look up (e.g. "KB_INSTALL_PORT_IN_USE").',
        },
      },
      required: ['code'],
      additionalProperties: false,
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isValidId(value: unknown): value is JsonRpcId {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

function jsonRpcError(id: JsonRpcId, code: number, message: string): JsonRpcErrorResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: { code, message },
  };
}

function jsonRpcResult(id: JsonRpcId, result: unknown): JsonRpcSuccessResponse {
  return {
    jsonrpc: '2.0',
    id,
    result,
  };
}

function toolResult(payload: unknown, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text: JSON.stringify(payload, null, 2),
      },
    ],
    isError,
  };
}

function normalizeBaseUrl(baseUrl: string | undefined): string {
  const value = (baseUrl ?? DEFAULT_BASE_URL).trim();
  return value.replace(/\/+$/, '') || DEFAULT_BASE_URL;
}

function getRealContentRoot(contentRoot: string | undefined): string | null {
  const resolved = path.resolve(contentRoot ?? path.resolve(process.cwd(), 'content'));
  try {
    const stat = fs.statSync(resolved);
    if (!stat.isDirectory()) return null;
    return fs.realpathSync(resolved);
  } catch {
    return null;
  }
}

function isInsideRoot(targetPath: string, realRoot: string): boolean {
  const rootPrefix = `${realRoot}${path.sep}`;
  return targetPath.startsWith(rootPrefix);
}

function fileToCleanSlug(rel: string): string {
  return rel
    .replace(/\.(mdx|md)$/, '')
    .replace(/\/index$/, '')
    .replace(/^index$/, '');
}

function buildDocUrl(baseUrl: string, locale: string, cleanSlug: string): string {
  return cleanSlug ? `${baseUrl}/${locale}/${cleanSlug}` : `${baseUrl}/${locale}`;
}

function stripMdx(content: string): string {
  return content
    .replace(/^---[\s\S]*?---/, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/```[A-Za-z0-9_-]*[^\n]*\n([\s\S]*?)```/g, ' $1 ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/[*_]{1,3}([^*_]+)[*_]{1,3}/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function collectDocFiles(dir: string, realRoot: string, base = ''): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
    const rel = base ? `${base}/${entry.name}` : entry.name;
    const fullPath = path.join(dir, entry.name);

    let realPath: string;
    let stat: fs.Stats;
    try {
      realPath = fs.realpathSync(fullPath);
      if (!isInsideRoot(realPath, realRoot)) continue;
      stat = fs.statSync(realPath);
    } catch {
      continue;
    }

    if (stat.isDirectory()) {
      files.push(...collectDocFiles(realPath, realRoot, rel));
    } else if (stat.isFile() && (entry.name.endsWith('.mdx') || entry.name.endsWith('.md'))) {
      files.push(rel);
    }
  }
  return files;
}

function validateDocSlug(rawSlug: string): { normalized: string; explicitExt: '.mdx' | '.md' | null } | null {
  if (!rawSlug || rawSlug.length > 300) return null;
  if (rawSlug.startsWith('/')) return null;
  if (/[\u0000-\u001f\u007f\\:?#]/.test(rawSlug)) return null;
  if (rawSlug.includes('..')) return null;

  const segments = rawSlug.split('/');
  if (segments.some((segment) => segment.length === 0 || segment.startsWith('.') || segment.startsWith('_'))) {
    return null;
  }

  const lastSegment = segments[segments.length - 1];
  let explicitExt: '.mdx' | '.md' | null = null;
  if (lastSegment.endsWith('.mdx')) {
    explicitExt = '.mdx';
  } else if (lastSegment.endsWith('.md')) {
    explicitExt = '.md';
  } else if (lastSegment.includes('.')) {
    return null;
  }

  for (const segment of segments) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(segment)) {
      return null;
    }
  }

  return { normalized: segments.join('/'), explicitExt };
}

function resolveDocFileInLocale(
  realRoot: string,
  locale: string,
  normalized: string,
  explicitExt: '.mdx' | '.md' | null,
): { filePath: string; rel: string } | null {
  const localeDir = path.resolve(realRoot, locale);
  if (!isInsideRoot(localeDir, realRoot)) return null;

  const candidates = explicitExt
    ? [normalized]
    : [
        `${normalized}.mdx`,
        `${normalized}.md`,
        `${normalized}/index.mdx`,
        `${normalized}/index.md`,
      ];

  for (const rel of candidates) {
    const resolved = path.resolve(localeDir, rel);
    if (!isInsideRoot(resolved, realRoot)) continue;

    try {
      const realFile = fs.realpathSync(resolved);
      if (!isInsideRoot(realFile, realRoot)) continue;
      if (!realFile.endsWith('.mdx') && !realFile.endsWith('.md')) continue;
      const stat = fs.statSync(realFile);
      if (!stat.isFile()) continue;
      return { filePath: realFile, rel };
    } catch {
      continue;
    }
  }

  return null;
}

function tokenizeQuery(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9а-яё_-]+/i)
    .filter((token) => token.length > 0)
    .slice(0, 20);
}

function buildExcerpt(text: string, queryLower: string, tokens: string[]): string {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.length <= MAX_EXCERPT_CHARS) return normalized;

  const lower = normalized.toLowerCase();
  let matchIndex = lower.indexOf(queryLower);
  if (matchIndex === -1) {
    for (const token of tokens) {
      const idx = lower.indexOf(token);
      if (idx !== -1) {
        matchIndex = idx;
        break;
      }
    }
  }

  if (matchIndex === -1) {
    return `${normalized.slice(0, MAX_EXCERPT_CHARS - 1).trimEnd()}…`;
  }

  const start = Math.max(0, matchIndex - 60);
  const end = Math.min(normalized.length, start + MAX_EXCERPT_CHARS);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < normalized.length ? '…' : '';
  return `${prefix}${normalized.slice(start, end).trim()}${suffix}`;
}

function scoreField(text: string, queryLower: string, tokens: string[], exactWeight: number, tokenWeight: number): number {
  if (!text) return 0;
  const lower = text.toLowerCase();
  let score = 0;
  if (lower.includes(queryLower)) {
    score += exactWeight;
  }
  for (const token of tokens) {
    if (lower.includes(token)) {
      score += tokenWeight;
    }
  }
  return score;
}

function scoreErrorEntry(entry: KbCreateErrorEntry, queryLower: string, tokens: string[]): number {
  const codeLower = entry.code.toLowerCase();
  let score = 0;
  if (codeLower === queryLower) {
    score += 200;
  } else if (codeLower.includes(queryLower)) {
    score += 80;
  }
  for (const token of tokens) {
    if (codeLower.includes(token)) score += 20;
  }
  score += scoreField(entry.summary, queryLower, tokens, 40, 10);
  score += scoreField(entry.cause, queryLower, tokens, 20, 5);
  score += scoreField(entry.fixSteps.join(' '), queryLower, tokens, 15, 4);
  score += scoreField(entry.fixCommands.join(' '), queryLower, tokens, 15, 4);
  return score;
}

function runSearchDocs(
  args: Record<string, unknown>,
  options: DocsMcpOptions,
): JsonRpcSuccessResponse | JsonRpcErrorResponse {
  const rawQuery = args.query;
  if (typeof rawQuery !== 'string') {
    throw new InvalidParamsError('Parameter "query" must be a non-empty string');
  }
  const query = rawQuery.trim();
  if (query.length === 0 || query.length > MAX_QUERY_LEN) {
    throw new InvalidParamsError(`Parameter "query" must be 1..${MAX_QUERY_LEN} characters`);
  }

  let locale = 'en';
  if (args.locale !== undefined) {
    if (typeof args.locale !== 'string') {
      throw new InvalidParamsError('Parameter "locale" must be "en" or "ru"');
    }
    const parsedLocale = parseSearchLocale(args.locale);
    if (!parsedLocale) {
      throw new InvalidParamsError('Parameter "locale" must be "en" or "ru"');
    }
    locale = parsedLocale;
  }

  let limit = DEFAULT_SEARCH_LIMIT;
  if (args.limit !== undefined) {
    if (typeof args.limit !== 'number' || !Number.isInteger(args.limit) || args.limit < 1) {
      throw new InvalidParamsError(`Parameter "limit" must be an integer between 1 and ${MAX_LIMIT}`);
    }
    limit = Math.min(args.limit, MAX_LIMIT);
  }

  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const queryLower = query.toLowerCase();
  const tokens = tokenizeQuery(query);
  const ranked: Array<{ score: number; item: DocSearchResultItem }> = [];

  const realRoot = getRealContentRoot(options.contentRoot);
  if (realRoot) {
    const enDir = path.resolve(realRoot, 'en');
    const localeDir = path.resolve(realRoot, locale);
    const enFiles = collectDocFiles(enDir, realRoot);
    const localeFiles = new Set(collectDocFiles(localeDir, realRoot));

    for (const rel of enFiles) {
      const sourceDir = localeFiles.has(rel) ? localeDir : enDir;
      const fullPath = path.resolve(sourceDir, rel);
      let raw: string;
      try {
        const realFile = fs.realpathSync(fullPath);
        if (!isInsideRoot(realFile, realRoot)) continue;
        raw = fs.readFileSync(realFile, 'utf8');
      } catch {
        continue;
      }

      const { content, data } = matter(raw);
      if (data.hidden) continue;

      const cleanSlug = fileToCleanSlug(rel);
      const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : cleanSlug || 'Docs';
      const description = typeof data.description === 'string' ? data.description.trim() : '';
      let expandedForSearch = content;
      try {
        expandedForSearch = syncDocSources(content, rel, mcpGeneratedSources, mcpDocSnapshots);
      } catch {
        expandedForSearch = content;
      }
      const body = stripMdx(expandedForSearch);

      const score =
        scoreField(title, queryLower, tokens, 60, 15) +
        scoreField(cleanSlug, queryLower, tokens, 35, 10) +
        scoreField(description, queryLower, tokens, 30, 8) +
        scoreField(body, queryLower, tokens, 12, 3);

      if (score > 0) {
        ranked.push({
          score,
          item: {
            title,
            url: buildDocUrl(baseUrl, locale, cleanSlug),
            excerpt: buildExcerpt(description || body, queryLower, tokens),
            kind: 'doc',
          },
        });
      }
    }
  }

  for (const entry of KB_CREATE_ERRORS) {
    const score = scoreErrorEntry(entry, queryLower, tokens);
    if (score > 0) {
      ranked.push({
        score,
        item: {
          title: entry.code,
          url: `${baseUrl}/${locale}/errors/${entry.code}`,
          excerpt: buildExcerpt(`${entry.summary} ${entry.cause}`, queryLower, tokens),
          kind: 'error',
        },
      });
    }
  }

  ranked.sort((a, b) => b.score - a.score || a.item.title.localeCompare(b.item.title));
  const results = ranked.slice(0, limit).map((entry) => entry.item);

  return jsonRpcResult(null, toolResult({ query, locale, results }));
}

function extractDocSections(markdown: string): Array<{
  id: string;
  title: string;
  level: 2 | 3;
  startLine: number;
}> {
  const sections: Array<{ id: string; title: string; level: 2 | 3; startLine: number }> = [];
  const nextSlug = createHeadingSlugger();
  const lines = markdown.split('\n');
  let inFence = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const h2 = line.match(/^##\s+(.+?)\s*#*\s*$/);
    const h3 = line.match(/^###\s+(.+?)\s*#*\s*$/);
    if (h2) {
      const rawTitle = h2[1]!.trim();
      sections.push({ id: nextSlug(rawTitle), title: stripInlineMarkdown(rawTitle), level: 2, startLine: i });
    } else if (h3) {
      const rawTitle = h3[1]!.trim();
      sections.push({ id: nextSlug(rawTitle), title: stripInlineMarkdown(rawTitle), level: 3, startLine: i });
    } else {
      const other = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
      if (other) nextSlug(other[1]!.trim());
    }
  }
  return sections;
}

function sliceDocSection(
  markdown: string,
  sections: ReturnType<typeof extractDocSections>,
  sectionQuery: string,
): { matched: { id: string; title: string; level: 2 | 3 }; body: string } | null {
  const needle = sectionQuery.trim().replace(/^#+/, '').toLowerCase();
  const idx = sections.findIndex(
    (sec) => sec.id.toLowerCase() === needle || sec.title.toLowerCase().includes(needle),
  );
  if (idx === -1) return null;
  const target = sections[idx]!;
  let endLine = markdown.split('\n').length;
  for (let next = idx + 1; next < sections.length; next += 1) {
    if (sections[next]!.level <= target.level) {
      endLine = sections[next]!.startLine;
      break;
    }
  }
  const lines = markdown.split('\n');
  return {
    matched: { id: target.id, title: target.title, level: target.level },
    body: lines.slice(target.startLine, endLine).join('\n').trim(),
  };
}

function runGetDoc(
  args: Record<string, unknown>,
  options: DocsMcpOptions,
): JsonRpcSuccessResponse {
  const rawSlug = args.slug;
  if (typeof rawSlug !== 'string') {
    throw new InvalidParamsError('Parameter "slug" must be a relative documentation slug');
  }

  const validated = validateDocSlug(rawSlug.trim());
  if (!validated) {
    throw new InvalidParamsError('Invalid documentation slug');
  }

  let locale = 'en';
  if (args.locale !== undefined) {
    if (typeof args.locale !== 'string') {
      throw new InvalidParamsError('Parameter "locale" must be "en" or "ru"');
    }
    const parsedLocale = parseSearchLocale(args.locale);
    if (!parsedLocale) {
      throw new InvalidParamsError('Parameter "locale" must be "en" or "ru"');
    }
    locale = parsedLocale;
  }

  let sectionFilter: string | undefined;
  if (args.section !== undefined) {
    if (typeof args.section !== 'string' || args.section.trim().length === 0 || args.section.length > 200) {
      throw new InvalidParamsError('Parameter "section" must be a non-empty string up to 200 characters');
    }
    sectionFilter = args.section.trim();
  }

  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const realRoot = getRealContentRoot(options.contentRoot);
  if (!realRoot) {
    return jsonRpcResult(null, toolResult({ found: false, slug: validated.normalized, locale, error: 'Documentation root unavailable' }, true));
  }

  const match =
    resolveDocFileInLocale(realRoot, locale, validated.normalized, validated.explicitExt) ??
    (locale !== 'en'
      ? resolveDocFileInLocale(realRoot, 'en', validated.normalized, validated.explicitExt)
      : null);

  if (!match) {
    return jsonRpcResult(null, toolResult({ found: false, slug: validated.normalized, locale, error: 'Documentation page not found' }, true));
  }

  const raw = fs.readFileSync(match.filePath, 'utf8');
  const { content, data } = matter(raw);
  if (data.hidden) {
    return jsonRpcResult(null, toolResult({ found: false, slug: validated.normalized, locale, error: 'Documentation page not found' }, true));
  }

  let expandedContent = content;
  try {
    expandedContent = syncDocSources(content, match.rel, mcpGeneratedSources, mcpDocSnapshots);
  } catch {
    expandedContent = content;
  }

  const cleanSlug = fileToCleanSlug(match.rel);
  const rawSections = extractDocSections(expandedContent);
  const sections = rawSections.map(({ id, title: secTitle, level }) => ({ id, title: secTitle, level }));

  let finalBody = expandedContent;
  let matchedSection: { id: string; title: string; level: 2 | 3 } | undefined;
  if (sectionFilter) {
    const sliced = sliceDocSection(expandedContent, rawSections, sectionFilter);
    if (!sliced) {
      return jsonRpcResult(
        null,
        toolResult(
          {
            found: false,
            slug: cleanSlug,
            locale,
            section: sectionFilter,
            error: `Section "${sectionFilter}" not found on "${cleanSlug}"`,
            sections,
          },
          true,
        ),
      );
    }
    finalBody = sliced.body;
    matchedSection = sliced.matched;
  }

  const truncated = finalBody.length > MAX_DOC_CHARS;
  const boundedContent = truncated ? finalBody.slice(0, MAX_DOC_CHARS) : finalBody;
  const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : cleanSlug || 'Docs';
  const description = typeof data.description === 'string' ? data.description.trim() : undefined;
  const pageUrl = buildDocUrl(baseUrl, locale, cleanSlug);

  return jsonRpcResult(
    null,
    toolResult({
      found: true,
      title,
      ...(description ? { description } : {}),
      slug: cleanSlug,
      locale,
      url: matchedSection ? `${pageUrl}#${matchedSection.id}` : pageUrl,
      ...(matchedSection ? { section: matchedSection } : {}),
      sections,
      truncated,
      content: boundedContent,
    }),
  );
}

function runLookupError(
  args: Record<string, unknown>,
  options: DocsMcpOptions,
): JsonRpcSuccessResponse {
  const rawCode = args.code;
  if (typeof rawCode !== 'string') {
    throw new InvalidParamsError('Parameter "code" must be a non-empty string');
  }

  const code = rawCode.trim().toUpperCase();
  if (code.length === 0 || code.length > MAX_ERROR_CODE_LEN) {
    throw new InvalidParamsError(`Parameter "code" must be 1..${MAX_ERROR_CODE_LEN} characters`);
  }

  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const entry = findKbCreateError(code);
  if (!entry) {
    return jsonRpcResult(
      null,
      toolResult(
        {
          found: false,
          code,
          error: `Unknown kb-create error code: ${code}`,
          catalogUrl: `${baseUrl}/errors`,
          logPath: LOG_PATH_GUIDANCE,
          logGuidance: LOG_INSPECTION_NOTE,
        },
        true,
      ),
    );
  }

  return jsonRpcResult(
    null,
    toolResult({
      found: true,
      code: entry.code,
      category: entry.category,
      area: entry.area,
      stage: entry.stage,
      httpStatus: entry.httpStatus,
      retryable: entry.retryable,
      summary: entry.summary,
      cause: entry.cause,
      fixSteps: entry.fixSteps,
      fixCommands: entry.fixCommands,
      logPath: LOG_PATH_GUIDANCE,
      logGuidance: LOG_INSPECTION_NOTE,
      canonicalPath: `/errors/${entry.code}`,
      url: `${baseUrl}/errors/${entry.code}`,
    }),
  );
}

class InvalidParamsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidParamsError';
  }
}

export function handleMcpRequest(rawBody: string, options: DocsMcpOptions = {}): JsonRpcResponse | null {
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_BODY_BYTES) {
    return jsonRpcError(null, -32600, `Request body exceeds maximum size of ${MAX_BODY_BYTES} bytes`);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return jsonRpcError(null, -32700, 'Parse error');
  }

  if (!isPlainObject(payload)) {
    return jsonRpcError(null, -32600, 'Invalid Request');
  }

  const hasId = Object.prototype.hasOwnProperty.call(payload, 'id');
  const id: JsonRpcId = hasId && isValidId(payload.id) ? payload.id : null;

  if (
    payload.jsonrpc !== '2.0' ||
    typeof payload.method !== 'string' ||
    payload.method.length === 0 ||
    (hasId && !isValidId(payload.id))
  ) {
    return jsonRpcError(id, -32600, 'Invalid Request');
  }

  const method = payload.method;
  const params = payload.params;

  if (method === 'notifications/initialized') {
    return null;
  }

  if (method === 'initialize') {
    return jsonRpcResult(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: MCP_SERVER_INFO,
      capabilities: {
        tools: {},
      },
    });
  }

  if (method === 'ping') {
    return jsonRpcResult(id, {});
  }

  if (method === 'tools/list') {
    return jsonRpcResult(id, {
      tools: TOOL_DEFINITIONS,
    });
  }

  if (method === 'tools/call') {
    if (!isPlainObject(params) || typeof params.name !== 'string') {
      return jsonRpcError(id, -32602, 'Invalid params: expected { name, arguments? }');
    }

    const rawArgs = params.arguments === undefined ? {} : params.arguments;
    if (!isPlainObject(rawArgs)) {
      return jsonRpcError(id, -32602, 'Invalid params: "arguments" must be an object');
    }

    try {
      let response: JsonRpcSuccessResponse | JsonRpcErrorResponse;
      switch (params.name) {
        case 'search_docs':
          response = runSearchDocs(rawArgs, options);
          break;
        case 'get_doc':
          response = runGetDoc(rawArgs, options);
          break;
        case 'lookup_error':
          response = runLookupError(rawArgs, options);
          break;
        default:
          return jsonRpcError(id, -32602, `Unknown tool: ${params.name}`);
      }
      return { ...response, id };
    } catch (err) {
      if (err instanceof InvalidParamsError) {
        return jsonRpcError(id, -32602, err.message);
      }
      return jsonRpcError(id, -32603, 'Internal error');
    }
  }

  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}
