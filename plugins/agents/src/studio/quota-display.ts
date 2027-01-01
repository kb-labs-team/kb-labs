import type {
  CallerQuotaStatus,
  CallerQuotaStatusItem,
  ErrorEnvelope,
  ParentQuotaHealth,
  QuotaExceededDetails,
} from '@kb-labs/sdk';
import type { Turn } from '../contracts/index.js';

export interface StorageBreakdownPrefix {
  readonly prefix: string;
  readonly objectCount: number;
  readonly bytes: string;
}

export interface StorageBreakdownResponse {
  readonly projectId: string;
  readonly prefixes: StorageBreakdownPrefix[];
  readonly totalBytes: string;
  readonly canDeletePrefixes: boolean;
  readonly providerConfigured: boolean;
}

export interface StorageDeleteResponse {
  readonly projectId: string;
  readonly deletedPrefixes: string[];
  readonly reclaimedBytes: string;
  readonly providerConfigured: boolean;
}

export interface BoostRequestResponse {
  readonly request: {
    readonly requestId: string;
    readonly policyId: string;
    readonly status: string;
    readonly coalescedCount?: number;
  };
  readonly coalesced: boolean;
}

export interface QuotaExceededInfo {
  readonly envelope?: ErrorEnvelope;
  readonly details: Partial<QuotaExceededDetails> & { policyId?: string };
  readonly message?: string;
  readonly resumable: boolean;
  readonly isAncestorBottleneck: boolean;
  readonly isStorageHit: boolean;
  readonly parentHealth: ParentQuotaHealth;
  readonly policyId?: string;
}

const ANCESTOR_SCOPES = new Set(['installation', 'tenant', 'project_default', 'project']);
const OWN_SCOPES = new Set(['user', 'user_default', 'automation', 'app']);

export function isRuLocale(locale: string | undefined): boolean {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('ru');
}

export function formatParentHealthLabel(health: ParentQuotaHealth | undefined, locale: string): string {
  const ru = isRuLocale(locale);
  if (health === 'exhausted') {
    return ru ? 'исчерпан' : 'Exhausted';
  }
  if (health === 'approaching') {
    return ru ? 'приближается к лимиту' : 'Approaching limit';
  }
  return ru ? 'в норме' : 'Healthy';
}

export function isAncestorScope(scopeType: string | undefined): boolean {
  return typeof scopeType === 'string' && ANCESTOR_SCOPES.has(scopeType);
}

export function isOwnScope(scopeType: string | undefined): boolean {
  return typeof scopeType === 'string' && OWN_SCOPES.has(scopeType);
}

export function isStorageResource(resource: string | undefined, metric: string | undefined): boolean {
  return (
    resource === 'storage' ||
    metric === 'storage.stored_bytes' ||
    (typeof metric === 'string' && metric.startsWith('storage.'))
  );
}

function parseNonNegativeBigInt(raw: string | undefined): bigint | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  try {
    return BigInt(trimmed);
  } catch {
    return null;
  }
}

export function formatNanoUsd(raw: string | undefined, locale: string): string {
  const nano = parseNonNegativeBigInt(raw);
  if (nano === null) {
    return '—';
  }
  const NANO_PER_USD = 1_000_000_000n;
  const whole = nano / NANO_PER_USD;
  const frac = nano % NANO_PER_USD;
  const fracPadded = frac.toString().padStart(9, '0');
  const firstTwo = fracPadded.slice(0, 2);
  const needsMorePrecision = whole === 0n && frac > 0n && firstTwo === '00';
  const digits = needsMorePrecision
    ? fracPadded.slice(0, 4).replace(/0+$/, '') || '00'
    : firstTwo;
  const numFmt = new Intl.NumberFormat(locale, { useGrouping: true });
  const decSep = (1.1).toLocaleString(locale).includes(',') ? ',' : '.';
  return `$${numFmt.format(whole)}${decSep}${digits}`;
}

