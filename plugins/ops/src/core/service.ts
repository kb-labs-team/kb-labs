import { useActivity, type PluginContextV3 } from '@kb-labs/sdk';
import type { CliOverrides, OpsConfig } from '../contracts/config.js';
import { OpsError } from '../contracts/errors.js';
import type {
  BucketForecast,
  BucketSample,
  ContainerInfo,
  EndpointProbe,
  HostSnapshot,
  OpsAttentionResponse,
  OpsDiff,
  OpsOverviewResponse,
  OpsStatusSummary,
  OverallStatus,
} from '../contracts/models.js';
import { loadOpsConfig, selectBuckets, selectHosts } from './config-loader.js';
import {
  getBucketHistory,
  getLatestSnapshotForHost,
  getOpsDb,
  getSnapshotHistory,
  listIncidents,
  pruneOlderThan,
  saveBucketSample,
  saveSnapshot,
} from './db.js';
import {
  computeBucketForecast,
  computeDiff,
  evaluateAnomalies,
  overallFromAnomalies,
  reconcileIncidentsAndNotify,
} from './diagnostics.js';
import { probeEndpoint } from './endpoint-collector.js';
import { collectHostSnapshot, fetchContainerLogs, type ContainerLogsResult } from './ssh-collector.js';

export function parseDurationMs(since?: string, defaultHours = 24): number {
  if (!since) { return defaultHours * 3_600_000; }
  const m = since.match(/^(\d+)([mhd])$/);
  if (!m) {
    const parsed = Date.parse(since);
    if (!Number.isNaN(parsed)) {
      return Math.max(0, Date.now() - parsed);
    }
    return defaultHours * 3_600_000;
  }
  const value = Number(m[1]);
  const unit = m[2];
  if (unit === 'm') { return value * 60_000; }
  if (unit === 'h') { return value * 3_600_000; }
  return value * 86_400_000;
}

function getDeps(ctx: PluginContextV3) {
  return {
    shellExec: ctx.api.shell.exec.bind(ctx.api.shell),
    fetch: ctx.runtime.fetch.bind(ctx.runtime),
  };
}

function getNotificationSink(ctx: PluginContextV3) {
  const activity = (() => {
    try { return useActivity(); } catch { return undefined; }
  })();
  return {
    notify: ctx.platform.notifier ? ctx.platform.notifier.notify.bind(ctx.platform.notifier) : undefined,
    publishEvent: activity ? activity.publishEvent.bind(activity) : undefined,
  };
}

function belongsToHost(entityId: string, hostId: string): boolean {
  return (
    entityId === `source:ssh:${hostId}` ||
    entityId.startsWith(`host:${hostId}:`) ||
    entityId.startsWith(`container:${hostId}:`) ||
    entityId.startsWith(`unit:${hostId}:`) ||
    entityId.startsWith(`backup:${hostId}:`)
  );
}

async function loadLatestState(cfg: OpsConfig, hostId?: string) {
  const docs = await getOpsDb();
  const hosts = hostId ? selectHosts(cfg, hostId) : cfg.hosts;
  const hostSnapshots: HostSnapshot[] = [];
  const previousSnapshots: HostSnapshot[] = [];
  for (const h of hosts) {
    const recent = await getSnapshotHistory(docs, { hostId: h.id, limit: 2 });
    if (recent[0]) { hostSnapshots.push(recent[0]); }
    if (recent[1]) { previousSnapshots.push(recent[1]); }
  }
  const bucketSamples: BucketSample[] = [];
  const bucketHistory = new Map<string, BucketSample[]>();
  for (const b of cfg.buckets) {
    const rows = await getBucketHistory(docs, { bucketId: b.id, limit: 100 });
    bucketHistory.set(b.id, rows);
    if (rows[0]) { bucketSamples.push(rows[0]); }
  }
  const endpointProbes: EndpointProbe[] = [];
  for (const snap of hostSnapshots) {
    if (snap.endpointProbes) {
      endpointProbes.push(...snap.endpointProbes);
    }
  }
  const dedupedEndpoints = new Map<string, EndpointProbe>();
  for (const ep of endpointProbes) {
    const prev = dedupedEndpoints.get(ep.endpointId);
    if (!prev || ep.checkedAt > prev.checkedAt) {
      dedupedEndpoints.set(ep.endpointId, ep);
    }
  }
  return {
    docs,
    hostSnapshots,
    previousSnapshots,
    bucketSamples,
    bucketHistory,
    endpointProbes: [...dedupedEndpoints.values()],
  };
}

