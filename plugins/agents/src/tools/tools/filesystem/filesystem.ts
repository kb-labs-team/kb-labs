import type { ToolRunScope } from '../../../contracts/tool-pack.js';
/**
 * Filesystem tools for agent operations
 *
 * Features:
 * - Atomic operations with offset/limit for large files
 * - Path traversal protection
 * - Clear error messages for agent understanding
 * - Size limits to prevent context overflow
 */

import * as fs from 'node:fs';
import { sourceDeclaration } from '../../../shared/source-declaration.js';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import type { Tool, ToolContext } from '../../types.js';
import { toolError } from '../shared/tool-error.js';
import { pluginSourceBatch } from './plugin-source-batch.js';
import { FILESYSTEM_CONFIG } from '../../config.js';
import { currentRevision, fileRevision, normalizeOffsetLimit, recordFileWrite, revisionKey, validatePath, suggestDirectory } from '../../utils.js';

// ═══════════════════════════════════════════════════════════════════════════
// Constants (sourced from centralized config)
// ═══════════════════════════════════════════════════════════════════════════

const MAX_FILE_SIZE = FILESYSTEM_CONFIG.maxFileSize;
const MAX_LINES_PER_READ = FILESYSTEM_CONFIG.maxLinesPerRead;
const DEFAULT_LINES = FILESYSTEM_CONFIG.defaultLines;
const MAX_WRITE_SIZE = FILESYSTEM_CONFIG.maxWriteSize;
const DEFAULT_LIST_LIMIT = FILESYSTEM_CONFIG.defaultListLimit;
const MAX_LIST_LIMIT = FILESYSTEM_CONFIG.maxListLimit;
const MAX_OUTPUT_CHARS = FILESYSTEM_CONFIG.maxOutputChars;
const MAX_MATCH_LOCATIONS = 8;

function textRows(content: string): string[] {
  const rows = content.split('\n');
  if (rows.at(-1) === '') {rows.pop();}
  return rows;
}

function endOfFile(content: string): string {
  const ending = !content ? 'empty' : content.endsWith('\r\n') ? 'CRLF'
    : content.endsWith('\n') ? 'LF' : 'no final newline';
  return `end of file (${ending})`;
}

// A short navigation hint only. Never resolve a read or authorize an edit by similarity.
function declarationHint(lines: readonly string[], anchor: string): string {
  const target = sourceDeclaration.exec(anchor.trim())?.[1]?.toLowerCase();
  const fallback = 'Use grep_search for a shorter term and read the matching offset.';
  if (!target || target.length < 4) {return fallback;}
  const choices: {name: string; offset: number; score: number}[] = [];
  for (const [index, line] of lines.entries()) {
    const name = sourceDeclaration.exec(line)?.[1];
    if (!name || name.length < 4) {continue;}
    const key = name.toLowerCase();
    if (!key.includes(target) && !target.includes(key)) {continue;}
    choices.push({name, offset: index + 1, score: Math.abs(key.length - target.length)});
  }
  const hints = choices.sort((a, b) => a.score - b.score).slice(0, 3)
    .map(item => item.name + ' (offset=' + item.offset + ')');
  return hints.length ? 'Possible declarations in this file: ' + hints.join(', ') +
    '. Retry fs_read with the selected offset instead of anchor.' : fallback;
}

function matchStartLines(content: string, match: string): number[] {
  const lines: number[] = [];
  let offset = 0;
  let line = 1;
  while (lines.length < MAX_MATCH_LOCATIONS) {
    const index = content.indexOf(match, offset);
    if (index < 0) { break; }
    line += content.slice(offset, index).split('\n').length - 1;
    lines.push(line);
    offset = index + match.length;
    line += match.split('\n').length - 1;
  }
  return lines;
}

// Diagnostic only. Compare complete lines and reject overlapping alternatives.
function whitespaceRange(content: string, match: string): {offset: number; limit: number} | undefined {
  if (match.length > 8000 || match.trim().length < 8) {return undefined;}
  const lines = match.split(/\r?\n/);
  if (lines.at(-1) === '') {lines.pop();}
  if (lines.length > 64) {return undefined;}
  const normalize = (items: string[]) => '\n' + items.map(line => line.trim()).join('\n') + '\n';
  const haystack = normalize(content.split(/\r?\n/));
  const needle = normalize(lines);
  const start = haystack.indexOf(needle);
  if (start < 0 || haystack.indexOf(needle, start + 1) >= 0) {return undefined;}
  return {offset: haystack.slice(0, start).split('\n').length, limit: lines.length};
}

function whitespaceHint(content: string, match: string, offset: number): string {
  const actual = content.split('\n');
  const requested = match.split('\n');
  const describe = (space: string) => space.length > 24 ? space.length + ' characters' : JSON.stringify(space);
  for (const [index, wanted] of requested.entries()) {
    const row = offset - 1 + index;
    const raw = actual[row];
    if (raw === undefined || (index === requested.length - 1 && !wanted)) {break;}
    const crlf = row < actual.length - 1 && raw.endsWith('\r');
    const text = crlf ? raw.slice(0, -1) : raw;
    if (index === requested.length - 1 ? text === wanted : raw === wanted) {continue;}
    const leading = text.slice(0, text.length - text.trimStart().length);
    const trailing = text.slice(Math.max(leading.length, text.trimEnd().length));
    if (/[^ \t]/.test(leading + trailing)) {return '';}
    const ending = crlf ? 'CRLF' : row < actual.length - 1 ? 'LF' : 'EOF';
    return ` Line ${row + 1}: leading=${describe(leading)}, trailing=${describe(trailing)}, ending=${ending}.`;
  }
  return '';
}

