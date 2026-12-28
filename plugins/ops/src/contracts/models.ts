import type { BaseDocument } from '@kb-labs/sdk';

export const COLLECTIONS = {
  snapshots: 'snapshots',
  bucketSamples: 'bucket_samples',
  incidents: 'incidents',
  eventOutbox: 'domain_event_outbox',
} as const;

export type OverallStatus = 'ok' | 'degraded' | 'critical';
export type Severity = 'info' | 'warn' | 'critical';
export type SourceKind = 'ssh' | 's3' | 'https';

export interface SourceStatus {
  source: SourceKind;
  targetId: string;
  status: 'ok' | 'error';
  checkedAt: string;
  durationMs?: number;
  error?: string;
}

export interface ContainerHealthLog {
  exitCode: number;
  output: string;
  start?: string;
  end?: string;
}

export interface ContainerInfo {
  name: string;
  runtime: 'root' | 'rootless';
  ownerUser?: string;
  state: string;
  status: string;
  health: 'healthy' | 'unhealthy' | 'starting' | 'none';
  healthLogs: ContainerHealthLog[];
  restartCount: number;
  oomKilled: boolean;
  exitCode: number;
  startedAt?: string;
  image: string;
  imageDigest?: string;
  cpuPct?: number;
  memUsageBytes?: number;
  memLimitBytes?: number;
  memPct?: number;
  netRxBytes?: number;
  netTxBytes?: number;
  pids?: number;
}

export interface CpuMetrics {
  cores: number;
  load1: number;
  load5: number;
  load15: number;
  userPct?: number;
  sysPct?: number;
  iowaitPct?: number;
  stealPct?: number;
  idlePct?: number;
}

export interface MemoryMetrics {
  totalBytes: number;
  availableBytes: number;
  usedBytes: number;
  usedPct: number;
  cachedBytes?: number;
  swapTotalBytes?: number;
  swapFreeBytes?: number;
}

export interface DiskMetrics {
  mount: string;
  totalBytes: number;
  usedBytes: number;
  usedPct: number;
  inodesTotal?: number;
  inodesUsed?: number;
  inodesPct?: number;
}

export interface DockerDfMetrics {
  imagesBytes: number;
  containersBytes: number;
  volumesBytes: number;
  buildCacheBytes: number;
  reclaimableBytes: number;
}

export interface VolumeUsage {
  path: string;
  bytes: number;
}

export interface TopProcess {
  name: string;
  cpuPct: number;
  memPct: number;
}

export interface SystemdUnitStatus {
  unit: string;
  activeState: string;
  subState: string;
  result?: string;
}

export interface ResticSnapshot {
  shortId: string;
  time: string;
  tags?: string[];
  hostname?: string;
}

export interface BackupStatus {
  service: string;
  activeState: string;
  subState: string;
  result?: string;
  lastStartAt?: string;
  lastExitAt?: string;
  exitCode?: number;
  journalTail: string[];
  resticSnapshots: ResticSnapshot[];
}

export interface TlsCertInfo {
  name: string;
  notAfter: string;
  daysRemaining: number;
}

export interface HostSnapshot {
  id: string;
  hostId: string;
  label?: string;
  collectedAt: string;
  sourceStatus: SourceStatus;
  collectionPartial?: boolean;
  hostname?: string;
  uptimeSec?: number;
  cpu: CpuMetrics;
  memory: MemoryMetrics;
  disk: DiskMetrics;
  rebootRequired?: boolean;
  containers: ContainerInfo[];
  dockerDf?: DockerDfMetrics;
  volumes: VolumeUsage[];
  topProcesses?: TopProcess[];
  systemd: SystemdUnitStatus[];
  backup?: BackupStatus;
  certs?: TlsCertInfo[];
  endpointProbes?: EndpointProbe[];
}

export interface HostSnapshotDoc extends HostSnapshot, BaseDocument {}

export interface BucketSample {
  id: string;
  bucketId: string;
  label?: string;
  collectedAt: string;
  sourceStatus: SourceStatus;
  usedBytes: number;
  objectCount: number;
  multipartUploads: number;
  multipartBytes: number;
  versioning: string;
  quotaBytes?: number;
  quotaPct?: number;
  thresholdState: 'ok' | 'warn' | 'critical';
}

export interface BucketSampleDoc extends BucketSample, BaseDocument {}