export interface CollectOptions {
  mode: 'fast' | 'slow';
  hostId?: string;
  overrides?: CliOverrides;
  now?: Date;
}

export async function collectAll(ctx: PluginContextV3, opts: CollectOptions) {
  const cfg = await loadOpsConfig();
  const docs = await getOpsDb();
  const deps = getDeps(ctx);
  const now = opts.now ?? new Date();
  const hosts = selectHosts(cfg, opts.hostId);

  const previousSnapshots: HostSnapshot[] = [];
  for (const h of hosts) {
    const prev = await getLatestSnapshotForHost(docs, h.id);
    if (prev) { previousSnapshots.push(prev); }
  }

  const endpointProbes: EndpointProbe[] = [];
  for (const ep of cfg.endpoints) {
    endpointProbes.push(await probeEndpoint(deps, ep, now));
  }

  const hostSnapshots: HostSnapshot[] = [];
  for (let i = 0; i < hosts.length; i++) {
    const h = hosts[i]!;
    const snap = await collectHostSnapshot(deps, h, {
      includeRestic: opts.mode === 'slow',
      overrides: opts.overrides,
      now,
    });
    if (i === 0 && endpointProbes.length > 0) {
      snap.endpointProbes = endpointProbes;
    }
    const saved = await saveSnapshot(docs, snap);
    hostSnapshots.push(saved);
  }

  const bucketSamples: BucketSample[] = [];
  const bucketHistory = new Map<string, BucketSample[]>();
  const { collectBucketSample } = await import('./s3-collector.js');

  for (const b of cfg.buckets) {
    if (opts.mode === 'slow') {
      const sample = await collectBucketSample(deps, b, now);
      const saved = await saveBucketSample(docs, sample);
      bucketSamples.push(saved);
    }
    const hist = await getBucketHistory(docs, { bucketId: b.id, limit: 100 });
    bucketHistory.set(b.id, hist);
    if (opts.mode === 'fast' && hist[0]) {
      bucketSamples.push(hist[0]);
    }
  }

  if (opts.mode === 'slow') {
    const cutoff = new Date(now.getTime() - cfg.schedule.retentionDays * 86_400_000).toISOString();
    await pruneOlderThan(docs, cutoff);
  }

  const anomalies = evaluateAnomalies({
    config: cfg,
    hostSnapshots,
    previousSnapshots,
    bucketSamples,
    bucketHistory,
    endpointProbes,
    now,
  });

  const sink = getNotificationSink(ctx);
  const scope = opts.hostId ? { hostIds: new Set(hosts.map((h) => h.id)) } : undefined;
  const reconciled = await reconcileIncidentsAndNotify(anomalies, docs, sink, now, scope);
  const overall = overallFromAnomalies(anomalies);

  return {
    ok: true,
    mode: opts.mode,
    overall,
    checkedAt: now.toISOString(),
    hostsCollected: hostSnapshots.length,
    bucketsCollected: opts.mode === 'slow' ? bucketSamples.length : 0,
    endpointsProbed: endpointProbes.length,
    anomalies,
    incidents: reconciled,
  };
}

