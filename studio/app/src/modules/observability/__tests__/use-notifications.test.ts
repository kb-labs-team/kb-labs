// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useNotifications, type LogRecord, type ObservabilityDataSource } from '@kb-labs/studio-data-client';

function createMockSource() {
  let listener: ((log: LogRecord) => void) | null = null;
  const subscribeToLogs = vi.fn((onLog: (log: LogRecord) => void) => {
    listener = onLog;
    return () => {
      listener = null;
    };
  });
  const source = { subscribeToLogs } as unknown as ObservabilityDataSource;
  return {
    source,
    subscribeToLogs,
    emit: (log: LogRecord) => listener?.(log),
  };
}

describe('useNotifications', () => {
  // case: S-378.7
  it('tracks warn/error/fatal, deduplicates, and keeps logId undefined when missing', () => {
    const mock = createMockSource();
    const { result } = renderHook(() => useNotifications(mock.source, 50, true));

    act(() => {
      mock.emit({ time: '2026-01-01T00:00:01Z', level: 'info', msg: 'ignore me' });
      mock.emit({ id: 'log-1', time: '2026-01-01T00:00:02Z', level: 'fatal', msg: 'crash', err: 'boom' });
      mock.emit({ id: 'log-1', time: '2026-01-01T00:00:02Z', level: 'fatal', msg: 'crash', err: 'boom' });
      mock.emit({ time: '2026-01-01T00:00:03Z', level: 'error', msg: 'live-only' });
    });

    expect(result.current.notifications).toHaveLength(2);
    expect(result.current.notifications[0]?.logId).toBeUndefined();
    expect(result.current.notifications[0]?.level).toBe('error');
    expect(result.current.notifications[1]?.logId).toBe('log-1');
    expect(result.current.notifications[1]?.level).toBe('fatal');
    expect(result.current.notifications[1]?.error?.message).toBe('boom');
  });

  // case: S-378.4
  it('does not open SSE subscription when disabled', () => {
    const mock = createMockSource();
    renderHook(() => useNotifications(mock.source, 50, false));
    expect(mock.subscribeToLogs).not.toHaveBeenCalled();
  });
});
