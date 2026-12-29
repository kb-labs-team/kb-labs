import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { QACase, QACaseClaim, QACaseClaimKind, QAClaimTrust } from '../../contracts/index.js';
import type { QACatalogDiagnostic } from './catalog.js';

const DEFAULT_QUARANTINED_CLAIM_SOURCES = [
  'tools/kb-journey/suites/installer/p0_core_suite.go',
] as const;

export function isQuarantinedClaimSource(source: string): boolean {
  const normalized = source.replaceAll('\\', '/');
  return DEFAULT_QUARANTINED_CLAIM_SOURCES.some(
    entry => normalized === entry || normalized.endsWith(`/${entry}`),
  );
}

export function resolveClaimTrust(claim: Pick<QACaseClaim, 'source'>): QAClaimTrust {
  return isQuarantinedClaimSource(claim.source) ? 'untrusted' : 'trusted';
}

const CLAIM_ID = /^(?:S|PC)-\d{3}\.\d+$/;
const CLAIM_ID_LITERAL = /["']((?:S|PC)-\d{3}\.\d+)["']/g;
const SKIP = new Set(['.git', '.worktrees', 'node_modules', 'dist', 'build', '.next', '.kb', '.venv', '.tox', '.pytest_cache', 'vendor', 'coverage']);
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.go', '.py']);
const JOURNEY_CLAIM_DECLARATION_CALLS = new Set([
  'step', 'flow', 'claim_step', 'record_case', 'record', 'record_flow_step',
  'dispatch_step', 'service_check', '_record_step',
]);
const JOURNEY_CASE_EVIDENCE_CALLS = new Set(['run_studio_browser_step', 'blocked']);
const GO_JOURNEY_CLAIM_DECLARATION_CALLS = new Set([
  'Step', 'Flow', 'ClaimStep', 'RecordCase', 'Record', 'RecordFlowStep',
  'DispatchStep', 'ServiceCheck',
]);

function lexGoCodeAndStrings(source: string): { code: string; stringLiteralByStart: Map<number, string> } {
  const characters = source.split('');
  const stringLiteralByStart = new Map<number, string>();
  const mask = (start: number, end: number) => {
    for (let position = start; position < end; position += 1) {
      if (characters[position] !== '\n' && characters[position] !== '\r') {characters[position] = ' ';}
    }
  };
  let index = 0;
  while (index < source.length) {
    const ch = source[index];
    const next = source[index + 1];
    if (ch === '/' && next === '/') {
      const end = source.indexOf('\n', index);
      const stop = end < 0 ? source.length : end;
      mask(index, stop);
      index = stop;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      const stop = end < 0 ? source.length : end + 2;
      mask(index, stop);
      index = stop;
      continue;
    }
    if (ch === '`') {
      const end = source.indexOf('`', index + 1);
      const stop = end < 0 ? source.length : end;
      if (end >= 0) {
        stringLiteralByStart.set(index, source.slice(index + 1, end));
        mask(index + 1, end);
        index = end + 1;
      } else {
        mask(index + 1, stop);
        index = stop;
      }
      continue;
    }
    if (ch === '"') {
      let cursor = index + 1;
      while (cursor < source.length) {
        if (source[cursor] === '\\') {cursor += 2; continue;}
        if (source[cursor] === '"') {break;}
        cursor += 1;
      }
      if (cursor < source.length) {
        stringLiteralByStart.set(index, source.slice(index + 1, cursor));
        mask(index + 1, cursor);
        index = cursor + 1;
      } else {
        mask(index + 1, source.length);
        index = source.length;
      }
      continue;
    }
    if (ch === '\'') {
      let cursor = index + 1;
      while (cursor < source.length) {
        if (source[cursor] === '\\') {cursor += 2; continue;}
        if (source[cursor] === '\'') {cursor += 1; break;}
        cursor += 1;
      }
      mask(index, Math.min(cursor, source.length));
      index = cursor;
      continue;
    }
    index += 1;
  }
  return { code: characters.join(''), stringLiteralByStart };
}

function goMatchingClose(source: string, openIndex: number, openChar: string, closeChar: string): number {
  let depth = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    const ch = source[index];
    if (ch === openChar) {depth += 1;}
    else if (ch === closeChar) {
      depth -= 1;
      if (depth === 0) {return index;}
    }
  }
  return -1;
}

