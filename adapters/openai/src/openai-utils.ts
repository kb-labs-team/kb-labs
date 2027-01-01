/**
 * @module @kb-labs/adapters-openai/openai-utils
 * Shared usage cost parsing and zero-liability upstream error annotation helpers.
 */

const EXACT_COST_USD_RE = /^\d+(?:\.\d{1,15})?$/;
const ZERO_LIABILITY_HTTP_STATUSES = new Set([400, 401, 403, 404, 429, 503]);
const ZERO_LIABILITY_NETWORK_CODES = new Set(["ECONNREFUSED", "ENOTFOUND"]);

export function asNonNegativeFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

export function extractCostUsd(raw: unknown): { costUsdString?: string; costUsdNumber?: number } {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!EXACT_COST_USD_RE.test(trimmed)) {
      return {};
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return {};
    }
    return { costUsdString: trimmed, costUsdNumber: parsed };
  }
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    const asString = raw.toString();
    return EXACT_COST_USD_RE.test(asString)
      ? { costUsdString: asString, costUsdNumber: raw }
      : { costUsdNumber: raw };
  }
  return {};
}

export function isZeroLiabilityUpstreamError(error: unknown, postWrite = false): boolean {
  if (postWrite || !error || typeof error !== "object") {
    return false;
  }
  const record = error as {
    status?: unknown;
    statusCode?: unknown;
    code?: unknown;
    postWrite?: unknown;
    zeroLiabilityConfirmed?: unknown;
    response?: { status?: unknown };
    cause?: { code?: unknown };
  };
  if (record.postWrite === true) {
    return false;
  }
  const code = typeof record.code === "string"
    ? record.code.toUpperCase()
    : typeof record.cause?.code === "string"
      ? record.cause.code.toUpperCase()
      : undefined;
  if (code?.startsWith("KB_QUOTA_")) {
    return false;
  }
  const status = typeof record.status === "number"
    ? record.status
    : typeof record.statusCode === "number"
      ? record.statusCode
      : typeof record.response?.status === "number"
        ? record.response.status
        : undefined;
  if (status !== undefined) {
    return ZERO_LIABILITY_HTTP_STATUSES.has(status);
  }
  if (code !== undefined && ZERO_LIABILITY_NETWORK_CODES.has(code)) {
    return true;
  }
  return record.zeroLiabilityConfirmed === true;
}

export function annotateUpstreamError(error: unknown, postWrite = false): {
  error: unknown;
  zeroLiabilityConfirmed: boolean;
} {
  const zeroLiabilityConfirmed = isZeroLiabilityUpstreamError(error, postWrite);
  if (zeroLiabilityConfirmed && error && typeof error === "object") {
    const target = error as { zeroLiabilityConfirmed?: boolean };
    if (target.zeroLiabilityConfirmed !== true) {
      try {
        target.zeroLiabilityConfirmed = true;
      } catch {
        // Error object may be frozen; leave it unmodified.
      }
    }
  }
  return { error, zeroLiabilityConfirmed };
}
