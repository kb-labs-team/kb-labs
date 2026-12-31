import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import {
  PluginScopeProvider,
  StudioLocaleProvider,
  formatIcuMessage,
  type PluginI18nDictionaryV1,
  type StudioLocaleContextValue,
  type SupportedStudioLocale,
} from '@kb-labs/sdk/studio';
import type { ArchitectureZoneNode } from '../../../contracts/index.js';
import { ArchitectureLayerStack } from '../ArchitectureLayerStack';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8')) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8')) as PluginI18nDictionaryV1;

function createLocaleContext(locale: SupportedStudioLocale): StudioLocaleContextValue {
  return {
    preference: locale, locale, dir: 'ltr', supportedLocales: ['en', 'ru'], setLocale: () => {},
    t: (key, params, fallback) => {
      const tpl = fallback ?? key;
      if (!params) { return tpl; }
      const res = formatIcuMessage(tpl, params, locale);
      return res.ok ? res.text : tpl;
    },
    getCachedPluginDictionary: (_s, target) => (target === 'ru' ? RU_DICT : EN_DICT),
    loadPluginDictionary: async (_s, target) => (target === 'ru' ? RU_DICT : EN_DICT),
  };
}

function renderStack(zones: ArchitectureZoneNode[], focusedId: string | null, locale: SupportedStudioLocale = 'en'): string {
  const zoneById = new Map(zones.map((z) => [z.id, z]));
  const focusedZone = focusedId ? zoneById.get(focusedId) ?? null : null;
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality?tab=architecture']}>
      <StudioLocaleProvider value={createLocaleContext(locale)}>
        <PluginScopeProvider value={{ pluginId: '@kb-labs/quality', projectId: 'proj-1', i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/plugins/@kb-labs/quality/locales' } }}>
          <ArchitectureLayerStack orderedZones={zones} zoneById={zoneById} focusedZone={focusedZone} onFocusZone={() => {}} />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

const SAMPLE_ZONES: ArchitectureZoneNode[] = [
  {
    id: 'core', label: 'Core', layer: 0, packageCount: 0, packages: [], prodLines: 9200, testLines: 5400,
    isolateSiblings: false, forbidNodeBuiltins: true, allowedTargets: [], forbiddenTargets: ['plugins'],
    outboundEdges: [], siblingBreachCount: 0, siblingCeilingCount: 0,
  },
  {
    id: 'sdk', label: 'SDK', layer: 1, packageCount: 2, packages: ['@kb-labs/sdk'], prodLines: 4100, testLines: 2900,
    isolateSiblings: false, forbidNodeBuiltins: false, allowedTargets: [], forbiddenTargets: ['plugins'],
    outboundEdges: [], siblingBreachCount: 0, siblingCeilingCount: 0,
  },
  {
    id: 'plugins', label: 'Plugins', layer: 2, packageCount: 6, packages: ['@kb-labs/quality'], prodLines: 14800, testLines: 9600,
    isolateSiblings: true, forbidNodeBuiltins: false, allowedTargets: ['sdk'], forbiddenTargets: ['core'],
    outboundEdges: [
      { targetZoneId: 'sdk', targetLabel: 'SDK', importCount: 18, legality: 'allowed', violationCount: 0, ceilingCount: 0 },
      { targetZoneId: 'core', targetLabel: 'Core', importCount: 2, legality: 'breached', violationCount: 2, ceilingCount: 0 },
    ],
    siblingBreachCount: 1, siblingCeilingCount: 0,
  },
];

describe('ArchitectureLayerStack', () => {
  // case: S-475.5
  it('renders layers 0..N, foundation vs higher-layer leaf copy, and Isolated siblings in EN and RU', () => {
    const enHtml = renderStack(SAMPLE_ZONES, null, 'en');
    expect(enHtml).toContain('Layer 0');
    expect(enHtml).toContain('Layer 1');
    expect(enHtml).toContain('Layer 2');
    expect(enHtml).toContain('Foundation leaf (no internal dependencies)');
    expect(enHtml).toContain('No internal zone imports');
    expect(enHtml).toContain('Isolated siblings');
    expect(enHtml).toContain('No Node built-ins');
    expect(enHtml).not.toContain('0 packages');

    const ruHtml = renderStack(SAMPLE_ZONES, null, 'ru');
    expect(ruHtml).toContain('Слой 0');
    expect(ruHtml).toContain('Базовый слой (без внутренних зависимостей)');
    expect(ruHtml).toContain('Без импортов других зон');
    expect(ruHtml).toContain('Без связей внутри');
    expect(ruHtml).not.toContain('0 пакетов');
  });

  // case: S-475.5
  it('renders Zone Focus Mode active/allowed/breached badges and empty unconfigured state', () => {
    const focusedHtml = renderStack(SAMPLE_ZONES, 'plugins', 'en');
    expect(focusedHtml).toContain('Focused on Plugins');
    expect(focusedHtml).toContain('Focused zone');
    expect(focusedHtml).toContain('Allowed target');
    expect(focusedHtml).toContain('Breached');
    expect(focusedHtml).toContain('aria-pressed="true"');

    const emptyHtml = renderStack([], null, 'en');
    expect(emptyHtml).toContain('No architectural zones detected');
    expect(emptyHtml).toContain('Add packages or configure zones in quality settings to inspect dependency layers.');
  });
});