export function formatBytes(raw: string | undefined, locale: string): string {
  const bytes = parseNonNegativeBigInt(raw);
  if (bytes === null) {
    return '—';
  }
  const ru = isRuLocale(locale);
  const units = ru ? ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'] : ['B', 'KB', 'MB', 'GB', 'TB'];
  if (bytes < 1024n) {
    return `${new Intl.NumberFormat(locale).format(bytes)} ${units[0]}`;
  }
  let value = Number(bytes);
  let unitIdx = 0;
  while (value >= 1024 && unitIdx < units.length - 1) {
    value /= 1024;
    unitIdx += 1;
  }
  const formatted = new Intl.NumberFormat(locale, {
    maximumFractionDigits: value >= 100 ? 0 : value >= 10 ? 1 : 2,
    minimumFractionDigits: 0,
  }).format(value);
  return `${formatted} ${units[unitIdx]}`;
}

export function formatMetricValue(metric: string | undefined, raw: string | undefined, locale: string): string {
  if (metric === 'ai.cost_nano_usd') {
    return formatNanoUsd(raw, locale);
  }
  if (typeof metric === 'string' && metric.endsWith('_bytes')) {
    return formatBytes(raw, locale);
  }
  const count = parseNonNegativeBigInt(raw);
  if (count === null) {
    return raw ?? '—';
  }
  return new Intl.NumberFormat(locale).format(count);
}