function extractGoStringSliceClaims(
  code: string,
  stringLiteralByStart: Map<number, string>,
  openBrace: number,
): string[] {
  const closeBrace = goMatchingClose(code, openBrace, '{', '}');
  if (closeBrace < 0) {return [];}
  const ids: string[] = [];
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 1;
  for (let index = openBrace + 1; index < closeBrace; index += 1) {
    const ch = code[index];
    if (ch === '(') {parenDepth += 1; continue;}
    if (ch === ')') {parenDepth = Math.max(0, parenDepth - 1); continue;}
    if (ch === '[') {bracketDepth += 1; continue;}
    if (ch === ']') {bracketDepth = Math.max(0, bracketDepth - 1); continue;}
    if (ch === '{') {braceDepth += 1; continue;}
    if (ch === '}') {braceDepth -= 1; continue;}
    if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 1 && (ch === '"' || ch === '`')) {
      const value = stringLiteralByStart.get(index);
      if (value !== undefined && CLAIM_ID.test(value)) {ids.push(value);}
      const closeQuote = code.indexOf(ch, index + 1);
      if (closeQuote > index) {index = closeQuote;}
    }
  }
  return ids;
}

function collectGoJourneyClaims(source: string): Array<{ stepId: string; line: number }> {
  const { code, stringLiteralByStart } = lexGoCodeAndStrings(source);
  const results: Array<{ stepId: string; line: number }> = [];
  const visitedSliceStarts = new Set<number>();
  const lineOf = (offset: number) => code.slice(0, offset).split(/\r?\n/).length;
  const recordSlice = (openBrace: number, lineOffset = openBrace) => {
    if (visitedSliceStarts.has(openBrace)) {return;}
    visitedSliceStarts.add(openBrace);
    const line = lineOf(lineOffset);
    for (const stepId of extractGoStringSliceClaims(code, stringLiteralByStart, openBrace)) {
      results.push({ stepId, line });
    }
  };

  for (const match of code.matchAll(/\bCases\s*:\s*\[\]\s*string\s*\{/g)) {
    const openBrace = match.index! + match[0].length - 1;
    recordSlice(openBrace, match.index!);
  }

  for (const match of code.matchAll(/\b([A-Za-z_]\w*)\s*\(/g)) {
    const callName = match[1]!;
    if (!GO_JOURNEY_CLAIM_DECLARATION_CALLS.has(callName)) {continue;}
    const prefix = code.slice(0, match.index!);
    if (/\bfunc\s*(?:\([^)]*\)\s*)?$/.test(prefix)) {continue;}
    const openParen = match.index! + match[0].length - 1;
    const closeParen = goMatchingClose(code, openParen, '(', ')');
    if (closeParen < 0) {continue;}
    let parenDepth = 1;
    let bracketDepth = 0;
    let braceDepth = 0;
    for (let index = openParen + 1; index < closeParen; index += 1) {
      const ch = code[index];
      if (ch === '(') {parenDepth += 1; continue;}
      if (ch === ')') {parenDepth -= 1; continue;}
      if (ch === '{') {braceDepth += 1; continue;}
      if (ch === '}') {braceDepth = Math.max(0, braceDepth - 1); continue;}
      if (parenDepth === 1 && braceDepth === 0 && bracketDepth === 0 && ch === '[') {
        const sliceHeader = code.slice(index).match(/^\[\]\s*string\s*\{/);
        if (sliceHeader) {
          const openBrace = index + sliceHeader[0].length - 1;
          recordSlice(openBrace, openBrace);
          const closeBrace = goMatchingClose(code, openBrace, '{', '}');
          if (closeBrace > index) {index = closeBrace;}
          continue;
        }
      }
      if (ch === '[') {bracketDepth += 1; continue;}
      if (ch === ']') {bracketDepth = Math.max(0, bracketDepth - 1);}
    }
  }

  results.sort((a, b) => a.line - b.line);
  return results;
}

function stripYamlInlineComment(line: string): string {
  let quote: '"' | '\'' | '' = '';
  for (let index = 0; index < line.length; index += 1) {
    const ch = line[index];
    if (quote === '"') {
      if (ch === '\\') {index += 1; continue;}
      if (ch === '"') {quote = '';}
      continue;
    }
    if (quote === '\'') {
      if (ch === '\'') {
        if (line[index + 1] === '\'') {index += 1; continue;}
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === '\'') {quote = ch; continue;}
    if (ch === '#' && (index === 0 || line[index - 1] === ' ' || line[index - 1] === '\t')) {
      return line.slice(0, index);
    }
  }
  return line;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    if (trimmed.startsWith('\'') && trimmed.endsWith('\'')) {
      return trimmed.slice(1, -1).replace(/''/g, '\'');
    }
  }
  return trimmed;
}

function splitYamlFlowItems(content: string): string[] {
  const items: string[] = [];
  let quote: '"' | '\'' | '' = '';
  let start = 0;
  for (let index = 0; index < content.length; index += 1) {
    const ch = content[index];
    if (quote === '"') {
      if (ch === '\\') {index += 1; continue;}
      if (ch === '"') {quote = '';}
      continue;
    }
    if (quote === '\'') {
      if (ch === '\'') {
        if (content[index + 1] === '\'') {index += 1; continue;}
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === '\'') {quote = ch; continue;}
    if (ch === ',') {
      items.push(content.slice(start, index));
      start = index + 1;
    }
  }
  items.push(content.slice(start));
  return items;
}

function findYamlFlowArrayClose(text: string): number {
  let quote: '"' | '\'' | '' = '';
  for (let index = 1; index < text.length; index += 1) {
    const ch = text[index];
    if (quote === '"') {
      if (ch === '\\') {index += 1; continue;}
      if (ch === '"') {quote = '';}
      continue;
    }
    if (quote === '\'') {
      if (ch === '\'') {
        if (text[index + 1] === '\'') {index += 1; continue;}
        quote = '';
      }
      continue;
    }
    if (ch === '"' || ch === '\'') {quote = ch; continue;}
    if (ch === ']') {return index;}
  }
  return -1;
}

function collectYamlJourneyClaims(lines: string[]): Array<{ stepId: string; line: number }> {
  const results: Array<{ stepId: string; line: number }> = [];
  let blockScalarIndent: number | null = null;
  for (let index = 0; index < lines.length; index += 1) {
    const stripped = stripYamlInlineComment(lines[index] ?? '');
    if (stripped.trim().length === 0) {continue;}
    const indent = stripped.match(/^[ \t]*/)?.[0].length ?? 0;
    if (blockScalarIndent !== null) {
      if (indent > blockScalarIndent) {continue;}
      blockScalarIndent = null;
    }
    const casesMatch = stripped.match(/^([ \t]*(?:-[ \t]+)?)cases[ \t]*:(.*)$/);
    if (!casesMatch) {
      if (/^[ \t]*(?:-[ \t]+)?[^:#]+:[ \t]*[|>][+-]?\d*[ \t]*$/.test(stripped)) {
        blockScalarIndent = indent;
      }
      continue;
    }
    const prefix = casesMatch[1] ?? '';
    const isListItemKey = prefix.trimStart().startsWith('-');
    const afterColon = (casesMatch[2] ?? '').trim();
    if (afterColon.startsWith('[')) {
      const closeIndex = findYamlFlowArrayClose(afterColon);
      if (closeIndex >= 0) {
        for (const item of splitYamlFlowItems(afterColon.slice(1, closeIndex))) {
          const stepId = unquoteYamlScalar(item);
          if (CLAIM_ID.test(stepId)) {results.push({ stepId, line: index + 1 });}
        }
      } else {
        // Multi-line flow array starting on this line.
        const firstLineRest = afterColon.slice(1);
        for (const item of splitYamlFlowItems(firstLineRest)) {
          const stepId = unquoteYamlScalar(item);
          if (CLAIM_ID.test(stepId)) {results.push({ stepId, line: index + 1 });}
        }
        let cursor = index + 1;
        while (cursor < lines.length) {
          const itemLine = stripYamlInlineComment(lines[cursor] ?? '');
          const endIdx = findYamlFlowArrayClose(` ${itemLine}`);
          const chunk = endIdx >= 0 ? itemLine.slice(0, endIdx - 1) : itemLine;
          for (const item of splitYamlFlowItems(chunk)) {
            const stepId = unquoteYamlScalar(item);
            if (CLAIM_ID.test(stepId)) {results.push({ stepId, line: cursor + 1 });}
          }
          if (endIdx >= 0) {break;}
          cursor += 1;
        }
        index = cursor;
      }
      continue;
    }
    if (afterColon.length > 0) {continue;}
    const minItemIndent = isListItemKey ? indent + 1 : indent;
    let cursor = index + 1;
    while (cursor < lines.length) {
      const nextStripped = stripYamlInlineComment(lines[cursor] ?? '');
      if (nextStripped.trim().length === 0) {cursor += 1; continue;}
      const nextIndent = nextStripped.match(/^[ \t]*/)?.[0].length ?? 0;
      if (nextIndent < minItemIndent) {break;}
      const listItem = nextStripped.match(/^[ \t]*-[ \t]+(.+?)[ \t]*$/);
      if (!listItem) {break;}
      const stepId = unquoteYamlScalar(listItem[1]!);
      if (CLAIM_ID.test(stepId)) {results.push({ stepId, line: cursor + 1 });}
      cursor += 1;
    }
    index = cursor - 1;
  }
  return results;
}

function maskPythonCommentsAndDocstrings(source: string): string {
  const characters = source.split('');
  const mask = (start: number, end: number) => {
    for (let position = start; position < end; position += 1) {
      if (characters[position] !== '\n' && characters[position] !== '\r') {characters[position] = ' ';}
    }
  };
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    if (character === '#') {
      const end = source.indexOf('\n', index);
      const stop = end < 0 ? source.length : end;
      mask(index, stop);
      index = stop;
      continue;
    }
    if (character !== '"' && character !== "'") {
      index += 1;
      continue;
    }

    const triple = source.slice(index, index + 3) === character.repeat(3);
    const delimiter = triple ? character.repeat(3) : character;
    let end = index + delimiter.length;
    while (end < source.length) {
      if (source[end] === '\\') {
        end += 2;
        continue;
      }
      if (source.slice(end, end + delimiter.length) === delimiter) {
        end += delimiter.length;
        break;
      }
      end += 1;
    }
    if (triple) {mask(index, end);}
    index = end;
  }
  return characters.join('');
}

function pythonCallEnd(source: string, openParen: number): number {
  let depth = 0;
  let quote = '';
  for (let index = openParen; index < source.length; index += 1) {
    const character = source[index] ?? '';
    if (quote) {
      if (character === '\\') {index += 1; continue;}
      if (character === quote) {quote = '';}
      continue;
    }
    if (character === '"' || character === "'") {quote = character; continue;}
    if (character === '(') {depth += 1;}
    if (character === ')') {
      depth -= 1;
      if (depth === 0) {return index + 1;}
    }
  }
  return source.length;
}

function pythonCallNameBefore(source: string, position: number): string | undefined {
  let nestedCalls = 0;
  let quote: string | undefined;
  for (let index = position - 1; index >= 0; index -= 1) {
    const character = source[index] ?? '';
    if (quote) {
      if (character === quote) {
        let backslashes = 0;
        for (let cursor = index - 1; cursor >= 0 && source[cursor] === '\\'; cursor -= 1) {backslashes += 1;}
        if (backslashes % 2 === 0) {quote = undefined;}
      }
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === ')') {
      nestedCalls += 1;
      continue;
    }
    if (character === '(') {
      if (nestedCalls > 0) {
        nestedCalls -= 1;
        continue;
      }
      const prefix = source.slice(0, index);
      if (/\b(?:async\s+)?def\s+[A-Za-z_]\w*\s*$/.test(prefix)) {return undefined;}
      return prefix.match(/([A-Za-z_]\w*)\s*$/)?.[1];
    }
  }
  return undefined;
}

function isClaimSourceFile(name: string): boolean {
  return SOURCE_EXTENSIONS.has(name.slice(name.lastIndexOf('.'))) || name.endsWith('.journey.yaml');
}

function filesUnder(root: string, diagnostics: QACatalogDiagnostic[]): string[] {
  const result: string[] = [];
  const visitedDirectories = new Set<string>();
  const visit = (directory: string) => {
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      diagnostics.push({
        file: relative(process.cwd(), directory),
        line: 1,
        message: `unable to scan case-claim sources: ${message}`,
      });
      return;
    }
    let canonicalDirectory = directory;
    try {
      canonicalDirectory = realpathSync(directory);
    } catch {
      canonicalDirectory = directory;
    }
    if (visitedDirectories.has(canonicalDirectory)) {return;}
    visitedDirectories.add(canonicalDirectory);
    for (const entry of entries) {
      if (SKIP.has(entry.name)) {continue;}
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) {visit(fullPath);}
      else if (entry.isFile()) {
        if (isClaimSourceFile(entry.name)) {result.push(fullPath);}
      } else if (entry.isSymbolicLink()) {
        let stats;
        try {
          stats = statSync(fullPath);
        } catch {
          continue;
        }
        if (stats.isDirectory()) {visit(fullPath);}
        else if (stats.isFile() && isClaimSourceFile(entry.name)) {result.push(fullPath);}
      }
    }
  };
  visit(root);
  return result.sort();
}

function validateClaim(claim: QACaseClaim, cases: QACase[], file: string, line: number, diagnostics: QACatalogDiagnostic[]): void {
  const [caseId] = claim.id.split('.');
  const testCase = cases.find(item => item.id === caseId);
  if (!testCase) { diagnostics.push({ file, line, message: `claim references unknown case ${caseId}` }); return; }
  if (!testCase.steps.some(step => step.id === claim.id)) {diagnostics.push({ file, line, message: `claim references unknown step ${claim.id}` });}
}


function parseCommentCaseIds(value: string): { ids: string[]; invalid: boolean; descriptive: boolean } {
  const description = value.match(/^(.*?)\s+—\s+.+$/);
  const claimValue = description?.[1] ?? value;
  const tokens = claimValue.split(',').map(item => item.trim());
  const ids = tokens.filter(item => CLAIM_ID.test(item));
  return { ids, invalid: tokens.length === 0 || ids.length !== tokens.length, descriptive: description !== null };
}

function parsePythonCaseIds(value: string, cases: QACase[]): { ids: string[]; invalid: boolean } {
  const ids: string[] = [];
  for (const item of value.split(',').map(part => part.trim())) {
    if (CLAIM_ID.test(item)) {
      ids.push(item);
      continue;
    }
    const range = /^((?:S|PC)-\d{3})\.(\d+)-\.(\d+)$/.exec(item);
    if (!range) {return { ids, invalid: true };}
    const caseId = range[1]!;
    const first = Number(range[2]);
    const last = Number(range[3]);
    const testCase = cases.find(candidate => candidate.id === caseId);
    if (!testCase) {
      ids.push(`${caseId}.${first}`);
      continue;
    }
    if (first < 1 || last < first || last - first + 1 > testCase.steps.length) {
      return { ids, invalid: true };
    }
    for (let stepNumber = first; stepNumber <= last; stepNumber += 1) {
      ids.push(`${caseId}.${stepNumber}`);
    }
  }
  return { ids, invalid: ids.length === 0 };
}

export function scanQACaseClaims(root: string, cases: QACase[]): { claims: QACaseClaim[]; diagnostics: QACatalogDiagnostic[] } {
  const claims: QACaseClaim[] = [];
  const diagnostics: QACatalogDiagnostic[] = [];
  for (const filePath of filesUnder(root, diagnostics)) {
    const source = readFileSync(filePath, 'utf8');
    const lines = source.split(/\r?\n/);
    const file = relative(process.cwd(), filePath);
    const sourcePath = relative(root, filePath).replaceAll('\\', '/');
    const isPythonJourneySource = sourcePath.startsWith('e2e/journey/')
      && filePath.endsWith('.py')
      && !sourcePath.split('/').at(-1)!.startsWith('test_');
    const isNativeMacOSJourneySource = sourcePath === 'e2e/journey/native-macos-install.mjs';
    const isGoJourneySource = sourcePath.startsWith('tools/kb-journey/suites/')
      && filePath.endsWith('.go')
      && !sourcePath.endsWith('_test.go');
    const isYamlJourneySource = sourcePath.startsWith('tools/kb-journey/suites/')
      && sourcePath.endsWith('.journey.yaml');
    const isJourneySource = isPythonJourneySource || isNativeMacOSJourneySource;
    const isPlaywrightSource = sourcePath.startsWith('e2e/') && /\.spec\.(?:ts|mjs)$/.test(filePath);
    const add = (stepId: string, kind: QACaseClaimKind, claimLine: number, testName?: string) => {
      if (!CLAIM_ID.test(stepId)) { diagnostics.push({ file, line: claimLine, message: `invalid case step claim ${stepId}` }); return; }
      const claim = { id: stepId, stepId, kind, source: file, line: claimLine, ...(testName ? { testName } : {}) };
      validateClaim(claim, cases, file, claimLine, diagnostics);
      claims.push(claim);
    };
    if (isJourneySource) {
      const journeySource = isPythonJourneySource ? maskPythonCommentsAndDocstrings(source) : source;
      const claimSpans: Array<{ start: number; end: number }> = [];
      const declaredStepIds = new Set<string>();
      for (const match of (isPythonJourneySource ? journeySource : '').matchAll(/\bcases\s*=\s*\[([^\]]*)\]/g)) {
        const claimLine = journeySource.slice(0, match.index).split(/\r?\n/).length;
        claimSpans.push({ start: match.index!, end: match.index! + match[0].length });
        const callName = pythonCallNameBefore(journeySource, match.index!);
        if (JOURNEY_CASE_EVIDENCE_CALLS.has(callName ?? '')) {continue;}
        if (callName && !JOURNEY_CLAIM_DECLARATION_CALLS.has(callName)) {
          diagnostics.push({ file, line: claimLine,
            message: `case claim must be attached to a registered journey declaration; ${callName} is not a case recorder` });
          continue;
        }
        if (!callName) {
          const ids = [...(match[1] ?? '').matchAll(/["']((?:S|PC)-\d{3}\.\d+)["']/g)];
          if (ids.length > 0) {
            diagnostics.push({ file, line: claimLine,
              message: 'case claim must be attached to a registered journey declaration; cases list is not a declaration call' });
          }
          continue;
        }
        for (const step of (match[1] ?? '').matchAll(/["']((?:S|PC)-\d{3}\.\d+)["']/g)) {
          declaredStepIds.add(step[1]!);
          add(step[1]!, 'journey', claimLine);
        }
      }
      if (isNativeMacOSJourneySource) {
        for (const match of journeySource.matchAll(/\bexport\s+const\s+cases\s*=\s*\[([^\]]*)\]/g)) {
          const claimLine = journeySource.slice(0, match.index).split(/\r?\n/).length;
          claimSpans.push({ start: match.index!, end: match.index! + match[0].length });
          for (const step of (match[1] ?? '').matchAll(/["']((?:S|PC)-\d{3}\.\d+)["']/g)) {
            declaredStepIds.add(step[1]!);
            add(step[1]!, 'journey', claimLine);
          }
        }
      }
      // Installer fixture steps use a helper that turns a positional step ID
      // into Journey.step(..., cases=[step_id]); preserve its callsite claim.
      for (const match of journeySource.matchAll(/\bexact_step\s*\(\s*["']((?:S|PC)-\d{3}\.\d+)["']/g)) {
        const claimLine = journeySource.slice(0, match.index).split(/\r?\n/).length;
        declaredStepIds.add(match[1]!);
        add(match[1]!, 'journey', claimLine);
        const openParen = journeySource.indexOf('(', match.index);
        claimSpans.push({ start: match.index, end: pythonCallEnd(journeySource, openParen) });
      }
      for (const match of journeySource.matchAll(CLAIM_ID_LITERAL)) {
        if (claimSpans.some(span => match.index! >= span.start && match.index! < span.end)
            || declaredStepIds.has(match[1]!)) {continue;}
        const claimLine = journeySource.slice(0, match.index).split(/\r?\n/).length;
        diagnostics.push({ file, line: claimLine,
          message: 'case claim outside a literal cases=[...]; the validator cannot see it' });
      }
    }
    if (isGoJourneySource) {
      for (const claim of collectGoJourneyClaims(source)) {
        add(claim.stepId, 'journey', claim.line);
      }
    }
    if (isYamlJourneySource) {
      for (const claim of collectYamlJourneyClaims(lines)) {
        add(claim.stepId, 'journey', claim.line);
      }
      continue;
    }
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? '';
      if (filePath.endsWith('.py')) {
        const firstComment = line.match(/^\s*#\s*case:\s*(.+)$/);
        if (!firstComment) {continue;}
        const pythonClaims: string[] = [];
        let commentIndex = index;
        let invalid = false;
        while (commentIndex < lines.length) {
          const comment = (lines[commentIndex] ?? '').match(/^\s*#\s*case:\s*(.+)$/);
          if (!comment) {break;}
          const parsed = parsePythonCaseIds(comment[1]!, cases);
          pythonClaims.push(...parsed.ids);
          invalid ||= parsed.invalid;
          commentIndex += 1;
        }
        const testLine = (lines[commentIndex] ?? '').match(/^\s*(?:async\s+)?def\s+(test\w+)/);
        if (!testLine) {
          diagnostics.push({ file, line: index + 1, message: '# case: must be directly above a Python test function' });
        } else if (invalid) {
          diagnostics.push({ file, line: index + 1, message: '# case: expected a case step or inclusive case step range' });
        } else {
          for (const stepId of pythonClaims) {add(stepId, 'unit', commentIndex + 1, testLine[1]!);}
        }
        index = commentIndex - 1;
        continue;
      }
      // Playwright spec titles carry direct tags on the test/it declaration line.
      if (isPlaywrightSource && /\b(?:test|it)\s*\(/.test(line)) {
        const name = line.match(/\b(?:test|it)\s*\(\s*["'`]([^"'`]+)/)?.[1];
        for (const match of line.matchAll(/@((?:S|PC)-[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)/g)) {add(match[1]!, 'e2e', index + 1, name);}
      }
      // Consecutive case comments directly above one test jointly declare its unit claims.
      const caseComment = line.match(/^\s*\/\/\s*case:\s*(.*?)\s*$/);
      if (!caseComment) {continue;}
      const commentValues = [caseComment[1] ?? ''];
      let lastCommentIndex = index;
      while (lastCommentIndex + 1 < lines.length) {
        const nextComment = (lines[lastCommentIndex + 1] ?? '').match(/^\s*\/\/\s*case:\s*(.*?)\s*$/);
        if (!nextComment) {break;}
        commentValues.push(nextComment[1] ?? '');
        lastCommentIndex += 1;
      }
      const next = lines[lastCommentIndex + 1] ?? '';
      const isGoTest = filePath.endsWith('.go')
        ? next.match(/^\s*func\s+(Test\w+)/)
        : undefined;
      const isJsTest = filePath.endsWith('.go') ? undefined
        : next.match(/\b(?:test|it)(?:\.each\([^)]*\))?\s*\(\s*(?:["'`]([^"'`]+)|\([^)]*\)\s*=>)/);
      const multilineParameterizedTest = !filePath.endsWith('.go') && /^\s*(?:test|it)\.each\s*\(/.test(next);
      const testName = isGoTest?.[1] ?? isJsTest?.[1] ?? (multilineParameterizedTest ? 'parameterized test' : undefined);
      if (!testName) {
        const parsed = parseCommentCaseIds(caseComment[1] ?? '');
        // An exact claim annotation still needs to sit directly above its test.
        // Descriptive comments inside a test body (e.g. "// case: S-123.4 — setup") are ignored.
        if (!parsed.invalid && !parsed.descriptive && parsed.ids.length > 0) {
          diagnostics.push({ file, line: index + 1, message: '// case: must be directly above a test declaration' });
        }
        continue;
      }
      const parsedComments = commentValues.map(parseCommentCaseIds);
      if (parsedComments.some(item => item.invalid)) {
        for (let offset = 0; offset < commentValues.length; offset += 1) {
          if (parsedComments[offset]?.invalid) {
            diagnostics.push({ file, line: index + offset + 1, message: '// case: expected comma-separated case-step IDs' });
          }
        }
      } else {
        for (const item of parsedComments) {
          for (const stepId of item.ids) {add(stepId, 'unit', lastCommentIndex + 2, testName);}
        }
      }
      index = lastCommentIndex;
    }
  }
  return { claims, diagnostics };
}
