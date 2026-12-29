import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SdkStudio from '@kb-labs/sdk/studio';
import type { PluginI18nDictionaryV1 } from '@kb-labs/sdk/studio';
import type { QARunsResponse } from '../../../contracts/index.js';

const currentDir = dirname(fileURLToPath(import.meta.url));
const ruDict = JSON.parse(
  readFileSync(resolve(currentDir, '../../../../locales/ru.json'), 'utf8'),
) as PluginI18nDictionaryV1;

const { useDataMock } = vi.hoisted(() => ({
  useDataMock: vi.fn(),
}));

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof SdkStudio>();
  return {
    ...actual,
    useData: (...args: unknown[]) => useDataMock(...args),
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

import { RunsView } from '../RunsView.js';

describe('RunsView Russian localization and run failure inspector', () => {
  beforeEach(() => {
    useDataMock.mockReset();
  });

  // case: S-468.2
  // case: S-468.5
  it('renders recent run rows in natural Russian without bureaucratic translations', () => {
    const runsFixture: QARunsResponse = {
      schema: 'kb.qa-runs/v2',
      comparisonState: 'compared',
      comparedAt: '2026-12-29T21:00:00.000Z',
      previousComparedAt: '2026-12-29T20:00:00.000Z',
      hasRegressions: true,
      recent: [
        {
          runId: 'jrn-20261229-secured-07',
          runner: 'kb-journey',
          profileId: 'secured-linux',
          mode: 'secured',
          commitSha: '1234567890abcdef',
          branch: 'codex/qa-coverage-audit',
          verifiedCount: 18,
          failedCount: 1,
          skippedCount: 0,
          durationMs: 9300,
          finishedAt: '2026-12-29T21:00:00.000Z',
          status: 'failed',
          artifactPath: '.kb/qa/runs/secured-linux.json',
          failures: [
            {
              id: 'fail_1',
              runId: 'jrn-20261229-secured-07',
              caseId: 'S-187',
              stepId: 'S-187.1',
              title: 'Rollback over existing release preserves project registry',
              specPath: 'tools/kb-journey/suites/installer/rollback_suite.go',
              profileId: 'secured-linux',
              reason: 'failed',
              excerpt: 'expected exit 0, got 1',
              lastSeenAt: '2026-12-29T21:00:00.000Z',
            },
          ],
        },
      ],
      failuresAndSkipped: [],
      flaky: [],
    };

    useDataMock.mockReturnValue({
      data: runsFixture,
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });

    const html = renderToStaticMarkup(
      <RunsView
        selectedRunId="jrn-20261229-secured-07"
        refreshNonce={0}
        onNavigateUrl={() => undefined}
      />,
    );

    expect(html).toContain('Профиль и запуск');
    expect(html).toContain('Итоги');
    expect(html).toContain('18 ок');
    expect(html).toContain('1 сбоев');
    expect(html).toContain('Появились новые сбои по сравнению с прошлым прогоном');
    expect(html).not.toContain('Исполнитель');
  });
});
