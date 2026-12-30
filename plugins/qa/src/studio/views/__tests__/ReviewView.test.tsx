import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SdkStudio from '@kb-labs/sdk/studio';
import type { PluginI18nDictionaryV1 } from '@kb-labs/sdk/studio';
import type { QAProposalsResponse } from '../../../contracts/index.js';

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
    usePermissions: () => ({
      permissions: ['decide'],
      hasPermission: (slug: string) => hasPermissionMock(slug),
    }),
    useProjectScope: () => 'prj_test',
    usePluginScope: () => ({ pluginId: '@kb-labs/qa', projectId: 'prj_test' }),
    useContainerSize: () => ({ ref: { current: null }, width: 1280, height: 820 }),
    useMediaQuery: () => false,
    useKeyboardList: () => ({
      onKeyDown: () => undefined,
      getItemProps: () => ({ tabIndex: 0 }),
    }),
    usePluginI18n: () => ({
      locale: 'ru',
      t: (key: string, params?: Record<string, string | number>, fallback?: string) => {
        const raw = ruDict.ui?.[key] ?? fallback ?? key;
        if (!params) {return raw;}
        return raw.replace(/\{(\w+)\}/g, (_m, k: string) => String(params[k] ?? ''));
      },
      formatError: (code: string) => ({
        message: ruDict.errors?.[code]?.message ?? code,
        hint: ruDict.errors?.[code]?.hint,
      }),
    }),
  };
});

import { ReviewView } from '../ReviewView.js';

describe('ReviewView natural Russian UX, localized modules, and deduplicated headlines', () => {
  beforeEach(() => {
    useDataMock.mockReset();
    hasPermissionMock.mockReturnValue(true);
  });

  // case: S-477.3
  // case: S-477.5
  it('renders natural Russian review surface without English module leak, prefix clutter, or duplicated single-sentence reason', () => {
    const proposals: QAProposalsResponse = {
      schema: 'kb.qa-proposals/v1',
      pendingCount: 1,
      decidedCount: 1,
      items: [
        {
          id: 'prop_s187',
          tenantId: 'local',
          projectId: 'prj_test',
          repositoryId: 'repo_1',
          caseId: 'S-187',
          stepId: 'S-187.1',
          module: 'Host, Runtime & Sandbox',
          title:
            'S-187.1 — Разделить чистую установку и повторную установку/откат поверх уже установленной версии на отдельные проверяемые шаги',
          reason:
            'Разделить чистую установку и повторную установку/откат поверх уже установленной версии на отдельные проверяемые шаги.',
          trigger: 'expectation_change',
          options: [
            {
              value: 'update_expectation',
              label: 'Accept updated case expectation',
              description: 'Authorize new outcome',
              recommended: true,
            },
            {
              value: 'keep_current_contract',
              label: 'Keep existing case expectation',
              description: 'Reject weakening',
            },
          ],
          changeDigest: 'chg_1',
          policyDigest: 'pol_1',
          authorPrincipalId: 'local-admin',
          authorPrincipalType: 'local',
          status: 'pending',
          revision: 1,
          createdAt: '2026-12-29T21:00:00.000Z',
          updatedAt: '2026-12-29T21:00:00.000Z',
        },
        {
          id: 'prop_decided',
          tenantId: 'local',
          projectId: 'prj_test',
          repositoryId: 'repo_1',
          surfaceId: 'cli:kb marketplace doctor',
          module: 'Marketplace & Registry',
          title: 'kb marketplace doctor',
          reason: 'Публичная команда диагностики маркетплейса должна иметь свой продуктовый кейс.',
          trigger: 'unmapped_surface',
          options: [
            {
              value: 'author_case',
              label: 'Create product case',
              description: 'Add scenario to catalog',
              recommended: true,
            },
          ],
          selectedOption: 'author_case',
          decidedByPrincipalId: 'local-admin',
          decidedAt: '2026-12-29T21:05:00.000Z',
          approvalReceipt: {
            schema: 'kb.qa-approval/v1',
            proposalId: 'prop_decided',
            repositoryId: 'repo_1',
            projectId: 'prj_test',
            surfaceId: 'cli:kb marketplace doctor',
            changeDigest: 'chg_2',
            policyDigest: 'pol_1',
            selectedOption: 'author_case',
            decidedByPrincipalId: 'local-admin',
            decidedAt: '2026-12-29T21:05:00.000Z',
            receiptDigest: 'a41ccc90abbed41ee2edcdddd31bc3e8',
          },
          changeDigest: 'chg_2',
          policyDigest: 'pol_1',
          authorPrincipalId: 'local-admin',
          authorPrincipalType: 'local',
          status: 'accepted',
          revision: 2,
          createdAt: '2026-12-29T21:02:00.000Z',
          updatedAt: '2026-12-29T21:05:00.000Z',
        },
      ],
    };

    useDataMock.mockReturnValue({
      data: proposals,
      isLoading: false,
      isError: false,
      error: null,
      refetch: vi.fn(),
    });

    const pendingHtml = renderToStaticMarkup(
      <ReviewView
        selectedProposalId="prop_s187"
        refreshNonce={0}
        onNavigateUrl={() => undefined}
      />,
    );

    expect(pendingHtml).toContain('На ревью (1)');
    expect(pendingHtml).toContain('Рассмотренные (1)');
    expect(pendingHtml).toContain('Хост, рантайм и песочница');
    expect(pendingHtml).toContain('Изменение поведения');
    expect(pendingHtml).toContain('Ждёт решения');
    expect(pendingHtml).toContain('Обновить сценарий кейса · Рекомендуется');
    expect(pendingHtml).toContain('Оставить кейс как есть');
    expect(pendingHtml).not.toContain('Host, Runtime &amp; Sandbox');
    expect(pendingHtml).not.toContain('S-187.1 —');
    expect(pendingHtml).not.toContain('Изменение ожидания');
    expect(pendingHtml).not.toContain('Квитанция подтверждения');
    // When title already equals the full 1-sentence reason, "Что и зачем меняется" is suppressed rather than duplicated
    expect(pendingHtml).not.toContain('Что и зачем меняется');

    // Deep-link to decided surface proposal where title !== reason -> renders both title, rationale, and "Подпись решения"
    const decidedHtml = renderToStaticMarkup(
      <ReviewView
        selectedProposalId="prop_decided"
        refreshNonce={0}
        onNavigateUrl={() => undefined}
      />,
    );
    expect(decidedHtml).toContain('Маркетплейс');
    expect(decidedHtml).toContain('kb marketplace doctor');
    expect(decidedHtml).toContain('Что и зачем меняется');
    expect(decidedHtml).toContain('Подпись решения: a41ccc90abbe');
  });
});
