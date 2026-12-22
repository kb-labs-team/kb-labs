import {
  UICard,
  UIAlert,
  UITimeline,
  UIStatusMark,
  UISkeleton,
  UIPage,
  UIPageHeader,
} from '@kb-labs/studio-ui-kit';
import { useSystemEvents } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';
import type { RegistryEvent, HealthEvent } from '@kb-labs/studio-data-client';
import { AnalyticsSummaryStrip } from '../components/analytics-summary-strip';

function formatTime(timestamp: string): string {
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.getTime())) return timestamp;
  return parsed.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

/**
 * System Events Live Feed Page
 *
 * Shows real-time system events from /events/registry SSE stream.
 */
export function SystemEventsPage() {
  const sources = useDataSources();
  const { events, isConnected, error } = useSystemEvents(sources.observability);

  const latestHealth = events.find((e) => e.type === 'health') as HealthEvent | undefined;
  const latestRegistry = events.find((e) => e.type === 'registry') as RegistryEvent | undefined;

  const summaryMetrics = [
    {
      label: 'Status',
      value: latestHealth ? (latestHealth.ready ? 'Ready' : 'Not ready') : '—',
      valueColor: latestHealth ? (latestHealth.ready ? 'var(--success-text)' : 'var(--error-text)') : undefined,
    },
    {
      label: 'Plugins mounted',
      value: latestHealth?.pluginsMounted !== undefined
        ? (latestHealth.pluginsFailed !== undefined
          ? `${latestHealth.pluginsMounted}/${latestHealth.pluginsMounted + latestHealth.pluginsFailed}`
          : latestHealth.pluginsMounted)
        : '—',
    },
    {
      label: 'Redis',
      value: latestHealth
        ? (latestHealth.redisEnabled ? (latestHealth.redisHealthy ? 'Healthy' : 'Unhealthy') : 'Disabled')
        : '—',
      valueColor: latestHealth?.redisEnabled
        ? (latestHealth.redisHealthy ? 'var(--success-text)' : 'var(--error-text)')
        : 'var(--text-tertiary)',
    },
    {
      label: 'Registry',
      value: latestRegistry
        ? `${latestRegistry.stale ? 'Stale' : 'Fresh'} · ${String(latestRegistry.rev).substring(0, 8)}`
        : '—',
      valueColor: latestRegistry?.stale ? 'var(--warning-text)' : undefined,
    },
  ];

  return (
    <UIPage>
      <UIPageHeader
        title="System Events"
        description="Real-time health and registry event stream"
        actions={
          <UIStatusMark
            tone={error ? 'error' : isConnected ? 'success' : 'default'}
            label={error ? 'Disconnected' : isConnected ? 'Live' : 'Connecting…'}
          />
        }
      />

      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {error && (
          <UIAlert
            message="Event stream unavailable"
            description={`${error.message} — Check that the selected project runtime is running.`}
            variant="error"
            showIcon
          />
        )}

        <AnalyticsSummaryStrip metrics={summaryMetrics} />

        <UICard
          title="Live event feed"
          extra={
            <span style={{ fontSize: 12, color: 'var(--text-tertiary)', fontVariantNumeric: 'tabular-nums' }}>
              {events.length} {events.length === 1 ? 'event' : 'events'}
            </span>
          }
        >
          {events.length > 0 ? (
            <UITimeline
              items={events.map((event, index) => {
                if (event.type === 'health') {
                  const healthEvent = event as HealthEvent;
                  const ok = healthEvent.ready && healthEvent.status === 'healthy';
                  return {
                    key: index,
                    dot: (
                      <span
                        style={{
                          display: 'inline-block',
                          width: 8,
                          height: 8,
                          borderRadius: '999px',
                          background: ok ? 'var(--success)' : 'var(--error)',
                        }}
                      />
                    ),
                    children: (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                        <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
                          <span style={{ fontSize: 13.5, fontWeight: 500, color: 'var(--text-primary)' }}>
                            Health · {healthEvent.status}
                          </span>
                          {!healthEvent.ready && healthEvent.reason && (
                            <span style={{ fontSize: 12, color: 'var(--warning-text)' }}>{healthEvent.reason}</span>
                          )}
                          <span
                            style={{
                              fontSize: 12,
                              color: 'var(--text-tertiary)',
                              fontVariantNumeric: 'tabular-nums',
                              fontFamily: 'var(--font-mono, ui-monospace, monospace)',
                            }}
                          >
                            {formatTime(healthEvent.ts)}
                          </span>
                        </div>
                        <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                          {healthEvent.pluginsMounted !== undefined && healthEvent.pluginsFailed !== undefined
                            ? `${healthEvent.pluginsMounted} mounted, ${healthEvent.pluginsFailed} failed`
                            : 'Plugin status unavailable'}
                          {healthEvent.redisEnabled
                            ? ` · Redis ${healthEvent.redisHealthy ? 'healthy' : 'unhealthy'}`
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
                      style={{
                        display: 'inline-block',
                        width: 8,
                        height: 8,
                        borderRadius: '999px',
                        background: registryEvent.stale ? 'var(--warning)' : 'var(--text-tertiary)',
                      }}
                    />
                  ),
                  children: (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                      <div style={{ display: 'flex', alignItems: 'baseline', gap: 10, flexWrap: 'wrap' }}>
                        <span style={{ fontSize: 13.5, fontWeight: 500, color: 'var(--text-primary)' }}>
                          Registry · {String(registryEvent.rev).substring(0, 8)}
                        </span>
                        {(registryEvent.stale || registryEvent.partial) && (
                          <span style={{ fontSize: 12, color: 'var(--warning-text)' }}>
                            {[registryEvent.stale ? 'stale' : '', registryEvent.partial ? 'partial' : ''].filter(Boolean).join(', ')}
                          </span>
                        )}
                        <span
                          style={{
                            fontSize: 12,
                            color: 'var(--text-tertiary)',
                            fontVariantNumeric: 'tabular-nums',
                            fontFamily: 'var(--font-mono, ui-monospace, monospace)',
                          }}
                        >
                          {formatTime(registryEvent.generatedAt)}
                        </span>
                      </div>
                      {registryEvent.checksum && (
                        <div
                          style={{
                            fontSize: 12,
                            color: 'var(--text-secondary)',
                            fontFamily: 'var(--font-mono, ui-monospace, monospace)',
                          }}
                        >
                          {registryEvent.checksum.substring(0, 16)}
                          {registryEvent.previousChecksum ? ' (updated)' : ''}
                        </div>
                      )}
                    </div>
                  ),
                };
              })}
            />
          ) : error ? (
            <div style={{ padding: '16px 0', fontSize: 13, color: 'var(--text-tertiary)' }}>
              No events received while disconnected.
            </div>
          ) : isConnected ? (
            <div style={{ padding: '16px 0', fontSize: 13, color: 'var(--text-tertiary)' }}>
              Listening for health and registry events…
            </div>
          ) : (
            <UISkeleton active lines={4} />
          )}
        </UICard>
      </div>
    </UIPage>
  );
}
