/**
 * Schedule formatting utilities and legacy `/crons` route redirect.
 * Schedules live under `/p/workflows/triggers?tab=schedules` so there is
 * a single source of truth for triggers and cron schedules.
 */

import * as React from 'react';
import { Navigate } from 'react-router-dom';

export interface CronInfo {
  id: string;
  source: 'user' | 'plugin';
  schedule: string;
  timezone?: string;
  target: { workflow: string } | { handler: string };
  enabled: boolean;
  lastRun?: { id: string; status: string; time: string };
  nextFireAt?: string;
}

export type TranslateFn = (key: string, params?: Record<string, string | number>, fallback?: string) => string;

function pluralEn(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : plural;
}

export function describeSchedule(expression: string, t: TranslateFn): string {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {return expression;}
  const [minute, hour, day, month, weekday] = fields;
  if (!minute || !hour || !day || !month || !weekday) {return expression;}

  if (day === '*' && month === '*' && weekday === '*') {
    if (hour === '*' && minute === '*') {
      return t('workflow.crons.cadence.everyMinute', undefined, 'Every minute');
    }

    const minuteStepMatch = /^\*\/(\d+)$/.exec(minute);
    if (hour === '*' && minuteStepMatch) {
      const count = Number.parseInt(minuteStepMatch[1]!, 10);
      if (Number.isFinite(count) && count > 0) {
        if (count === 1) {
          return t('workflow.crons.cadence.everyMinute', undefined, 'Every minute');
        }
        return t(
          'workflow.crons.cadence.everyNMinutes',
          { count },
          `Every ${count} ${pluralEn(count, 'minute', 'minutes')}`,
        );
      }
    }

    const hourStepMatch = /^\*\/(\d+)$/.exec(hour);
    if (hourStepMatch && /^\d+$/.test(minute)) {
      const count = Number.parseInt(hourStepMatch[1]!, 10);
      const minNum = Number.parseInt(minute, 10);
      if (Number.isFinite(count) && count > 0) {
        if (minNum === 0) {
          return t(
            'workflow.crons.cadence.everyNHours',
            { count },
            count === 1 ? 'Every hour' : `Every ${count} hours`,
          );
        }
        const paddedMin = String(minNum).padStart(2, '0');
        return t(
          'workflow.crons.cadence.everyNHoursAtMinute',
          { count, minute: paddedMin },
          count === 1 ? `Every hour at :${paddedMin}` : `Every ${count} hours at :${paddedMin}`,
        );
      }
    }

    if (hour === '*' && /^\d+$/.test(minute)) {
      const minNum = Number.parseInt(minute, 10);
      if (minNum === 0) {
        return t('workflow.crons.cadence.everyHour', undefined, 'Every hour');
      }
      return t('workflow.crons.cadence.everyHourAtMinute', { minute }, `Every hour at minute ${minute}`);
    }
  }

  if (day === '*' && month === '*') {
    if (/^\d+$/.test(hour) && /^\d+$/.test(minute)) {
      const time = `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}`;
      if (weekday === '*') {return t('workflow.crons.cadence.everyDayAt', { time }, `Every day at ${time}`);}
      if (weekday === '1-5') {return t('workflow.crons.cadence.weekdaysAt', { time }, `Weekdays at ${time}`);}
      const days: Record<string, { key: string; fallback: string }> = {
        '0': { key: 'workflow.crons.cadence.days.sunday', fallback: 'Sundays' },
        '7': { key: 'workflow.crons.cadence.days.sunday', fallback: 'Sundays' },
        '1': { key: 'workflow.crons.cadence.days.monday', fallback: 'Mondays' },
        '2': { key: 'workflow.crons.cadence.days.tuesday', fallback: 'Tuesdays' },
        '3': { key: 'workflow.crons.cadence.days.wednesday', fallback: 'Wednesdays' },
        '4': { key: 'workflow.crons.cadence.days.thursday', fallback: 'Thursdays' },
        '5': { key: 'workflow.crons.cadence.days.friday', fallback: 'Fridays' },
        '6': { key: 'workflow.crons.cadence.days.saturday', fallback: 'Saturdays' } };
      const matchedDay = days[weekday];
      if (matchedDay) {
        const dayLabel = t(matchedDay.key, undefined, matchedDay.fallback);
        return t('workflow.crons.cadence.dayAt', { day: dayLabel, time }, `${matchedDay.fallback} at ${time}`);
      }
    }
  }

  return expression;
}

export default function WorkflowsCrons() {
  return <Navigate to="/p/workflows/triggers?tab=schedules" replace />;
}
