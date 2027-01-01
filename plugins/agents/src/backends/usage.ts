/** Provider counters. Missing values are never inferred from price or context size. */
export interface VendorUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedInputTokens?: number;
}

export function vendorUsage(raw: unknown): VendorUsage {
  const values = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const inputTokens = count(values.inputTokens);
  const outputTokens = count(values.outputTokens);
  const cached = count(values.cachedInputTokens);
  const cachedInputTokens = cached !== undefined && inputTokens !== undefined && cached <= inputTokens
    ? cached : undefined;
  return { inputTokens, outputTokens, cachedInputTokens };
}

/** A missing resume baseline cannot be replaced by zero. A reset invalidates that sample. */
export function turnDelta(current: VendorUsage, previous: VendorUsage): VendorUsage {
  const before = vendorUsage(previous);
  for (const key of ['inputTokens', 'outputTokens', 'cachedInputTokens'] as const) {
    const start = before[key];
    const end = current[key];
    if (start !== undefined && end !== undefined && end < start) { return {}; }
  }
  const delta = (key: keyof VendorUsage) => {
    const start = before[key];
    const end = current[key];
    return start === undefined || end === undefined ? undefined : end - start;
  };
  return vendorUsage({ inputTokens: delta('inputTokens'), outputTokens: delta('outputTokens'),
    cachedInputTokens: delta('cachedInputTokens') });
}
