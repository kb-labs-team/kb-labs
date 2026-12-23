import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const LOCALES_DIR = path.resolve(TEST_DIR, '../locales');
const WORKSPACE_ROOT = path.resolve(TEST_DIR, '../../../../..');
const ERROR_CATALOG_PATH = path.join(
  WORKSPACE_ROOT,
  'core/platform/src/error-envelope/errors.catalog.json',
);
const PLUGINS_DIR = path.join(WORKSPACE_ROOT, 'plugins');

interface ErrorCatalogEntry {
  code: string;
  message: string;
  hint?: string;
  hintWithoutCorrelationId?: string;
}

interface ErrorCatalogFile {
  codes: ErrorCatalogEntry[];
}

interface TranslatedErrorEntry {
  message?: unknown;
  hint?: unknown;
  hintWithoutCorrelationId?: unknown;
}

interface PluginI18nDictionary {
  schema?: unknown;
  locale?: unknown;
  manifest?: unknown;
  ui?: unknown;
  errors?: unknown;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJson<T>(filePath: string): T {
  return JSON.parse(fs.readFileSync(filePath, 'utf8')) as T;
}

/**
 * Flatten nested JSON objects into dot-delimited leaf entries.
 * Non-string leaves are preserved as-is so callers can report type errors cleanly.
 */
function flattenLeaves(
  value: unknown,
  prefix = '',
  out = new Map<string, unknown>(),
): Map<string, unknown> {
  if (!isPlainObject(value)) {
    if (prefix) {
      out.set(prefix, value);
    }
    return out;
  }

  for (const [key, child] of Object.entries(value)) {
    const nextKey = prefix ? `${prefix}.${key}` : key;
    if (isPlainObject(child)) {
      flattenLeaves(child, nextKey, out);
    } else {
      out.set(nextKey, child);
    }
  }
  return out;
}

/**
 * Extract argument placeholder names from plain `{name}` and ICU MessageFormat
 * expressions such as `{count, plural, one {# item} other {{label} items}}`.
 */
function extractPlaceholders(input: string): string[] {
  const names = new Set<string>();

  const parseSegment = (text: string, start: number, stopAtClose: boolean): number => {
    let i = start;
    while (i < text.length) {
      const ch = text[i];
      // ICU apostrophe escaping: '' -> literal ', '{'/'}/'#' -> quoted literal
      if (ch === "'") {
        if (text[i + 1] === "'") {
          i += 2;
          continue;
        }
        const next = text[i + 1];
        if (next === '{' || next === '}' || next === '#') {
          i += 2;
          while (i < text.length) {
            if (text[i] === "'") {
              if (text[i + 1] === "'") {
                i += 2;
                continue;
              }
              i += 1;
              break;
            }
            i += 1;
          }
          continue;
        }
        i += 1;
        continue;
      }

      if (stopAtClose && ch === '}') {
        return i + 1;
      }

      if (ch === '{') {
        i = parseArgument(text, i + 1);
        continue;
      }

      i += 1;
    }
    return i;
  };

  const parseArgument = (text: string, start: number): number => {
    let i = start;
    while (i < text.length && /\s/.test(text[i]!)) { i += 1; }

    const nameStart = i;
    while (i < text.length && /[a-zA-Z0-9_]/.test(text[i]!)) { i += 1; }
    const name = text.slice(nameStart, i);
    if (name) {
      names.add(name);
    }

    while (i < text.length && /\s/.test(text[i]!)) { i += 1; }
    if (text[i] === '}') {
      return i + 1;
    }
    if (text[i] !== ',') {
      return parseSegment(text, i, true);
    }

    i += 1;
    while (i < text.length && /\s/.test(text[i]!)) { i += 1; }
    const typeStart = i;
    while (i < text.length && /[a-zA-Z0-9_]/.test(text[i]!)) { i += 1; }
    const type = text.slice(typeStart, i);

    while (i < text.length && /\s/.test(text[i]!)) { i += 1; }
    if (text[i] === '}') {
      return i + 1;
    }
    if (text[i] !== ',') {
      return parseSegment(text, i, true);
    }
    i += 1;

    if (type === 'plural' || type === 'select' || type === 'selectordinal') {
      while (i < text.length) {
        while (i < text.length && /\s/.test(text[i]!)) { i += 1; }
        if (text[i] === '}') {
          return i + 1;
        }
        // Skip selector keyword (e.g., =0, one, few, many, other)
        while (i < text.length && !/[\s{}]/.test(text[i]!)) { i += 1; }
        while (i < text.length && /\s/.test(text[i]!)) { i += 1; }
        if (text[i] === '{') {
          i = parseSegment(text, i + 1, true);
        } else {
          break;
        }
      }
      return i;
    }

    return parseSegment(text, i, true);
  };

  parseSegment(input, 0, false);
  return [...names].sort();
}

function compareStringMaps(
  label: string,
  enMap: Map<string, unknown>,
  ruMap: Map<string, unknown>,
  issues: string[],
): void {
  const enKeys = [...enMap.keys()].sort();
  const ruKeys = [...ruMap.keys()].sort();

  for (const key of enKeys) {
    if (!ruMap.has(key)) {
      issues.push(`${label}: missing ru key "${key}"`);
    }
  }
  for (const key of ruKeys) {
    if (!enMap.has(key)) {
      issues.push(`${label}: extra ru key "${key}"`);
    }
  }

  for (const key of enKeys) {
    if (!ruMap.has(key)) { continue; }
    const enVal = enMap.get(key);
    const ruVal = ruMap.get(key);

    if (typeof enVal !== 'string' || enVal.trim().length === 0) {
      issues.push(`${label}: en key "${key}" must be a non-empty string`);
      continue;
    }
    if (typeof ruVal !== 'string' || ruVal.trim().length === 0) {
      issues.push(`${label}: ru key "${key}" must be a non-empty string`);
      continue;
    }

    const enPh = extractPlaceholders(enVal);
    const ruPh = extractPlaceholders(ruVal);
    if (JSON.stringify(enPh) !== JSON.stringify(ruPh)) {
      issues.push(
        `${label}: placeholder mismatch at "${key}" (en=${JSON.stringify(enPh)}, ru=${JSON.stringify(ruPh)})`,
      );
    }
  }
}

describe('locales parity', () => {
  it('covers every platform error catalog code in ru/errors.json with matching placeholders', () => {
    const catalog = readJson<ErrorCatalogFile>(ERROR_CATALOG_PATH);
    const ruErrors = readJson<Record<string, TranslatedErrorEntry>>(
      path.join(LOCALES_DIR, 'ru/errors.json'),
    );

    const catalogCodes = new Set(catalog.codes.map((entry) => entry.code));
    const issues: string[] = [];

    for (const code of Object.keys(ruErrors)) {
      if (!catalogCodes.has(code)) {
        issues.push(`extra code not in catalog: ${code}`);
      }
    }

    for (const entry of catalog.codes) {
      const translated = ruErrors[entry.code];
      if (!translated) {
        issues.push(`${entry.code}: missing translation`);
        continue;
      }

      if (typeof translated.message !== 'string' || translated.message.trim().length === 0) {
        issues.push(`${entry.code}: message must be a non-empty string`);
      } else {
        const enPh = extractPlaceholders(entry.message);
        const ruPh = extractPlaceholders(translated.message);
        if (JSON.stringify(enPh) !== JSON.stringify(ruPh)) {
          issues.push(
            `${entry.code}: message placeholders mismatch (en=${JSON.stringify(enPh)}, ru=${JSON.stringify(ruPh)})`,
          );
        }
      }

      if (entry.hint) {
        if (typeof translated.hint !== 'string' || translated.hint.trim().length === 0) {
          issues.push(`${entry.code}: hint must be a non-empty string`);
        } else {
          const enHintPh = extractPlaceholders(entry.hint);
          const ruHintPh = extractPlaceholders(translated.hint);
          if (JSON.stringify(enHintPh) !== JSON.stringify(ruHintPh)) {
            issues.push(
              `${entry.code}: hint placeholders mismatch (en=${JSON.stringify(enHintPh)}, ru=${JSON.stringify(ruHintPh)})`,
            );
          }

          if (enHintPh.includes('correlationId') || entry.hintWithoutCorrelationId) {
            if (
              typeof translated.hintWithoutCorrelationId !== 'string' ||
              translated.hintWithoutCorrelationId.trim().length === 0
            ) {
              issues.push(`${entry.code}: hintWithoutCorrelationId must be a non-empty string`);
            } else {
              const noCorrPh = extractPlaceholders(translated.hintWithoutCorrelationId);
              if (noCorrPh.includes('correlationId')) {
                issues.push(
                  `${entry.code}: hintWithoutCorrelationId must not contain {correlationId}`,
                );
              }
              if (entry.hintWithoutCorrelationId) {
                const enNoCorrPh = extractPlaceholders(entry.hintWithoutCorrelationId);
                if (JSON.stringify(enNoCorrPh) !== JSON.stringify(noCorrPh)) {
                  issues.push(
                    `${entry.code}: hintWithoutCorrelationId placeholders mismatch (en=${JSON.stringify(enNoCorrPh)}, ru=${JSON.stringify(noCorrPh)})`,
                  );
                }
              }
            }
          }
        }
      }
    }

    expect(issues).toEqual([]);
  });

  it('maintains 1:1 key and placeholder parity across Studio en/ru namespaces', () => {
    const enDir = path.join(LOCALES_DIR, 'en');
    const ruDir = path.join(LOCALES_DIR, 'ru');

    const enFiles = fs
      .readdirSync(enDir)
      .filter((name) => name.endsWith('.json') && name !== 'errors.json')
      .sort();
    const ruFiles = fs
      .readdirSync(ruDir)
      .filter((name) => name.endsWith('.json') && name !== 'errors.json')
      .sort();

    expect(ruFiles).toEqual(enFiles);

    const issues: string[] = [];
    for (const fileName of enFiles) {
      const enJson = readJson<unknown>(path.join(enDir, fileName));
      const ruJson = readJson<unknown>(path.join(ruDir, fileName));
      compareStringMaps(fileName, flattenLeaves(enJson), flattenLeaves(ruJson), issues);
    }

    expect(issues).toEqual([]);
  });

  it('validates schema, locale tags, error prefixes, keys, and placeholders for paired plugin dictionaries', () => {
    if (!fs.existsSync(PLUGINS_DIR)) {
      return;
    }

    const pluginDirs = fs
      .readdirSync(PLUGINS_DIR, { withFileTypes: true })
      .filter((dirent) => dirent.isDirectory())
      .map((dirent) => dirent.name)
      .sort();

    const issues: string[] = [];

    for (const pluginName of pluginDirs) {
      const enPath = path.join(PLUGINS_DIR, pluginName, 'locales/en.json');
      const ruPath = path.join(PLUGINS_DIR, pluginName, 'locales/ru.json');
      if (!fs.existsSync(enPath) || !fs.existsSync(ruPath)) {
        continue;
      }

      const enDict = readJson<PluginI18nDictionary>(enPath);
      const ruDict = readJson<PluginI18nDictionary>(ruPath);

      if (enDict.schema !== 'kb.plugin-i18n/1') {
        issues.push(`${pluginName}/en.json: invalid schema ${String(enDict.schema)}`);
      }
      if (ruDict.schema !== 'kb.plugin-i18n/1') {
        issues.push(`${pluginName}/ru.json: invalid schema ${String(ruDict.schema)}`);
      }
      if (enDict.locale !== 'en') {
        issues.push(`${pluginName}/en.json: locale must be "en", got ${String(enDict.locale)}`);
      }
      if (ruDict.locale !== 'ru') {
        issues.push(`${pluginName}/ru.json: locale must be "ru", got ${String(ruDict.locale)}`);
      }

      for (const [locale, dict] of [
        ['en', enDict],
        ['ru', ruDict],
      ] as const) {
        if (isPlainObject(dict.errors)) {
          for (const code of Object.keys(dict.errors)) {
            if (code.startsWith('KB_')) {
              issues.push(`${pluginName}/${locale}.json: errors must not override KB_* code ${code}`);
            }
          }
        }
      }

      for (const section of ['manifest', 'ui', 'errors'] as const) {
        const enSection = enDict[section];
        const ruSection = ruDict[section];
        if (enSection === undefined && ruSection === undefined) {
          continue;
        }
        compareStringMaps(
          `${pluginName}:${section}`,
          flattenLeaves(enSection),
          flattenLeaves(ruSection),
          issues,
        );
      }
    }

    expect(issues).toEqual([]);
  });
});
