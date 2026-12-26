/**
 * @module @kb-labs/studio-app/modules/observability/utils/log-error
 * Shared safe error normalization, JSON serialization, and mini-trace time delta helpers.
 */

export interface NormalizedLogError {
  name?: string;
  message?: string;
  stack?: string;
  code?: string;
}

/**
 * Normalize string or object `log.err` / `log.error` payloads so UI banners never render empty.
 */
export function normalizeLogError(raw: unknown): NormalizedLogError | undefined {
  if (raw === null || raw === undefined) {
    return undefined;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    return trimmed.length > 0 ? { message: trimmed } : undefined;
  }
  if (typeof raw !== 'object') {
    const str = String(raw).trim();
    return str.length > 0 ? { message: str } : undefined;
  }
  const rec = raw as Record<string, unknown>;
  const name = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : undefined;
  const message = typeof rec.message === 'string' && rec.message.trim() ? rec.message.trim() : undefined;
  const stack = typeof rec.stack === 'string' && rec.stack.trim() ? rec.stack : undefined;
  const code =
    typeof rec.code === 'string' && rec.code.trim()
      ? rec.code.trim()
      : typeof rec.code === 'number'
        ? String(rec.code)
        : undefined;
  if (!name && !message && !stack && !code) {
    return undefined;
  }
  return { name, message, stack, code };
}

/**
 * Format a compact single-line error label for table/list rows.
 */
export function formatInlineLogError(err: NormalizedLogError | undefined): string {
  if (!err) {
    return '';
  }
  if (err.name && err.message) {
    return `${err.name}: ${err.message}`;
  }
  return err.message ?? err.name ?? err.code ?? '';
}

/**
 * Circular-safe JSON.stringify helper for log inspection panels.
 */
export function safeJsonStringify(value: unknown, space = 2): string {
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(
      value,
      (_key, val: unknown) => {
        if (val && typeof val === 'object') {
          if (seen.has(val)) {
            return '[Circular]';
          }
          seen.add(val);
        }
        return val;
      },
      space,
    );
  } catch (err) {
    return JSON.stringify({
      error: 'Could not serialize log record',
      detail: err instanceof Error ? err.message : String(err),
    });
  }
}

export interface RelativeDeltaResult {
  ms: number;
  label: string;
  isAnchor: boolean;
}

/**
 * Compute relative delta label for chronological mini-trace rows (`-18 ms`, `0 ms`, `+1.4 s`).
 */
export function formatRelativeDeltaMs(anchorTime: string, targetTime: string): RelativeDeltaResult {
  const anchorMs = new Date(anchorTime).getTime();
  const targetMs = new Date(targetTime).getTime();
  if (Number.isNaN(anchorMs) || Number.isNaN(targetMs)) {
    return { ms: 0, label: '—', isAnchor: false };
  }
  const delta = targetMs - anchorMs;
  if (delta === 0) {
    return { ms: 0, label: '0 ms', isAnchor: true };
  }
  const sign = delta > 0 ? '+' : '−';
  const abs = Math.abs(delta);
  if (abs < 1000) {
    return { ms: delta, label: `${sign}${abs} ms`, isAnchor: false };
  }
  if (abs < 60_000) {
    return { ms: delta, label: `${sign}${(abs / 1000).toFixed(2)} s`, isAnchor: false };
  }
  const mins = Math.floor(abs / 60_000);
  const secs = Math.round((abs % 60_000) / 1000);
  return { ms: delta, label: `${sign}${mins}m ${secs}s`, isAnchor: false };
}

/**
 * Merge anchor log with related logs into a chronological mini-trace sorted oldest → newest.
 */
