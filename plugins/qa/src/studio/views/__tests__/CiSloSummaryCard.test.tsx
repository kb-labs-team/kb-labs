import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type * as SdkStudio from '@kb-labs/sdk/studio';
import type { PluginI18nDictionaryV1 } from '@kb-labs/sdk/studio';
import { CI_SLO_SCHEMA_VERSION, type CiSloSnapshotSummary } from '../../../contracts/index.js';

const currentDir = dirname(fileURLToPath(import.meta.url));
const ruDict = JSON.parse(
  readFileSync(resolve(currentDir, '../../../../locales/ru.json'), 'utf8'),
) as PluginI18nDictionaryV1;

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof SdkStudio>();
  return {
    ...actual,
    usePluginI18n: () => ({
      locale: 'ru',
      t: (key: string, params?: Record<string, string | number>, fallback?: string) => {
        const raw = ruDict.ui?.[key] ?? fallback ?? key;
        if (!params) {
          return raw;
        }
        return raw.replace(/\{(\w+)\}/g, (_m, k: string) => String(params[k] ?? ''));
      },
    }),
  };
});

import { CiSloSummaryCard } from '../CiSloSummaryCard.js';

describe('CiSloSummaryCard', () => {
  it('renders localized RU CI and resources metrics with cache cap and breach alert', () => {
    const slo: CiSloSnapshotSummary = {
      schemaVersion: CI_SLO_SCHEMA_VERSION,
      generatedAt: '2026-12-30T10:00:00.000Z',
      repo: 'kb-labs-team/kb-labs',
      windowDays: 7,
      overallStatus: 'BREACH',
      breachCount: 1,
      warnCount: 0,
      consecutiveBreachAlerts: ['cache_usage_gb'],
      cacheUsage: { bytes: 9_000_000_000, gb: 8.4, count: 55 },
      metrics: [
        {
          id: 'mq_first_pass_rate_pct',
          group: 'ci',
          label: 'Merge Queue first-attempt pass rate',
          value: 96,
          unit: 'pct',
          status: 'GREEN',
          target: 95,
          warn: 92,
          breach: 88,
        },
        {
          id: 'cache_usage_gb',
          group: 'resources',
          label: 'GitHub Actions cache usage (10 GB cap)',
          value: 8.4,
          unit: 'gb',
          status: 'BREACH',
          target: 5,
          warn: 6.5,
          breach: 8,
          consecutiveBreaches: 2,
        },
      ],
    };

    const html = renderToStaticMarkup(<CiSloSummaryCard slo={slo} />);
    expect(html).toContain('SLO CI и ресурсов');
    expect(html).toContain('8.4 / 10 GB');
    expect(html).toContain('96%');
    expect(html).toContain('Кэш GitHub Actions');
    expect(html).toContain('Нарушение');
  });

  it('scopes badge status and breach banner strictly to ci/resources metrics', () => {
    const slo: CiSloSnapshotSummary = {
      schemaVersion: CI_SLO_SCHEMA_VERSION,
      generatedAt: '2026-12-30T10:00:00.000Z',
      repo: 'kb-labs-team/kb-labs',
      windowDays: 7,
      overallStatus: 'BREACH',
      breachCount: 1,
      warnCount: 0,
      consecutiveBreachAlerts: ['canary_e2e_p50_min'],
      metrics: [
        {
          id: 'pr_small_p95_min',
          group: 'ci',
          label: 'PR (<=15 pkgs) p95 wall time',
          value: 4.5,
          unit: 'min',
          status: 'GREEN',
          target: 6,
          warn: 9,
          breach: 12,
        },
        {
          id: 'canary_e2e_p50_min',
          group: 'release',
          label: 'Canary end-to-end p50',
          value: 45,
          unit: 'min',
          status: 'BREACH',
          target: 18,
          warn: 22,
          breach: 30,
          consecutiveBreaches: 2,
        },
      ],
    };

    const html = renderToStaticMarkup(<CiSloSummaryCard slo={slo} />);
    expect(html).toContain('В норме');
    expect(html).not.toContain('Нарушение');
    expect(html).not.toContain('canary_e2e_p50_min');
  });
});
