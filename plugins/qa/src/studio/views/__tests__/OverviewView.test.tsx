import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type * as SdkStudio from '@kb-labs/sdk/studio';
import type { PluginI18nDictionaryV1 } from '@kb-labs/sdk/studio';
import type { QAOverviewResponse } from '../../../contracts/index.js';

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
        if (!params) {return raw;}
        return raw.replace(/\{(\w+)\}/g, (_m, k: string) => String(params[k] ?? ''));
      },
    }),
  };
});

import { OverviewView } from '../OverviewView.js';

describe('OverviewView localized Russian product summary', () => {
  // case: S-468.1
  // case: S-468.5
  it('renders localized Russian module names, pending review strip without raw cli: prefix, and ready verdict', () => {
    const readyOverview: QAOverviewResponse = {
      schema: 'kb.qa-overview/v2',
      generatedAt: '2026-12-29T21:00:00.000Z',
      sourceRevision: '9f8e7d6c5b4a',
      policyDigest: 'pol_ru',
      catalogDigest: 'cat_ru',
      completeness: 'complete',
      verdict: 'ready',
      defaultScope: 'release',
      attentionMode: 'pending',
      failOnSkipped: true,
      profiles: {},
      counts: {
        totalCases: 20,
        inReleaseCases: 10,
        verifiedReleaseCases: 10,
        releaseBlockerCases: 0,
        unverifiedAllCases: 4,
        verifiedAllCases: 12,
        outsideReleaseCases: 6,
        releaseDebtCases: 2,
        backlogCases: 3,
        internalCases: 1,
        unclassifiedCases: 0,
        archivedCases: 4,
        totalSteps: 30,
        releaseObligations: 20,
        verifiedObligations: 20,
        unmappedSurfaces: 1,
        quarantinedClaims: 0,
        pendingProposals: 1,
      },
      diagnostics: [],
      pendingReviews: [
        {
          id: 'prop_1',
          surfaceId: 'cli:kb marketplace doctor',
          module: 'Marketplace & Registry',
          title: 'Unmapped cli:kb marketplace doctor — Добавить кейс диагностики',
          trigger: 'unmapped_surface',
          recommendedLabel: 'Create product case',
          createdAt: '2026-12-29T20:55:00.000Z',
        },
      ],
      modules: [
        {
          id: 'runtime-host',
          label: 'Host, Runtime & Sandbox',
          totalCases: 10,
          inReleaseCases: 5,
          verifiedReleaseCases: 5,
          blockerCases: 0,
          outsideReleaseCases: 3,
          archivedCases: 2,
          localRequiredSteps: 5,
          localVerifiedSteps: 5,
          securedRequiredSteps: 5,
          securedVerifiedSteps: 5,
          unmappedSurfaces: 0,
        },
      ],
    };

    const html = renderToStaticMarkup(
      <OverviewView
        data={readyOverview}
        isLoading={false}
        isError={false}
        error={null}
        scope="release"
        onRetry={() => undefined}
        onNavigateUrl={() => undefined}
      />,
    );

    expect(html).toContain('Готово к релизу');
    expect(html).toContain('Хост, рантайм и песочница');
    expect(html).toContain('Маркетплейс');
    expect(html).toContain('kb marketplace doctor');
    expect(html).toContain('Добавить кейс диагностики');
    expect(html).not.toContain('Host, Runtime &amp; Sandbox');
    expect(html).not.toContain('Unmapped cli:');
  });
});
