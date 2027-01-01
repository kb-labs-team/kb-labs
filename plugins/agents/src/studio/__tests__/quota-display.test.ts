import { describe, expect, it } from 'vitest';
import type { CallerQuotaStatus } from '@kb-labs/sdk';
import {
  extractQuotaExceededInfo,
  formatBytes,
  formatMetricValue,
  formatNanoUsd,
  formatParentHealthLabel,
  formatResetTime,
  formatResourceLabel,
  isAncestorScope,
  isForbiddenApiError,
  isOwnScope,
  isStorageResource,
  selectApproachingOwnItem,
  suggestBoostDeltaCanonical,
} from '../quota-display.js';
import type { Turn } from '../../contracts/index.js';
import { createRealLocaleTranslator } from '../components/__tests__/quota-i18n-test-helper.js';

describe('quota-display helpers', () => {
  it('formats parent health labels with English defaults and translated ru values', () => {
    const ruT = createRealLocaleTranslator('ru-RU');
    expect(formatParentHealthLabel('exhausted')).toBe('Exhausted');
    expect(formatParentHealthLabel('approaching')).toBe('Approaching limit');
    expect(formatParentHealthLabel('healthy')).toBe('Healthy');
    expect(formatParentHealthLabel(undefined)).toBe('Healthy');

    expect(formatParentHealthLabel('exhausted', ruT)).toBe('исчерпан');
    expect(formatParentHealthLabel('approaching', ruT)).toBe('приближается к лимиту');
    expect(formatParentHealthLabel('healthy', ruT)).toBe('в норме');
  });

  it('formats bytes and metric values using optional translator for units', () => {
    const ruT = createRealLocaleTranslator('ru-RU');
    expect(formatBytes(undefined, 'en-US')).toBe('—');
    expect(formatBytes('-5', 'en-US')).toBe('—');
    expect(formatBytes('512', 'en-US')).toBe('512 B');
    expect(formatBytes('10485760', 'en-US')).toBe('10 MB');
    expect(formatBytes('10485760', 'ru-RU', ruT)).toBe('10 МБ');
    expect(formatBytes('512', 'ru-RU', ruT)).toBe('512 Б');

    expect(formatMetricValue('ai.cost_nano_usd', '1500000000', 'en-US')).toBe('$1.50');
    expect(formatMetricValue('storage.stored_bytes', '1048576', 'ru-RU', ruT)).toBe('1 МБ');
    expect(formatMetricValue('llm.tokens', '4200', 'en-US')).toBe('4,200');
    expect(formatMetricValue('llm.tokens', 'raw-val', 'en-US')).toBe('raw-val');
  });

  it('formats nano USD with extra precision for sub-cent values', () => {
    expect(formatNanoUsd('0', 'en-US')).toBe('$0.00');
    expect(formatNanoUsd('5000000', 'en-US')).toBe('$0.005');
    expect(formatNanoUsd('12340000000', 'en-US')).toBe('$12.34');
    expect(formatNanoUsd('invalid', 'en-US')).toBe('—');
  });

  it('formats resource labels with English defaults and ru.json translations', () => {
    const ruT = createRealLocaleTranslator('ru-RU');
    expect(formatResourceLabel('llm', 'ai.cost_nano_usd')).toBe('AI budget');
    expect(formatResourceLabel('storage', 'storage.stored_bytes')).toBe('Storage');
    expect(formatResourceLabel('llm', 'llm.tokens')).toBe('LLM');
    expect(formatResourceLabel('embeddings', undefined, ruT)).toBe('Эмбеддинги');
    expect(formatResourceLabel('vectorStore', undefined, ruT)).toBe('Векторное хранилище');
    expect(formatResourceLabel('runtime.fs', undefined, ruT)).toBe('Файловая система');
    expect(formatResourceLabel('documentDatabase', undefined, ruT)).toBe('База документов');
    expect(formatResourceLabel('kvStore', undefined, ruT)).toBe('KV-хранилище');
    expect(formatResourceLabel('notifier', undefined, ruT)).toBe('Уведомления');
    expect(formatResourceLabel('eventBus', undefined, ruT)).toBe('Шина событий');
    expect(formatResourceLabel('cache', undefined, ruT)).toBe('Кэш');
    expect(formatResourceLabel(undefined, undefined, ruT)).toBe('Квота');
  });

  it('classifies scopes, storage resources, forbidden errors, and reset timestamps', () => {
    expect(isAncestorScope('tenant')).toBe(true);
    expect(isAncestorScope('project')).toBe(true);
    expect(isAncestorScope('user')).toBe(false);
    expect(isOwnScope('user')).toBe(true);
    expect(isOwnScope('tenant')).toBe(false);

    expect(isStorageResource('storage', undefined)).toBe(true);
    expect(isStorageResource('llm', 'storage.stored_bytes')).toBe(true);
    expect(isStorageResource('llm', 'ai.cost_nano_usd')).toBe(false);

    expect(isForbiddenApiError({ status: 403 })).toBe(true);
    expect(isForbiddenApiError(new Error('HTTP 403 Forbidden'))).toBe(true);
    expect(isForbiddenApiError(new Error('timeout'))).toBe(false);

    expect(formatResetTime(undefined, 'en-US')).toBeNull();
    expect(formatResetTime('never', 'en-US')).toBeNull();
    expect(formatResetTime('not-a-date', 'en-US')).toBe('not-a-date');
    expect(formatResetTime('2027-01-02T03:04:00.000Z', 'en-US')).toContain('(03:04 UTC)');
  });

  it('selects highest approaching own item >= 80%', () => {
    const status: CallerQuotaStatus = {
      parentHealth: 'healthy',
      evaluatedAtMs: 1,
      items: [
        {
          scopeType: 'tenant',
          scopeId: 't-1',
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          window: 'day',
          mode: 'hard',
          effectiveLimit: '100',
          settled: '99',
          held: '0',
          available: '1',
          providerMismatchDebt: '0',
          policyOverage: '0',
          percentUsed: 99,
          resetsAt: 'never',
        },
        {
          scopeType: 'user',
          scopeId: 'u-1',
          resource: 'llm',
          metric: 'ai.cost_nano_usd',
          window: 'day',
          mode: 'hard',
          effectiveLimit: '100',
          settled: '82',
          held: '0',
          available: '18',
          providerMismatchDebt: '0',
          policyOverage: '0',
          percentUsed: 82,
          resetsAt: 'never',
        },
        {
          scopeType: 'user',
          scopeId: 'u-1',
          resource: 'storage',
          metric: 'storage.stored_bytes',
          window: 'gauge',
          mode: 'hard',
          effectiveLimit: '100',
          settled: '91',
          held: '0',
          available: '9',
          providerMismatchDebt: '0',
          policyOverage: '0',
          percentUsed: 91,
          resetsAt: 'never',
        },
      ],
    };
    const selected = selectApproachingOwnItem(status);
    expect(selected?.resource).toBe('storage');
    expect(selected?.percentUsed).toBe(91);
  });

  it('extracts quota exceeded info and suggests canonical boost deltas', () => {
    const turn: Turn = {
      id: 't1',
      type: 'assistant',
      sequence: 1,
      startedAt: '2027-01-01T00:00:00.000Z',
      completedAt: '2027-01-01T00:00:01.000Z',
      status: 'failed',
      steps: [],
      metadata: {
        agentId: 'orchestrator',
        runId: 'r1',
        stopReasonCode: 'quota_exceeded',
        resumable: true,
        errorEnvelope: {
          code: 'KB_QUOTA_EXCEEDED',
          message: 'Quota exceeded',
          details: {
            scopeType: 'user',
            resource: 'llm',
            metric: 'ai.cost_nano_usd',
            effectiveLimit: '10000000000',
            settled: '10000000000',
            held: '0',
            available: '0',
            parentHealth: 'healthy',
          },
        } as Turn['metadata']['errorEnvelope'],
      },
    };
    const info = extractQuotaExceededInfo(turn);
    expect(info).not.toBeNull();
    expect(info!.isAncestorBottleneck).toBe(false);
    expect(suggestBoostDeltaCanonical(info!)).toBe('5000000000');

    const nonQuota: Turn = {
      ...turn,
      metadata: { agentId: 'orchestrator', runId: 'r2' },
    };
    expect(extractQuotaExceededInfo(nonQuota)).toBeNull();
  });
});
