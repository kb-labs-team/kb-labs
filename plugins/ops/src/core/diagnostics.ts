import type { IDocumentDatabase, IDocumentTransaction } from '@kb-labs/sdk';
import type { OpsConfig } from '../contracts/config.js';
import {
  COLLECTIONS,
  entityId,
  type BucketForecast,
  type BucketSample,
  type ContainerDiffEntry,
  type EndpointProbe,
  type HostSnapshot,
  type OpsAnomaly,
  type OpsDiff,
  type OpsIncident,
  type OverallStatus,
  type Severity,
} from '../contracts/models.js';
import { enqueueOpsDomainEvent, OPS_DOMAIN_EVENTS } from './event-outbox.js';

const SEVERITY_RANK: Record<Severity, number> = {
  info: 1,
  warn: 2,
  critical: 3,
};

export function overallFromAnomalies(anomalies: OpsAnomaly[]): OverallStatus {
  if (anomalies.some((a) => a.severity === 'critical')) { return 'critical'; }
  if (anomalies.some((a) => a.severity === 'warn')) { return 'degraded'; }
  return 'ok';
}

export function computeBucketForecast(
  history: BucketSample[],
  quotaBytes?: number,
): BucketForecast | null {
  const valid = history
    .filter((s) => s.sourceStatus.status === 'ok')
    .sort((a, b) => Date.parse(a.collectedAt) - Date.parse(b.collectedAt));
  if (valid.length < 2) { return null; }

  const first = valid[0]!;
  const last = valid[valid.length - 1]!;
  const spanMs = Date.parse(last.collectedAt) - Date.parse(first.collectedAt);
  const spanHours = spanMs / 3_600_000;
  if (spanHours < 1) { return null; }

  const bytesPerDay = ((last.usedBytes - first.usedBytes) / spanHours) * 24;
  const mbPerDay = Math.round((bytesPerDay / 1_000_000) * 100) / 100;
  let daysToQuota: number | null = null;
  if (quotaBytes && bytesPerDay > 0) {
    const remaining = Math.max(0, quotaBytes - last.usedBytes);
    daysToQuota = Math.round((remaining / bytesPerDay) * 10) / 10;
  }

  return {
    bytesPerDay,
    mbPerDay,
    daysToQuota,
    sampleCount: valid.length,
    spanHours: Math.round(spanHours * 10) / 10,
  };
}

export interface EvaluateAnomaliesInput {
  config: OpsConfig;
  hostSnapshots: HostSnapshot[];
  previousSnapshots?: HostSnapshot[];
  bucketSamples: BucketSample[];
  bucketHistory?: Map<string, BucketSample[]>;
  endpointProbes: EndpointProbe[];
  now?: Date;
}