export async function getStatus(
  ctx: PluginContextV3,
  opts: { hostId?: string; fresh?: boolean; overrides?: CliOverrides } = {},
): Promise<OpsStatusSummary> {
  if (opts.fresh) {
    await collectAll(ctx, { mode: 'fast', hostId: opts.hostId, overrides: opts.overrides });
  }
  const cfg = await loadOpsConfig();
  const state = await loadLatestState(cfg, opts.hostId);
  const anomalies = evaluateAnomalies({
    config: cfg,
    hostSnapshots: state.hostSnapshots,
    previousSnapshots: state.previousSnapshots,
    bucketSamples: state.bucketSamples,
    bucketHistory: state.bucketHistory,
    endpointProbes: state.endpointProbes,
  });
  const overall = overallFromAnomalies(anomalies);
  const timestamps = [
    ...state.hostSnapshots.map((s) => Date.parse(s.collectedAt)),
    ...state.bucketSamples.map((b) => Date.parse(b.collectedAt)),
  ].filter((t) => !Number.isNaN(t));
  const latestMs = timestamps.length > 0 ? Math.max(...timestamps) : null;
  const freshnessSec = latestMs !== null ? Math.max(0, Math.round((Date.now() - latestMs) / 1000)) : null;

  return {
    overall,
    checkedAt: new Date().toISOString(),
    freshnessSec,
    sourceStatus: {
      ssh: state.hostSnapshots.map((s) => s.sourceStatus),
      s3: state.bucketSamples.map((b) => b.sourceStatus),
      https: state.endpointProbes.map((e) => e.sourceStatus),
    },
    hosts: state.hostSnapshots.map((s) => {
      const hostAnomalies = anomalies.filter((a) => belongsToHost(a.entityId, s.hostId));
      const status: OverallStatus = overallFromAnomalies(hostAnomalies);
      return {
        id: s.hostId,
        label: s.label,
        status,
        cpuLoad1: s.cpu.load1,
        cores: s.cpu.cores,
        memUsedPct: s.memory.usedPct,
        diskUsedPct: s.disk.usedPct,
        containersTotal: s.containers.length,
        containersHealthy: s.containers.filter((c) => c.state === 'running' && (c.health === 'healthy' || c.health === 'none')).length,
        restartsTotal: s.containers.reduce((acc, c) => acc + c.restartCount, 0),
      };
    }),
    buckets: state.bucketSamples.map((b) => {
      const forecast = computeBucketForecast(state.bucketHistory.get(b.bucketId) ?? [b], b.quotaBytes);
      return {
        id: b.bucketId,
        label: b.label,
        usedBytes: b.usedBytes,
        quotaBytes: b.quotaBytes,
        quotaPct: b.quotaPct,
        thresholdState: b.thresholdState,
        daysToQuota: forecast?.daysToQuota ?? null,
        multipartUploads: b.multipartUploads,
      };
    }),
    endpoints: state.endpointProbes.map((e) => ({
      id: e.endpointId,
      label: e.label,
      url: e.url,
      ok: e.ok,
      statusCode: e.statusCode,
      latencyMs: e.latencyMs,
      tlsDaysRemaining: e.tlsDaysRemaining,
    })),
    activeIncidentCount: (await listIncidents(state.docs, { status: 'open' })).length,
    anomalies,
  };
}

export async function listContainers(
  opts: { hostId?: string; unhealthyOnly?: boolean } = {},
) {
  const cfg = await loadOpsConfig();
  const state = await loadLatestState(cfg, opts.hostId);
  const rows: Array<ContainerInfo & { hostId: string; hostLabel?: string; collectedAt: string }> = [];
  for (const snap of state.hostSnapshots) {
    for (const c of snap.containers) {
      if (opts.unhealthyOnly && c.state === 'running' && (c.health === 'healthy' || c.health === 'none') && !c.oomKilled) {
        continue;
      }
      rows.push({
        ...c,
        hostId: snap.hostId,
        hostLabel: snap.label,
        collectedAt: snap.collectedAt,
      });
    }
  }
  return rows;
}

export async function inspectContainer(
  opts: { hostId?: string; name: string },
) {
  const cfg = await loadOpsConfig();
  const state = await loadLatestState(cfg, opts.hostId);
  for (const snap of state.hostSnapshots) {
    const found = snap.containers.find((c) => c.name === opts.name);
    if (found) {
      const sinceIso = new Date(Date.now() - 86_400_000).toISOString();
      const hist = await getSnapshotHistory(state.docs, { hostId: snap.hostId, sinceIso, limit: 288 });
      const samples = hist
        .map((h) => h.containers.find((c) => c.name === opts.name))
        .filter((c): c is ContainerInfo => Boolean(c));
      const avgCpu = samples.length > 0
        ? Math.round((samples.reduce((a, c) => a + (c.cpuPct ?? 0), 0) / samples.length) * 100) / 100
        : null;
      const avgMemPct = samples.length > 0
        ? Math.round((samples.reduce((a, c) => a + (c.memPct ?? 0), 0) / samples.length) * 100) / 100
        : null;
      return {
        hostId: snap.hostId,
        collectedAt: snap.collectedAt,
        container: found,
        baseline24h: { samples: samples.length, avgCpuPct: avgCpu, avgMemPct },
      };
    }
  }
  throw new OpsError(
    'OPS_CONTAINER_NOT_FOUND',
    `Container "${opts.name}" was not found in the latest snapshot${opts.hostId ? ` for host "${opts.hostId}"` : ''}.`,
    'Run `kb ops container list` or `kb ops collect --mode fast` to refresh container discovery.',
  );
}

