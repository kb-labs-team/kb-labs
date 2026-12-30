import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import {
  PluginScopeProvider,
  StudioLocaleProvider,
  formatIcuMessage,
  type PluginI18nDictionaryV1,
  type StudioLocaleContextValue,
  type SupportedStudioLocale,
} from '@kb-labs/sdk/studio';
import type { HotspotFileEntry } from '../../../contracts/index.js';
import { FileInspectorDrawer } from '../FileInspectorDrawer';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8')) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8')) as PluginI18nDictionaryV1;

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    UIAreaChart: (props: { data?: unknown[]; xField?: string; yField?: string }) =>
      React.createElement('div', { 'data-testid': 'mock-area-chart', 'data-points': String(props.data?.length ?? 0) }, `${props.xField}:${props.yField}`),
    UIDrawer: (props: { open?: boolean; title?: React.ReactNode; footer?: React.ReactNode; children?: React.ReactNode }) =>
      props.open
        ? React.createElement('aside', { role: 'dialog' }, React.createElement('header', null, props.title), props.children, props.footer)
        : null,
  };
});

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

function renderDrawer(file: HotspotFileEntry | null, isGitRepo = true, locale: SupportedStudioLocale = 'en'): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality?tab=hotspots']}>
      <StudioLocaleProvider value={createLocaleContext(locale)}>
        <PluginScopeProvider
          value={{
            pluginId: '@kb-labs/quality',
            projectId: 'proj-1',
            i18n: { locales: ['en', 'ru'], revision: 'v2', resourcesBaseUrl: '/plugins/@kb-labs/quality/locales' },
          }}
        >
          <FileInspectorDrawer file={file} isGitRepo={isGitRepo} onClose={() => {}} />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

const SAMPLE_FILE: HotspotFileEntry = {
  path: 'plugins/agents/src/core/runner.ts',
  role: 'prod',
  language: 'TypeScript',
  zoneId: 'plugins',
  zoneLabel: 'Plugins',
  packageName: '@kb-labs/agents',
  codeLines: 960,
  commentLines: 40,
  blankLines: 55,
  budgetWarn: 600,
  budgetError: 900,
  budgetStatus: 'error',
  commits: 6,
  fixCommits: 2,
  linesAdded: 180,
  linesDeleted: 90,
  netDelta: 90,
  maxIndent: 7,
  p95Indent: 4,
  deepLinesCount: 14,
  pressureScore: 91,
  trend: 'rising',
  reasons: ['RAW_UNLOCALIZED_REASON'],
  history: [
    { timestamp: '2026-12-20T10:00:00Z', label: 'Dec 20', codeLines: 870 },
    { timestamp: '2026-12-29T10:00:00Z', label: 'Dec 29', codeLines: 960 },
  ],
  agentBrief: '### Refactor runner.ts\nSplit execution loop into helper.',
};

describe('FileInspectorDrawer', () => {
  // case: S-475.5
  it('stays closed when file is null and opens role="dialog" with historical chart vs single-commit message', () => {
    expect(renderDrawer(null)).toBe('');

    const withChart = renderDrawer(SAMPLE_FILE, true, 'en');
    expect(withChart).toContain('role="dialog"');
    expect(withChart).toContain('data-testid="mock-area-chart"');
    expect(withChart).toContain('data-points="2"');
    expect(withChart).toContain('Copy agent brief');

    const singleCommit = renderDrawer({ ...SAMPLE_FILE, history: [SAMPLE_FILE.history![0]!] }, true, 'en');
    expect(singleCommit).not.toContain('data-testid="mock-area-chart"');
    expect(singleCommit).toContain('Historical curve appears once multiple commits modify this file in Git.');
  });

  // case: S-475.5
  it('renders localized decomposition signal chips in EN and RU without raw unlocalized reasons', () => {
    const enHtml = renderDrawer(SAMPLE_FILE, true, 'en');
    expect(enHtml).toContain('Exceeds 900-line hard limit');
    expect(enHtml).toContain('6 commits in window');
    expect(enHtml).toContain('2 bug-fix commits');
    expect(enHtml).toContain('Nesting depth 7 (14 deep lines)');
    expect(enHtml).toContain('Fast growth (+90 lines)');
    expect(enHtml).not.toContain('RAW_UNLOCALIZED_REASON');

    const ruHtml = renderDrawer(SAMPLE_FILE, true, 'ru');
    expect(ruHtml).toContain('Превышен лимит в 900 строк');
    expect(ruHtml).toContain('6 коммитов за период');
    expect(ruHtml).toContain('2 исправления');
    expect(ruHtml).toContain('Вложенность 7 (14 глубоких строк)');
    expect(ruHtml).toContain('Скопировать бриф агенту');
    expect(ruHtml).not.toContain('RAW_UNLOCALIZED_REASON');
  });
});