export function evaluateAnomalies(input: EvaluateAnomaliesInput): OpsAnomaly[] {
  const nowMs = (input.now ?? new Date()).getTime();
  const anomalies: OpsAnomaly[] = [];
  const prevByHost = new Map((input.previousSnapshots ?? []).map((s) => [s.hostId, s]));

  for (const snap of input.hostSnapshots) {
    const hostCfg = input.config.hosts.find((h) => h.id === snap.hostId);
    const thresholds = hostCfg?.thresholds ?? {
      diskWarnPct: 80,
      diskCritPct: 90,
      memWarnPct: 85,
      memCritPct: 95,
      inodeWarnPct: 85,
      backupMaxAgeHours: 26,
      tlsWarnDays: 14,
      tlsCritDays: 5,
    };

    if (snap.sourceStatus.status === 'error') {
      anomalies.push({
        entityId: entityId.source('ssh', snap.hostId),
        severity: snap.collectionPartial ? 'warn' : 'critical',
        kind: snap.collectionPartial ? 'source.ssh_incomplete' : 'source.ssh_unreachable',
        summary: `SSH collection ${snap.collectionPartial ? 'incomplete' : 'failed'} for host "${snap.hostId}": ${snap.sourceStatus.error ?? 'unknown error'}`,
        evidence: {
          hostId: snap.hostId,
          error: snap.sourceStatus.error,
          durationMs: snap.sourceStatus.durationMs,
        },
        nextTools: [`kb ops run --host ${snap.hostId} --mode fast --json`],
      });
      if (!snap.collectionPartial) { continue; }
    }

    const prev = prevByHost.get(snap.hostId);
    const prevContainers = new Map((prev?.containers ?? []).map((c) => [`${c.runtime}:${c.name}`, c]));

    for (const c of snap.containers) {
      const prevC = prevContainers.get(`${c.runtime}:${c.name}`);
      const restartDelta = prevC ? Math.max(0, c.restartCount - prevC.restartCount) : 0;

      if (c.state === 'missing') {
        anomalies.push({
          entityId: entityId.container(snap.hostId, c.name),
          severity: 'critical',
          kind: 'container.missing',
          summary: `Expected container "${c.name}" is missing on "${snap.hostId}"`,
          evidence: { runtime: c.runtime, ownerUser: c.ownerUser, status: c.status },
          nextTools: [
            `kb ops container list --host ${snap.hostId} --json`,
            `kb ops resources show --host ${snap.hostId} --json`,
          ],
        });
      } else if (c.state !== 'running') {
        anomalies.push({
          entityId: entityId.container(snap.hostId, c.name),
          severity: 'critical',
          kind: 'container.stopped',
          summary: `Container "${c.name}" is ${c.state} on "${snap.hostId}"`,
          evidence: { state: c.state, exitCode: c.exitCode, oomKilled: c.oomKilled, restartCount: c.restartCount, restartDelta },
          nextTools: [
            `kb ops container inspect --host ${snap.hostId} --name ${c.name} --json`,
            `kb ops container logs --host ${snap.hostId} --name ${c.name} --tail 80 --json`,
          ],
        });
      } else if (c.health === 'unhealthy' || c.oomKilled || restartDelta > 0) {
        const severity: Severity = c.health === 'unhealthy' || c.oomKilled ? 'critical' : 'warn';
        const reason = c.health === 'unhealthy'
          ? `Container "${c.name}" is unhealthy`
          : c.oomKilled
            ? `Container "${c.name}" was OOM-killed`
            : `Container "${c.name}" restarted ${restartDelta} time(s)`;
        anomalies.push({
          entityId: entityId.container(snap.hostId, c.name),
          severity,
          kind: c.health === 'unhealthy' ? 'container.unhealthy' : c.oomKilled ? 'container.oom' : 'container.restarted',
          summary: reason,
          evidence: {
            health: c.health,
            restartCount: c.restartCount,
            restartDelta,
            oomKilled: c.oomKilled,
            exitCode: c.exitCode,
            lastHealthLog: c.healthLogs.at(-1) ?? null,
          },
          nextTools: [
            `kb ops container inspect --host ${snap.hostId} --name ${c.name} --json`,
            `kb ops container logs --host ${snap.hostId} --name ${c.name} --tail 80 --json`,
          ],
        });
      }
    }

    if (snap.disk.usedPct >= thresholds.diskWarnPct) {
      anomalies.push({
        entityId: entityId.host(snap.hostId, 'disk'),
        severity: snap.disk.usedPct >= thresholds.diskCritPct ? 'critical' : 'warn',
        kind: 'host.disk_high',
        summary: `Disk usage on "${snap.hostId}" is ${snap.disk.usedPct}%`,
        evidence: { usedPct: snap.disk.usedPct, usedBytes: snap.disk.usedBytes, totalBytes: snap.disk.totalBytes, inodesPct: snap.disk.inodesPct },
        nextTools: [`kb ops resources show --host ${snap.hostId} --json`],
      });
    } else if (snap.disk.inodesPct !== undefined && snap.disk.inodesPct >= thresholds.inodeWarnPct) {
      anomalies.push({
        entityId: entityId.host(snap.hostId, 'inodes'),
        severity: 'warn',
        kind: 'host.inodes_high',
        summary: `Inode usage on "${snap.hostId}" is ${snap.disk.inodesPct}%`,
        evidence: { inodesPct: snap.disk.inodesPct, inodesUsed: snap.disk.inodesUsed, inodesTotal: snap.disk.inodesTotal },
        nextTools: [`kb ops resources show --host ${snap.hostId} --json`],
      });
    }

    if (snap.memory.usedPct >= thresholds.memWarnPct) {
      anomalies.push({
        entityId: entityId.host(snap.hostId, 'memory'),
        severity: snap.memory.usedPct >= thresholds.memCritPct ? 'critical' : 'warn',
        kind: 'host.memory_high',
        summary: `Memory usage on "${snap.hostId}" is ${snap.memory.usedPct}%`,
        evidence: { usedPct: snap.memory.usedPct, availableBytes: snap.memory.availableBytes, totalBytes: snap.memory.totalBytes },
        nextTools: [`kb ops resources show --host ${snap.hostId} --json`],
      });
    }

    for (const unit of snap.systemd) {
      if (unit.activeState !== 'active') {
        anomalies.push({
          entityId: entityId.unit(snap.hostId, unit.unit),
          severity: 'critical',
          kind: 'systemd.inactive',
          summary: `Systemd unit "${unit.unit}" is ${unit.activeState} on "${snap.hostId}"`,
          evidence: { activeState: unit.activeState, subState: unit.subState, result: unit.result },
          nextTools: [`kb ops status --host ${snap.hostId} --json`],
        });
      }
    }

    if (snap.backup) {
      const b = snap.backup;
      const lastExitMs = b.lastExitAt ? Date.parse(b.lastExitAt) : NaN;
      const ageHours = Number.isNaN(lastExitMs) ? null : (nowMs - lastExitMs) / 3_600_000;
      const failed = b.activeState === 'failed' || (b.result != null && b.result !== 'success' && b.result !== '');
      const stale = ageHours !== null && ageHours > thresholds.backupMaxAgeHours;
      if (failed || stale) {
        anomalies.push({
          entityId: entityId.backup(snap.hostId, b.service),
          severity: failed ? 'critical' : 'warn',
          kind: failed ? 'backup.failed' : 'backup.stale',
          summary: failed
            ? `Backup service "${b.service}" failed on "${snap.hostId}"`
            : `Last backup on "${snap.hostId}" is ${ageHours?.toFixed(1)}h old (threshold ${thresholds.backupMaxAgeHours}h)`,
          evidence: {
            activeState: b.activeState,
            result: b.result,
            exitCode: b.exitCode,
            ageHours: ageHours !== null ? Math.round(ageHours * 10) / 10 : null,
            lastJournalLine: b.journalTail.at(-1) ?? null,
          },
          nextTools: [`kb ops backup inspect --host ${snap.hostId} --json`],
        });
      }
    }
  }

  for (const sample of input.bucketSamples) {
    if (sample.sourceStatus.status === 'error') {
      anomalies.push({
        entityId: entityId.source('s3', sample.bucketId),
        severity: 'warn',
        kind: 'source.s3_unreachable',
        summary: `S3 bucket check failed for "${sample.bucketId}": ${sample.sourceStatus.error ?? 'unknown error'}`,
        evidence: { bucketId: sample.bucketId, error: sample.sourceStatus.error },
        nextTools: [`kb ops backup inspect --bucket ${sample.bucketId} --json`],
      });
      continue;
    }

    if (sample.thresholdState === 'warn' || sample.thresholdState === 'critical') {
      const history = input.bucketHistory?.get(sample.bucketId) ?? [sample];
      const forecast = computeBucketForecast(history, sample.quotaBytes);
      anomalies.push({
        entityId: entityId.bucket(sample.bucketId),
        severity: sample.thresholdState === 'critical' ? 'critical' : 'warn',
        kind: `bucket.quota_${sample.thresholdState}`,
        summary: `Bucket "${sample.bucketId}" is at ${sample.quotaPct ?? 0}% of quota`,
        evidence: {
          usedBytes: sample.usedBytes,
          quotaBytes: sample.quotaBytes,
          quotaPct: sample.quotaPct,
          multipartUploads: sample.multipartUploads,
          multipartBytes: sample.multipartBytes,
          daysToQuota: forecast?.daysToQuota ?? null,
        },
        nextTools: [`kb ops backup inspect --bucket ${sample.bucketId} --json`],
      });
    }
  }

  for (const probe of input.endpointProbes) {
    const epCfg = input.config.endpoints.find((e) => e.id === probe.endpointId);
    const tlsWarnDays = epCfg?.tlsWarnDays ?? 14;
    const tlsCritDays = 5;

    if (!probe.ok) {
      anomalies.push({
        entityId: entityId.endpoint(probe.endpointId),
        severity: 'critical',
        kind: 'endpoint.down',
        summary: `Endpoint "${probe.endpointId}" failed (${probe.statusCode ?? probe.error ?? 'error'})`,
        evidence: {
          url: probe.url,
          statusCode: probe.statusCode,
          expectedStatus: probe.expectedStatus,
          latencyMs: probe.latencyMs,
          error: probe.error,
        },
        nextTools: [`kb ops status --json`, `kb ops diagnose --json`],
      });
    } else if (epCfg?.maxLatencyMs && probe.latencyMs !== undefined && probe.latencyMs > epCfg.maxLatencyMs) {
      anomalies.push({
        entityId: entityId.endpoint(probe.endpointId),
        severity: 'warn',
        kind: 'endpoint.slow',
        summary: `Endpoint "${probe.endpointId}" latency is ${probe.latencyMs}ms (max ${epCfg.maxLatencyMs}ms)`,
        evidence: { url: probe.url, latencyMs: probe.latencyMs, maxLatencyMs: epCfg.maxLatencyMs },
        nextTools: [`kb ops status --json`],
      });
    }

    if (probe.tlsDaysRemaining !== undefined && probe.tlsDaysRemaining <= tlsWarnDays) {
      anomalies.push({
        entityId: entityId.tls(probe.endpointId),
        severity: probe.tlsDaysRemaining <= tlsCritDays ? 'critical' : 'warn',
        kind: 'tls.expiring',
        summary: `TLS certificate for "${probe.endpointId}" expires in ${probe.tlsDaysRemaining} day(s)`,
        evidence: { url: probe.url, daysRemaining: probe.tlsDaysRemaining, notAfter: probe.tlsNotAfter },
        nextTools: [`kb ops status --json`],
      });
    }
  }

  return anomalies;
}

