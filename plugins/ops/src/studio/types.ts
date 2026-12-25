export interface ContainerRow {
  hostId: string;
  hostLabel?: string;
  collectedAt: string;
  name: string;
  runtime: 'root' | 'rootless';
  ownerUser?: string;
  state: string;
  status: string;
  health: 'healthy' | 'unhealthy' | 'starting' | 'none';
  restartCount: number;
  oomKilled: boolean;
  exitCode: number;
  image: string;
  imageDigest?: string;
  cpuPct?: number;
  memUsageBytes?: number;
  memLimitBytes?: number;
  memPct?: number;
}

export interface SystemdUnitRow {
  unit: string;
  activeState: string;
  subState: string;
  result?: string;
}

export interface HostCertItem {
  name: string;
  notAfter: string;
  daysRemaining: number;
}

export interface HostCertRow extends HostCertItem {
  hostId: string;
  hostLabel: string;
}

export interface DockerDfSummary {
  imagesBytes: number;
  containersBytes: number;
  volumesBytes: number;
  buildCacheBytes: number;
  reclaimableBytes: number;
}

export interface HostSummary {
  id: string;
  hostId: string;
  label?: string;
  hostname?: string;
  uptimeSec?: number;
  collectedAt: string;
  sourceStatus: { source: string; targetId: string; status: 'ok' | 'error'; error?: string };
  cpu: { cores: number; load1: number; load5: number; load15: number; iowaitPct?: number; stealPct?: number };
  memory: { totalBytes: number; availableBytes: number; usedBytes: number; usedPct: number };
  disk: { mount: string; totalBytes: number; usedBytes: number; usedPct: number; inodesPct?: number };
  containers: ContainerRow[];
  systemd?: SystemdUnitRow[];
  certs?: HostCertItem[];
  backup?: BackupsPayload['hosts'][number]['backup'];
  dockerDf?: DockerDfSummary;
  rebootRequired?: boolean;
}

export interface BucketSummary {
  id: string;
  bucketId: string;
  label?: string;
  collectedAt: string;
  usedBytes: number;
  objectCount: number;
  multipartUploads: number;
  multipartBytes: number;
  versioning: string;
  quotaBytes?: number;
  quotaPct?: number;
  thresholdState: 'ok' | 'warn' | 'critical';
  forecast: {
    bytesPerDay: number;
    mbPerDay: number;
    daysToQuota: number | null;
  } | null;
}

export interface EndpointSummary {
  id: string;
  endpointId: string;
  label?: string;
  url: string;
  checkedAt: string;
  ok: boolean;
  statusCode?: number;
  expectedStatus: number[];
  latencyMs?: number;
  tlsNotAfter?: string;
  tlsDaysRemaining?: number;
  tlsError?: string;
  error?: string;
}

export interface IncidentRow {
  id: string;
  entityId: string;
  severity: 'info' | 'warn' | 'critical';
  kind: string;
  summary: string;
  status: 'open' | 'resolved';
  openedAt: string;
  lastSeenAt: string;
  resolvedAt?: string;
}

export interface OverviewPayload {
  overall: 'ok' | 'degraded' | 'critical';
  checkedAt: string;
  freshnessSec: number | null;
  hosts: HostSummary[];
  hostHistory: HostSummary[];
  buckets: BucketSummary[];
  bucketHistory: BucketSummary[];
  endpoints: EndpointSummary[];
  containers: {
    total: number;
    running: number;
    healthy: number;
    unhealthy: number;
    missing: number;
    restartsTotal: number;
  };
  incidents: IncidentRow[];
}

export interface BackupsPayload {
  hosts: Array<{
    hostId: string;
    label?: string;
    collectedAt: string | null;
    backup: {
      service: string;
      activeState: string;
      subState: string;
      result?: string;
      lastStartAt?: string;
      lastExitAt?: string;
      exitCode?: number;
      journalTail: string[];
      resticSnapshots: Array<{ shortId: string; time: string; tags?: string[]; hostname?: string }>;
    } | null;
  }>;
  buckets: BucketSummary[];
}

export function formatBytes(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes)) { return '—'; }
  if (bytes >= 1_000_000_000) { return `${(bytes / 1_000_000_000).toFixed(2)} GB`; }
  if (bytes >= 1_000_000) { return `${(bytes / 1_000_000).toFixed(1)} MB`; }
  if (bytes >= 1_000) { return `${(bytes / 1_000).toFixed(0)} KB`; }
  return `${bytes} B`;
}

