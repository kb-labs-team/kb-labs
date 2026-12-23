import { describe, expect, it, vi } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import * as React from 'react';
import type { PluginI18nDictionaryV1 } from '@kb-labs/plugin-contracts/i18n';
import { StudioLocaleProvider } from '../locale-context.js';
import { PluginScopeProvider } from '../plugin-scope-context.js';
import { resolveLocalizedText, usePluginI18n } from '../use-plugin-i18n.js';

describe('usePluginI18n', () => {
  // case: S-397.6
  it('loads dictionaries lazily inside PluginScopeProvider (works for both pages and panels) and falls back per-key to en', async () => {
    const dicts = new Map<string, PluginI18nDictionaryV1>([
      ['en', {
        schema: 'kb.plugin-i18n/1',
        locale: 'en',
        ui: { title: 'Ops Monitor', onlyEn: 'English only' },
        errors: { OPS_DOWN: { message: 'Host {host} down', hint: 'Check SSH' } },
      }],
      ['ru', {
        schema: 'kb.plugin-i18n/1',
        locale: 'ru',
        ui: { title: 'Мониторинг' },
        errors: {
          KB_AUTH_REQUIRED: { message: 'Hijack attempt' },
          OPS_DOWN: { message: 'Хост {host} недоступен' },
        },
      }],
    ]);
    const cache = new Map<string, PluginI18nDictionaryV1 | null>();
    const loadPluginDictionary = vi.fn(async (_scope, locale: 'en' | 'ru') => {
      const value = dicts.get(locale) ?? null;
      cache.set(locale, value);
      return value;
    });

    const wrapper = ({ children }: { children: React.ReactNode }) => (
      <StudioLocaleProvider
        value={{
          preference: 'ru',
          locale: 'ru',
          dir: 'ltr',
          supportedLocales: ['en', 'ru'],
          setLocale: () => {},
          t: (k, _p, f) => f ?? k,
          loadPluginDictionary,
          getCachedPluginDictionary: (_scope, locale) => cache.get(locale),
        }}
      >
        <PluginScopeProvider
          value={{
            pluginId: '@kb-labs/ops',
            pluginVersion: '0.1.0',
            projectId: 'proj-1',
            i18n: { locales: ['en', 'ru'], revision: 'abc123', resourcesBaseUrl: '/api/v1/projects/proj-1/rest/plugins/@kb-labs/ops/locales' },
          }}
        >
          {children}
        </PluginScopeProvider>
      </StudioLocaleProvider>
    );

    const { result } = renderHook(() => usePluginI18n(), { wrapper });

    await waitFor(() => {
      expect(result.current.ready).toBe(true);
      expect(result.current.t('title')).toBe('Мониторинг');
    });

    expect(result.current.t('onlyEn')).toBe('English only');
    expect(result.current.formatError('OPS_DOWN', { host: 'prod' }, { message: 'fallback', hint: 'fallback hint' })).toEqual({
      message: 'Хост prod недоступен',
      hint: 'Check SSH',
    });
    expect(result.current.formatError('KB_AUTH_REQUIRED', undefined, { message: 'Platform auth', hint: 'Sign in' })).toEqual({
      message: 'Platform auth',
      hint: 'Sign in',
    });

    await act(async () => {
      expect(resolveLocalizedText({ key: 'title', fallback: 'Ops' }, 'Ops', 'ru', dicts.get('ru'), dicts.get('en'))).toBe('Мониторинг');
      expect(resolveLocalizedText({ key: 'onlyEn', fallback: 'Ops' }, 'Ops', 'ru', dicts.get('ru'), dicts.get('en'))).toBe('English only');
    });
  });
});
