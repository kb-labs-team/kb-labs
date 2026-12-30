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
  usePluginI18n,
  type PluginI18nDictionaryV1,
  type StudioLocaleContextValue,
  type SupportedStudioLocale,
} from '@kb-labs/sdk/studio';
import type { ProviderId } from '../../../contracts/index.js';
import {
  buildQualitySearch,
  formatZoneAndDir,
  getProviderLabel,
  parseQualitySearch,
  resolveAuditFilter,
  resolveHotspotFilter,
  resolveStandardsFilter,
  splitFilePath,
} from '../quality-helpers';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8')) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8')) as PluginI18nDictionaryV1;

const ALL_PROVIDERS: readonly ProviderId[] = ['builtin', 'devkit', 'knip', 'diff-guard', 'external-ratchet'];

function createLocaleContext(locale: SupportedStudioLocale): StudioLocaleContextValue {
  return {
    preference: locale,
    locale,
    dir: 'ltr',
    supportedLocales: ['en', 'ru'],
    setLocale: () => {},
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

function ProviderLabelsProbe() {
  const { t } = usePluginI18n('@kb-labs/quality');
  return (
    <ul>
      {ALL_PROVIDERS.map((id) => (
        <li key={id}>{`${id}:${getProviderLabel(id, t)}`}</li>
      ))}
    </ul>
  );
}

function renderProviderLabels(locale: SupportedStudioLocale): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality']}>
      <StudioLocaleProvider value={createLocaleContext(locale)}>
        <PluginScopeProvider value={{ pluginId: '@kb-labs/quality', projectId: 'p-1', i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/locales' } }}>
          <ProviderLabelsProbe />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

describe('quality-helpers', () => {
  // case: S-475.5
  it('preserves unknown query params and removes null/empty/default values in buildQualitySearch', () => {
    const next = buildQualitySearch('?from=activity&tab=hotspots&zone=core&q=old', {
      zone: null,
      q: '',
      filter: 'over-budget',
    });
    expect(next).toContain('from=activity');
    expect(next).toContain('tab=hotspots');
    expect(next).toContain('filter=over-budget');
    expect(next).not.toContain('zone=');
    expect(next).not.toContain('q=');

    expect(buildQualitySearch('?tab=standards', { tab: 'overview', window: '30d' })).toBe('');
    expect(parseQualitySearch('?tab=invalid&window=999d')).toMatchObject({ tab: 'overview', window: '30d' });
    // case: S-475.8
    expect(parseQualitySearch('?tab=audit&filter=warning&rule=AUDIT_STALE_CI_ZONE_PATH')).toMatchObject({
      tab: 'audit',
      filter: 'warning',
      rule: 'AUDIT_STALE_CI_ZONE_PATH',
    });
  });

  // case: S-475.5
  it('resolves standards and hotspot filters across Git and non-Git workspaces', () => {
    expect(resolveStandardsFilter('breached')).toBe('breached');
    expect(resolveStandardsFilter('under-ceiling')).toBe('under-ceiling');
    expect(resolveStandardsFilter('enforced')).toBe('enforced');
    expect(resolveStandardsFilter('unknown')).toBe('all');
    expect(resolveStandardsFilter(null)).toBe('all');

    // case: S-475.8
    expect(resolveAuditFilter('active')).toBe('active');
    expect(resolveAuditFilter('baselined')).toBe('baselined');
    expect(resolveAuditFilter('all')).toBe('all');
    expect(resolveAuditFilter('invalid')).toBe('active');
    expect(resolveAuditFilter(null)).toBe('active');

    expect(resolveHotspotFilter('fastest-growing', true)).toBe('fastest-growing');
    expect(resolveHotspotFilter('invalid', true)).toBe('all');
    expect(resolveHotspotFilter(null, true)).toBe('all');
    expect(resolveHotspotFilter(null, false)).toBe('over-budget');

    expect(splitFilePath('plugins/quality/src/index.ts')).toEqual({ basename: 'index.ts', dir: 'plugins/quality/src' });
    expect(formatZoneAndDir('src', 'src')).toBe('src');
    expect(formatZoneAndDir('Plugins', 'plugins/quality')).toBe('Plugins · plugins/quality');
  });

  // case: S-475.5
  it('localizes getProviderLabel across all 5 provider kinds in EN and RU', () => {
    const enHtml = renderProviderLabels('en');
    expect(enHtml).toContain('builtin:Built-in engine');
    expect(enHtml).toContain('devkit:kb-devkit');
    expect(enHtml).toContain('knip:Knip');
    expect(enHtml).toContain('diff-guard:Diff guard');
    expect(enHtml).toContain('external-ratchet:External baseline');

    const ruHtml = renderProviderLabels('ru');
    expect(ruHtml).toContain('builtin:Встроенный анализатор');
    expect(ruHtml).toContain('diff-guard:Diff-фильтр');
    expect(ruHtml).toContain('external-ratchet:Внешний потолок');
  });
});