export function formatResetTime(resetsAt: string | undefined, locale: string): string | null {
  if (!resetsAt || resetsAt === 'never') {
    return null;
  }
  const date = new Date(resetsAt);
  if (Number.isNaN(date.getTime())) {
    return resetsAt;
  }
  const localStr = new Intl.DateTimeFormat(locale, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
  const utcHours = String(date.getUTCHours()).padStart(2, '0');
  const utcMins = String(date.getUTCMinutes()).padStart(2, '0');
  return `${localStr} (${utcHours}:${utcMins} UTC)`;
}

export function selectApproachingOwnItem(
  status: CallerQuotaStatus | null | undefined,
): CallerQuotaStatusItem | null {
  if (!status || !Array.isArray(status.items)) {
    return null;
  }
  let highest: CallerQuotaStatusItem | null = null;
  for (const item of status.items) {
    if (!isOwnScope(item.scopeType)) {
      continue;
    }
    if (typeof item.percentUsed !== 'number' || !Number.isFinite(item.percentUsed) || item.percentUsed < 80) {
      continue;
    }
    if (!highest || item.percentUsed > highest.percentUsed) {
      highest = item;
    }
  }
  return highest;
}

export function formatResourceLabel(resource: string | undefined, metric: string | undefined, locale: string): string {
  const ru = isRuLocale(locale);
  if (metric === 'ai.cost_nano_usd') {
    return ru ? 'Бюджет ИИ' : 'AI budget';
  }
  if (isStorageResource(resource, metric)) {
    return ru ? 'Хранилище' : 'Storage';
  }
  switch (resource) {
    case 'llm':
      return 'LLM';
    case 'embeddings':
      return ru ? 'Эмбеддинги' : 'Embeddings';
    case 'vectorStore':
      return ru ? 'Векторное хранилище' : 'Vector store';
    case 'runtime.fs':
      return ru ? 'Файловая система' : 'Filesystem';
    case 'documentDatabase':
      return ru ? 'База документов' : 'Document database';
    case 'kvStore':
      return ru ? 'KV-хранилище' : 'KV store';
    case 'notifier':
      return ru ? 'Уведомления' : 'Notifications';
    case 'eventBus':
      return ru ? 'Шина событий' : 'Event bus';
    case 'cache':
      return ru ? 'Кэш' : 'Cache';
    default:
      return metric ?? resource ?? (ru ? 'Квота' : 'Quota');
  }
}

export function suggestBoostDeltaCanonical(info: QuotaExceededInfo): string {
  if (info.details.metric === 'ai.cost_nano_usd') {
    const limit = !info.isAncestorBottleneck ? parseNonNegativeBigInt(info.details.effectiveLimit) : null;
    if (limit !== null && limit >= 2n) {
      return (limit / 2n).toString();
    }
    // Default temporary boost: $5.00 in nano-USD
    return '5000000000';
  }
  if (info.isStorageHit) {
    const limit = !info.isAncestorBottleneck ? parseNonNegativeBigInt(info.details.effectiveLimit) : null;
    if (limit !== null && limit >= 2n) {
      return (limit / 2n).toString();
    }
    // Default storage boost: 100 MB
    return String(100 * 1024 * 1024);
  }
  const limit = !info.isAncestorBottleneck ? parseNonNegativeBigInt(info.details.effectiveLimit) : null;
  if (limit !== null && limit >= 2n) {
    return (limit / 2n).toString();
  }
  return '1000';
}

export function isForbiddenApiError(error: unknown): boolean {
  if (!error) {
    return false;
  }
  if (typeof error === 'object' && error !== null && 'status' in error && (error as { status?: unknown }).status === 403) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\b403\b|forbidden|permission[_ ]denied/i.test(message);
}

export function extractQuotaExceededInfo(turn: Turn): QuotaExceededInfo | null {
  const meta = turn.metadata;
  const envelope = meta?.errorEnvelope;
  const isQuotaStop =
    meta?.stopReasonCode === 'quota_exceeded' ||
    envelope?.code === 'KB_QUOTA_EXCEEDED' ||
    turn.error?.code === 'KB_QUOTA_EXCEEDED';

  if (!isQuotaStop) {
    return null;
  }

  const rawDetails =
    envelope?.details && typeof envelope.details === 'object'
      ? (envelope.details as Record<string, unknown>)
      : turn.error?.details && typeof turn.error.details === 'object'
        ? (turn.error.details as Record<string, unknown>)
        : {};

  const details: Partial<QuotaExceededDetails> & { policyId?: string } = {
    scopeType: typeof rawDetails.scopeType === 'string' ? (rawDetails.scopeType as QuotaExceededDetails['scopeType']) : undefined,
    scopeId: typeof rawDetails.scopeId === 'string' ? rawDetails.scopeId : undefined,
    resource: typeof rawDetails.resource === 'string' ? (rawDetails.resource as QuotaExceededDetails['resource']) : undefined,
    metric: typeof rawDetails.metric === 'string' ? (rawDetails.metric as QuotaExceededDetails['metric']) : undefined,
    window: typeof rawDetails.window === 'string' ? (rawDetails.window as QuotaExceededDetails['window']) : undefined,
    effectiveLimit: typeof rawDetails.effectiveLimit === 'string' ? rawDetails.effectiveLimit : undefined,
    settled: typeof rawDetails.settled === 'string' ? rawDetails.settled : undefined,
    held: typeof rawDetails.held === 'string' ? rawDetails.held : undefined,
    available: typeof rawDetails.available === 'string' ? rawDetails.available : undefined,
    resetsAt: typeof rawDetails.resetsAt === 'string' ? rawDetails.resetsAt : undefined,
    parentHealth:
      rawDetails.parentHealth === 'healthy' ||
      rawDetails.parentHealth === 'approaching' ||
      rawDetails.parentHealth === 'exhausted'
        ? rawDetails.parentHealth
        : undefined,
    policyId: typeof rawDetails.policyId === 'string' ? rawDetails.policyId : undefined,
  };

  const hasOwnNumbers =
    details.effectiveLimit !== undefined ||
    details.settled !== undefined ||
    details.held !== undefined ||
    details.available !== undefined;

  const isAncestorBottleneck =
    isAncestorScope(details.scopeType) ||
    (!hasOwnNumbers && (details.parentHealth === 'exhausted' || !isOwnScope(details.scopeType)));

  const parentHealth: ParentQuotaHealth =
    details.parentHealth ?? (isAncestorBottleneck ? 'exhausted' : 'healthy');

  return {
    envelope,
    details,
    message: envelope?.message ?? turn.error?.message,
    resumable: meta?.resumable === true,
    isAncestorBottleneck,
    isStorageHit: isStorageResource(details.resource, details.metric),
    parentHealth,
    policyId: details.policyId,
  };
}