function uniqueAnchorLine(content: string, match: string): number | undefined {
  const fileLines = content.split(/\r?\n/);
  const candidates = new Set(match.split(/\r?\n/).filter(line => line.trim().length >= 8));
  const locations: number[] = [];
  const counts = new Map<string, number>();
  const positions = new Map<string, number>();
  fileLines.forEach((line, index) => {
    if (candidates.has(line)) {
      counts.set(line, (counts.get(line) ?? 0) + 1);
      positions.set(line, index + 1);
    }
  });
  for (const [line, count] of counts) {
    const position = positions.get(line);
    if (count === 1 && position !== undefined) { locations.push(position); }
  }
  return locations.length === 1 ? locations[0] : undefined;
}

// ═══════════════════════════════════════════════════════════════════════════
// Output trimming
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Trim output to maxChars, appending a clear continuation hint.
 * Always shown when output is large — tells agent exactly what to do next.
 */
function trimOutput(output: string, maxChars: number, continuationHint: string): string {
  if (output.length <= maxChars) {return output;}
  const trimmed = output.slice(0, maxChars);
  return `${trimmed}\n\n⚠️ OUTPUT TRIMMED (${output.length.toLocaleString()} chars → ${maxChars.toLocaleString()} shown)\n${continuationHint}`;
}

// ═══════════════════════════════════════════════════════════════════════════
// Helpers
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Validate path is within working directory (prevent path traversal)
 */
/**
 * Format file size for display
 */