export interface BucketForecast {
  bytesPerDay: number;
  mbPerDay: number;
  daysToQuota: number | null;
  sampleCount: number;
  spanHours: number;
}

export interface EndpointProbe {
  id: string;
  endpointId: string;
  label?: string;
  url: string;
  checkedAt: string;
  sourceStatus: SourceStatus;
  ok: boolean;
  statusCode?: number;
  expectedStatus: number[];
  latencyMs?: number;
  tlsNotAfter?: string;
  tlsDaysRemaining?: number;
  tlsError?: string;
  error?: string;
}

export interface OpsAnomaly {
  entityId: string;
  severity: Severity;
  kind: string;
  summary: string;
  evidence: Record<string, unknown>;
  nextTools: string[];
}

export interface OpsIncident extends BaseDocument {
  entityId: string;
  severity: Severity;
  kind: string;
  summary: string;
  evidence: Record<string, unknown>;
  nextTools: string[];
  status: 'open' | 'resolved';
  openedAt: string;
  lastSeenAt: string;
  resolvedAt?: string;
}

export interface OpsStatusSummary {
  overall: OverallStatus;
  checkedAt: string;
  freshnessSec: number | null;
  sourceStatus: {
    ssh: SourceStatus[];
    s3: SourceStatus[];
    https: SourceStatus[];
  };
  hosts: Array<{
    id: string;
    label?: string;
    status: OverallStatus;
    cpuLoad1: number;
    cores: number;
    memUsedPct: number;
    diskUsedPct: number;
    containersTotal: number;
    containersHealthy: number;
    restartsTotal: number;
  }>;
  buckets: Array<{
    id: string;
    label?: string;
    usedBytes: number;
    quotaBytes?: number;
    quotaPct?: number;
    thresholdState: 'ok' | 'warn' | 'critical';
    daysToQuota?: number | null;
    multipartUploads: number;
  }>;
  endpoints: Array<{
    id: string;
    label?: string;
    url: string;
    ok: boolean;
    statusCode?: number;
    latencyMs?: number;
    tlsDaysRemaining?: number;
  }>;
  activeIncidentCount: number;
  anomalies: OpsAnomaly[];
}

export interface ContainerDiffEntry {
  name: string;
  fromState?: string;
  toState?: string;
  restartDelta: number;
  imageDigestChanged: boolean;
  fromDigest?: string;
  toDigest?: string;
}

export interface OpsDiff {
  hostId: string;
  fromAt: string;
  toAt: string;
  containers: {
    added: string[];
    removed: string[];
    changed: ContainerDiffEntry[];
  };
  host: {
    diskDeltaPct: number;
    memDeltaPct: number;
    load1Delta: number;
  };
  volumes: Array<{
    path: string;
    fromBytes: number;
    toBytes: number;
    deltaBytes: number;
  }>;
  buckets: Array<{
    bucketId: string;
    fromBytes: number;
    toBytes: number;
    deltaBytes: number;
  }>;
}

export interface OpsOverviewResponse {
  overall: OverallStatus;
  checkedAt: string;
  freshnessSec: number | null;
  sourceStatus: OpsStatusSummary['sourceStatus'];
  hosts: HostSnapshot[];
  hostHistory: HostSnapshot[];
  buckets: Array<BucketSample & { forecast: BucketForecast | null }>;
  bucketHistory: BucketSample[];
  endpoints: EndpointProbe[];
  containers: {
    total: number;
    running: number;
    healthy: number;
    unhealthy: number;
    missing: number;
    restartsTotal: number;
  };
  incidents: OpsIncident[];
  anomalies: OpsAnomaly[];
}

export interface OpsAttentionResponse {
  overall: OverallStatus;
  activeIncidents: number;
  criticalCount: number;
  warnCount: number;
  label: string | null;
}

export const entityId = {
  container: (hostId: string, name: string) => `container:${hostId}:${name}`,
  host: (hostId: string, metric: string) => `host:${hostId}:${metric}`,
  unit: (hostId: string, unit: string) => `unit:${hostId}:${unit}`,
  backup: (hostId: string, service: string) => `backup:${hostId}:${service}`,
  bucket: (bucketId: string) => `bucket:${bucketId}`,
  endpoint: (id: string) => `endpoint:${id}`,
  tls: (id: string) => `tls:${id}`,
  source: (kind: SourceKind, targetId: string) => `source:${kind}:${targetId}`,
} as const;
