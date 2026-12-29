import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { PluginI18nDictionaryV1 } from '@kb-labs/sdk/studio';
import {
  formatSurfaceTargetLabel,
  isProposalReasonRedundantWithTitle,
  resolveCategoryPresentation,
  resolveFailureReasonPresentation,
  resolveFlakyCategoryLabel,
  resolveLocalizedModuleLabel,
  resolveProposalStatusPresentation,
  resolveStepProfileTone,
  resolveSurfaceKindLabel,
  resolveTriggerPresentation,
  stripRedundantTargetPrefix,
  type TranslateFn,
} from '../qa-presentation.js';

const currentDir = dirname(fileURLToPath(import.meta.url));
const ruDict = JSON.parse(
  readFileSync(resolve(currentDir, '../../../../locales/ru.json'), 'utf8'),
) as PluginI18nDictionaryV1;

const ruT: TranslateFn = (key, _params, fallback) => ruDict.ui?.[key] ?? fallback ?? key;

describe('qa-presentation localization & proposal title helpers', () => {
  // case: S-468.5
  it('localizes canonical module IDs and English backend module labels into Russian', () => {
    expect(resolveLocalizedModuleLabel('runtime-host', ruT)).toBe('Хост, рантайм и песочница');
    expect(resolveLocalizedModuleLabel('Host, Runtime & Sandbox', ruT)).toBe(
      'Хост, рантайм и песочница',
    );
    expect(resolveLocalizedModuleLabel('Marketplace & Registry', ruT)).toBe('Маркетплейс');
    expect(resolveLocalizedModuleLabel('Installer & Updates', ruT)).toBe('Установка и обновления');
    expect(resolveLocalizedModuleLabel('Custom Module', ruT)).toBe('Custom Module');
    expect(resolveLocalizedModuleLabel('', ruT)).toBe('Общее');
  });

  // case: S-468.3
  // case: S-468.5
  it('strips redundant case, step, and unmapped surface prefixes and detects duplicate 1-sentence rationale', () => {
    expect(formatSurfaceTargetLabel('cli:kb marketplace doctor')).toBe('kb marketplace doctor');
    expect(formatSurfaceTargetLabel('rest:POST /v1/plugins/qa/proposals')).toBe(
      'POST /v1/plugins/qa/proposals',
    );

    expect(
      stripRedundantTargetPrefix(
        'S-187.1 — Разделить чистую установку и повторную установку',
        'S-187.1',
        'S-187',
      ),
    ).toBe('Разделить чистую установку и повторную установку');

    expect(
      stripRedundantTargetPrefix(
        'S-187.1 — Разделить чистую установку и повторную установку',
        'S-187',
      ),
    ).toBe('Разделить чистую установку и повторную установку');

    expect(
      stripRedundantTargetPrefix(
        'Unmapped cli:kb marketplace doctor — Добавить продуктовый кейс',
        undefined,
        undefined,
        'cli:kb marketplace doctor',
      ),
    ).toBe('Добавить продуктовый кейс');

    expect(
      isProposalReasonRedundantWithTitle(
        'Разделить чистую установку и повторную установку на отдельные шаги',
        'Разделить чистую установку и повторную установку на отдельные шаги.',
      ),
    ).toBe(true);

    expect(
      isProposalReasonRedundantWithTitle(
        'kb marketplace doctor',
        'Команда диагностики маркетплейса пока не покрыта продуктовым кейсом.',
      ),
    ).toBe(false);
  });

  it('maps categories, step tones, surface kinds, triggers, statuses, and failure reasons', () => {
    expect(resolveCategoryPresentation('in-release', ruT)).toEqual({
      variant: 'info',
      label: 'В релизе',
    });
    expect(resolveCategoryPresentation('release-debt', ruT).variant).toBe('warning');
    expect(resolveStepProfileTone('not-required', ruT)).toEqual({
      tone: 'default',
      label: 'Не нужен',
      muted: true,
    });
    expect(resolveSurfaceKindLabel('rest', ruT)).toBe('HTTP-маршрут');
    expect(resolveTriggerPresentation('expectation_change', ruT).label).toBe(
      'Изменение поведения',
    );
    expect(resolveProposalStatusPresentation('pending', ruT).label).toBe('Ждёт решения');
    expect(resolveFailureReasonPresentation('non-zero-exit', ruT)).toEqual({
      variant: 'error',
      label: 'Ошибка запуска',
    });
    expect(resolveFlakyCategoryLabel('infra-timeout', ruT)).toBe('Таймаут окружения');
  });
});