function formatSize(bytes: number): string {
  if (bytes < 1024) {return `${bytes} bytes`;}
  if (bytes < 1024 * 1024) {return `${(bytes / 1024).toFixed(1)} KB`;}
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Compute SHA-256 hash of content
 */
export function computeHash(content: string): string {
  return crypto.createHash('sha256').update(content, 'utf-8').digest('hex');
}

function normalizeListWindow(input: Record<string, unknown>): { offset: number; limit: number } {
  return normalizeOffsetLimit(input, { defaultLimit: DEFAULT_LIST_LIMIT, maxLimit: MAX_LIST_LIMIT });
}

// ═══════════════════════════════════════════════════════════════════════════
// fs_read - Read file with offset/limit support
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Read file contents with optional line range
 */
export function createFsReadTool(context: ToolContext): Tool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'fs_read',
        description: `Read near a hit by anchor or offset and limit. Use continuation for more.`,
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Project-relative file.',
            },
            anchor: {
              type: 'string',
              description: 'Unique literal line substring, instead of offset. Default 32 lines.',
            },
            offset: {
              type: 'number',
              description: 'First line (default 1).',
            },
            limit: {
              type: 'number',
              description: `Line count, up to ${MAX_LINES_PER_READ}. Output is also capped at 8000 characters.`,
            },
          },
          required: ['path'],
        },
      },
    },
    executor: async (input: Record<string, unknown>) => {
      if (typeof input.path !== 'string') {
        return toolError({
          code: 'INVALID_ARGUMENT',
          message: 'path must be a string.',
          retryable: true,
          hint: 'Provide a string file path relative to the working directory.',
        });
      }
      const filePath = input.path;
      const anchor = input.anchor;
      if (anchor !== undefined && (typeof anchor !== 'string' || !anchor.trim() ||
          /[\r\n]/.test(anchor) || anchor.length > 512 || input.offset !== undefined)) {
        return toolError({
          code: 'INVALID_ARGUMENT', retryable: true,
          message: 'Use a nonempty literal anchor on a single line (up to 512 characters) without offset.',
          hint: 'Supply either anchor or offset, with an optional line limit.',
        });
      }
      let offset = Math.max(1, (input.offset as number) || 1);
      const requestedLimit = (input.limit as number) || (anchor === undefined ? DEFAULT_LINES : 32);
      const limit = Math.min(requestedLimit, MAX_LINES_PER_READ);

      // Validate path
      const pathValidation = validatePath(context.workingDir, filePath);
      if (!pathValidation.valid) {
        return toolError({
          code: 'PATH_VALIDATION_FAILED',
          message: pathValidation.error || 'Invalid path',
          retryable: false,
          hint: 'Use a path inside working directory.',
          details: { filePath, workingDir: context.workingDir },
        });
      }

      const fullPath = pathValidation.resolved;

      // Check file exists
      if (!fs.existsSync(fullPath)) {
        return toolError({
          code: 'FILE_NOT_FOUND',
          message: `"${filePath}" does not exist.`,
          retryable: true,
          hint: `Use fs_list(path="${path.dirname(filePath) || '.'}") to inspect available files.`,
          details: { filePath, workingDir: context.workingDir },
        });
      }

      // Check if it's a file
      const stats = fs.statSync(fullPath);
      if (stats.isDirectory()) {
        return toolError({
          code: 'NOT_A_FILE',
          message: `"${filePath}" is a directory, not a file.`,
          retryable: false,
          hint: 'Use fs_list for directories or provide a file path.',
          details: { filePath },
        });
      }

      // Check file size
      if (stats.size > MAX_FILE_SIZE) {
        return toolError({
          code: 'FILE_TOO_LARGE',
          message: `"${filePath}" is ${formatSize(stats.size)}, exceeds limit ${formatSize(MAX_FILE_SIZE)}.`,
          retryable: false,
          hint: 'A line limit cannot lower the file size. Use grep_search with a specific pattern and filePattern, or request a smaller file.',
          details: { filePath, size: stats.size, maxSize: MAX_FILE_SIZE },
        });
      }

      // Read file
      const content = fs.readFileSync(fullPath, 'utf-8');
      const allLines = textRows(content);
      const totalLines = allLines.length;

      if (typeof anchor === 'string') {
        const hits: number[] = [];
        for (const [index, line] of allLines.entries()) {
          if (line.includes(anchor)) { hits.push(index + 1); }
          if (hits.length >= MAX_MATCH_LOCATIONS) { break; }
        }
        if (hits.length !== 1) {
          return toolError({
            code: 'INVALID_ARGUMENT', retryable: true,
            message: hits.length ? `Anchor matches multiple lines including ${hits.join(', ')}.` : 'Literal anchor not found.',
            hint: hits.length ? 'Use a more specific anchor or select one line with offset.' : declarationHint(allLines, anchor),
          });
        }
        offset = hits[0]!;
      }

      // Validate offset
      if (offset > Math.max(1, totalLines)) {
        return toolError({
          code: 'OFFSET_OUT_OF_RANGE',
          message: `Requested offset ${offset} but file has ${totalLines} lines.`,
          retryable: true,
          hint: totalLines ? `Use offset between 1 and ${totalLines}.` : 'Read the empty file without offset.',
          details: { filePath, offset, totalLines },
        });
      }

      // Keep the entire response within the context filter's 8,000-character limit.
      // Count the header and continuation hint as well as numbered lines.
      const readOutputLimit = Math.min(MAX_OUTPUT_CHARS, 8000);
      const startIndex = offset - 1;
      const requestedEnd = Math.min(startIndex + limit, totalLines);
      const makeHeader = (end: number): string => {
        if (!totalLines) {return `File: ${filePath}\nLines: 0\n${endOfFile(content)}`;}
        const status = end === totalLines ? endOfFile(content)
          : end < requestedEnd || requestedLimit > MAX_LINES_PER_READ
            ? `Output capped. Continue at offset=${end + 1} if needed.`
            : `Range complete. Optional offset=${end + 1}.`;
        return `File: ${filePath}\nLines: ${offset}-${end} of ${totalLines}\n${status}`;
      };
      const numberedLines: string[] = [];
      let bodyLength = 0;
      let endIndex = startIndex;
      for (let index = startIndex; index < requestedEnd; index++) {
        const line = `${String(index + 1).padStart(5, ' ')}→${allLines[index]}`;
        const candidateLength = bodyLength + 1 + line.length;
        if (makeHeader(index + 1).length + candidateLength > readOutputLimit) { break; }
        numberedLines.push(line);
        bodyLength = candidateLength;
        endIndex = index + 1;
      }

      let output: string;
      if (endIndex === startIndex && requestedEnd > startIndex) {
        // A single line cannot fit. Preview it and explicitly allow skipping it.
        const header = `File: ${filePath}\nLine ${offset} is too long to display in full (truncated preview).\n`;
        const hint = offset < totalLines
          ? `\nContinue with fs_read(path="${filePath}", offset=${offset + 1}).`
          : '\nThis is the last line.';
        const prefix = `${String(offset).padStart(5, ' ')}→`;
        output = header + prefix + allLines[startIndex]!.slice(0, Math.max(0, readOutputLimit - header.length - prefix.length - hint.length)) + hint;
      } else {
        output = makeHeader(endIndex) + numberedLines.map(line => `\n${line}`).join('');
      }
      const hasMore = endIndex < totalLines;

      // Register this file as read so fs_patch / fs_edit can edit it.
      // We update context directly here — this is the single authoritative place
      // to mark a file as "seen", regardless of whether the read was partial or full.
      const hash = computeHash(content);
      context.filesRead?.add(filePath);
      const key = revisionKey(context.workingDir, filePath);
      (context.filesReadHash ??= new Map()).set(key, hash);
      (context.readRevisions ??= new Map()).set(key, fileRevision(stats));

      return {
        success: true,
        output,
        metadata: {
          filePath,
          totalLines,
          readFrom: totalLines ? offset : 0,
          readTo: endIndex,
          hasMore,
          fileSize: stats.size,
          contentHash: hash,
        },
      };
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// fs_write - Write file with size limits
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Write content to a file
 */
function writePluginSources(context: ToolContext, batch: NonNullable<ReturnType<typeof pluginSourceBatch>>, runScope?: ToolRunScope) {
  if ('error' in batch) {
    return toolError({ code: 'INVALID_SOURCE_BATCH', message: batch.error, retryable: false });
  }
  const changeSnapshots = [];
  try {
    const targets = batch.files.map(({ path: filePath, content }) => {
      const target = path.join(batch.base, filePath);
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      const beforeContent = stat ? fs.readFileSync(target, 'utf8') : undefined;
      return { filePath, target, content, beforeContent, mode: stat?.mode };
    });
    for (const { filePath, target, content, beforeContent, mode } of targets) {
      const dir = path.dirname(target);
      fs.mkdirSync(dir, { recursive: true });
      const temporary = path.join(dir, '.' + crypto.randomUUID());
      const descriptor = fs.openSync(temporary, 'wx', mode);
      try {
        try { fs.writeFileSync(descriptor, content); }
        finally { fs.closeSync(descriptor); }
        fs.renameSync(temporary, target);
      } catch (error) {
        fs.rmSync(temporary, { force: true });
        throw error;
      }
      changeSnapshots.push({
        filePath,
        changeSnapshot: { operation: 'write' as const, beforeContent, afterContent: content, isOverwrite: beforeContent !== undefined },
      });
      recordFileWrite(context, filePath, target, computeHash(content), runScope);
    }
  } catch {
    const completed = changeSnapshots.map(entry => entry.filePath);
    const failure = toolError({
      code: 'SOURCE_BATCH_FAILED', message: 'Written files: ' + (completed.join(', ') || 'none') + '.',
      hint: 'Check the destination and permissions, then retry only the remaining files.',
    });
    return { ...failure, metadata: { ...failure.metadata, changeSnapshots } };
  }
  return {
    success: true,
    output: 'Wrote ' + changeSnapshots.length + ' files:\n' + changeSnapshots.map(entry => entry.filePath).join('\n'),
    metadata: { changeSnapshots },
  };
}

export function createFsWriteTool(context: ToolContext): Tool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'fs_write',
        description: `Write whole files. For rewrites read first and set overwrite=true.`,
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Project-relative file.',
            },
            content: {
              type: 'string',
              description: 'Complete file contents.',
            },
            overwrite: {
              type: 'boolean',
              description: 'Replace all contents after a current read.',
            },
            expectedPreviousBytes: {
              type: 'integer',
              description: 'For intentional large whole-file reductions.',
            },
            confirmClear: {
              type: 'boolean',
              description: 'Only for explicitly requested empty or whitespace-only replacements.',
            },
            additionalFiles: {
              type: 'array',
              description: 'Up to five related plugin files under the same .kb/plugins/<slug>/src/. Use project-relative paths.',
              maxItems: 5,
              items: {
                type: 'object',
                properties: { path: { type: 'string' }, content: { type: 'string' } },
                required: ['path', 'content'],
                additionalProperties: false,
              },
            },
          },
          required: ['path', 'content'],
        },
      },
    },
    executor: async (input: Record<string, unknown>, runScope?: ToolRunScope) => {
      const batch = pluginSourceBatch(context.workingDir, input);
      if (batch) { return writePluginSources(context, batch, runScope); }
      const filePath = input.path as string;
      const content = input.content;
      if (typeof content !== 'string') {
        return toolError({
          code: 'INVALID_ARGUMENT', retryable: true,
          message: 'File content must be a string. Nothing was written.',
          hint: 'Supply the complete file content or use fs_replace for a targeted edit.',
        });
      }

      // Validate path (block writes to internal agent state under .kb/agents/)
      const pathValidation = validatePath(context.workingDir, filePath, { blockInternalKbState: true });
      if (!pathValidation.valid) {
        return toolError({
          code: 'PATH_VALIDATION_FAILED',
          message: pathValidation.error || 'Invalid path',
          retryable: false,
          hint: 'Use a path inside working directory.',
          details: { filePath, workingDir: context.workingDir },
        });
      }

      const fullPath = pathValidation.resolved;

      // Check content size
      const contentSize = Buffer.byteLength(content, 'utf-8');
      if (contentSize > MAX_WRITE_SIZE) {
        return {
          success: false,
          error: `CONTENT_TOO_LARGE: Content is ${formatSize(contentSize)}, exceeds limit of ${formatSize(MAX_WRITE_SIZE)}.

HOW TO FIX: Split the content into smaller files or use fs_replace for a targeted edit.`,
        };
      }

      // Check if overwriting existing file
      const isOverwrite = fs.existsSync(fullPath);
      const beforeContent = isOverwrite ? fs.readFileSync(fullPath, 'utf-8') : undefined;

      if (beforeContent !== undefined && beforeContent !== content) {
        if (input.overwrite !== true) {
          return toolError({
            code: 'FILE_ALREADY_EXISTS', retryable: true,
            message: 'File already exists. Nothing was written. fs_write replaces the entire file.',
            hint: 'Use fs_replace to insert at an exact anchor or create a new sibling file. For an intentional complete rewrite, fs_read first and supply overwrite=true with the full file.',
          });
        }
        const previous = context.filesReadHash?.get(revisionKey(context.workingDir, filePath));
        if (!previous || previous !== computeHash(beforeContent)) {
          return toolError({
            code: previous ? 'FILE_CHANGED_SINCE_READ' : 'FILE_NOT_READ', retryable: true,
            message: previous ? 'File changed since the last read. Nothing was written.' : 'A full rewrite requires a current read.',
            hint: 'Call fs_read, preserve unrelated changes and use fs_replace for a partial edit.',
          });
        }
        if (input.confirmClear !== true && !content.trim() && beforeContent.trim()) {
          return toolError({
            code: 'INVALID_ARGUMENT', retryable: true,
            message: 'An empty replacement would clear the existing file. Nothing was written.',
            hint: 'Use fs_replace for a partial edit. Only if the user requested clearing this file, supply overwrite=true and confirmClear=true.',
          });
        }
        const previousBytes = Buffer.byteLength(beforeContent, 'utf8');
        if (previousBytes >= 1024 && contentSize * 2 < previousBytes && content.trim() &&
            input.expectedPreviousBytes !== previousBytes) {
          return toolError({
            code: 'INVALID_ARGUMENT', retryable: true,
            message: `Full replacement would shrink the file from ${previousBytes} to ${contentSize} bytes. Nothing was written.`,
            hint: 'Use fs_replace to insert a fragment at an exact anchor or create a sibling file. Only for an intentional full rewrite removing most content, supply expectedPreviousBytes with the previous byte count.',
          });
        }
      }

      // Create parent directories if needed
      const dir = path.dirname(fullPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      // Write file
      if (beforeContent !== content) {
        try {
          fs.writeFileSync(fullPath, content, {encoding: 'utf-8', flag: isOverwrite ? 'w' : 'wx'});
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error; }
          return toolError({
            code: 'FILE_ALREADY_EXISTS', retryable: true,
            message: 'File appeared during creation. Nothing was written.',
            hint: 'Call fs_read to inspect it and use fs_replace for partial edits.',
          });
        }
      }

      // Update read state so subsequent edits don't require a separate read
      const writeHash = computeHash(content);
      recordFileWrite(context, filePath, fullPath, writeHash, runScope);

      const lineCount = textRows(content).length;

      return {
        success: true,
        output: `${isOverwrite ? 'Overwrote' : 'Created'} file: ${filePath}
Size: ${formatSize(contentSize)}
Lines: ${lineCount}`,
        metadata: {
          filePath,
          fileContent: content,
          size: contentSize,
          lines: lineCount,
          isOverwrite,
          uiHint: 'code',
          // Consumed by ChangeTrackingMiddleware
          changeSnapshot: {
            operation: 'write' as const,
            beforeContent,
            afterContent: content,
            isOverwrite,
          },
        },
      };
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// fs_patch - Edit file by line numbers (like Claude Code)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Edit file by replacing a range of lines
 */
export function createFsPatchTool(context: ToolContext): Tool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'fs_patch',
        description: `Replace a range of lines by line numbers. Use fs_replace instead when possible — it's more reliable. Only use fs_patch for large block replacements where fs_replace match text would be too long. You must fs_read the file first. Line numbers are 1-indexed and inclusive.`,
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Project-relative file.',
            },
            startLine: {
              type: 'number',
              description: 'First line to replace (1-indexed, inclusive)',
            },
            endLine: {
              type: 'number',
              description: 'Last line to replace (1-indexed, inclusive)',
            },
            newContent: {
              type: 'string',
              description: 'New content to replace the line range with',
            },
          },
          required: ['path', 'startLine', 'endLine', 'newContent'],
        },
      },
    },
    executor: async (input: Record<string, unknown>, runScope?: ToolRunScope) => {
      const filePath = input.path as string;
      const startLine = input.startLine as number;
      const endLine = input.endLine as number;
      const newContent = input.newContent as string;

      // Validate path (block writes to internal agent state under .kb/agents/)
      const pathValidation = validatePath(context.workingDir, filePath, { blockInternalKbState: true });
      if (!pathValidation.valid) {
        return { success: false, error: pathValidation.error };
      }

      const fullPath = pathValidation.resolved;

      // ═══════════════════════════════════════════════════════════════════════
      // PROTECTION 1: File must have been read in this session
      // ═══════════════════════════════════════════════════════════════════════
      if (context.filesRead && !context.filesRead.has(filePath)) {
        return toolError({
          code: 'CANNOT_EDIT_UNREAD_FILE',
          message: `File has not been read yet. You must read a file before editing it.`,
          retryable: true,
          hint: `Call fs_read(path="${filePath}") to read the file first, then retry this edit.`,
          details: { filePath, startLine, endLine },
        });
      }

      // Check file exists
      if (!fs.existsSync(fullPath)) {
        return toolError({
          code: 'FILE_NOT_FOUND',
          message: `"${filePath}" does not exist.`,
          retryable: true,
          hint: 'Use fs_list to find files or fs_write to create a new file.',
          details: { filePath },
        });
      }

      // Read current content
      const currentContent = fs.readFileSync(fullPath, 'utf-8');

      // ═══════════════════════════════════════════════════════════════════════
      // PROTECTION 2: File must not have changed since read
      // ═══════════════════════════════════════════════════════════════════════
      if (context.filesReadHash) {
        const savedHash = context.filesReadHash.get(revisionKey(context.workingDir, filePath));
        const currentHash = computeHash(currentContent);

        if (savedHash && savedHash !== currentHash) {
          return toolError({
            code: 'FILE_CHANGED_SINCE_READ',
            message: `File was modified since you last read it (possibly by a linter, formatter, or another tool).`,
            retryable: true,
            hint: `Call fs_read(path="${filePath}") to get the current content, then retry the edit with updated line numbers.`,
            details: { filePath, startLine, endLine },
          });
        }
      }

      const allLines = currentContent.split('\n');
      const totalLines = allLines.length;

      // Validate line numbers
      if (startLine < 1 || startLine > totalLines) {
        return toolError({
          code: 'INVALID_START_LINE',
          message: `startLine ${startLine} is out of range (file has ${totalLines} lines).`,
          retryable: true,
          hint: `Use startLine between 1 and ${totalLines}.`,
          details: { filePath, startLine, totalLines },
        });
      }

      if (endLine < startLine || endLine > totalLines) {
        return toolError({
          code: 'INVALID_END_LINE',
          message: `endLine ${endLine} is invalid (startLine=${startLine}, file has ${totalLines} lines).`,
          retryable: true,
          hint: `Use endLine between ${startLine} and ${totalLines}.`,
          details: { filePath, startLine, endLine, totalLines },
        });
      }

      // Apply patch (convert to 0-indexed)
      const beforeLines = allLines.slice(0, startLine - 1);
      const afterLines = allLines.slice(endLine);
      const newLines = newContent ? newContent.split('\n') : [];

      const patchedContent = [...beforeLines, ...newLines, ...afterLines].join('\n');

      // Calculate line changes
      const removedCount = endLine - startLine + 1;
      const addedCount = newLines.length;
      // The final split segment preserves the terminator during the splice.
      // Only logical rows belong in the totals shown to the model.
      const totalLinesBefore = textRows(currentContent).length;
      const totalLinesAfter = textRows(patchedContent).length;
      const netChange = totalLinesAfter - totalLinesBefore;

      // Write updated content
      fs.writeFileSync(fullPath, patchedContent, 'utf-8');

      // Update read state so subsequent edits don't require re-read.
      // Mirrors Claude Code pattern: readFileState.set() after every edit.
      const patchedHash = computeHash(patchedContent);
      recordFileWrite(context, filePath, fullPath, patchedHash, runScope);

      let action: string;
      if (addedCount === 0) {
        action = `Deleted ${removedCount} line(s)`;
      } else if (removedCount === addedCount) {
        action = `Replaced ${removedCount} line(s)`;
      } else if (netChange > 0) {
        action = `Replaced ${removedCount} line(s) with ${addedCount} line(s) (+${netChange})`;
      } else {
        action = `Replaced ${removedCount} line(s) with ${addedCount} line(s) (${netChange})`;
      }

      return {
        success: true,
        output: `${action} in ${filePath}
Lines ${startLine}-${endLine} → ${addedCount} new line(s)
File now has ${totalLinesAfter} lines (was ${totalLinesBefore}), ${endOfFile(patchedContent)}`,
        metadata: {
          filePath,
          startLine,
          endLine,
          linesRemoved: removedCount,
          linesAdded: addedCount,
          netChange,
          totalLinesBefore,
          totalLinesAfter,
          // Consumed by ChangeTrackingMiddleware
          changeSnapshot: {
            operation: 'patch' as const,
            beforeContent: currentContent,
            afterContent: patchedContent,
            startLine,
            endLine,
            linesAdded: addedCount,
            linesRemoved: removedCount,
          },
        },
      };
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// fs_replace - Content-based edit (find text → replace)
// ═══════════════════════════════════════════════════════════════════════════

/**
 * Edit a file by matching text content and replacing it.
 * More reliable than line-number-based fs_patch because LLMs
 * can copy exact text from fs_read output.
 */
export function createFsReplaceTool(context: ToolContext): Tool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'fs_replace',
        description: `Edit a read file using exact unique text. Use additionalReplacements for related edits in one call; replace_all applies only without them.`,
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Project-relative file.',
            },
            match: {
              type: 'string',
              description: 'Exact text to find in the file (copy from fs_read output)',
            },
            replacement: {
              type: 'string',
              description: 'Text to replace the match with',
            },
            replace_all: {
              type: 'boolean',
              description: 'Replace all occurrences (default: false — requires unique match)',
            },
            additionalReplacements: {
              type: 'array',
              description: 'Other unique, non-overlapping edits against the original file.',
              maxItems: 5,
              items: {
                type: 'object',
                properties: { match: { type: 'string' }, replacement: { type: 'string' } },
                required: ['match', 'replacement'],
                additionalProperties: false,
              },
            },
          },
          required: ['path', 'match', 'replacement'],
        },
      },
    },
    executor: async (input: Record<string, unknown>, runScope?: ToolRunScope) => {
      const filePath = input.path as string;
      const match = input.match as string;
      const replacement = input.replacement as string;
      const replaceAll = (input.replace_all as boolean) || false;

      // ── Validate path ──
      const pathValidation = validatePath(context.workingDir, filePath, { blockInternalKbState: true });
      if (!pathValidation.valid) {
        return toolError({
          code: 'PATH_VALIDATION_FAILED',
          message: pathValidation.error || 'Invalid path',
          retryable: false,
          hint: 'Use a path inside working directory.',
          details: { filePath, workingDir: context.workingDir },
        });
      }
      const fullPath = pathValidation.resolved;

      // ── Validate: file must have been read ──
      if (context.filesRead && !context.filesRead.has(filePath)) {
        return toolError({
          code: 'CANNOT_EDIT_UNREAD_FILE',
          message: 'File has not been read yet. You must read a file before editing it.',
          retryable: true,
          hint: `Call fs_read(path="${filePath}") to read the file first, then retry this edit.`,
          details: { filePath },
        });
      }

      // ── Validate: file exists ──
      if (!fs.existsSync(fullPath)) {
        return toolError({
          code: 'FILE_NOT_FOUND',
          message: `"${filePath}" does not exist.`,
          retryable: true,
          hint: 'Use fs_list to find files or fs_write to create a new file.',
          details: { filePath },
        });
      }

      // ── Read current content ──
      const currentContent = fs.readFileSync(fullPath, 'utf-8');

      // ── Validate: file not modified since read ──
      if (context.filesReadHash) {
        const savedHash = context.filesReadHash.get(revisionKey(context.workingDir, filePath));
        const currentHash = computeHash(currentContent);
        if (savedHash && savedHash !== currentHash) {
          return toolError({
            code: 'FILE_CHANGED_SINCE_READ',
            message: 'File was modified since you last read it (possibly by a linter, formatter, or another tool).',
            retryable: true,
            hint: `Call fs_read(path="${filePath}") to get the current content, then retry the edit.`,
            details: { filePath },
          });
        }
      }

      const extra = input.additionalReplacements;
      if (extra !== undefined && (!Array.isArray(extra) || extra.length > 5 || replaceAll ||
          typeof match !== 'string' || !match || typeof replacement !== 'string' ||
          extra.some(edit => !edit || typeof edit !== 'object' ||
            typeof edit.match !== 'string' || !edit.match ||
            typeof edit.replacement !== 'string' || edit.match === edit.replacement))) {
        return toolError({
          code: 'INVALID_ARGUMENT',
          message: 'Invalid additionalReplacements or incompatible replace_all.',
          retryable: true,
          hint: 'Supply unique nonempty matches and different replacement text without replace_all.',
          details: { filePath },
        });
      }

      // ── Validate: match exists in file ──
      if (!currentContent.includes(match)) {
        const range = whitespaceRange(currentContent, match);
        if (range) {
          return toolError({
            code: 'MATCH_NOT_FOUND',
            message: 'A single block matches after ignoring outer whitespace and line endings. No edit was made.' +
              whitespaceHint(currentContent, match, range.offset),
            retryable: true,
            hint: `Call fs_read(path="${filePath}", offset=${range.offset}, limit=${range.limit}) and copy the exact text without line numbers.`,
            details: { filePath, matchLength: match.length, ...range },
          });
        }
        const anchorLine = uniqueAnchorLine(currentContent, match);
        return toolError({
          code: 'MATCH_NOT_FOUND',
          message: 'The match text was not found in the file.',
          retryable: true,
          hint: anchorLine === undefined
            ? `Call fs_read(path="${filePath}") to see the current file content, then copy the exact text you want to replace.`
            : `A unique complete line from the match occurs at line ${anchorLine}. Call fs_read(path="${filePath}", offset=${anchorLine}) with a small limit to inspect the surrounding text before retrying.`,
          details: { filePath, matchLength: match.length, ...(anchorLine === undefined ? {} : { anchorLine }) },
        });
      }

      // ── Validate: uniqueness (unless replace_all) ──
      const occurrences = currentContent.split(match).length - 1;
      if (occurrences > 1 && !replaceAll) {
        const startLines = matchStartLines(currentContent, match);
        return toolError({
          code: 'AMBIGUOUS_MATCH',
          message: `Found ${occurrences} occurrences of the match text, but replace_all is false. Start lines ${startLines.join(', ')}${occurrences > startLines.length ? ' (first locations shown)' : ''}.`,
          retryable: true,
          hint: `Read a small range around the intended line and include more surrounding context to make the match unique, or set replace_all=true to replace all ${occurrences} occurrences.`,
          details: { filePath, occurrences, startLines },
        });
      }

      if (match === replacement) {
        // Only a current output can be left as-is without a pending edit.
        // A missing, ambiguous or stale match never reaches this branch.
        const retained = match.length > 0 && currentRevision(
          context, filePath, runScope?.writeRevisions ?? context.writeRevisions,
        );
        return toolError({
          code: 'NO_CHANGE',
          message: 'Identical match and replacement. No bytes were written.',
          retryable: false,
          hint: retained
            ? 'The previous edit is still current. Skip this redundant operation.'
            : 'Provide different replacement text to make the requested edit.',
          details: { filePath, ...(retained ? { retainedOutput: true } : {}) },
        });
      }

      // Locate every edit in the original snapshot before constructing the result.
      const edits = [{ match, replacement }, ...(Array.isArray(extra) ? extra : [])];
      const ranges: { start: number; end: number; replacement: string }[] = [];
      if (edits.length > 1) {
        for (const edit of edits) {
          const start = currentContent.indexOf(edit.match);
          if (!edit.match || edit.match === edit.replacement || start < 0 ||
              currentContent.indexOf(edit.match, start + 1) !== -1) {
            return toolError({
              code: 'INVALID_BATCH_MATCH',
              message: 'Every batch match must occur exactly once and change the text. Nothing was written.',
              retryable: true,
              hint: 'Read the file and supply distinct exact matches.',
              details: { filePath },
            });
          }
          ranges.push({ start, end: start + edit.match.length, replacement: edit.replacement });
        }
        ranges.sort((a, b) => a.start - b.start);
        if (ranges.some((range, i) => i > 0 && range.start < ranges[i - 1]!.end)) {
          return toolError({
            code: 'OVERLAPPING_MATCHES',
            message: 'Batch matches overlap. Nothing was written.',
            retryable: true,
            hint: 'Choose non-overlapping exact fragments.',
            details: { filePath },
          });
        }
      }
      const firstOffset = ranges.length ? ranges[0]!.start : currentContent.indexOf(match);
      let updatedContent = currentContent;
      if (ranges.length) {
        for (const range of ranges.reverse()) {
          updatedContent = updatedContent.slice(0, range.start) + range.replacement + updatedContent.slice(range.end);
        }
      } else {
        updatedContent = replaceAll
          ? currentContent.replaceAll(match, () => replacement)
          : currentContent.replace(match, () => replacement);
      }

      if (ranges.length && (Buffer.byteLength(updatedContent, 'utf8') > MAX_WRITE_SIZE ||
          edits.reduce((size, edit) => size + Buffer.byteLength(edit.match, 'utf8') +
            Buffer.byteLength(edit.replacement, 'utf8'), 0) > MAX_WRITE_SIZE)) {
        return toolError({
          code: 'CONTENT_TOO_LARGE',
          message: 'Batch edit exceeds the file or replacement size limit. Nothing was written.',
          retryable: true,
          hint: 'Use smaller edits.',
          details: { filePath, maxSize: MAX_WRITE_SIZE },
        });
      }
      if (ranges.length && updatedContent === currentContent) {
        return toolError({
          code: 'NO_CHANGE',
          message: 'Batch produces no changes. Nothing was written.',
          retryable: false,
          hint: 'Provide edits that change the file.',
          details: { filePath },
        });
      }
      // ── Write file ──
      fs.writeFileSync(fullPath, updatedContent, 'utf-8');
      if (fs.readFileSync(fullPath, 'utf-8') !== updatedContent) {
        return toolError({
          code: 'FILE_CHANGED_SINCE_READ',
          message: 'File contents differ from the requested edit after writing.',
          retryable: true,
          hint: 'Read the current file before deciding whether another edit is necessary.',
          details: { filePath },
        });
      }
      const firstChangedLine = currentContent.slice(0, firstOffset).split('\n').length;

      // ── Update read state for chained edits ──
      const newHash = computeHash(updatedContent);
      recordFileWrite(context, filePath, fullPath, newHash, runScope);

      // ── Calculate diff stats ──
      const matchLines = textRows(match).length;
      const replacementLines = textRows(replacement).length;
      const totalLinesBefore = textRows(currentContent).length;
      const totalLinesAfter = textRows(updatedContent).length;
      const netChange = totalLinesAfter - totalLinesBefore;

      const editCount = edits.length > 1 ? edits.length : replaceAll ? occurrences : 1;
      const action = replaceAll || edits.length > 1 ? `Replaced ${editCount} occurrence(s)` : 'Replaced 1 occurrence';

      return {
        success: true,
        output: `${action} in ${filePath}
Read-back matched the requested edit. First replacement starts at line ${firstChangedLine}.
File now has ${totalLinesAfter} lines (was ${totalLinesBefore}), ${endOfFile(updatedContent)}`,
        metadata: {
          filePath,
          occurrences: editCount,
          matchLines,
          replacementLines,
          netChange,
          totalLinesBefore,
          totalLinesAfter,
          changeSnapshot: {
            operation: 'patch' as const,
            linesAdded: edits.length > 1 ? edits.reduce((n, edit) => n + textRows(edit.replacement).length, 0) : replacementLines * editCount,
            linesRemoved: edits.length > 1 ? edits.reduce((n, edit) => n + textRows(edit.match).length, 0) : matchLines * editCount,
            beforeContent: currentContent,
            afterContent: updatedContent,
            match,
            replacement,
            replaceAll,
          },
        },
      };
    },
  };
}

