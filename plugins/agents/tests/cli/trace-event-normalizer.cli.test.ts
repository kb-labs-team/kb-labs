import { describe, expect, it } from 'vitest';
import type { DetailedTraceEntry } from '../../src/contracts/index.js';
import { asNumber, getEventData, normalizeTraceEvents } from '../../src/cli/commands/trace-event-normalizer.js';

describe('trace-event-normalizer', () => {
  it('normalizes iteration numbers across iteration:start boundaries and explicit fields', () => {
    const events = [
      { type: 'task_start', timestamp: '2026-01-01T00:00:00.000Z', seq: 1 },
      { type: 'iteration:start', timestamp: '2026-01-01T00:00:01.000Z', seq: 2 },
      { type: 'tool:execution', timestamp: '2026-01-01T00:00:02.000Z', seq: 3, data: { toolName: 'fs_read' } },
      { type: 'iteration:start', timestamp: '2026-01-01T00:00:03.000Z', seq: 4, data: { iteration: '5' } },
      { type: 'llm:end', timestamp: '2026-01-01T00:00:04.000Z', seq: 5 },
    ] as unknown as DetailedTraceEntry[];

    const normalized = normalizeTraceEvents(events);
    expect(normalized.map((entry) => entry.iteration)).toEqual([0, 1, 1, 5, 5]);
    expect(getEventData(events[2]!)).toEqual({ toolName: 'fs_read' });
    expect(getEventData(events[0]!)).toEqual({});
  });

  it('parses finite numbers and rejects invalid values', () => {
    expect(asNumber(7)).toBe(7);
    expect(asNumber('42')).toBe(42);
    expect(asNumber(Number.NaN)).toBeUndefined();
    expect(asNumber('abc')).toBeUndefined();
    expect(asNumber(null)).toBeUndefined();
  });
});
