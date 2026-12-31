import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PluginScopeProvider,
  StudioLocaleProvider,
  formatIcuMessage,
  type PluginI18nDictionaryV1,
  type StudioLocaleContextValue,
  type SupportedStudioLocale,
} from '@kb-labs/sdk/studio';
import {
  QUALITY_BASE_PATH,
  QUALITY_ROUTES,
  type AuditResponse,
} from '../../../contracts/index.js';
import { AuditView } from '../AuditView';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(
  readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8'),
) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(
  readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8'),
) as PluginI18nDictionaryV1;

const AUDIT_URL = `${QUALITY_BASE_PATH}${QUALITY_ROUTES.AUDIT}`;
let mockState: {
  data?: AuditResponse;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
} = { isLoading: false, isError: false, error: null };

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    UIDrawer: (props: {
      open?: boolean;
      title?: React.ReactNode;
      footer?: React.ReactNode;
      children?: React.ReactNode;
    }) =>
      props.open
        ? React.createElement(
            'aside',
            { role: 'dialog', 'data-drawer-open': 'true' },
            React.createElement('header', null, props.title),
            React.createElement('div', null, props.children),
            props.footer ? React.createElement('footer', null, props.footer) : null,
          )
        : null,
    useData: (endpoint: string) => {
      if (endpoint === AUDIT_URL) {
        return {
          ...mockState,
          isFetching: false,
          refetch: async () => mockState.data,
        };
      }
      return {
        data: undefined,
        isLoading: false,
        isError: false,
        error: null,
        isFetching: false,
        refetch: async () => undefined,
      };
    },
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
      if (!params) {
        return tpl;
      }
      const res = formatIcuMessage(tpl, params, locale);
      return res.ok ? res.text : tpl;
    },
    getCachedPluginDictionary: (_s, target) => (target === 'ru' ? RU_DICT : EN_DICT),
    loadPluginDictionary: async (_s, target) => (target === 'ru' ? RU_DICT : EN_DICT),
  };
}

