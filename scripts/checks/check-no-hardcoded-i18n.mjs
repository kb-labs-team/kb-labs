#!/usr/bin/env node
import { writeCheckResult } from './lib/check-result.mjs';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const CODE_EXTENSIONS = new Set(['.ts', '.tsx']);
const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', '__tests__']);
const CYRILLIC_RE = /[А-Яа-яЁё]/;
// Matches inline locale ternaries such as `ru ? 'Да' : 'Yes'` or `locale === 'ru' ? 'Да' : 'Yes'`
// where either branch contains a literal with Cyrillic characters.
const INLINE_RU_TERNARY_RE = /(?:\bru|\blocale\s*[!=]==?\s*['"]ru['"])\s*\?\s*([^;\n]{0,240}?)(?::\s*([^;\n]{0,240}))/g;

function stripComments(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out += ' ';
        i++;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i++;
      }
      if (i < source.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function lineAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

function isTestFile(relPath) {
  return /\.(?:test|spec)\.tsx?$/.test(relPath) || relPath.includes('/__tests__/') || relPath.includes('/tests/');
}

function walkUiFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkUiFiles(full, out);
    } else if (entry.isFile() && CODE_EXTENSIONS.has(extname(entry.name))) {
      out.push(full);
    }
  }
  return out;
}

export function scanFileForHardcodedI18n(source, relPath) {
  if (isTestFile(relPath)) return [];
  const cleaned = stripComments(source);
  const issues = [];
  INLINE_RU_TERNARY_RE.lastIndex = 0;
  let match;
  while ((match = INLINE_RU_TERNARY_RE.exec(cleaned)) !== null) {
    const branchA = match[1] ?? '';
    const branchB = match[2] ?? '';
    // Allow pure locale-code selectors (e.g. locale === 'ru' ? 'ru-RU' : 'en-US') without Cyrillic UI copy.
    if (!CYRILLIC_RE.test(branchA) && !CYRILLIC_RE.test(branchB)) continue;
    issues.push({
      check: 'no-hardcoded-i18n',
      severity: 'error',
      file: relPath,
      line: lineAt(cleaned, match.index),
      message: 'Inline ru/locale ternary with Cyrillic UI text is forbidden. Move strings to en/ru locale JSON and call t(...) / usePluginI18n(...).',
      fix: 'Add paired keys in locales/{en,ru} and replace the inline ternary with t(...).',
    });
  }
  return issues;
}

export function checkNoHardcodedI18n(root) {
  const absoluteRoot = resolve(root);
  const scanRoots = [join(absoluteRoot, 'studio')];
  const pluginsDir = join(absoluteRoot, 'plugins');
  if (existsSync(pluginsDir)) {
    for (const entry of readdirSync(pluginsDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const pluginStudio = join(pluginsDir, entry.name, 'src/studio');
        if (existsSync(pluginStudio)) {
          scanRoots.push(pluginStudio);
        }
      }
    }
  }
  const issues = [];
  const files = scanRoots.flatMap((dir) => walkUiFiles(dir)).sort();
  for (const absPath of files) {
    const relPath = relative(absoluteRoot, absPath).replaceAll('\\', '/');
    if (isTestFile(relPath)) continue;
    issues.push(...scanFileForHardcodedI18n(readFileSync(absPath, 'utf8'), relPath));
  }
  return issues;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  let root = process.cwd();
  const stdin = process.stdin.isTTY ? '' : readFileSync(0, 'utf8').trim();
  if (stdin) {
    const input = JSON.parse(stdin);
    root = input.workspaceRoot ?? input.WorkspaceRoot ?? root;
  }
  const issues = checkNoHardcodedI18n(root);
  writeCheckResult(issues);
  if (issues.some((issue) => issue.severity === 'error')) {
    process.exitCode = 1;
  }
}