export function buildMiniTrace<T extends { id?: string; time: string }>(
  anchor: T,
  related: readonly T[],
): Array<{ record: T; isAnchor: boolean; delta: RelativeDeltaResult }> {
  const merged: Array<{ record: T; isAnchor: boolean }> = [];
  const seenIds = new Set<string>();
  const add = (record: T, isAnchor: boolean) => {
    if (record.id) {
      if (seenIds.has(record.id)) {
        return;
      }
      seenIds.add(record.id);
    }
    merged.push({ record, isAnchor });
  };
  add(anchor, true);
  for (const item of related) {
    const isSame = Boolean(anchor.id && item.id && anchor.id === item.id);
    add(item, isSame);
  }
  merged.sort((a, b) => new Date(a.record.time).getTime() - new Date(b.record.time).getTime());
  return merged.map(({ record, isAnchor }) => ({
    record,
    isAnchor,
    delta: isAnchor
      ? { ms: 0, label: '0 ms', isAnchor: true }
      : formatRelativeDeltaMs(anchor.time, record.time),
  }));
}

export interface RelatedLogsClassification {
  mode: 'correlated' | 'surrounding';
  sharedService?: string;
}

type CorrelatableRecord = {
  serviceId?: unknown;
  traceId?: unknown;
  trace?: unknown;
  requestId?: unknown;
  executionId?: unknown;
  runId?: unknown;
  sessionId?: unknown;
};

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Honestly classify whether returned related entries share a correlation ID with the anchor
 * or represent a ±1 min same-service fallback window.
 */
export function classifyRelatedLogs(
  anchor: CorrelatableRecord,
  related: readonly CorrelatableRecord[],
): RelatedLogsClassification {
  const anchorTrace = nonEmptyString(anchor.traceId) ?? nonEmptyString(anchor.trace);
  const anchorRequest = nonEmptyString(anchor.requestId);
  const anchorExecution = nonEmptyString(anchor.executionId);
  const anchorSession = nonEmptyString(anchor.sessionId);

  // Match REST findRelatedLogs() keys only (never runId), and require EVERY returned entry
  // to share an ID with the anchor so a mixed fallback window is never mislabeled as correlated.
  const isCorrelated =
    related.length > 0 &&
    related.every((item) => {
      const itemTrace = nonEmptyString(item.traceId) ?? nonEmptyString(item.trace);
      return Boolean(
        (anchorTrace && itemTrace === anchorTrace) ||
          (anchorRequest && nonEmptyString(item.requestId) === anchorRequest) ||
          (anchorExecution && nonEmptyString(item.executionId) === anchorExecution) ||
          (anchorSession && nonEmptyString(item.sessionId) === anchorSession),
      );
    });

  const allServices = [anchor, ...related].map((item) => nonEmptyString(item.serviceId));
  const firstService = allServices[0];
  const sharedService =
    firstService && allServices.every((svc) => svc === firstService) ? firstService : undefined;

  return {
    mode: isCorrelated ? 'correlated' : 'surrounding',
    ...(sharedService ? { sharedService } : {}),
  };
}

export interface WindowedMiniTrace<T> {
  items: T[];
  hiddenBefore: number;
  hiddenAfter: number;
}

/**
 * Slice a chronological mini-trace to a centered window around the anchor entry so
 * `Current` is immediately visible without pushing the rest of the page off-screen.
 */
export function windowMiniTrace<T>(
  items: readonly T[],
  isAnchorFn: (item: T) => boolean,
  radius = 4,
): WindowedMiniTrace<T> {
  const windowSize = radius * 2 + 1;
  if (items.length <= windowSize) {
    return { items: [...items], hiddenBefore: 0, hiddenAfter: 0 };
  }
  const anchorIdx = items.findIndex(isAnchorFn);
  if (anchorIdx < 0) {
    const start = Math.max(0, items.length - windowSize);
    return {
      items: items.slice(start),
      hiddenBefore: start,
      hiddenAfter: 0,
    };
  }
  let start = Math.max(0, anchorIdx - radius);
  let end = start + windowSize;
  if (end > items.length) {
    end = items.length;
    start = Math.max(0, end - windowSize);
  }
  return {
    items: items.slice(start, end),
    hiddenBefore: start,
    hiddenAfter: items.length - end,
  };
}
