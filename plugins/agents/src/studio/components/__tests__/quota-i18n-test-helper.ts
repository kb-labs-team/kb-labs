import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { QuotaTranslateFn } from '../../quota-display.js';

interface PluginLocaleJson {
  ui: Record<string, string>;
}

function loadLocaleJson(fileName: 'en.json' | 'ru.json'): PluginLocaleJson {
  const pkgLocal = resolve(process.cwd(), 'locales', fileName);
  const workspaceLocal = resolve(process.cwd(), 'plugins/agents/locales', fileName);
  const target = existsSync(pkgLocal) ? pkgLocal : workspaceLocal;
  return JSON.parse(readFileSync(target, 'utf8')) as PluginLocaleJson;
}

const enDict = loadLocaleJson('en.json');
const ruDict = loadLocaleJson('ru.json');

function parsePluralBranches(body: string): Map<string, string> {
  const map = new Map<string, string>();
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i]!)) {
      i += 1;
    }
    const keyStart = i;
    while (i < body.length && /\w/.test(body[i]!)) {
      i += 1;
    }
    const category = body.slice(keyStart, i);
    while (i < body.length && /\s/.test(body[i]!)) {
      i += 1;
    }
    if (!category || body[i] !== '{') {
      break;
    }
    let depth = 0;
    const contentStart = i + 1;
    while (i < body.length) {
      if (body[i] === '{') {
        depth += 1;
      } else if (body[i] === '}') {
        depth -= 1;
        if (depth === 0) {
          map.set(category, body.slice(contentStart, i));
          i += 1;
          break;
        }
      }
      i += 1;
    }
  }
  return map;
}

function formatTestTemplate(
  template: string,
  params: Readonly<Record<string, string | number>> | undefined,
  locale: string,
): string {
  if (!params) {
    return template;
  }
  const pluralRules = new Intl.PluralRules(locale);
  let out = '';
  let i = 0;
  while (i < template.length) {
    if (template[i] !== '{') {
      out += template[i];
      i += 1;
      continue;
    }
    let depth = 0;
    let end = i;
    while (end < template.length) {
      if (template[end] === '{') {
        depth += 1;
      } else if (template[end] === '}') {
        depth -= 1;
        if (depth === 0) {
          break;
        }
      }
      end += 1;
    }
    if (depth !== 0) {
      out += template.slice(i);
      break;
    }
    const expr = template.slice(i + 1, end);
    const pluralMatch = expr.match(/^(\w+),\s*plural,\s*([\s\S]+)$/);
    if (pluralMatch) {
      const key = pluralMatch[1]!;
      const rawValue = params[key];
      if (typeof rawValue === 'number') {
        const branches = parsePluralBranches(pluralMatch[2]!);
        const category = pluralRules.select(rawValue);
        const chosen = (branches.get(category) ?? branches.get('other') ?? '').replaceAll('#', String(rawValue));
        out += formatTestTemplate(chosen, params, locale);
        i = end + 1;
        continue;
      }
    }
    const val = params[expr];
    out += val === undefined ? template.slice(i, end + 1) : String(val);
    i = end + 1;
  }
  return out;
}

export function createRealLocaleTranslator(locale: string): QuotaTranslateFn {
  const isRu = locale.toLowerCase().startsWith('ru');
  const activeDict = isRu ? ruDict : enDict;
  return (key, params, defaultValue) => {
    const template = activeDict.ui[key] ?? enDict.ui[key];
    if (template !== undefined) {
      return formatTestTemplate(template, params, locale);
    }
    const base = defaultValue ?? key;
    return formatTestTemplate(base, params, locale);
  };
}