export type OpsTranslateFn = (
  key: string,
  params?: Record<string, string | number>,
  fallback?: string,
) => string;

export function formatRelativeTime(iso: string | null | undefined, t?: OpsTranslateFn): string {
  if (!iso) { return '—'; }
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) { return '—'; }
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 60) { return t ? t('time.justNow', undefined, 'just now') : 'just now'; }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) { return t ? t('time.minutesAgo', { count: diffMin }, `${diffMin}m ago`) : `${diffMin}m ago`; }
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) { return t ? t('time.hoursAgo', { count: diffHours }, `${diffHours}h ago`) : `${diffHours}h ago`; }
  const diffDays = Math.floor(diffHours / 24);
  return t ? t('time.daysAgo', { count: diffDays }, `${diffDays}d ago`) : `${diffDays}d ago`;
}

const SHORT_DATE_TIME_FORMATS = new Map<string, Intl.DateTimeFormat>();
const SHORT_DATE_FORMATS = new Map<string, Intl.DateTimeFormat>();

function getShortDateTimeFormat(locale?: string): Intl.DateTimeFormat {
  const tag = locale === 'ru' ? 'ru-RU' : 'en-US';
  let fmt = SHORT_DATE_TIME_FORMATS.get(tag);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(tag, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    SHORT_DATE_TIME_FORMATS.set(tag, fmt);
  }
  return fmt;
}

function getShortDateFormat(locale?: string): Intl.DateTimeFormat {
  const tag = locale === 'ru' ? 'ru-RU' : 'en-US';
  let fmt = SHORT_DATE_FORMATS.get(tag);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat(tag, {
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    });
    SHORT_DATE_FORMATS.set(tag, fmt);
  }
  return fmt;
}

export function formatShortDateTime(iso: string | null | undefined, locale?: string): string {
  if (!iso) { return '—'; }
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) { return '—'; }
  return getShortDateTimeFormat(locale).format(new Date(ts));
}

export function formatShortDate(iso: string | null | undefined, locale?: string): string {
  if (!iso) { return '—'; }
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) { return '—'; }
  return getShortDateFormat(locale).format(new Date(ts));
}

export function formatUptime(seconds: number | undefined, t?: OpsTranslateFn): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) { return '—'; }
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  if (days > 0) {
    return t ? t('time.uptimeDaysHours', { days, hours }, `${days}d ${hours}h`) : `${days}d ${hours}h`;
  }
  if (hours > 0) {
    return t ? t('time.uptimeHoursMinutes', { hours, minutes }, `${hours}h ${minutes}m`) : `${hours}h ${minutes}m`;
  }
  return t ? t('time.uptimeMinutes', { minutes }, `${minutes}m`) : `${minutes}m`;
}

export function formatDaysToQuota(
  days: number | null | undefined,
  t?: OpsTranslateFn,
): { value: string; stable: boolean } | null {
  if (days === null || days === undefined || !Number.isFinite(days)) { return null; }
  if (days > 3650) {
    return {
      value: t ? t('common.moreThanTenYears', undefined, '>10y') : '>10y',
      stable: true,
    };
  }
  return {
    value: `~${t ? t('common.daysShort', { count: days }, `${days}d`) : `${days}d`}`,
    stable: false,
  };
}

export function buildThrottledTickSet(labels: string[], maxTicks = 5): Set<string> {
  const unique: string[] = [];
  for (const label of labels) {
    if (unique[unique.length - 1] !== label) {
      unique.push(label);
    }
  }
  if (unique.length <= maxTicks) {
    return new Set(unique);
  }
  const result = new Set<string>();
  const lastIdx = unique.length - 1;
  const slots = Math.max(2, maxTicks) - 1;
  for (let i = 0; i <= slots; i++) {
    const idx = Math.round((i / slots) * lastIdx);
    const label = unique[idx];
    if (label !== undefined) {
      result.add(label);
    }
  }
  return result;
}

export function formatEntityLabel(entityId: string): { scope: string; name: string } {
  const parts = entityId.split(':');
  if (parts.length >= 3 && parts[0] === 'source') {
    return { scope: parts[1] ?? '', name: parts.slice(2).join(':') };
  }
  if (parts.length >= 3) {
    return { scope: parts[0] ?? '', name: `${parts[1]} / ${parts.slice(2).join(':')}` };
  }
  if (parts.length === 2) {
    return { scope: parts[0] ?? '', name: parts[1] ?? entityId };
  }
  return { scope: '', name: entityId };
}