function renderAuditView(opts?: {
  filter?: string | null;
  rule?: string | null;
  locale?: SupportedStudioLocale;
}): string {
  const locale = opts?.locale ?? 'en';
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/p/quality?tab=audit']}>
      <StudioLocaleProvider value={createLocaleContext(locale)}>
        <PluginScopeProvider
          value={{
            pluginId: '@kb-labs/quality',
            projectId: 'p-1',
            i18n: {
              locales: ['en', 'ru'],
              revision: 'v2',
              resourcesBaseUrl: '/locales',
            },
          }}
        >
          <AuditView
            urlFilter={opts?.filter ?? null}
            urlRule={opts?.rule ?? null}
            onUpdateParams={() => {}}
          />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

function makeReadyAudit(): AuditResponse {
  return {
    status: 'ready',
    available: true,
    checkedAt: '2026-12-30T10:00:00Z',
    scannedSha: '1234567890abcdef',
    cached: true,
    ok: false,
    strict: false,
    detectors: [
      {
        id: 'dead-checks',
        status: 'warning',
        errors: 0,
        warnings: 1,
        info: 0,
        baselined: 0,
        findings: [
          {
            id: 'AUDIT_PHANTOM_YAML_KEY',
            detector: 'dead-checks',
            severity: 'warning',
            target: 'devkit.yaml',
            file: 'devkit.yaml',
            line: 474,
            message: 'Unknown key in devkit.yaml.',
            fix: 'Remove unused key.',
            fingerprint: 'sha256:dc1',
            baselined: false,
          },
        ],
      },
      {
        id: 'uncovered-surface',
        status: 'clean',
        errors: 0,
        warnings: 0,
        info: 0,
        baselined: 2,
        findings: [
          {
            id: 'AUDIT_SLEEPING_LINT_SCRIPT',
            detector: 'uncovered-surface',
            severity: 'warning',
            target: '@kb-labs/a',
            file: 'plugins/a/package.json',
            message: 'Package defines a lint script not wired to CI.',
            fix: 'Add category to tasks.lint.',
            fingerprint: 'sha256:us1',
            baselined: true,
          },
          {
            id: 'AUDIT_SLEEPING_LINT_SCRIPT',
            detector: 'uncovered-surface',
            severity: 'warning',
            target: '@kb-labs/b',
            file: 'plugins/b/package.json',
            message: 'Package defines a lint script not wired to CI.',
            fix: 'Add category to tasks.lint.',
            fingerprint: 'sha256:us2',
            baselined: true,
          },
        ],
      },
      {
        id: 'zone-drift',
        status: 'error',
        errors: 2,
        warnings: 0,
        info: 0,
        baselined: 0,
        findings: [
          {
            id: 'AUDIT_STALE_CI_ZONE_PATH',
            detector: 'zone-drift',
            severity: 'error',
            target: 'plugins/quality',
            file: 'devkit.yaml',
            line: 120,
            message: 'Zone path does not exist.',
            fix: 'Update zone glob.',
            fingerprint: 'sha256:zd1',
            baselined: false,
          },
          {
            id: 'AUDIT_STALE_CI_ZONE_PATH',
            detector: 'zone-drift',
            severity: 'error',
            target: 'plugins/legacy',
            file: 'devkit.yaml',
            line: 121,
            message: 'Legacy zone path does not exist.',
            fix: 'Delete stale path.',
            fingerprint: 'sha256:zd2',
            baselined: false,
          },
        ],
      },
      { id: 'ci-semantics', status: 'clean', errors: 0, warnings: 0, info: 0, baselined: 0, findings: [] },
    ],
    findings: [],
    staleBaselineEntries: ['sha256:old'],
    summary: {
      total: 3,
      errors: 2,
      warnings: 1,
      info: 0,
      baselined: 2,
      staleBaseline: 1,
      detectorsTotal: 4,
      detectorsClean: 2,
      byDetector: {
        'dead-checks': 1,
        'uncovered-surface': 0,
        'zone-drift': 2,
        'ci-semantics': 0,
      },
    },
  };
}

describe('S-475.8 — AuditView & AuditRuleDrawer', () => {
  beforeEach(() => {
    mockState = { isLoading: false, isError: false, error: null };
  });

  // case: S-475.8
  it('renders loading skeleton, error state, and natural Russian unavailable state', () => {
    mockState = { isLoading: true, isError: false, error: null };
    expect(renderAuditView()).toContain('data-ui="skeleton"');

    mockState = { isLoading: false, isError: true, error: new Error('Audit failed') };
    const errHtml = renderAuditView();
    expect(errHtml).toContain('Could not load check audit');
    expect(errHtml).toContain('Audit failed');

    mockState = {
      isLoading: false,
      isError: false,
      error: null,
      data: {
        ...makeReadyAudit(),
        status: 'unavailable',
        available: false,
        ok: false,
        reason: 'No devkit.yaml found in workspace root.',
        detectors: [],
      },
    };
    const unavailHtml = renderAuditView({ locale: 'ru' });
    expect(unavailHtml).toContain('Аудит проверок недоступен');
    expect(unavailHtml).not.toContain('Мета-аудит');
  });

  // case: S-475.8
  it('renders calm single-panel verdict, clickable detector strip, unified scope segmented filter, and StandardsView-style rule rows', () => {
    mockState = { isLoading: false, isError: false, error: null, data: makeReadyAudit() };

    const enActive = renderAuditView({ locale: 'en' });
    expect(enActive).toContain('2 errors · 1 warning');
    expect(enActive).toContain('1234567');
    expect(enActive).not.toContain('Cached');
    expect(enActive).toContain('Active (3)');
    expect(enActive).toContain('Baseline (2)');
    expect(enActive).toContain('All (5)');
    expect(enActive).toContain('2 rules · 3 findings');
    expect(enActive).toContain('Stale CI zone paths');
    expect(enActive).toContain('Unknown keys in devkit.yaml');
    expect(enActive).toContain('2 active');
    expect(enActive).toContain('1 active');
    expect(enActive).toContain('2 in baseline');
    expect(enActive).not.toContain('AUDIT_STALE_CI_ZONE_PATH');
    expect(enActive).not.toContain('AUDIT_PHANTOM_YAML_KEY');
    expect(enActive).not.toContain('Show baselined');
    expect(enActive).not.toContain('>Refresh<');
    expect(enActive).not.toContain('pnpm kb quality');

    const enBaselined = renderAuditView({ filter: 'baselined', locale: 'en' });
    expect(enBaselined).toContain('Lint scripts not wired to CI');
    expect(enBaselined).not.toContain('Stale CI zone paths');
    expect(enBaselined).toContain('1 rule · 2 findings');
    expect(enBaselined).toContain('2 in baseline');

    const ruActive = renderAuditView({ locale: 'ru' });
    expect(ruActive).not.toContain('Из кэша');
    expect(ruActive).toContain('Активные (3)');
    expect(ruActive).toContain('В baseline (2)');
    expect(ruActive).toContain('Все (5)');
    expect(ruActive).toContain('Неиспользуемые проверки');
    expect(ruActive).toContain('Покрытие репозитория');
    expect(ruActive).toContain('Согласованность зон');
    expect(ruActive).toContain('Согласованность CI');
    expect(ruActive).toContain('Устаревшие пути в CI-зонах');
    expect(ruActive).not.toContain('Мета-аудит');
    expect(ruActive).not.toContain('Чистые детекторы');
    expect(ruActive).not.toContain('Мёртвые проверки');
    expect(ruActive).not.toContain('Находки');
    expect(ruActive).not.toContain('в базе');
    expect(ruActive).not.toContain('из базы');
    expect(ruActive).not.toContain('объект');
  });

  // case: S-475.8
  it('opens AuditRuleDrawer on ?rule=<ID> with rule code, targets, and Copy agent brief CTA', () => {
    mockState = { isLoading: false, isError: false, error: null, data: makeReadyAudit() };
    const drawerHtml = renderAuditView({ rule: 'AUDIT_STALE_CI_ZONE_PATH', locale: 'en' });
    expect(drawerHtml).toContain('data-drawer-open="true"');
    expect(drawerHtml).toContain('AUDIT_STALE_CI_ZONE_PATH');
    expect(drawerHtml).toContain('Affected targets (2)');
    expect(drawerHtml).toContain('devkit.yaml:120');
    expect(drawerHtml).toContain('devkit.yaml:121');
    expect(drawerHtml).toContain('Copy agent brief');
  });

  // case: S-475.8
  it('renders calm active-clean empty state when only baselined items exist', () => {
    const cleanWithBaseline: AuditResponse = {
      ...makeReadyAudit(),
      ok: true,
      detectors: [
        { id: 'dead-checks', status: 'clean', errors: 0, warnings: 0, info: 0, baselined: 3, findings: [] },
      ],
      summary: {
        total: 0,
        errors: 0,
        warnings: 0,
        info: 0,
        baselined: 3,
        staleBaseline: 0,
        detectorsTotal: 1,
        detectorsClean: 1,
        byDetector: { 'dead-checks': 0, 'uncovered-surface': 0, 'zone-drift': 0, 'ci-semantics': 0 },
      },
    };
    mockState = { isLoading: false, isError: false, error: null, data: cleanWithBaseline };
    const html = renderAuditView({ locale: 'ru' });
    expect(html).toContain('Новых замечаний нет · 3 в baseline');
    expect(html).toContain('Открыть baseline (3)');
    expect(html).not.toContain('в базе');
  });
});