export function computeDiff(
  latest: HostSnapshot,
  baseline: HostSnapshot,
  bucketPairs: Array<{ bucketId: string; fromBytes: number; toBytes: number }> = [],
): OpsDiff {
  const prevMap = new Map(baseline.containers.map((c) => [`${c.runtime}:${c.name}`, c]));
  const nextMap = new Map(latest.containers.map((c) => [`${c.runtime}:${c.name}`, c]));

  const added: string[] = [];
  const removed: string[] = [];
  const changed: ContainerDiffEntry[] = [];

  for (const [key, nextC] of nextMap.entries()) {
    const prevC = prevMap.get(key);
    if (!prevC) {
      added.push(nextC.name);
      continue;
    }
    const restartDelta = nextC.restartCount - prevC.restartCount;
    const imageDigestChanged = Boolean(
      prevC.imageDigest && nextC.imageDigest && prevC.imageDigest !== nextC.imageDigest,
    );
    if (prevC.state !== nextC.state || restartDelta !== 0 || imageDigestChanged) {
      changed.push({
        name: nextC.name,
        fromState: prevC.state,
        toState: nextC.state,
        restartDelta,
        imageDigestChanged,
        fromDigest: prevC.imageDigest,
        toDigest: nextC.imageDigest,
      });
    }
  }

  for (const [key, prevC] of prevMap.entries()) {
    if (!nextMap.has(key)) {
      removed.push(prevC.name);
    }
  }

  const prevVols = new Map(baseline.volumes.map((v) => [v.path, v.bytes]));
  const volumes = latest.volumes.map((v) => {
    const fromBytes = prevVols.get(v.path) ?? v.bytes;
    return {
      path: v.path,
      fromBytes,
      toBytes: v.bytes,
      deltaBytes: v.bytes - fromBytes,
    };
  });

  return {
    hostId: latest.hostId,
    fromAt: baseline.collectedAt,
    toAt: latest.collectedAt,
    containers: { added, removed, changed },
    host: {
      diskDeltaPct: Math.round((latest.disk.usedPct - baseline.disk.usedPct) * 10) / 10,
      memDeltaPct: Math.round((latest.memory.usedPct - baseline.memory.usedPct) * 10) / 10,
      load1Delta: Math.round((latest.cpu.load1 - baseline.cpu.load1) * 100) / 100,
    },
    volumes,
    buckets: bucketPairs.map((b) => ({
      bucketId: b.bucketId,
      fromBytes: b.fromBytes,
      toBytes: b.toBytes,
      deltaBytes: b.toBytes - b.fromBytes,
    })),
  };
}