// ═══════════════════════════════════════════════════════════════════════════
// fs_list - List directory contents
// ═══════════════════════════════════════════════════════════════════════════

/**
 * List files in a directory
 */
export function createFsListTool(context: ToolContext): Tool {
  return {
    definition: {
      type: 'function',
      function: {
        name: 'fs_list',
        description: `List a directory. Dot entries and symlinks omitted.`,
        parameters: {
          type: 'object',
          properties: {
            path: {
              type: 'string',
              description: 'Project-relative directory (default ".").',
            },
            recursive: {
              type: 'boolean',
              description: 'Recurse up to depth 3 (default false).',
            },
            include_ignored: {
              type: 'boolean',
              description: 'Include node_modules, dist and build.',
            },
            offset: {
              type: 'number',
              description: 'Result offset for pagination (default: 0)',
            },
            limit: {
              type: 'number',
              description: `Result limit per page (default: ${DEFAULT_LIST_LIMIT}, max: ${MAX_LIST_LIMIT})`,
            },
          },
        },
      },
    },
    executor: async (input: Record<string, unknown>) => {
      const dirPath = (input.path as string) || '.';
      const recursive = (input.recursive as boolean) || false;
      const includeIgnored = (input.include_ignored as boolean) || false;
      const { offset, limit } = normalizeListWindow(input);

      // Directories hidden by default — contain no useful source code
      const IGNORED_DIRS = new Set(['node_modules', 'dist', 'build', '.next', '.git', '.pnpm', '.cache', 'coverage', '__pycache__']);

      // Validate path
      const pathValidation = validatePath(context.workingDir, dirPath);
      if (!pathValidation.valid) {
        return toolError({
          code: 'PATH_VALIDATION_FAILED',
          message: pathValidation.error || 'Invalid path',
          retryable: false,
          hint: 'Use a path inside working directory.',
          details: { path: dirPath, workingDir: context.workingDir },
        });
      }

      const fullPath = pathValidation.resolved;

      // Check exists
      if (!fs.existsSync(fullPath)) {
        const suggestion = suggestDirectory(context.workingDir, dirPath);
        return toolError({
          code: 'DIRECTORY_NOT_FOUND',
          message: `"${dirPath}" does not exist.`,
          retryable: true,
          hint: suggestion
            ? `Did you mean "${suggestion}"?`
            : 'Use fs_list on parent directory to discover valid paths.',
          details: { path: dirPath, workingDir: context.workingDir },
        });
      }

      // Check is directory
      const stats = fs.statSync(fullPath);
      if (!stats.isDirectory()) {
        return toolError({
          code: 'NOT_A_DIRECTORY',
          message: `"${dirPath}" is a file, not a directory.`,
          retryable: false,
          hint: 'Use fs_read for files or provide a directory path.',
          details: { path: dirPath },
        });
      }

      // List contents
      const entries = fs.readdirSync(fullPath, { withFileTypes: true });

      // Separate and sort — filter ignored dirs unless include_ignored=true
      const files = entries
        .filter(e => e.isFile())
        .map(e => e.name)
        .filter(name => !name.startsWith('.')) // Hide dotfiles
        .sort();

      const dirs = entries
        .filter(e => e.isDirectory())
        .map(e => e.name)
        .filter(name => {
          if (name.startsWith('.')) {return false;}
          if (!includeIgnored && IGNORED_DIRS.has(name)) {return false;}
          return true;
        })
        .sort();

      const omittedEntries = entries.length - dirs.length - files.length;

      const combinedEntries = [
        ...dirs.map((name) => ({ type: 'dir' as const, name })),
        ...files.map((name) => ({ type: 'file' as const, name })),
      ];
      const pageEntries = combinedEntries.slice(offset, offset + limit);
      const hasMore = offset + limit < combinedEntries.length;
      const nextOffset = hasMore ? offset + limit : null;
      const pageDirs = pageEntries.filter((entry) => entry.type === 'dir');
      const pageFiles = pageEntries.filter((entry) => entry.type === 'file');

      // Format output
      const ignoredNote = omittedEntries > 0
        ? `[${omittedEntries} entries omitted. Dot entries and links are hidden.${includeIgnored ? '' : ' Use include_ignored=true for build and dependency directories.'}]`
        : '';

      const outputParts = [
        `📁 ${dirPath === '.' ? 'Working Directory' : dirPath} (showing ${pageEntries.length}/${combinedEntries.length}, offset=${offset}, limit=${limit})`,
        ignoredNote,
        '',
      ].filter(Boolean);

      if (pageDirs.length > 0) {
        outputParts.push(`Directories (${dirs.length}):`);
        for (const d of pageDirs) {
          outputParts.push(`  📁 ${d.name}/`);
        }
        outputParts.push('');
      }

      if (pageFiles.length > 0) {
        outputParts.push(`Files (${files.length}):`);
        for (const f of pageFiles) {
          // Get file size
          const filePath = path.join(fullPath, f.name);
          const fileStats = fs.statSync(filePath);
          outputParts.push(`  📄 ${f.name} (${formatSize(fileStats.size)})`);
        }
      }

      if (combinedEntries.length === 0) {
        outputParts.push(omittedEntries ? '(no visible entries)' : '(empty directory)');
      }

      // Add recursive listing if requested
      if (recursive && dirs.length > 0) {
        outputParts.push('');
        outputParts.push('─'.repeat(40));
        outputParts.push('Recursive structure (depth 2):');

        for (const d of dirs.slice(0, 10)) { // Limit to 10 dirs
          outputParts.push(`\n📁 ${d}/`);
          const subPath = path.join(fullPath, d);
          try {
            const subEntries = fs.readdirSync(subPath, { withFileTypes: true });
            const subDirs = subEntries.filter(e => e.isDirectory() && !e.name.startsWith('.') && e.name !== 'node_modules');
            const subFiles = subEntries.filter(e => e.isFile() && !e.name.startsWith('.'));

            for (const sd of subDirs.slice(0, 5)) {
              outputParts.push(`  📁 ${sd.name}/`);
            }
            if (subDirs.length > 5) {
              outputParts.push(`  ... and ${subDirs.length - 5} more directories`);
            }

            for (const sf of subFiles.slice(0, 5)) {
              outputParts.push(`  📄 ${sf.name}`);
            }
            if (subFiles.length > 5) {
              outputParts.push(`  ... and ${subFiles.length - 5} more files`);
            }
          } catch {
            outputParts.push('  (unable to read)');
          }
        }

        if (dirs.length > 10) {
          outputParts.push(`\n... and ${dirs.length - 10} more directories`);
        }
      }

      const rawOutput = outputParts.join('\n');
      const continuationHint = hasMore
        ? `Next page: fs_list(path="${dirPath}", offset=${nextOffset}, limit=${limit})`
        : '';

      return {
        success: true,
        output: trimOutput(rawOutput, MAX_OUTPUT_CHARS, continuationHint),
        metadata: {
          path: dirPath,
          directoryCount: dirs.length,
          fileCount: files.length,
          directories: dirs,
          files,
          totalEntries: combinedEntries.length,
          omittedEntries,
          offset,
          limit,
          hasMore,
          nextOffset,
        },
      };
    },
  };
}
