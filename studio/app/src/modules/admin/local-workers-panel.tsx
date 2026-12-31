import * as React from 'react';
import { Link } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIAlert,
  UIButton,
  UIEmptyState,
  UIErrorState,
  UIIcon,
  UIMessage,
  UIMetricStrip,
  UISelect,
  UISkeletonTable,
  UIStatusBadge,
  UITable,
  UITag,
  UITooltip,
  type UITableColumn,
} from '@kb-labs/studio-ui-kit';
import {
  PERMISSIONS,
  permissionSetAllows,
  type ExecutionWorkerSnapshot,
  type ExecutionWorkerState,
  type ExecutionWorkersSnapshotPayload,
} from '@kb-labs/core-contracts';
import { AuthContext } from '@/auth/auth-provider';
import { authClient } from '@/auth/shared-client';
import { PLATFORM_ADMIN_PATHS } from './platform-paths';
import styles from './platform-views.module.css';

export interface LocalWorkersProjectOption {
  id: string;
  name: string;
}

export interface LocalWorkersPanelProps {
  projects: LocalWorkersProjectOption[];
  initialProjectId?: string;
}

interface ScopedSnapshot {
  projectId: string;
  data: ExecutionWorkersSnapshotPayload;
}

interface RecycleWatch {
  workerId: string;
  targetCount: number;
  existingIds: Set<string>;
  startedAt: number;
}

const RECYCLE_POLL_INTERVAL_MS = 600;
const TRANSITION_POLL_INTERVAL_MS = 1000;
const POLL_TIMEOUT_MS = 20_000;
const NEW_BADGE_TTL_MS = 12_000;

function workerBadgeVariant(
  state: ExecutionWorkerState,
): 'success' | 'warning' | 'error' | 'info' | 'default' {
  switch (state) {
    case 'idle':
      return 'success';
    case 'busy':
      return 'info';
    case 'starting':
    case 'draining':
      return 'warning';
    case 'stopped':
    default:
      return 'default';
  }
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 1000) {return `${Math.max(0, Math.round(ms || 0))}ms`;}
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) {return `${totalSec}s`;}
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;}
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

function isConflictError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {return false;}
  const candidate = err as { status?: unknown; statusCode?: unknown; code?: unknown; message?: unknown };
  if (candidate.status === 409 || candidate.statusCode === 409) {return true;}
  if (candidate.code === 'WORKER_STATE_CONFLICT') {return true;}
  if (typeof candidate.message === 'string' && /\b409\b|generation changed|currently busy|currently draining|runtime is currently/i.test(candidate.message)) {
    return true;
  }
  return false;
}

function unwrapSnapshot(raw: unknown): ExecutionWorkersSnapshotPayload | null {
  if (!raw || typeof raw !== 'object') {return null;}
  if ('data' in raw && raw.data && typeof raw.data === 'object') {
    return raw.data as ExecutionWorkersSnapshotPayload;
  }
  if ('schema' in raw && raw.schema === 'kb.execution.workers/1') {
    return raw as ExecutionWorkersSnapshotPayload;
  }
  return null;
}

