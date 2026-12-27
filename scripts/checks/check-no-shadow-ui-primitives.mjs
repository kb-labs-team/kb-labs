#!/usr/bin/env node
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeCheckResult } from './lib/check-result.mjs';

const CHECK_NAME = 'no-shadow-ui-primitives';
const BASELINE_REL_PATH = 'scripts/checks/studio-ui-kit-baseline.json';
const CATALOG_REL_PATH = 'studio/ui-kit/src/catalog.generated.ts';

const CATEGORIES = [
  'directUiVendorImports',
  'rawHtmlControls',
  'hardcodedInlineStyles',
  'shadowUiPrimitives',
];

const SKIP_DIRS = new Set(['node_modules', 'dist', '__tests__', 'coverage', '.git']);
const SKIP_PATH_RE = /(?:styles\/tokens|styles\/variables|theme-adapter)/i;
const IGNORE_DIRECTIVE = ['studio', 'standards', 'ignore'].join('-');

const VENDOR_IMPORT_RE = /\bfrom\s+['"](?:antd(?:\/[^'"]*)?|@ant-design\/[^'"]+|lucide-react(?:\/[^'"]*)?)['"]/g;
const RAW_HTML_CONTROL_RE = /<(?:button|input|select|textarea|table|dialog|details)(?=[\s/>])/g;
const SHADOW_BASENAME_RE = /^(?:Custom|Raw|Base)(?:Button|Input|Select|TextArea|Textarea|Table|Modal|Drawer|Badge|Tag|Pill|Spin|Spinner|Tooltip|Tabs|Card|Switch|Checkbox|Collapse)\.tsx$/;
const UI_COMPONENT_DECL_RE = /\b(?:export\s+)?(?:default\s+)?(?:function|const|class)\s+(UI[A-Z][A-Za-z0-9]*)\b/g;

const INLINE_STYLE_PROP_RE = /\b(?:color|background|backgroundColor|padding(?:Top|Right|Bottom|Left|Inline|Block)?|margin(?:Top|Right|Bottom|Left|Inline|Block)?|borderRadius|fontSize|boxShadow|zIndex)\s*:\s*([^,}\n]+)/g;
const HARDCODED_VALUE_RE = /(?:#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b|\b[1-9]\d*px\b|^\s*[1-9]\d*\s*$)/;

const FIX_MESSAGES = {
  directUiVendorImports: 'Import UI primitives and icons from @kb-labs/studio-ui-kit (or @kb-labs/sdk/studio) instead of antd, @ant-design/*, or lucide-react directly.',
  rawHtmlControls: 'Replace raw HTML controls (<button>, <input>, <select>, <textarea>, <table>, <dialog>, <details>) with UI* primitives from @kb-labs/studio-ui-kit.',
  hardcodedInlineStyles: 'Move hardcoded style values into CSS Modules using semantic design tokens (--space-*, --bg-*, --text-*, --border-*, --radius-*).',
  shadowUiPrimitives: 'Reuse the canonical UI* component from @kb-labs/studio-ui-kit or name domain compositions after their business role (e.g. ApprovalModal.tsx).',
};

export function loadUiKitCatalogNames(workspaceRoot) {
  const catalogPath = join(workspaceRoot, CATALOG_REL_PATH);
  const source = readFileSync(catalogPath, 'utf8');
  const names = new Set();
  const re = /"name":\s*"(UI[A-Za-z0-9]+)"/g;
  let match;
  while ((match = re.exec(source)) !== null) {
    names.add(match[1]);
  }
  if (names.size < 50) {
    throw new Error(`Expected >= 50 UI* components in ${CATALOG_REL_PATH}, found ${names.size}.`);
  }
  return names;
}

function stripCommentsKeepingLines(source) {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') {
        out += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      out += '  ';
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      if (i < source.length) {
        out += '  ';
        i += 2;
      }
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      const quote = ch;
      out += ch;
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\' && i + 1 < source.length) {
          out += source[i] + source[i + 1];
          i += 2;
          continue;
        }
        out += source[i];
        if (source[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function collectStudioFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectStudioFiles(full, out);
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = extname(entry.name).toLowerCase();
    if (ext !== '.ts' && ext !== '.tsx') continue;
    const lower = entry.name.toLowerCase();
    if (
      lower.endsWith('.d.ts') ||
      lower.includes('.test.') ||
      lower.includes('.spec.') ||
      lower.includes('.stories.')
    ) {
      continue;
    }
    if (SKIP_PATH_RE.test(full.replace(/\\/g, '/'))) continue;
    out.push(full);
  }
  return out;
}

export function discoverStudioRoots(workspaceRoot) {
  const roots = [join(workspaceRoot, 'studio/app/src')];
  for (const [parent, child] of [
    ['plugins', ['src', 'studio']],
    ['services', ['studio', 'src']],
  ]) {
    const parentDir = join(workspaceRoot, parent);
    if (!existsSync(parentDir)) continue;
    for (const entry of readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'fixtures') continue;
      const candidate = join(parentDir, entry.name, ...child);
      if (existsSync(candidate)) roots.push(candidate);
    }
  }
  return roots.sort();
}

function findInlineStyleViolations(rawLines, codeLines) {
  const lines = [];
  let inStyleBlock = false;
  let braceDepth = 0;

  for (let i = 0; i < codeLines.length; i += 1) {
    if (rawLines[i].includes(IGNORE_DIRECTIVE)) continue;
    const line = codeLines[i];
    let segment = null;

    if (!inStyleBlock) {
      const idx = line.indexOf('style={{');
      if (idx !== -1) {
        const after = line.slice(idx + 'style={{'.length);
        const closeIdx = after.indexOf('}}');
        if (closeIdx !== -1) {
          segment = after.slice(0, closeIdx);
        } else {
          segment = after;
          inStyleBlock = true;
          braceDepth = 1;
          for (const ch of after) {
            if (ch === '{') braceDepth += 1;
            else if (ch === '}') braceDepth -= 1;
          }
          if (braceDepth <= 0) {
            inStyleBlock = false;
            braceDepth = 0;
          }
        }
      }
    } else {
      segment = line;
      for (const ch of line) {
        if (ch === '{') braceDepth += 1;
        else if (ch === '}') {
          braceDepth -= 1;
          if (braceDepth <= 0) {
            inStyleBlock = false;
            braceDepth = 0;
            break;
          }
        }
      }
    }

    if (!segment) continue;
    INLINE_STYLE_PROP_RE.lastIndex = 0;
    let match;
    while ((match = INLINE_STYLE_PROP_RE.exec(segment)) !== null) {
      const rawValue = match[1].trim();
      if (rawValue.includes('var(--')) continue;
      if (HARDCODED_VALUE_RE.test(rawValue)) {
        lines.push(i + 1);
      }
    }
  }
  return lines;
}

export function scanStudioSource(source, relPath, catalogNames) {
  const isTSX = relPath.toLowerCase().endsWith('.tsx');
  const rawLines = source.split(/\r?\n/);
  const codeLines = stripCommentsKeepingLines(source).split(/\r?\n/);

  const findings = {
    directUiVendorImports: [],
    rawHtmlControls: [],
    hardcodedInlineStyles: [],
    shadowUiPrimitives: [],
  };

  if (isTSX && SHADOW_BASENAME_RE.test(basename(relPath))) {
    findings.shadowUiPrimitives.push(1);
  }

  for (let i = 0; i < codeLines.length; i += 1) {
    if (rawLines[i].includes(IGNORE_DIRECTIVE)) continue;
    const line = codeLines[i];

    VENDOR_IMPORT_RE.lastIndex = 0;
    while (VENDOR_IMPORT_RE.exec(line) !== null) {
      findings.directUiVendorImports.push(i + 1);
    }

    if (isTSX) {
      RAW_HTML_CONTROL_RE.lastIndex = 0;
      while (RAW_HTML_CONTROL_RE.exec(line) !== null) {
        findings.rawHtmlControls.push(i + 1);
      }

      UI_COMPONENT_DECL_RE.lastIndex = 0;
      let match;
      while ((match = UI_COMPONENT_DECL_RE.exec(line)) !== null) {
        if (catalogNames.has(match[1])) {
          findings.shadowUiPrimitives.push(i + 1);
        }
      }
    }
  }

  if (isTSX) {
    findings.hardcodedInlineStyles = findInlineStyleViolations(rawLines, codeLines);
  }

  return findings;
}

export function toCounts(findings) {
  return {
    directUiVendorImports: findings.directUiVendorImports.length,
    rawHtmlControls: findings.rawHtmlControls.length,
    hardcodedInlineStyles: findings.hardcodedInlineStyles.length,
    shadowUiPrimitives: findings.shadowUiPrimitives.length,
  };
}

function hasAnyCount(counts) {
  return CATEGORIES.some((cat) => (counts[cat] ?? 0) > 0);
}

export function compareAgainstBaseline(observedEntries, baselineEntries) {
  const issues = [];
  const allFiles = new Set([...Object.keys(observedEntries), ...Object.keys(baselineEntries)]);

  for (const file of [...allFiles].sort()) {
    const observed = observedEntries[file]?.counts ?? {
      directUiVendorImports: 0,
      rawHtmlControls: 0,
      hardcodedInlineStyles: 0,
      shadowUiPrimitives: 0,
    };
    const findings = observedEntries[file]?.findings ?? {};
    const baseline = baselineEntries[file];

    if (!baseline) {
      for (const cat of CATEGORIES) {
        if (observed[cat] > 0) {
          issues.push({
            check: CHECK_NAME,
            severity: 'error',
            file,
            line: findings[cat]?.[0] ?? 1,
            message: `${cat}: found ${observed[cat]} violation(s) in file not present in ${BASELINE_REL_PATH}.`,
            fix: FIX_MESSAGES[cat],
          });
        }
      }
      continue;
    }

    let improved = false;
    for (const cat of CATEGORIES) {
      const limit = baseline[cat] ?? 0;
      if (observed[cat] > limit) {
        issues.push({
          check: CHECK_NAME,
          severity: 'error',
          file,
          line: findings[cat]?.[limit] ?? findings[cat]?.[0] ?? 1,
          message: `${cat}: found ${observed[cat]} violation(s), exceeding baseline ${limit}.`,
          fix: FIX_MESSAGES[cat],
        });
      } else if (observed[cat] < limit) {
        improved = true;
      }
    }

    if (improved) {
      issues.push({
        check: CHECK_NAME,
        severity: 'warning',
        file,
        line: 1,
        message: `UI-Kit violations decreased below ${BASELINE_REL_PATH}; shrink the baseline entry.`,
        fix: `node scripts/checks/check-no-shadow-ui-primitives.mjs --write-baseline`,
      });
    }
  }

  return issues;
}

export function scanWorkspaceStudio(workspaceRoot) {
  const catalogNames = loadUiKitCatalogNames(workspaceRoot);
  const roots = discoverStudioRoots(workspaceRoot);
  const observed = {};

  for (const root of roots) {
    for (const fullPath of collectStudioFiles(root)) {
      const relPath = relative(workspaceRoot, fullPath).replace(/\\/g, '/');
      const source = readFileSync(fullPath, 'utf8');
      const findings = scanStudioSource(source, relPath, catalogNames);
      const counts = toCounts(findings);
      if (hasAnyCount(counts)) {
        observed[relPath] = { counts, findings };
      }
    }
  }
  return observed;
}

function main() {
  const workspaceRoot = process.cwd();
  const baselinePath = join(workspaceRoot, BASELINE_REL_PATH);
  const observed = scanWorkspaceStudio(workspaceRoot);

  if (process.argv.includes('--write-baseline')) {
    const entries = {};
    for (const file of Object.keys(observed).sort()) {
      entries[file] = observed[file].counts;
    }
    const payload = {
      schema: 'kb.studio-ui-kit-baseline/1',
      note: 'Shrink-only UI-Kit-First baseline. Never add new files or raise counts; shrink as Studio and plugin UI debt is cleaned up.',
      entries,
    };
    writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    process.stdout.write(`Wrote ${BASELINE_REL_PATH} (${Object.keys(entries).length} files).\n`);
    return;
  }

  const baselineEntries = existsSync(baselinePath)
    ? (JSON.parse(readFileSync(baselinePath, 'utf8')).entries ?? {})
    : {};
  const issues = compareAgainstBaseline(observed, baselineEntries);
  writeCheckResult(issues);
  if (!process.env.KB_DEVKIT_CHECK_RESULT_FILE && issues.some((i) => i.severity === 'error')) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main();
}
