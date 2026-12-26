import { describe, expect, it } from 'vitest';
import {
  buildMiniTrace,
  classifyRelatedLogs,
  formatInlineLogError,
  formatRelativeDeltaMs,
  normalizeLogError,
  safeJsonStringify,
  windowMiniTrace,
} from '../utils/log-error';
import {
  formatCacheHitRate,
  formatCacheSize,
  formatInteger,
  getCacheEvictionsTone,
  getCacheHitRateTone,
} from '../utils/cache-metrics';
import enObs from '../../../i18n/locales/en/observability.json';
import ruObs from '../../../i18n/locales/ru/observability.json';

function flattenKeys(obj: Record<string, unknown>, prefix = ''): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      Object.assign(out, flattenKeys(v as Record<string, unknown>, key));
    } else if (typeof v === 'string') {
      out[key] = v;
    }
  }
  return out;
}

describe('log-error utils', () => {
  // case: S-378.5
  // case: S-378.6
  it('normalizes string and object errors and formats inline summary', () => {
    expect(normalizeLogError('database is locked')).toEqual({ message: 'database is locked' });
    expect(formatInlineLogError(normalizeLogError('database is locked'))).toBe('database is locked');
    expect(
      normalizeLogError({ name: 'MountError', message: 'Duplicate route', code: 'E_MOUNT', stack: 'trace' }),
    ).toEqual({
      name: 'MountError',
      message: 'Duplicate route',
      code: 'E_MOUNT',
      stack: 'trace',
    });
    expect(
      formatInlineLogError(normalizeLogError({ name: 'MountError', message: 'Duplicate route' })),
    ).toBe('MountError: Duplicate route');
    expect(normalizeLogError('')).toBeUndefined();
    expect(normalizeLogError({})).toBeUndefined();
    expect(normalizeLogError(null)).toBeUndefined();
  });

  it('serializes circular objects safely', () => {
    const node: Record<string, unknown> = { ok: true };
    node.self = node;
    const serialized = safeJsonStringify(node, 0);
    expect(serialized).toContain('"[Circular]"');
  });

  // case: S-378.5
  // case: S-378.6
  it('builds chronological mini-trace with relative time deltas', () => {
    const anchor = { id: 'b', time: '2026-01-01T00:00:01.000Z', msg: 'current' };
    const before = { id: 'a', time: '2026-01-01T00:00:00.982Z', msg: 'before' };
    const after = { id: 'c', time: '2026-01-01T00:00:01.042Z', msg: 'after' };
    const trace = buildMiniTrace(anchor, [after, before, anchor]);
    expect(trace.map((t) => t.record.id)).toEqual(['a', 'b', 'c']);
    expect(trace[0]?.delta.label).toBe('−18 ms');
    expect(trace[1]?.isAnchor).toBe(true);
    expect(trace[2]?.delta.label).toBe('+42 ms');
    expect(formatRelativeDeltaMs(anchor.time, '2026-01-01T00:00:02.500Z').label).toBe('+1.50 s');
  });

  // case: S-378.6
  it('classifies correlated vs surrounding logs and detects shared service', () => {
    const anchor = { serviceId: 'kb-project-runtime', traceId: 't-1', requestId: 'r-1', runId: 'run-1' };
    const correlated = [{ serviceId: 'kb-project-runtime', traceId: 't-1' }];
    const surrounding = [{ serviceId: 'kb-project-runtime', traceId: 't-other' }];
    const mixedFallback = [
      { serviceId: 'kb-project-runtime', runId: 'run-1' },
      { serviceId: 'kb-project-runtime', traceId: 't-unrelated' },
    ];
    const mixedService = [{ serviceId: 'gateway', traceId: 't-1' }];

    expect(classifyRelatedLogs(anchor, correlated)).toEqual({
      mode: 'correlated',
      sharedService: 'kb-project-runtime',
    });
    expect(classifyRelatedLogs(anchor, surrounding)).toEqual({
      mode: 'surrounding',
      sharedService: 'kb-project-runtime',
    });
    expect(classifyRelatedLogs(anchor, mixedFallback)).toEqual({
      mode: 'surrounding',
      sharedService: 'kb-project-runtime',
    });
    expect(classifyRelatedLogs(anchor, mixedService)).toEqual({
      mode: 'correlated',
    });
  });

  // case: S-378.6
  it('windows mini-trace around anchor for short, middle, and trailing anchors', () => {
    const short = [0, 1, 2, 3, 4].map((n) => ({ n, isAnchor: n === 2 }));
    expect(windowMiniTrace(short, (x) => x.isAnchor, 4)).toEqual({
      items: short,
      hiddenBefore: 0,
      hiddenAfter: 0,
    });

    const fifty = Array.from({ length: 50 }, (_, n) => ({ n, isAnchor: n === 25 }));
    const mid = windowMiniTrace(fifty, (x) => x.isAnchor, 4);
    expect(mid.items.map((x) => x.n)).toEqual([21, 22, 23, 24, 25, 26, 27, 28, 29]);
    expect(mid.hiddenBefore).toBe(21);
    expect(mid.hiddenAfter).toBe(20);

    const trailing = Array.from({ length: 50 }, (_, n) => ({ n, isAnchor: n === 49 }));
    const endWin = windowMiniTrace(trailing, (x) => x.isAnchor, 4);
    expect(endWin.items.map((x) => x.n)).toEqual([41, 42, 43, 44, 45, 46, 47, 48, 49]);
    expect(endWin.hiddenBefore).toBe(41);
    expect(endWin.hiddenAfter).toBe(0);
  });
});