export interface NotificationSink {
  notify?: (event: {
    title: string;
    body: string;
    severity?: Severity;
    code?: string;
    entityRef?: { kind: string; id: string };
    metadata?: Record<string, unknown>;
  }) => Promise<void>;
  publishEvent?: (input: {
    type: string;
    summary: string;
    requestKey: string;
    entityId?: string;
    severity?: Severity;
    kind?: string;
    evidence?: Record<string, unknown>;
    incidentId?: string;
  }) => Promise<unknown>;
}

export interface ReconcileScope {
  hostIds?: ReadonlySet<string>;
}

function entityInHostScope(id: string, hostIds: ReadonlySet<string>): boolean {
  for (const hostId of hostIds) {
    if (
      id === `source:ssh:${hostId}` ||
      id.startsWith(`host:${hostId}:`) ||
      id.startsWith(`container:${hostId}:`) ||
      id.startsWith(`unit:${hostId}:`) ||
      id.startsWith(`backup:${hostId}:`)
    ) {
      return true;
    }
  }
  return false;
}

async function safeEmit(fn: () => Promise<unknown> | undefined): Promise<void> {
  try {
    await fn();
  } catch {
    // Non-fatal: notification/activity failure must not abort incident reconciliation.
  }
}

async function runAtomic<T>(
  docs: IDocumentDatabase,
  fn: (txOrDocs: IDocumentTransaction | IDocumentDatabase) => Promise<T>,
): Promise<T> {
  if (typeof docs.transaction === 'function') {
    return docs.transaction(fn);
  }
  return fn(docs);
}