export async function getContainerLogs(
  ctx: PluginContextV3,
  opts: { hostId?: string; name: string; tail?: number; since?: string; grep?: string; overrides?: CliOverrides },
): Promise<ContainerLogsResult> {
  const cfg = await loadOpsConfig();
  const hostCfg = selectHosts(cfg, opts.hostId)[0];
  if (!hostCfg) {
    throw new OpsError('OPS_HOST_NOT_FOUND', 'No hosts configured.', 'Add at least one host under ops.hosts.');
  }
  const docs = await getOpsDb();
  const latest = await getLatestSnapshotForHost(docs, hostCfg.id);
  const discovered = latest?.containers.find((c) => c.name === opts.name);
  return fetchContainerLogs(getDeps(ctx), hostCfg, {
    container: opts.name,
    rootlessUser: discovered?.runtime === 'rootless' ? discovered.ownerUser : undefined,
    tail: opts.tail,
    since: opts.since,
    grep: opts.grep,
    overrides: opts.overrides,
  });
}

export async function inspectBackups(
  opts: { hostId?: string; bucketId?: string } = {},
) {
  const cfg = await loadOpsConfig();
  const hosts = opts.hostId ? selectHosts(cfg, opts.hostId) : cfg.hosts;
  const buckets = opts.bucketId ? selectBuckets(cfg, opts.bucketId) : cfg.buckets;
  const docs = await getOpsDb();

  const hostBackups = [];
  for (const h of hosts) {
    const snap = await getLatestSnapshotForHost(docs, h.id);
    hostBackups.push({
      hostId: h.id,
      label: h.label,
      collectedAt: snap?.collectedAt ?? null,
      backup: snap?.backup ?? null,
      certs: snap?.certs ?? [],
    });
  }

  const bucketReports: Array<BucketSample & { forecast: BucketForecast | null; history: BucketSample[] }> = [];
  for (const b of buckets) {
    const history = await getBucketHistory(docs, { bucketId: b.id, limit: 100 });
    const latest = history[0];
    if (latest) {
      bucketReports.push({
        ...latest,
        forecast: computeBucketForecast(history, b.quotaBytes),
        history: [...history].reverse(),
      });
    }
  }

  return { hosts: hostBackups, buckets: bucketReports };
}

export async function getResourceBreakdown(opts: { hostId?: string } = {}) {
  const cfg = await loadOpsConfig();
  const state = await loadLatestState(cfg, opts.hostId);
  return state.hostSnapshots.map((s) => ({
    hostId: s.hostId,
    label: s.label,
    collectedAt: s.collectedAt,
    cpu: s.cpu,
    memory: s.memory,
    disk: s.disk,
    rebootRequired: s.rebootRequired ?? false,
    dockerDf: s.dockerDf ?? null,
    volumes: s.volumes,
    topProcesses: s.topProcesses ?? [],
    systemd: s.systemd,
  }));
}

export async function getDiff(
  opts: { hostId?: string; since?: string } = {},
): Promise<OpsDiff[]> {
  const cfg = await loadOpsConfig();
  const docs = await getOpsDb();
  const hosts = selectHosts(cfg, opts.hostId);
  const sinceIso = new Date(Date.now() - parseDurationMs(opts.since, 24)).toISOString();

  const bucketPairs: Array<{ bucketId: string; fromBytes: number; toBytes: number }> = [];
  for (const b of cfg.buckets) {
    const hist = await getBucketHistory(docs, { bucketId: b.id, sinceIso, limit: 200 });
    if (hist.length >= 2) {
      bucketPairs.push({
        bucketId: b.id,
        fromBytes: hist[hist.length - 1]!.usedBytes,
        toBytes: hist[0]!.usedBytes,
      });
    }
  }

  const diffs: OpsDiff[] = [];
  for (const h of hosts) {
    const hist = await getSnapshotHistory(docs, { hostId: h.id, sinceIso, limit: 200 });
    if (hist.length >= 2) {
      diffs.push(computeDiff(hist[0]!, hist[hist.length - 1]!, bucketPairs));
    }
  }
  return diffs;
}

