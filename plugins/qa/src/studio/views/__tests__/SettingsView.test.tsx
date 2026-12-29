import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SdkStudio from '@kb-labs/sdk/studio';
import type { PluginI18nDictionaryV1 } from '@kb-labs/sdk/studio';

const currentDir = dirname(fileURLToPath(import.meta.url));
const ruDict = JSON.parse(
  readFileSync(resolve(currentDir, '../../../../locales/ru.json'), 'utf8'),
) as PluginI18nDictionaryV1;

const { permissionsRef, projectIdRef } = vi.hoisted(() => ({
  permissionsRef: { current: ['*'] as string[] },
  projectIdRef: { current: null as string | null },
}));

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof SdkStudio>();
  return {
    ...actual,
    studioFetch: vi.fn(),
    usePermissions: () => ({
      permissions: permissionsRef.current,
      hasPermission: (slug: string) =>
        permissionsRef.current.includes('*') || permissionsRef.current.includes(slug),
    }),
    useProjectScope: () => projectIdRef.current,
    usePluginScope: () => ({ pluginId: '@kb-labs/qa', projectId: projectIdRef.current }),
    useShellBack: () => undefined,
    usePluginI18n: () => ({
      locale: 'ru',
      t: (key: string, params?: Record<string, string | number>, fallback?: string) => {
        const raw = ruDict.ui?.[key] ?? fallback ?? key;
        if (!params) {return raw;}
        return raw.replace(/\{(\w+)\}/g, (_m, k: string) => String(params[k] ?? ''));
      },
    }),
  };
});

import { SettingsView } from '../SettingsView.js';

describe('SettingsView narrow layout and admin vs non-admin Russian rendering', () => {
  beforeEach(() => {
    // projectId = null resolves initial loading immediately on SSR so cards render synchronously
    projectIdRef.current = null;
  });

  // case: S-468.4
  // case: S-468.5
  it('renders editable project rules for admin and read-only policy notice for non-admin in natural Russian', () => {
    permissionsRef.current = ['*'];
    const adminHtml = renderToStaticMarkup(<SettingsView onBack={() => undefined} />);
    expect(adminHtml).toContain('Настройки QA');
    expect(adminHtml).toContain('Профили релиза');
    expect(adminHtml).toContain('Защита качества');
    expect(adminHtml).toContain('Проверять, что новые E2E-тесты ловят поломку');
    expect(adminHtml).toContain('Личные настройки');
    expect(adminHtml).toContain('kb.config.jsonc (plugins.qa)');

    permissionsRef.current = ['read'];
    const viewerHtml = renderToStaticMarkup(<SettingsView onBack={() => undefined} />);
    expect(viewerHtml).toContain('Правила проверки проекта');
    expect(viewerHtml).toContain('Личные настройки');
    expect(viewerHtml).not.toContain('Защита качества');
  });
});
