import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';
import WorkflowsCrons, { describeSchedule } from '../pages/WorkflowsCrons.js';

vi.mock('react-router-dom', () => ({
  Navigate: ({ to, replace }: { to: string; replace?: boolean }) =>
    React.createElement('div', { 'data-redirect': to, 'data-replace': String(Boolean(replace)) }),
}));

describe('WorkflowsCrons', () => {
  it('formats step cron expressions without literal */N artifacts', () => {
    const tEn = (_key: string, _params?: Record<string, string | number>, fallback?: string) => fallback ?? _key;
    expect(describeSchedule('*/5 * * * *', tEn)).toBe('Every 5 minutes');
    expect(describeSchedule('*/30 * * * *', tEn)).toBe('Every 30 minutes');
    expect(describeSchedule('*/1 * * * *', tEn)).toBe('Every minute');
    expect(describeSchedule('0 */2 * * *', tEn)).toBe('Every 2 hours');
    expect(describeSchedule('15 */2 * * *', tEn)).toBe('Every 2 hours at :15');
    expect(describeSchedule('0 * * * *', tEn)).toBe('Every hour');
    expect(describeSchedule('30 * * * *', tEn)).toBe('Every hour at minute 30');
    expect(describeSchedule('0 9 * * 1-5', tEn)).toBe('Weekdays at 09:00');
    expect(describeSchedule('0 9 * * 1', tEn)).toBe('Mondays at 09:00');
    expect(describeSchedule('*/5 * * * *', tEn)).not.toContain('*/');
  });

  it('redirects legacy /p/workflows/crons route to consolidated Triggers schedules tab', () => {
    const element = WorkflowsCrons() as React.ReactElement<{ to: string; replace?: boolean }>;
    expect(element.props.to).toBe('/p/workflows/triggers?tab=schedules');
    expect(element.props.replace).toBe(true);
  });
});
