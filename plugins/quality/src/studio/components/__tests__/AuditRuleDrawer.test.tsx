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
import type { AuditFinding } from '../../../contracts/index.js';
import {
  AuditRuleDrawer,
  buildAuditAgentBrief,
  formatAuditTarget,
  getAuditDetectorTitle,
  getAuditRuleGuidance,
  getAuditRuleTitle,
  getAuditSeverityLabel,
  getAuditSeverityVariant,
  type AuditRuleGroup,
} from '../AuditRuleDrawer';
import type { TranslateFn } from '../quality-helpers';

const __dirname = dirname(fileURLToPath(import.meta.url));
const EN_DICT = JSON.parse(
  readFileSync(resolve(__dirname, '../../../../locales/en.json'), 'utf8'),
) as PluginI18nDictionaryV1;
const RU_DICT = JSON.parse(
  readFileSync(resolve(__dirname, '../../../../locales/ru.json'), 'utf8'),
) as PluginI18nDictionaryV1;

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
            { role: 'dialog' },
            React.createElement('header', null, props.title),
            props.children,
            props.footer,
          )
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

const SAMPLE_FINDINGS: AuditFinding[] = [
  {
    id: 'AUDIT_SLEEPING_TEST_SUITE',
    detector: 'uncovered-surface',
    severity: 'warning',
    target: 'packages/alpha',
    file: 'packages/alpha/package.json',
    line: 14,
    message: 'Package defines test script not executed in CI.',
    fix: 'Add package category to tasks.test in devkit.yaml.',
    fingerprint: 'fp-active-1',
    baselined: false,
  },
  {
    id: 'AUDIT_SLEEPING_TEST_SUITE',
    detector: 'uncovered-surface',
    severity: 'warning',
    target: 'packages/beta',
    message: 'Legacy test suite tracked in baseline.',
    fingerprint: 'fp-baselined-2',
    baselined: true,
  },
];

const SAMPLE_GROUP: AuditRuleGroup = {
  key: 'uncovered-surface:AUDIT_SLEEPING_TEST_SUITE',
  id: 'AUDIT_SLEEPING_TEST_SUITE',
  detector: 'uncovered-surface',
  severity: 'warning',
  findings: SAMPLE_FINDINGS,
  activeCount: 1,
  baselinedCount: 1,
};

function renderDrawer(
  group: AuditRuleGroup | null,
  locale: SupportedStudioLocale = 'en',
): string {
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
          <AuditRuleDrawer group={group} onClose={() => {}} />
        </PluginScopeProvider>
      </StudioLocaleProvider>
    </MemoryRouter>,
  );
}

