import { describe, expect, it } from 'vitest';
import { formatWorkflowDuration } from '../components/shared/format-duration.js';
import { resolveRunTrigger } from '../components/shared/run-trigger.js';
import enWorkflow from '../../../i18n/locales/en/workflow.json' with { type: 'json' };
import ruWorkflow from '../../../i18n/locales/ru/workflow.json' with { type: 'json' };

const tEn = (_key: string, _params?: Record<string, string | number>, fallback?: string) => fallback ?? _key;

describe('workflow UX helpers', () => {
  it('formats durations with localized EN and RU units', () => {
    expect(formatWorkflowDuration(420, 'en')).toBe('420ms');
    expect(formatWorkflowDuration(420, 'ru')).toBe('420 мс');
    expect(formatWorkflowDuration(3600, 'en', { decimals: true })).toBe('3.6s');
    expect(formatWorkflowDuration(3600, 'ru', { decimals: true })).toBe('3.6 с');
    expect(formatWorkflowDuration(198869, 'en')).toBe('3m 18s');
    expect(formatWorkflowDuration(198869, 'ru')).toBe('3 мин 18 с');
    expect(formatWorkflowDuration(undefined, 'en')).toBeNull();
  });

  it('reconciles scheduled cron runs so they never display manual or unknown', () => {
    const cronHandlerRun = {
      trigger: { type: 'manual' as const },
      metadata: { scheduledBy: 'cron', cronJobId: 'plugin:release:nightly' },
    };
    const resolved = resolveRunTrigger(cronHandlerRun, tEn);
    expect(resolved.origin).toBe('schedule');
    expect(resolved.originLabel).toBe('Schedule');
    expect(resolved.actor).toBe('plugin:release:nightly');
    expect(resolved.triggeredByLabel).toBe('plugin:release:nightly');

    const manualRun = {
      trigger: { type: 'manual' as const, actor: 'alice' },
      metadata: {},
    };
    expect(resolveRunTrigger(manualRun, tEn)).toEqual({
      origin: 'manual',
      originLabel: 'Manual',
      actor: 'alice',
      triggeredByLabel: 'alice',
    });

    const manualNoActor = {
      trigger: { type: 'manual' as const },
      metadata: {},
    };
    expect(resolveRunTrigger(manualNoActor, tEn)).toEqual({
      origin: 'manual',
      originLabel: 'Manual',
      actor: null,
      triggeredByLabel: 'Manual',
    });
  });

  it('keeps EN and RU workflow locale keys in sync with proper Slavic plurals', () => {
    const flatten = (obj: Record<string, unknown>, prefix = ''): string[] =>
      Object.entries(obj).flatMap(([k, v]) => {
        const key = prefix ? `${prefix}.${k}` : k;
        return v && typeof v === 'object' ? flatten(v as Record<string, unknown>, key) : [key];
      });

    expect(flatten(ruWorkflow).sort()).toEqual(flatten(enWorkflow).sort());
    expect(ruWorkflow.crons.cadence.everyNMinutes).toContain('one {');
    expect(ruWorkflow.crons.cadence.everyNMinutes).toContain('few {');
    expect(ruWorkflow.crons.cadence.everyNMinutes).toContain('many {');
    expect(ruWorkflow.crons.cadence.everyNHours).toContain('one {');
    expect(ruWorkflow.crons.cadence.everyNHours).toContain('few {');
    expect(ruWorkflow.crons.cadence.everyNHours).toContain('many {');
  });
});