export async function getHistory(
  opts: { hostId?: string; since?: string; entity?: string } = {},
) {
  const cfg = await loadOpsConfig();
  const docs = await getOpsDb();
  const sinceIso = new Date(Date.now() - parseDurationMs(opts.since, 24)).toISOString();
  const snapshots = await getSnapshotHistory(docs, { hostId: opts.hostId, sinceIso, limit: 200 });
  const bucketSamples = await getBucketHistory(docs, { sinceIso, limit: 200 });
  let incidents = await listIncidents(docs, { limit: 100 });
  if (opts.entity) {
    incidents = incidents.filter((inc) => inc.entityId.includes(opts.entity!));
  }
  return {
    sinceIso,
    snapshots: [...snapshots].reverse(),
    bucketSamples: [...bucketSamples].reverse(),
    incidents,
    configuredHosts: cfg.hosts.map((h) => h.id),
  };
}

export async function getOverview(): Promise<OpsOverviewResponse> {
  const cfg = await loadOpsConfig();
  const state = await loadLatestState(cfg);
  const sinceIso = new Date(Date.now() - 86_400_000).toISOString();
  const hostHistory = [...(await getSnapshotHistory(state.docs, { sinceIso, limit: 200 }))].reverse();
  const bucketHistory = [...(await getBucketHistory(state.docs, { limit: 100 }))].reverse();
  const incidents = await listIncidents(state.docs, { limit: 50 });

  const anomalies = evaluateAnomalies({
    config: cfg,
    hostSnapshots: state.hostSnapshots,
    previousSnapshots: state.previousSnapshots,
    bucketSamples: state.bucketSamples,
    bucketHistory: state.bucketHistory,
    endpointProbes: state.endpointProbes,
  });

  const allContainers = state.hostSnapshots.flatMap((s) => s.containers);
  const timestamps = [
    ...state.hostSnapshots.map((s) => Date.parse(s.collectedAt)),
    ...state.bucketSamples.map((b) => Date.parse(b.collectedAt)),
  ].filter((t) => !Number.isNaN(t));
  const latestMs = timestamps.length > 0 ? Math.max(...timestamps) : null;

  return {
    overall: overallFromAnomalies(anomalies),
    checkedAt: new Date().toISOString(),
    freshnessSec: latestMs !== null ? Math.max(0, Math.round((Date.now() - latestMs) / 1000)) : null,
    sourceStatus: {
      ssh: state.hostSnapshots.map((s) => s.sourceStatus),
      s3: state.bucketSamples.map((b) => b.sourceStatus),
      https: state.endpointProbes.map((e) => e.sourceStatus),
    },
    hosts: state.hostSnapshots,
    hostHistory,
    buckets: state.bucketSamples.map((b) => ({
      ...b,
      forecast: computeBucketForecast(state.bucketHistory.get(b.bucketId) ?? [b], b.quotaBytes),
    })),
    bucketHistory,
    endpoints: state.endpointProbes,
    containers: {
      total: allContainers.length,
      running: allContainers.filter((c) => c.state === 'running').length,
      healthy: allContainers.filter((c) => c.state === 'running' && (c.health === 'healthy' || c.health === 'none')).length,
      unhealthy: allContainers.filter((c) => c.health === 'unhealthy').length,
      missing: allContainers.filter((c) => c.state === 'missing').length,
      restartsTotal: allContainers.reduce((acc, c) => acc + c.restartCount, 0),
    },
    incidents,
    anomalies,
  };
}

export async function getAttention(): Promise<OpsAttentionResponse> {
  const docs = await getOpsDb();
  const open = await listIncidents(docs, { status: 'open' });
  const criticalCount = open.filter((i) => i.severity === 'critical').length;
  const warnCount = open.filter((i) => i.severity === 'warn').length;
  const overall: OverallStatus = criticalCount > 0 ? 'critical' : warnCount > 0 ? 'degraded' : 'ok';
  const label = open.length > 0
    ? `${open.length} active ops incident${open.length === 1 ? '' : 's'}`
    : null;
  return {
    overall,
    activeIncidents: open.length,
    criticalCount,
    warnCount,
    label,
  };
}