describe('cache-metrics utils', () => {
  // case: S-378.1
  // case: S-378.7
  it('formats hit rate, size, integers, and tones consistently', () => {
    expect(formatCacheHitRate(0.406)).toBe('40.6%');
    expect(getCacheHitRateTone(0.406)).toBe('default');
    expect(getCacheHitRateTone(0.75)).toBe('success');
    expect(getCacheHitRateTone(0.30)).toBe('warning');
    expect(getCacheHitRateTone(0.10)).toBe('error');
    expect(getCacheEvictionsTone(0)).toBe('default');
    expect(getCacheEvictionsTone(2350)).toBe('warning');
    expect(formatCacheSize(5.75 * 1024 * 1024)).toBe('5.8 MB');
    expect(formatInteger(2350)).toBe((2350).toLocaleString());
  });
});

describe('observability i18n parity', () => {
  // case: S-378.4
  it('keeps EN and RU keys aligned with dead sections and AI Summarize UI keys removed', () => {
    const enFlat = flattenKeys(enObs as Record<string, unknown>);
    const ruFlat = flattenKeys(ruObs as Record<string, unknown>);
    expect(Object.keys(ruFlat).sort()).toEqual(Object.keys(enFlat).sort());
    expect(enFlat['inspector.openNode']).toBe('Node');
    expect(enFlat['inspector.openNodeAria']).toBeTruthy();
    expect(enFlat['logDetail.filterInLogs']).toBeUndefined();
    expect(enFlat['logDetail.filterTooltip']).toBe('Filter in Logs');
    expect(enFlat['logDetail.surroundingLogs']).toBe('Surrounding logs');
    expect(ruFlat['logDetail.surroundingLogs']).toBe('Окружающие логи');
    expect(Object.keys(enFlat).some((k) => k.startsWith('devkit.') || k.startsWith('incidents.') || k.startsWith('incidentDetail.'))).toBe(false);
    expect(enFlat['logs.aiSummarize']).toBeUndefined();
    expect(ruFlat['logs.aiSummarize']).toBeUndefined();
    expect(Object.keys(enFlat).some((k) => k.startsWith('logs.questions.'))).toBe(false);
    expect(Object.keys(ruFlat).some((k) => k.startsWith('logs.questions.'))).toBe(false);
    expect(ruFlat['logs.presetWarn']).not.toBe('Warn+');
  });
});
