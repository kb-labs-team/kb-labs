import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIButton,
  UICard,
  UIErrorState,
  UIMetricStrip,
  UIPage,
  UIPageHeader,
  UISkeletonList,
  UIStatusMark,
  UITimeline,
} from '@kb-labs/studio-ui-kit';
import { useSystemEvents } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import type { RegistryEvent, HealthEvent } from '@kb-labs/studio-data-client';
import styles from './system-events-page.module.css';

function formatTime(timestamp: string): string {
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.getTime())) return timestamp;
  return parsed.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/**
 * System Events Live Feed Page
 *
 * Shows real-time health and registry events with honest SSE connection state & reconnect (S-378.7).
 */
export function SystemEventsPage() {
  const { t } = useLocale();
  const sources = useDataSources();
  const { events, connectionStatus, error, reconnect, clearEvents } = useSystemEvents(sources.observability);
  const [paused, setPaused] = React.useState(false);
  const [frozenEvents, setFrozenEvents] = React.useState(events);

  React.useEffect(() => {
    if (!paused) {
      setFrozenEvents(events);
    }
  }, [events, paused]);

  const visibleEvents = paused ? frozenEvents : events;
  const latestHealth = visibleEvents.find((e) => e.type === 'health') as HealthEvent | undefined;
  const latestRegistry = visibleEvents.find((e) => e.type === 'registry') as RegistryEvent | undefined;

  const statusTone =
    connectionStatus === 'connected'
      ? 'success'
      : connectionStatus === 'reconnecting'
        ? 'warning'
        : connectionStatus === 'error'
          ? 'error'
          : 'default';

  const statusLabel =
    connectionStatus === 'connected'
      ? t('observability.systemEvents.live', undefined, 'Live')
      : connectionStatus === 'reconnecting'
        ? t('observability.systemEvents.reconnecting', undefined, 'Reconnecting…')
        : connectionStatus === 'error'
          ? t('observability.systemEvents.disconnected', undefined, 'Disconnected')
          : t('observability.systemEvents.connecting', undefined, 'Connecting…');

  const summaryMetrics = [
    {
      label: t('observability.systemEvents.labelStatus', undefined, 'Status'),
      value: latestHealth
        ? (latestHealth.ready
          ? t('observability.systemEvents.statusReady', undefined, 'Ready')
          : t('observability.systemEvents.statusNotReady', undefined, 'Not ready'))
        : '—',
      valueColor: latestHealth ? (latestHealth.ready ? 'var(--success-text)' : 'var(--error-text)') : undefined,
    },
    {
      label: t('observability.systemEvents.labelPluginsMounted', undefined, 'Plugins mounted'),
      value: latestHealth?.pluginsMounted !== undefined
        ? (latestHealth.pluginsFailed !== undefined
          ? `${latestHealth.pluginsMounted}/${latestHealth.pluginsMounted + latestHealth.pluginsFailed}`
          : latestHealth.pluginsMounted)
        : '—',
    },
    {
      label: t('observability.systemEvents.labelRedis', undefined, 'Redis'),
      value: latestHealth
        ? (latestHealth.redisEnabled
          ? (latestHealth.redisHealthy
            ? t('observability.systemEvents.redisHealthy', undefined, 'Healthy')
            : t('observability.systemEvents.redisUnhealthy', undefined, 'Unhealthy'))
          : t('observability.systemEvents.redisDisabled', undefined, 'Disabled'))
        : '—',
      valueColor: latestHealth?.redisEnabled
        ? (latestHealth.redisHealthy ? 'var(--success-text)' : 'var(--error-text)')
        : 'var(--text-tertiary)',
    },
    {
      label: t('observability.systemEvents.labelRegistry', undefined, 'Registry'),
      value: latestRegistry
        ? `${latestRegistry.stale
          ? t('observability.systemEvents.registryStale', undefined, 'Stale')
          : t('observability.systemEvents.registryFresh', undefined, 'Fresh')} · ${String(latestRegistry.rev).substring(0, 8)}`
        : '—',
      valueColor: latestRegistry?.stale ? 'var(--warning-text)' : undefined,
    },
  ];

  const localizedHealthStatus = (status: string) => {
    if (status === 'healthy') return t('observability.metrics.statusHealthy', undefined, 'healthy');
    if (status === 'unhealthy') return t('observability.metrics.statusUnhealthy', undefined, 'unhealthy');
    return status;
  };

  return (
    <UIPage>
      <UIPageHeader
        title={t('observability.systemEvents.title', undefined, 'System Events')}
        description={t('observability.systemEvents.description', undefined, 'Real-time health and registry event stream')}
        actions={
          <div className={styles.headerActions}>
            <UIStatusMark tone={statusTone} label={statusLabel} />
            <UIButton
              size="small"
              disabled={connectionStatus === 'error'}
              onClick={() => setPaused((v) => !v)}
            >
              {paused
                ? t('observability.logs.resume', undefined, 'Resume')
                : t('observability.logs.pause', undefined, 'Pause')}
            </UIButton>
            <UIButton
              size="small"
              variant="text"
              onClick={() => {
                clearEvents();
                setFrozenEvents([]);
              }}
            >
              {t('observability.logs.clear', undefined, 'Clear')}
            </UIButton>
          </div>
        }
      />

      <div className={styles.stack}>
        {error && connectionStatus === 'error' && (
          <UIErrorState
            layout="panel"
            title={t('observability.systemEvents.streamUnavailableTitle', undefined, 'Event stream unavailable')}
            description={t(
              'observability.systemEvents.streamUnavailableDescription',
              { message: error.message },
              '{message} — Check that the selected project runtime is running.',
            )}
            showRetry
            retryText={t('observability.logs.reconnect', undefined, 'Reconnect')}
            onRetry={reconnect}
          />
        )}

        <UIMetricStrip metrics={summaryMetrics} />

        <UICard
          title={t('observability.systemEvents.liveEventFeed', undefined, 'Live event feed')}
          extra={
            <span className={styles.extraCount}>
              {t(
                'observability.systemEvents.eventCount',
                { count: visibleEvents.length },
                '{count, plural, one {# event} other {# events}}',
              )}
            </span>
          }
        >
          {visibleEvents.length > 0 ? (
            <UITimeline
              items={visibleEvents.map((event, index) => {
                if (event.type === 'health') {
                  const healthEvent = event as HealthEvent;
                  const ok = healthEvent.ready && healthEvent.status === 'healthy';
                  return {
                    key: index,
                    dot: (
                      <span
                        className={`${styles.dot} ${ok ? styles.dotSuccess : styles.dotError}`}
                      />
                    ),
                    children: (
                      <div className={styles.eventItem}>
                        <div className={styles.eventHeader}>
                          <span className={styles.eventTitle}>
                            {t(
                              'observability.systemEvents.healthItemTitle',
                              { status: localizedHealthStatus(healthEvent.status) },
                              'Health · {status}',
                            )}
                          </span>
                          {!healthEvent.ready && healthEvent.reason && (
                            <span className={styles.eventWarning}>{healthEvent.reason}</span>
                          )}
                          <span className={styles.eventTime}>
                            {formatTime(healthEvent.ts)}
                          </span>
                        </div>
                        <div className={styles.eventMeta}>
                          {healthEvent.pluginsMounted !== undefined && healthEvent.pluginsFailed !== undefined
                            ? t(
                                'observability.systemEvents.pluginsSummary',
                                { mounted: healthEvent.pluginsMounted, failed: healthEvent.pluginsFailed },
                                '{mounted} mounted, {failed} failed',
                              )
                            : t('observability.systemEvents.pluginStatusUnavailable', undefined, 'Plugin status unavailable')}
                          {healthEvent.redisEnabled
                            ? t(
                                'observability.systemEvents.redisInline',
                                {
                                  state: healthEvent.redisHealthy
                                    ? t('observability.systemEvents.redisInlineHealthy', undefined, 'healthy')
                                    : t('observability.systemEvents.redisInlineUnhealthy', undefined, 'unhealthy'),
                                },
                                ' · Redis {state}',
                              )
                            : ''}
                        </div>
                      </div>
                    ),
                  };
                }

                const registryEvent = event as RegistryEvent;
                return {
                  key: index,
                  dot: (
                    <span
                      className={`${styles.dot} ${registryEvent.stale ? styles.dotWarning : styles.dotNeutral}`}
                    />
                  ),
                  children: (
                    <div className={styles.eventItem}>
                      <div className={styles.eventHeader}>
                        <span className={styles.eventTitle}>
                          {t(
                            'observability.systemEvents.registryItemTitle',
                            { rev: String(registryEvent.rev).substring(0, 8) },
                            'Registry · {rev}',
                          )}
                        </span>
                        {(registryEvent.stale || registryEvent.partial) && (
                          <span className={styles.eventWarning}>
                            {[
                              registryEvent.stale ? t('observability.systemEvents.flagStale', undefined, 'stale') : '',
                              registryEvent.partial ? t('observability.systemEvents.flagPartial', undefined, 'partial') : '',
                            ].filter(Boolean).join(', ')}
                          </span>
                        )}
                        <span className={styles.eventTime}>
                          {formatTime(registryEvent.generatedAt)}
                        </span>
                      </div>
                      {registryEvent.checksum && (
                        <div className={styles.eventChecksum}>
                          {registryEvent.checksum.substring(0, 16)}
                          {registryEvent.previousChecksum
                            ? t('observability.systemEvents.checksumUpdated', undefined, ' (updated)')
                            : ''}
                        </div>
                      )}
                    </div>
                  ),
                };
              })}
            />
          ) : connectionStatus === 'error' ? (
            <div className={styles.emptyState}>
              {t('observability.systemEvents.emptyDisconnected', undefined, 'No events received while disconnected.')}
            </div>
          ) : connectionStatus === 'connected' ? (
            <div className={styles.emptyState}>
              {t('observability.systemEvents.listening', undefined, 'Listening for health and registry events…')}
            </div>
          ) : (
            <UISkeletonList
              rows={5}
              trailing="meta"
              bordered={false}
              compact
              label={t('observability.systemEvents.loading', undefined, 'Connecting to event stream…')}
            />
          )}
        </UICard>
      </div>
    </UIPage>
  );
}