describe('AuditRuleDrawer', () => {
  // case: S-475.8
  it('renders nothing when group is null', () => {
    expect(renderDrawer(null)).toBe('');
  });

  // case: S-475.8
  it('renders rule title, guidance, tags, active vs baselined findings, fix, and agent brief in EN', () => {
    const html = renderDrawer(SAMPLE_GROUP, 'en');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('Test suites excluded from CI');
    expect(html).toContain(
      'Re-enable the sleeping test script or document why it is intentionally excluded.',
    );
    expect(html).toContain('Warning');
    expect(html).toContain('Repository coverage');
    expect(html).toContain('AUDIT_SLEEPING_TEST_SUITE');
    expect(html).toContain('2 findings');
    expect(html).toContain('packages/alpha/package.json:14');
    expect(html).toContain('packages/beta');
    expect(html).toContain('In baseline');
    expect(html).toContain('Fix: Add package category to tasks.test in devkit.yaml.');
    expect(html).toContain('Agent refactoring brief');
    expect(html).toContain('Copy agent brief');
    expect(html).toContain('## Fix Test suites excluded from CI');
  });

  // case: S-475.8
  it('renders localized Russian rule title, guidance, detector, baseline badge, and copy action in RU', () => {
    const html = renderDrawer(SAMPLE_GROUP, 'ru');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('Тестовые наборы не включены в CI');
    expect(html).toContain(
      'Верните тестовый скрипт в прогоны проверок или явно зафиксируйте причину исключения.',
    );
    expect(html).toContain('Покрытие репозитория');
    expect(html).toContain('Предупреждение');
    expect(html).toContain('В baseline');
    expect(html).toContain('Затронутые места (2)');
    expect(html).toContain('Как исправить: Add package category to tasks.test in devkit.yaml.');
    expect(html).toContain('Скопировать бриф агенту');
  });

  // case: S-475.8
  it('formats helper labels, falls back for unknown rules, and truncates briefs past 50 findings', () => {
    const fallbackT: TranslateFn = (_key, _params, fallback) => fallback ?? _key;

    expect(getAuditRuleTitle('AUDIT_SLEEPING_TEST_SUITE', fallbackT)).toBe('Sleeping test suite');
    expect(getAuditRuleTitle('AUDIT_CUSTOM_NEW_RULE', fallbackT)).toBe('Custom new rule');
    expect(getAuditRuleGuidance('AUDIT_UNKNOWN_RULE', fallbackT)).toContain(
      'Inspect the affected files below',
    );
    expect(getAuditRuleGuidance('AUDIT_BROKEN_WORKFLOW_REF', fallbackT)).toContain(
      'Inspect the affected files below',
    );

    expect(getAuditDetectorTitle('dead-checks', fallbackT)).toBe('Unused checks');
    expect(getAuditDetectorTitle('uncovered-surface', fallbackT)).toBe('Repository coverage');
    expect(getAuditDetectorTitle('zone-drift', fallbackT)).toBe('Zone alignment');
    expect(getAuditDetectorTitle('ci-semantics', fallbackT)).toBe('CI consistency');

    expect(getAuditSeverityLabel('error', fallbackT)).toBe('Error');
    expect(getAuditSeverityLabel('warning', fallbackT)).toBe('Warning');
    expect(getAuditSeverityLabel('info', fallbackT)).toBe('Info');
    expect(getAuditSeverityVariant('error')).toBe('error');
    expect(getAuditSeverityVariant('warning')).toBe('warning');
    expect(getAuditSeverityVariant('info')).toBe('info');

    expect(formatAuditTarget(SAMPLE_FINDINGS[0]!)).toBe('packages/alpha/package.json:14');
    expect(formatAuditTarget(SAMPLE_FINDINGS[1]!)).toBe('packages/beta');

    const manyFindings: AuditFinding[] = Array.from({ length: 53 }, (_, i) => ({
      id: 'AUDIT_SLEEPING_LINT_SCRIPT',
      detector: 'uncovered-surface',
      severity: 'warning',
      target: `packages/pkg-${i}`,
      message: `Lint excluded for pkg-${i}`,
      fix: i === 0 ? 'Enable lint task.' : undefined,
      fingerprint: `fp-${i}`,
      baselined: i >= 49,
    }));
    const manyGroup: AuditRuleGroup = {
      key: 'uncovered-surface:AUDIT_SLEEPING_LINT_SCRIPT',
      id: 'AUDIT_SLEEPING_LINT_SCRIPT',
      detector: 'uncovered-surface',
      severity: 'warning',
      findings: manyFindings,
      activeCount: 49,
      baselinedCount: 4,
    };

    const brief = buildAuditAgentBrief(
      manyGroup,
      'Lint scripts not wired to CI',
      'Wire lint scripts to CI.',
    );
    expect(brief).toContain('## Fix Lint scripts not wired to CI (`AUDIT_SLEEPING_LINT_SCRIPT`)');
    expect(brief).toContain('**Affected items:** 53 (49 active, 4 baselined)');
    expect(brief).toContain('`packages/pkg-0`: Lint excluded for pkg-0');
    expect(brief).toContain('Fix: Enable lint task.');
    expect(brief).toContain('`packages/pkg-49` [baselined]');
    expect(brief).not.toContain('`packages/pkg-50`');
    expect(brief).toContain('…and 3 more item(s).');
  });
});
