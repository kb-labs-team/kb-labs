import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { manifest } from '../src/manifest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

interface PluginLocaleFile {
  schema: string;
  locale: string;
  manifest: {
    display: { name: string; description: string };
    pages: Record<string, { title: string }>;
    menus: Record<string, { label: string; shortLabel?: string }>;
  };
  ui: Record<string, unknown>;
}

function loadLocale(locale: 'en' | 'ru'): PluginLocaleFile {
  const raw = readFileSync(path.join(ROOT, 'locales', `${locale}.json`), 'utf8');
  return JSON.parse(raw) as PluginLocaleFile;
}

describe('finops locales (kb.plugin-i18n/1)', () => {
  it('conforms to kb.plugin-i18n/1 schema with flat ui dictionaries and matching key sets', () => {
    const en = loadLocale('en');
    const ru = loadLocale('ru');
    const pageIds = (manifest.studio?.pages ?? []).map((page) => page.id).sort();
    const menuIds = (manifest.studio?.menus ?? []).map((menu) => menu.id).sort();

    for (const [locale, doc] of [['en', en], ['ru', ru]] as const) {
      expect(doc.schema).toBe('kb.plugin-i18n/1');
      expect(doc.locale).toBe(locale);
      expect(doc.manifest.display.name.length).toBeGreaterThan(0);
      expect(doc.manifest.display.description.length).toBeGreaterThan(0);
      expect(Object.keys(doc.manifest.pages).sort()).toEqual(pageIds);
      expect(Object.keys(doc.manifest.menus).sort()).toEqual(menuIds);
      for (const [key, value] of Object.entries(doc.ui)) {
        expect(typeof value, `${locale} ui.${key} must be a string`).toBe('string');
      }
    }

    expect(Object.keys(ru.ui).sort()).toEqual(Object.keys(en.ui).sort());
  });
});