export function LocalWorkersPanel({ projects, initialProjectId }: LocalWorkersPanelProps) {
  const { t } = useLocale();
  const auth = React.useContext(AuthContext);
  const canWrite = auth
    ? auth.status === 'authenticated' && permissionSetAllows([...auth.permissions], PERMISSIONS.PLATFORM_SETTINGS_WRITE)
    : true;

  const [selectedProjectId, setSelectedProjectId] = React.useState<string>(
    () => initialProjectId || projects[0]?.id || '',
  );
  const selectedProjectIdRef = React.useRef(selectedProjectId);
  selectedProjectIdRef.current = selectedProjectId;

  const requestSeqRef = React.useRef(0);
  const warmSeqRef = React.useRef(0);
  const recycleSeqRef = React.useRef(0);
  const pollTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
  const newBadgeTimersRef = React.useRef<Array<ReturnType<typeof setTimeout>>>([]);
  const transitionPollCountRef = React.useRef(0);

  const [scopedSnapshot, setScopedSnapshot] = React.useState<ScopedSnapshot | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [warming, setWarming] = React.useState(false);
  const [recyclingId, setRecyclingId] = React.useState<string | null>(null);
  const [watchingRecycle, setWatchingRecycle] = React.useState<RecycleWatch | null>(null);
  const [recentWorkerIds, setRecentWorkerIds] = React.useState<Set<string>>(() => new Set());

  const snapshot = scopedSnapshot?.projectId === selectedProjectId ? scopedSnapshot.data : null;
  const actionsReady = Boolean(selectedProjectId) && snapshot !== null && !loading;

  const clearPollTimer = React.useCallback(() => {
    if (pollTimerRef.current !== null) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const clearNewBadgeTimers = React.useCallback(() => {
    for (const timer of newBadgeTimersRef.current) {
      clearTimeout(timer);
    }
    newBadgeTimersRef.current = [];
  }, []);

  React.useEffect(() => {
    return () => {
      clearPollTimer();
      clearNewBadgeTimers();
    };
  }, [clearNewBadgeTimers, clearPollTimer]);

  React.useEffect(() => {
    if (!selectedProjectId && projects.length > 0) {
      setSelectedProjectId(projects[0]!.id);
    }
  }, [projects, selectedProjectId]);

  const loadSnapshot = React.useCallback(async (projectId: string, options?: { silent?: boolean }) => {
    const seq = ++requestSeqRef.current;
    const silent = options?.silent === true;
    if (!projectId) {
      setScopedSnapshot(null);
      setError(null);
      setLoading(false);
      return;
    }
    if (!silent) {
      setLoading(true);
      setError(null);
      setScopedSnapshot((prev) => (prev?.projectId === projectId ? prev : null));
    }
    try {
      const response = await authClient.fetch<
        { ok: boolean; data: ExecutionWorkersSnapshotPayload } | ExecutionWorkersSnapshotPayload
      >(`/v1/projects/${encodeURIComponent(projectId)}/rest/execution/workers`);
      if (seq !== requestSeqRef.current || selectedProjectIdRef.current !== projectId) {
        return;
      }
      const parsed = unwrapSnapshot(response);
      if (!parsed) {
        throw new Error(
          t('admin.nodes.workers.invalidResponse', undefined, 'Invalid worker-pool response'),
        );
      }
      setScopedSnapshot({ projectId, data: parsed });
      if (silent) {
        setError(null);
      }
    } catch (err) {
      if (seq !== requestSeqRef.current || selectedProjectIdRef.current !== projectId) {
        return;
      }
      if (!silent) {
        setError(
          err instanceof Error
            ? err.message
            : t('admin.nodes.workers.loadErrorTitle', undefined, 'Failed to load local workers'),
        );
      }
    } finally {
      if (!silent && seq === requestSeqRef.current && selectedProjectIdRef.current === projectId) {
        setLoading(false);
      }
    }
  }, [t]);

  React.useEffect(() => {
    void loadSnapshot(selectedProjectId);
  }, [loadSnapshot, selectedProjectId]);

  // Live silent polling while a worker recycle or transitional state is in progress.
  React.useEffect(() => {
    clearPollTimer();
    if (!selectedProjectId || !snapshot) {
      return;
    }

    const hasTransitioning = snapshot.workers.some(
      (worker) => worker.state === 'draining' || worker.state === 'starting',
    );

    if (watchingRecycle) {
      const watchedWorker = snapshot.workers.find((worker) => worker.id === watchingRecycle.workerId);
      // If the watched worker is still present as idle (e.g. static mock/no-op), stop watching immediately.
      if (watchedWorker && watchedWorker.state === 'idle') {
        setWatchingRecycle(null);
        return;
      }
      if (!watchedWorker && !hasTransitioning && snapshot.workers.length >= watchingRecycle.targetCount) {
        const spawnedIds = snapshot.workers
          .map((worker) => worker.id)
          .filter((id) => !watchingRecycle.existingIds.has(id));
        if (spawnedIds.length > 0) {
          setRecentWorkerIds((prev) => {
            const next = new Set(prev);
            for (const id of spawnedIds) {
              next.add(id);
            }
            return next;
          });
          const timer = setTimeout(() => {
            setRecentWorkerIds((prev) => {
              const next = new Set(prev);
              for (const id of spawnedIds) {
                next.delete(id);
              }
              return next;
            });
          }, NEW_BADGE_TTL_MS);
          newBadgeTimersRef.current.push(timer);
        }
        setWatchingRecycle(null);
        transitionPollCountRef.current = 0;
        void UIMessage.success(
          t('admin.nodes.workers.recycleComplete', undefined, 'Worker restarted and ready'),
        );
        return;
      }
      if (Date.now() - watchingRecycle.startedAt >= POLL_TIMEOUT_MS) {
        setWatchingRecycle(null);
        return;
      }
      pollTimerRef.current = setTimeout(() => {
        void loadSnapshot(selectedProjectId, { silent: true });
      }, RECYCLE_POLL_INTERVAL_MS);
      return;
    }

    if (hasTransitioning) {
      if (transitionPollCountRef.current >= 20) {
        return;
      }
      transitionPollCountRef.current += 1;
      pollTimerRef.current = setTimeout(() => {
        void loadSnapshot(selectedProjectId, { silent: true });
      }, TRANSITION_POLL_INTERVAL_MS);
      return;
    }

    transitionPollCountRef.current = 0;
  }, [clearPollTimer, loadSnapshot, selectedProjectId, snapshot, t, watchingRecycle]);

  const handleProjectChange = React.useCallback((nextProjectId: string) => {
    if (nextProjectId === selectedProjectIdRef.current) {return;}
    requestSeqRef.current += 1;
    warmSeqRef.current += 1;
    recycleSeqRef.current += 1;
    transitionPollCountRef.current = 0;
    clearPollTimer();
    clearNewBadgeTimers();
    setScopedSnapshot(null);
    setError(null);
    setRecyclingId(null);
    setWarming(false);
    setWatchingRecycle(null);
    setRecentWorkerIds(new Set());
    setSelectedProjectId(nextProjectId);
  }, [clearNewBadgeTimers, clearPollTimer]);

  const handleWarm = React.useCallback(async () => {
    const targetProjectId = selectedProjectIdRef.current;
    const startSeq = requestSeqRef.current;
    if (!targetProjectId || warming || !canWrite || !snapshot) { return; }
    const warmSeq = ++warmSeqRef.current;
    setWarming(true);
    try {
      const activeGen = snapshot.runtimeState === 'ready' ? snapshot.runtimeGeneration : null;
      const body = activeGen ? { runtimeGeneration: activeGen } : {};
      const headers: Record<string, string> = {};
      if (activeGen) {
        headers['x-kb-runtime-generation'] = activeGen;
      }
      const response = await authClient.fetch<
        { ok: boolean; data: ExecutionWorkersSnapshotPayload } | ExecutionWorkersSnapshotPayload
      >(`/v1/projects/${encodeURIComponent(targetProjectId)}/rest/execution/workers/warm`, {
        method: 'POST',
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
        body: JSON.stringify(body),
      });
      if (requestSeqRef.current !== startSeq || selectedProjectIdRef.current !== targetProjectId) {
        return;
      }
      const parsed = unwrapSnapshot(response);
      if (parsed) {
        setScopedSnapshot({ projectId: targetProjectId, data: parsed });
      } else {
        await loadSnapshot(targetProjectId);
      }
      void UIMessage.success(
        t('admin.nodes.workers.warmSuccess', undefined, 'Worker pool warm-up requested'),
      );
    } catch (err) {
      if (requestSeqRef.current !== startSeq || selectedProjectIdRef.current !== targetProjectId) {
        return;
      }
      if (isConflictError(err)) {
        void UIMessage.warning(
          t(
            'admin.nodes.workers.conflictReload',
            undefined,
            'Worker state changed before this action ran. Refreshed latest state.',
          ),
        );
        await loadSnapshot(targetProjectId);
      } else {
        void UIMessage.error(
          err instanceof Error
            ? err.message
            : t('admin.nodes.workers.warmError', undefined, 'Failed to warm up worker pool'),
        );
      }
    } finally {
      if (warmSeqRef.current === warmSeq && selectedProjectIdRef.current === targetProjectId) {
        setWarming(false);
      }
    }
  }, [canWrite, loadSnapshot, snapshot, t, warming]);

  const handleRecycle = React.useCallback(async (worker: ExecutionWorkerSnapshot) => {
    const targetProjectId = selectedProjectIdRef.current;
    const startSeq = requestSeqRef.current;
    if (!targetProjectId || recyclingId || !canWrite || !snapshot || worker.state !== 'idle') { return; }
    const recycleSeq = ++recycleSeqRef.current;
    const existingIds = new Set(snapshot.workers.map((item) => item.id));
    const targetCount = Math.max(snapshot.limits?.min ?? 0, snapshot.workers.length);
    setRecyclingId(worker.id);
    try {
      const activeGen = snapshot.runtimeGeneration ?? undefined;
      const headers: Record<string, string> = {};
      if (activeGen) {
        headers['x-kb-runtime-generation'] = activeGen;
      }
      await authClient.fetch(
        `/v1/projects/${encodeURIComponent(targetProjectId)}/rest/execution/workers/${encodeURIComponent(worker.id)}/recycle`,
        {
          method: 'POST',
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
          body: JSON.stringify(activeGen ? { runtimeGeneration: activeGen } : {}),
        },
      );
      if (requestSeqRef.current !== startSeq || selectedProjectIdRef.current !== targetProjectId) {
        return;
      }
      // Optimistically show draining right away before the silent follow-up fetch lands.
      setScopedSnapshot((prev) => {
        if (!prev || prev.projectId !== targetProjectId) {
          return prev;
        }
        return {
          ...prev,
          data: {
            ...prev.data,
            workers: prev.data.workers.map((item) =>
              item.id === worker.id ? { ...item, state: 'draining', healthy: false } : item,
            ),
          },
        };
      });
      setWatchingRecycle({
        workerId: worker.id,
        targetCount,
        existingIds,
        startedAt: Date.now(),
      });
      void UIMessage.success(
        t(
          'admin.nodes.workers.recycleSuccess',
          { id: worker.id },
          'Worker {id} scheduled for recycle',
        ),
      );
      await loadSnapshot(targetProjectId, { silent: true });
    } catch (err) {
      if (requestSeqRef.current !== startSeq || selectedProjectIdRef.current !== targetProjectId) {
        return;
      }
      if (isConflictError(err)) {
        void UIMessage.warning(
          t(
            'admin.nodes.workers.conflictReload',
            undefined,
            'Worker state changed before this action ran. Refreshed latest state.',
          ),
        );
        await loadSnapshot(targetProjectId);
      } else {
        void UIMessage.error(
          err instanceof Error
            ? err.message
            : t('admin.nodes.workers.recycleError', undefined, 'Failed to recycle worker'),
        );
      }
    } finally {
      if (recycleSeqRef.current === recycleSeq && selectedProjectIdRef.current === targetProjectId) {
        setRecyclingId(null);
      }
    }
  }, [canWrite, loadSnapshot, recyclingId, snapshot, t]);

  const readOnlyTooltip = t(
    'admin.nodes.workers.readOnlyHint',
    undefined,
    'Requires platform-settings:write permission to manage workers.',
  );

  const isWarmPrimary = snapshot === null || snapshot.runtimeState !== 'ready' || snapshot.workers.length === 0;

  const renderWarmButton = (label?: string, forcePrimary = false) => {
    const btn = (
      <UIButton
        variant={forcePrimary || isWarmPrimary ? 'primary' : 'default'}
        icon={<UIIcon name="play" size="sm" />}
        loading={warming}
        disabled={!canWrite || !actionsReady}
        onClick={() => { void handleWarm(); }}
      >
        {label ?? t('admin.nodes.workers.warmAction', undefined, 'Warm up')}
      </UIButton>
    );
    return canWrite ? btn : <UITooltip title={readOnlyTooltip}>{btn}</UITooltip>;
  };

  const stateLabel = React.useCallback((state: ExecutionWorkerState): string => {
    switch (state) {
      case 'idle':
        return t('admin.nodes.workers.state.idle', undefined, 'Idle');
      case 'busy':
        return t('admin.nodes.workers.state.busy', undefined, 'Busy');
      case 'starting':
        return t('admin.nodes.workers.state.starting', undefined, 'Starting');
      case 'draining':
        return t('admin.nodes.workers.state.draining', undefined, 'Draining');
      case 'stopped':
      default:
        return t('admin.nodes.workers.state.stopped', undefined, 'Stopped');
    }
  }, [t]);

  const runtimeStateLabel = React.useCallback((state: string): string => {
    switch (state) {
      case 'ready':
        return t('admin.nodes.workers.runtimeState.ready', undefined, 'Ready');
      case 'stopped':
        return t('admin.nodes.workers.runtimeState.stopped', undefined, 'Stopped');
      case 'starting':
        return t('admin.nodes.workers.runtimeState.starting', undefined, 'Starting');
      case 'restarting':
        return t('admin.nodes.workers.runtimeState.restarting', undefined, 'Restarting');
      case 'reloading':
        return t('admin.nodes.workers.runtimeState.reloading', undefined, 'Reloading');
      case 'stopping':
        return t('admin.nodes.workers.runtimeState.stopping', undefined, 'Stopping');
      case 'failed':
        return t('admin.nodes.workers.runtimeState.failed', undefined, 'Failed');
      default:
        return state;
    }
  }, [t]);

  const isTransitioning = Boolean(
    watchingRecycle ||
    snapshot?.workers.some((worker) => worker.state === 'draining' || worker.state === 'starting'),
  );

  const projectOptions = React.useMemo(
    () => projects.map((project) => ({ value: project.id, label: project.name })),
    [projects],
  );

  const columns: UITableColumn<ExecutionWorkerSnapshot>[] = [
    {
      key: 'id',
      title: t('admin.nodes.workers.col.worker', undefined, 'Worker'),
      render: (_, worker) => (
        <div className={styles.nodeIdentity}>
          <div className={styles.workerIdRow}>
            <code className={styles.monoId}>{worker.id}</code>
            {recentWorkerIds.has(worker.id) ? (
              <span className={styles.workerNewBadge}>
                {t('admin.nodes.workers.newWorkerBadge', undefined, 'New')}
              </span>
            ) : null}
          </div>
          {worker.pid !== undefined ? (
            <span className={styles.nodeSubline}>{`PID ${worker.pid}`}</span>
          ) : null}
        </div>
      ),
    },
    {
      key: 'state',
      title: t('admin.nodes.workers.col.state', undefined, 'State'),
      width: 140,
      render: (_, worker) => (
        <UIStatusBadge
          status={worker.state}
          variant={workerBadgeVariant(worker.state)}
          label={stateLabel(worker.state)}
        />
      ),
    },
    {
      key: 'health',
      title: t('admin.nodes.workers.col.health', undefined, 'Health'),
      width: 130,
      render: (_, worker) => {
        if (worker.state === 'draining') {
          return (
            <span className={styles.mutedText}>
              {t('admin.nodes.workers.health.restarting', undefined, 'Restarting')}
            </span>
          );
        }
        if (worker.state === 'starting') {
          return (
            <span className={styles.mutedText}>
              {t('admin.nodes.workers.health.starting', undefined, 'Starting')}
            </span>
          );
        }
        if (worker.state === 'stopped') {
          return <span className={styles.mutedText}>—</span>;
        }
        if (worker.healthy) {
          return (
            <span className={styles.workerHealthHealthy}>
              {t('admin.nodes.workers.health.healthy', undefined, 'Healthy')}
            </span>
          );
        }
        return (
          <UITag variant="warning">
            {t('admin.nodes.workers.health.unhealthy', undefined, 'Degraded')}
          </UITag>
        );
      },
    },
    {
      key: 'requests',
      title: t('admin.nodes.workers.col.requests', undefined, 'Requests'),
      align: 'right',
      width: 100,
      render: (_, worker) => <span className={styles.tabular}>{worker.requestCount}</span>,
    },
    {
      key: 'uptime',
      title: t('admin.nodes.workers.col.uptime', undefined, 'Uptime'),
      align: 'right',
      width: 100,
      render: (_, worker) => <span className={styles.tabular}>{formatDuration(worker.uptimeMs)}</span>,
    },
    {
      key: 'lastError',
      title: t('admin.nodes.workers.col.lastError', undefined, 'Last error'),
      render: (_, worker) =>
        worker.lastError ? (
          <span className={styles.nodeSubline}>{worker.lastError}</span>
        ) : (
          <span className={styles.mutedText}>—</span>
        ),
    },
    {
      key: 'actions',
      title: t('admin.nodes.workers.col.actions', undefined, 'Actions'),
      align: 'right',
      width: 140,
      render: (_, worker) => {
        const isDraining = worker.state === 'draining';
        const btn = (
          <UIButton
            size="small"
            disabled={!canWrite || !actionsReady || worker.state !== 'idle' || recyclingId !== null}
            loading={recyclingId === worker.id}
            onClick={() => { void handleRecycle(worker); }}
          >
            {isDraining
              ? t('admin.nodes.workers.restartingAction', undefined, 'Restarting…')
              : t('admin.nodes.workers.recycleAction', undefined, 'Recycle')}
          </UIButton>
        );
        return canWrite ? btn : <UITooltip title={readOnlyTooltip}>{btn}</UITooltip>;
      },
    },
  ];

  if (projects.length === 0) {
    return (
      <UIEmptyState
        title={t('admin.nodes.workers.noProjectsTitle', undefined, 'No projects available')}
        description={t(
          'admin.nodes.workers.noProjectsDescription',
          undefined,
          'Register a project to inspect its local execution workers.',
        )}
      />
    );
  }

  return (
    <div className={styles.nodesStack}>
      <div className={styles.nodeToolbar}>
        <div className={styles.nodeToolbarLeft}>
          <UISelect
            aria-label={t('admin.nodes.workers.projectSelectAria', undefined, 'Select project')}
            style={{ minWidth: 220 }}
            value={selectedProjectId || undefined}
            options={projectOptions}
            placeholder={t('admin.nodes.workers.projectPlaceholder', undefined, 'Select project')}
            onChange={(value) => {
              if (typeof value === 'string') {
                handleProjectChange(value);
              }
            }}
          />
          {isTransitioning ? (
            <span className={styles.workerLiveStatus} role="status" aria-live="polite">
              <span className={styles.workerLiveDot} aria-hidden="true" />
              {t('admin.nodes.workers.updatingPool', undefined, 'Updating pool…')}
            </span>
          ) : null}
        </div>
        <div className={styles.workerToolbarActions}>
          <UIButton
            icon={<UIIcon name="refresh" size="sm" />}
            loading={loading}
            onClick={() => { void loadSnapshot(selectedProjectId); }}
          >
            {t('admin.nodes.refresh', undefined, 'Refresh')}
          </UIButton>
          {renderWarmButton()}
        </div>
      </div>

      {!canWrite ? (
        <UIAlert
          variant="info"
          showIcon
          message={readOnlyTooltip}
        />
      ) : null}

      {loading && !snapshot ? (
        <UISkeletonTable
          columns={['2fr', '110px', '100px', '90px', '90px', '1fr', '110px']}
          rows={4}
          label={t('admin.nodes.workers.loading', undefined, 'Loading local workers…')}
        />
      ) : error ? (
        <UIErrorState
          layout="panel"
          title={t('admin.nodes.workers.loadErrorTitle', undefined, 'Failed to load local workers')}
          description={error}
          showRetry
          retryText={t('admin.nodes.retry', undefined, 'Retry')}
          onRetry={() => { void loadSnapshot(selectedProjectId); }}
        />
      ) : snapshot ? (
        <>
          <UIMetricStrip
            metrics={[
              {
                key: 'mode',
                label: t('admin.nodes.workers.metrics.poolStatus', undefined, 'Pool status'),
                value: runtimeStateLabel(snapshot.runtimeState),
                sublabel: snapshot.mode,
                tone: snapshot.runtimeState === 'ready' ? 'default' : 'muted',
              },
              {
                key: 'capacity',
                label: t('admin.nodes.workers.metrics.availableBusy', undefined, 'Available / Busy'),
                value: `${snapshot.summary.idle} / ${snapshot.summary.busy}`,
                sublabel: t(
                  'admin.nodes.workers.metrics.totalSublabel',
                  { total: snapshot.summary.total },
                  '{total} total',
                ),
                tone: snapshot.summary.idle > 0 ? 'success' : 'muted',
              },
              {
                key: 'queue',
                label: t('admin.nodes.workers.metrics.queue', undefined, 'Queue'),
                value: snapshot.summary.queued,
                tone: snapshot.summary.queued > 0 ? 'warning' : 'muted',
              },
              {
                key: 'latency',
                label: t('admin.nodes.workers.metrics.avgLatency', undefined, 'Avg latency'),
                value: snapshot.stats ? `${Math.round(snapshot.stats.avgExecutionTimeMs)} ms` : '—',
                sublabel: snapshot.stats?.p95ExecutionTimeMs !== undefined
                  ? `P95: ${Math.round(snapshot.stats.p95ExecutionTimeMs)} ms`
                  : 'P95: —',
                tone: 'default',
              },
            ]}
          />

          {snapshot.lastStartFailure ? (
            <UIAlert
              variant="warning"
              showIcon
              message={t('admin.nodes.workers.lastStartFailureTitle', undefined, 'Last startup failure')}
              description={`${snapshot.lastStartFailure.code}: ${snapshot.lastStartFailure.message} (attempt ${snapshot.lastStartFailure.attempt}, retry in ${snapshot.lastStartFailure.retryInMs}ms)`}
            />
          ) : null}

          <div className={styles.workerLimitsBar}>
            <div className={styles.workerLimitsItems}>
              {snapshot.limits ? (
                <>
                  <span className={styles.workerLimitItem}>
                    {`${t('admin.nodes.workers.limits.poolSize', undefined, 'Pool size')}: ${snapshot.limits.min}–${snapshot.limits.max}`}
                  </span>
                  <span className={styles.workerLimitSep} aria-hidden="true">·</span>
                  <span className={styles.workerLimitItem}>
                    {`${t('admin.nodes.workers.limits.maxRequests', undefined, 'Max requests')}: ${snapshot.limits.maxRequestsPerWorker}`}
                  </span>
                  <span className={styles.workerLimitSep} aria-hidden="true">·</span>
                  <span className={styles.workerLimitItem}>
                    {`${t('admin.nodes.workers.limits.maxUptime', undefined, 'Max uptime')}: ${formatDuration(snapshot.limits.maxUptimeMsPerWorker)}`}
                  </span>
                  <span className={styles.workerLimitSep} aria-hidden="true">·</span>
                  <span className={styles.workerLimitItem}>
                    {`${t('admin.nodes.workers.limits.maxQueue', undefined, 'Max queue')}: ${snapshot.limits.maxQueueSize}`}
                  </span>
                </>
              ) : (
                <span className={styles.workerLimitItem}>
                  {t(
                    'admin.nodes.workers.limits.readOnlyNotice',
                    undefined,
                    'Worker sizing limits are read-only here and managed in platform configuration.',
                  )}
                </span>
              )}
            </div>
            <Link to={PLATFORM_ADMIN_PATHS.CONFIGURATION} className={styles.workerConfigLink}>
              {t('admin.nodes.workers.openConfiguration', undefined, 'Open Configuration')}
            </Link>
          </div>

          {snapshot.runtimeState !== 'ready' ? (
            <UIEmptyState
              title={t(
                'admin.nodes.workers.runtimeStoppedTitle',
                undefined,
                'Project runtime is not running',
              )}
              description={t(
                'admin.nodes.workers.runtimeStoppedDescription',
                undefined,
                'Viewing this tab does not cold-start the runtime. Click Warm up when you want to start and prewarm local workers.',
              )}
              action={renderWarmButton(undefined, true)}
            />
          ) : snapshot.mode !== 'worker-pool' ? (
            <UIAlert
              variant="info"
              showIcon
              message={t(
                'admin.nodes.workers.notWorkerPoolTitle',
                { mode: snapshot.mode },
                'Active execution mode is {mode}',
              )}
              description={t(
                'admin.nodes.workers.notWorkerPoolDescription',
                undefined,
                'Per-worker inspection and recycling are available when execution mode is set to worker-pool in Configuration.',
              )}
            />
          ) : snapshot.workers.length === 0 ? (
            <UIEmptyState
              title={t('admin.nodes.workers.emptyTitle', undefined, 'No local workers running yet')}
              description={t(
                'admin.nodes.workers.emptyDescription',
                undefined,
                'Warm up the pool to pre-spawn workers before the first request arrives.',
              )}
              action={renderWarmButton(undefined, true)}
            />
          ) : (
            <UITable<ExecutionWorkerSnapshot>
              ariaLabel={t('admin.nodes.workers.tableAria', undefined, 'Local execution workers')}
              rowKey="id"
              columns={columns}
              dataSource={snapshot.workers}
              pagination={false}
            />
          )}
        </>
      ) : null}
    </div>
  );
}
