/**
 * Lightweight, zero-dependency ICU MessageFormat subset evaluator.
 *
 * Supports:
 * - Simple interpolation: `{name}`
 * - Plural rules via `Intl.PluralRules`: `{count, plural, =0 {No items} one {# item} few {# items} many {# items} other {# items}}`
 * - Select blocks: `{gender, select, male {He} female {She} other {They}}`
 *
 * Never throws, never evaluates code, and never emits raw HTML.
 * Reports missing parameters so callers can fall back cleanly per field.
 */

export interface IcuFormatResult {
  text: string;
  ok: boolean;
  missingParams: string[];
}

const pluralRulesCache = new Map<string, Intl.PluralRules>();

function getPluralRules(locale: string): Intl.PluralRules {
  let rules = pluralRulesCache.get(locale);
  if (!rules) {
    try {
      rules = new Intl.PluralRules(locale);
    } catch {
      rules = new Intl.PluralRules('en');
    }
    pluralRulesCache.set(locale, rules);
  }
  return rules;
}

function readBalancedBlock(input: string, startIndex: number): { content: string; endIndex: number } | null {
  if (input[startIndex] !== '{') {
    return null;
  }
  let depth = 0;
  for (let i = startIndex; i < input.length; i++) {
    const ch = input[i];
    if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        return { content: input.slice(startIndex + 1, i), endIndex: i };
      }
    }
  }
  return null;
}

function parseOptions(body: string): Map<string, string> | null {
  const options = new Map<string, string>();
  let i = 0;
  while (i < body.length) {
    while (i < body.length && /\s/.test(body[i]!)) { i++; }
    if (i >= body.length) { break; }
    const keyStart = i;
    while (i < body.length && !/\s|\{/.test(body[i]!)) { i++; }
    const key = body.slice(keyStart, i).trim();
    if (!key) { return null; }
    while (i < body.length && /\s/.test(body[i]!)) { i++; }
    const block = readBalancedBlock(body, i);
    if (!block) { return null; }
    options.set(key, block.content);
    i = block.endIndex + 1;
  }
  return options.size > 0 ? options : null;
}

function formatNode(
  template: string,
  params: Readonly<Record<string, string | number>> | undefined,
  locale: string,
  missingParams: Set<string>,
  pluralValue?: number,
): { text: string; valid: boolean } {
  let out = '';
  let valid = true;
  let i = 0;

  while (i < template.length) {
    const ch = template[i]!;
    if (ch === '#' && pluralValue !== undefined) {
      out += new Intl.NumberFormat(locale).format(pluralValue);
      i++;
      continue;
    }
    if (ch !== '{') {
      out += ch;
      i++;
      continue;
    }

    const block = readBalancedBlock(template, i);
    if (!block) {
      return { text: template, valid: false };
    }
    i = block.endIndex + 1;

    const inner = block.content.trim();
    const firstComma = inner.indexOf(',');
    if (firstComma === -1) {
      const name = inner;
      if (!name) {
        return { text: template, valid: false };
      }
      const value = params && Object.prototype.hasOwnProperty.call(params, name) ? params[name] : undefined;
      if (value === undefined || value === null || String(value).trim() === '') {
        missingParams.add(name);
        out += `{${name}}`;
      } else {
        out += String(value);
      }
      continue;
    }

    const name = inner.slice(0, firstComma).trim();
    const rest = inner.slice(firstComma + 1);
    const secondComma = rest.indexOf(',');
    if (!name || secondComma === -1) {
      return { text: template, valid: false };
    }

    const kind = rest.slice(0, secondComma).trim();
    const optionsBody = rest.slice(secondComma + 1);
    const options = parseOptions(optionsBody);
    if (!options) {
      return { text: template, valid: false };
    }

    const value = params && Object.prototype.hasOwnProperty.call(params, name) ? params[name] : undefined;
    if (value === undefined || value === null) {
      missingParams.add(name);
      out += `{${name}}`;
      continue;
    }

    if (kind === 'plural') {
      const num = typeof value === 'number' ? value : Number(value);
      if (!Number.isFinite(num)) {
        return { text: template, valid: false };
      }
      const exactKey = `=${num}`;
      const category = getPluralRules(locale).select(num);
      const branch = options.get(exactKey) ?? options.get(category) ?? options.get('other');
      if (branch === undefined) {
        return { text: template, valid: false };
      }
      const rendered = formatNode(branch, params, locale, missingParams, num);
      if (!rendered.valid) { valid = false; }
      out += rendered.text;
    } else if (kind === 'select') {
      const key = String(value);
      const branch = options.get(key) ?? options.get('other');
      if (branch === undefined) {
        return { text: template, valid: false };
      }
      const rendered = formatNode(branch, params, locale, missingParams, pluralValue);
      if (!rendered.valid) { valid = false; }
      out += rendered.text;
    } else {
      return { text: template, valid: false };
    }
  }

  return { text: out, valid };
}

export function formatIcuMessage(
  template: string,
  params?: Readonly<Record<string, string | number>>,
  locale = 'en',
): IcuFormatResult {
  const missingParams = new Set<string>();
  const { text, valid } = formatNode(template, params, locale, missingParams);
  const missing = [...missingParams];
  return {
    text,
    ok: valid && missing.length === 0,
    missingParams: missing,
  };
}