export async function reconcileIncidentsAndNotify(
  anomalies: OpsAnomaly[],
  docs: IDocumentDatabase,
  sink: NotificationSink,
  now: Date = new Date(),
  scope?: ReconcileScope,
): Promise<{ opened: number; escalated: number; resolved: number; active: OpsIncident[] }> {
  const nowIso = now.toISOString();
  const openExisting = await docs.find<OpsIncident>(
    COLLECTIONS.incidents,
    { status: { $eq: 'open' } },
  );
  const existingByEntity = new Map(openExisting.map((inc) => [inc.entityId, inc]));
  const dedupedAnomalies = new Map<string, OpsAnomaly>();
  for (const anomaly of anomalies) {
    const existing = dedupedAnomalies.get(anomaly.entityId);
    if (!existing || SEVERITY_RANK[anomaly.severity] > SEVERITY_RANK[existing.severity]) {
      dedupedAnomalies.set(anomaly.entityId, anomaly);
    }
  }
  const currentByEntity = dedupedAnomalies;

  let opened = 0;
  let escalated = 0;
  let resolved = 0;

  for (const anomaly of dedupedAnomalies.values()) {
    const prev = existingByEntity.get(anomaly.entityId);
    if (!prev) {
      const requestKey = `ops:open:${anomaly.entityId}:${nowIso}`;
      await runAtomic(docs, async (tx) => {
        const created = await tx.insertOne<OpsIncident>(COLLECTIONS.incidents, {
          entityId: anomaly.entityId,
          severity: anomaly.severity,
          kind: anomaly.kind,
          summary: anomaly.summary,
          evidence: anomaly.evidence,
          nextTools: anomaly.nextTools,
          status: 'open',
          openedAt: nowIso,
          lastSeenAt: nowIso,
        });
        await enqueueOpsDomainEvent(tx, {
          requestKey,
          type: OPS_DOMAIN_EVENTS.INCIDENT_OPENED,
          version: 1,
          subject: anomaly.entityId,
          data: {
            requestKey,
            entityId: anomaly.entityId,
            incidentId: created.id,
            severity: anomaly.severity,
            kind: anomaly.kind,
            summary: anomaly.summary,
            evidence: anomaly.evidence,
          },
        });
      });
      opened++;
      await safeEmit(() => sink.notify?.({
        title: `[ops:${anomaly.severity}] ${anomaly.entityId}`,
        body: anomaly.summary,
        severity: anomaly.severity,
        code: anomaly.kind,
        entityRef: { kind: 'ops', id: anomaly.entityId },
        metadata: anomaly.evidence,
      }));
      await safeEmit(() => sink.publishEvent?.({
        type: OPS_DOMAIN_EVENTS.INCIDENT_OPENED,
        summary: anomaly.summary,
        requestKey,
        entityId: anomaly.entityId,
        severity: anomaly.severity,
        kind: anomaly.kind,
        evidence: anomaly.evidence,
      }));
    } else {
      const didEscalate = SEVERITY_RANK[anomaly.severity] > SEVERITY_RANK[prev.severity];
      if (didEscalate) {
        const requestKey = `ops:escalate:${anomaly.entityId}:${nowIso}`;
        await runAtomic(docs, async (tx) => {
          await tx.updateById<OpsIncident>(COLLECTIONS.incidents, prev.id, {
            $set: {
              severity: anomaly.severity,
              kind: anomaly.kind,
              summary: anomaly.summary,
              evidence: anomaly.evidence,
              nextTools: anomaly.nextTools,
              lastSeenAt: nowIso,
            },
          });
          await enqueueOpsDomainEvent(tx, {
            requestKey,
            type: OPS_DOMAIN_EVENTS.INCIDENT_ESCALATED,
            version: 1,
            subject: anomaly.entityId,
            data: {
              requestKey,
              entityId: anomaly.entityId,
              incidentId: prev.id,
              severity: anomaly.severity,
              previousSeverity: prev.severity,
              kind: anomaly.kind,
              summary: anomaly.summary,
              evidence: anomaly.evidence,
            },
          });
        });
        escalated++;
        await safeEmit(() => sink.notify?.({
          title: `[ops:${anomaly.severity}] escalated ${anomaly.entityId}`,
          body: anomaly.summary,
          severity: anomaly.severity,
          code: anomaly.kind,
          entityRef: { kind: 'ops', id: anomaly.entityId },
          metadata: anomaly.evidence,
        }));
        await safeEmit(() => sink.publishEvent?.({
          type: OPS_DOMAIN_EVENTS.INCIDENT_ESCALATED,
          summary: anomaly.summary,
          requestKey,
          entityId: anomaly.entityId,
          severity: anomaly.severity,
          kind: anomaly.kind,
          evidence: anomaly.evidence,
          incidentId: prev.id,
        }));
      } else {
        await docs.updateById<OpsIncident>(COLLECTIONS.incidents, prev.id, {
          $set: {
            severity: anomaly.severity,
            kind: anomaly.kind,
            summary: anomaly.summary,
            evidence: anomaly.evidence,
            nextTools: anomaly.nextTools,
            lastSeenAt: nowIso,
          },
        });
      }
    }
  }

  for (const prev of openExisting) {
    if (scope?.hostIds && !entityInHostScope(prev.entityId, scope.hostIds)) {
      continue;
    }
    if (!currentByEntity.has(prev.entityId)) {
      const requestKey = `ops:resolve:${prev.entityId}:${nowIso}`;
      const summary = `Recovered: ${prev.summary}`;
      await runAtomic(docs, async (tx) => {
        await tx.updateById<OpsIncident>(COLLECTIONS.incidents, prev.id, {
          $set: { status: 'resolved', resolvedAt: nowIso, lastSeenAt: nowIso },
        });
        await enqueueOpsDomainEvent(tx, {
          requestKey,
          type: OPS_DOMAIN_EVENTS.INCIDENT_RESOLVED,
          version: 1,
          subject: prev.entityId,
          data: {
            requestKey,
            entityId: prev.entityId,
            incidentId: prev.id,
            severity: prev.severity,
            kind: prev.kind,
            summary,
          },
        });
      });
      resolved++;
      await safeEmit(() => sink.notify?.({
        title: `[ops:resolved] ${prev.entityId}`,
        body: summary,
        severity: 'info',
        code: OPS_DOMAIN_EVENTS.INCIDENT_RESOLVED,
        entityRef: { kind: 'ops', id: prev.entityId },
      }));
      await safeEmit(() => sink.publishEvent?.({
        type: OPS_DOMAIN_EVENTS.INCIDENT_RESOLVED,
        summary,
        requestKey,
        entityId: prev.entityId,
        severity: prev.severity,
        kind: prev.kind,
        incidentId: prev.id,
      }));
    }
  }

  const active = await docs.find<OpsIncident>(
    COLLECTIONS.incidents,
    { status: { $eq: 'open' } },
    { sort: { openedAt: -1 } },
  );
  return { opened, escalated, resolved, active };
}
