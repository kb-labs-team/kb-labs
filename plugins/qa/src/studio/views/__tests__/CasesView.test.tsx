import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SdkStudio from '@kb-labs/sdk/studio';
import type { PluginI18nDictionaryV1 } from '@kb-labs/sdk/studio';
import type {
  QACaseDetailResponse,
  QACasesListResponse,
  QAUnmappedListResponse,
} from '../../../contracts/index.js';

const currentDir = dirname(fileURLToPath(import.meta.url));
const ruDict = JSON.parse(
  readFileSync(resolve(currentDir, '../../../../locales/ru.json'), 'utf8'),
) as PluginI18nDictionaryV1;

const { useDataMock, hasPermissionMock } = vi.hoisted(() => ({
  useDataMock: vi.fn(),
  hasPermissionMock: vi.fn<(_slug: string) => boolean>(() => true),
}));

vi.mock('@kb-labs/sdk/studio', async (importOriginal) => {
  const actual = await importOriginal<typeof SdkStudio>();
  return {
    ...actual,
    useData: (...args: unknown[]) => useDataMock(...args),
    useMutateData: () => ({ mutateAsync: vi.fn(), isPending: false }),
    useHostBridge: () => ({ copyText: vi.fn(async () => true) }),
    usePermissions: () => ({
      permissions: ['propose'],
      hasPermission: (slug: string) => hasPermissionMock(slug),
    }),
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

import { CasesView } from '../CasesView.js';

describe('CasesView catalog, unmapped surfaces, and Case Inspector', () => {
  beforeEach(() => {
    useDataMock.mockReset();
    hasPermissionMock.mockReturnValue(true);
  });

  // case: S-477.1
  // case: S-477.5
  it('renders Russian cases catalog, unmapped surfaces table, and open Case Inspector drawer', () => {
    const casesResponse: QACasesListResponse = {
      schema: 'kb.qa-cases-list/v2',
      completeness: 'complete',
      total: 1,
      offset: 0,
      limit: 50,
      sliceCounts: { all: 1, blockers: 1, outsideRelease: 0, unmapped: 1 },
      modules: [{ id: 'installer', label: 'Installer & Updates', count: 1 }],
      items: [
        {
          id: 'S-187',
          title: 'Install and register project workspace',
          module: 'Installer & Updates',
          area: 'installer',
          priority: 'P0',
          status: 'active',
          release: true,
          category: 'in-release',
          modes: ['local', 'secured'],
          surfaces: ['cli'],
          covers: ['cli:kb project add'],
          file: 'docs/qa/scenarios/S-187.md',
          stepCount: 1,
          localSummary: { required: 1, verified: 0, applicable: true },
          securedSummary: { required: 1, verified: 0, applicable: true },
          verification: 'no-run',
        },
      ],
    };

    const detailResponse: QACaseDetailResponse = {
      schema: 'kb.qa-case-detail/v2',
      case: {
        ...casesResponse.items[0]!,
        persona: 'solo-developer',
        agentBrief: '# S-187 Agent Brief',
        steps: [
          {
            id: 'S-187.1',
            line: 24,
            action: 'Run kb project add | jq .id',
            expected: 'Outputs prj_123 | active',
            executionModels: ['subprocess'],
            claims: [
              {
                kind: 'journey',
                source: 'tools/kb-journey/suites/installer/p0_core_suite.go',
                line: 42,
                trust: 'untrusted',
              },
            ],
            profileResults: { 'local-macos': 'no-run' },
            verification: 'no-run',
          },
        ],
      },
    };

    useDataMock.mockImplementation((endpoint: string) => {
      if (endpoint === '/v1/plugins/qa/cases') {
        return { data: casesResponse, isLoading: false, isError: false, error: null, refetch: vi.fn() };
      }
      if (endpoint === '/v1/plugins/qa/cases/S-187') {
        return { data: detailResponse, isLoading: false, isError: false, error: null, refetch: vi.fn() };
      }
      return { data: undefined, isLoading: false, isError: false, error: null, refetch: vi.fn() };
    });

    const catalogHtml = renderToStaticMarkup(
      <CasesView
        scope="release"
        slice="all"
        moduleFilter=""
        statusFilter=""
        queryText=""
        selectedCaseId="S-187"
        refreshNonce={0}
        onNavigateUrl={() => undefined}
      />,
    );

    expect(catalogHtml).toContain('Установка и обновления');
    expect(catalogHtml).toContain('Без прогона');
    expect(catalogHtml).not.toContain('Installer &amp; Updates');

    const unmappedResponse: QAUnmappedListResponse = {
      schema: 'kb.qa-unmapped-list/v2',
      completeness: 'complete',
      total: 1,
      offset: 0,
      limit: 50,
      kinds: [{ kind: 'cli', count: 1 }],
      modules: [{ id: 'marketplace', label: 'Marketplace & Registry', count: 1 }],
      items: [
        {
          id: 'cli:kb marketplace doctor',
          kind: 'cli',
          label: 'kb marketplace doctor',
          summary: 'Inspect marketplace health and registry state',
          module: 'Marketplace & Registry',
          sourcePath: 'plugins/marketplace-cli/src/manifest.ts',
          coveredByCaseIds: [],
        },
      ],
    };

    useDataMock.mockImplementation(() => ({
      data: unmappedResponse,
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    }));

    const unmappedHtml = renderToStaticMarkup(
      <CasesView
        scope="release"
        slice="unmapped"
        moduleFilter=""
        statusFilter=""
        queryText=""
        selectedCaseId=""
        refreshNonce={0}
        onNavigateUrl={() => undefined}
      />,
    );

    expect(unmappedHtml).toContain('Команда / API');
    expect(unmappedHtml).toContain('CLI-команда');
    expect(unmappedHtml).toContain('Маркетплейс');
    expect(unmappedHtml).toContain('Добавить кейс →');
  });
});
