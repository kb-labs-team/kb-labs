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
import { DebtCeilingMeter } from '../DebtCeilingMeter';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8')) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8')) as PluginI18nDictionaryV1;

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

function MeterProbe(props: {
  currentCount: number;
  ceilingCount: number;
  initialCount?: number | null;
  canLockStrict?: boolean;
}) {
  const { t, locale } = usePluginI18n('@kb-labs/quality');
  return (
    <DebtCeilingMeter
      currentCount={props.currentCount}
      ceilingCount={props.ceilingCount}
      initialCount={props.initialCount}
      canLockStrict={props.canLockStrict}
      locale={locale}
      t={t}
      compact
    />
  );
}

function renderMeter(
  counts: {
    currentCount: number;
    ceilingCount: number;
    initialCount?: number | null;
    canLockStrict?: boolean;
  },
  locale: SupportedStudioLocale = 'en',
): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality']}>
      <StudioLocaleProvider value={createLocaleContext(locale)}>
        <PluginScopeProvider
          value={{
            pluginId: '@kb-labs/quality',
            projectId: 'proj-1',
            i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/plugins/@kb-labs/quality/locales' },
          }}
        >
          <MeterProbe {...counts} />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

describe('DebtCeilingMeter', () => {
  // case: S-475.5
  it('renders zero-reached, burning-down, at-ceiling, external baseline, and breached states in EN', () => {
    const zeroHtml = renderMeter({ currentCount: 0, ceilingCount: 6 }, 'en');
    expect(zeroHtml).toContain('role="meter"');
    expect(zeroHtml).toContain('0 of 6 · Ready to lock strict');
    expect(zeroHtml).toContain('aria-valuenow="0"');

    const burningHtml = renderMeter({ currentCount: 4, ceilingCount: 10 }, 'en');
    expect(burningHtml).toContain('4 of 10 under ceiling');

    const atCeilingHtml = renderMeter({ currentCount: 7, ceilingCount: 7 }, 'en');
    expect(atCeilingHtml).toContain('7 of 7 · At ceiling');

    const baselineHtml = renderMeter({ currentCount: 19, ceilingCount: 19, initialCount: 28 }, 'en');
    expect(baselineHtml).toContain('19 of 28 initial');
    expect(baselineHtml).toContain('aria-valuemax="28"');

    const breachedHtml = renderMeter({ currentCount: 12, ceilingCount: 10 }, 'en');
    expect(breachedHtml).toContain('12 of 10 · Breached');
    expect(breachedHtml).toContain('aria-valuemax="12"');
  });

  // case: S-475.5
  it('localizes meter captions and Потолок техдолга aria-label in Russian', () => {
    const ruBurning = renderMeter({ currentCount: 3, ceilingCount: 10 }, 'ru');
    expect(ruBurning).toContain('Потолок техдолга: 3 из 10');
    expect(ruBurning).toContain('3 из 10 под потолком');

    const ruZero = renderMeter({ currentCount: 0, ceilingCount: 5 }, 'ru');
    expect(ruZero).toContain('0 из 5 · Можно сделать строгим');

    const ruBaseline = renderMeter({ currentCount: 19, ceilingCount: 19, initialCount: 28 }, 'ru');
    expect(ruBaseline).toContain('19 из 28 исх.');

    const ruBreached = renderMeter({ currentCount: 9, ceilingCount: 7 }, 'ru');
    expect(ruBreached).toContain('9 из 7 · Превышен');

    // External baseline at 0 remaining (ceilingCount=0, initialCount=12, canLockStrict=false)
    // must NOT falsely promise "Можно сделать строгим" or "0 из 0"
    const ruExtCleared = renderMeter(
      { currentCount: 0, ceilingCount: 0, initialCount: 12, canLockStrict: false },
      'ru',
    );
    expect(ruExtCleared).toContain('0 из 12 исх. · Погашен');
    expect(ruExtCleared).not.toContain('Можно сделать строгим');
    expect(ruExtCleared).not.toContain('0 из 0');

    const enExtCleared = renderMeter(
      { currentCount: 0, ceilingCount: 0, initialCount: 12, canLockStrict: false },
      'en',
    );
    expect(enExtCleared).toContain('0 of 12 initial · Clean');
    expect(enExtCleared).not.toContain('Ready to lock strict');
  });
});
