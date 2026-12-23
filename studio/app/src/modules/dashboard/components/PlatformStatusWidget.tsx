import React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UICard,
  UITag,
  UIAlert,
  UIEmptyState,
  UIIcon,
  UISkeleton,
  UIStatistic,
  UIRow,
  UICol,
} from '@kb-labs/studio-ui-kit';
import { usePlatformHealth } from '@kb-labs/studio-data-client';
import { useDataSources } from '../../../providers/data-sources-provider';

export function PlatformStatusWidget() {
  const { t } = useLocale();
  const sources = useDataSources();
  const { data, isLoading } = usePlatformHealth(sources.system);

  const isHealthy = !data || data.status === 'healthy';
  const statusColor = isHealthy ? 'green' : 'orange';
  const rawStatus = data?.status ?? 'unknown';
  const statusLabel = t(`dashboard.status.${rawStatus}`, undefined, rawStatus);

  const failedComponents = (data?.components ?? []).filter(c => c.lastError);
  const registry = data?.registry;
  const registryDegraded = Boolean(registry?.partial || registry?.stale);

  const title = (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
      <UIIcon name="dashboard" />
      <span>{t('dashboard.platformStatus.title', undefined, 'Platform Status')}</span>
      {data && (
        <UITag color={statusColor} style={{ marginLeft: 4 }}>
          {statusLabel}
        </UITag>
      )}
    </div>
  );

  return (
    <UICard title={title} style={{ height: '100%' }}>
      {isLoading ? (
        <UISkeleton active lines={4} />
      ) : !data ? (
        <UIEmptyState
          image={UIEmptyState.PRESENTED_IMAGE_SIMPLE}
          description={t('dashboard.platformStatus.empty', undefined, 'Platform health unavailable')}
        />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {registry && (
            <UIRow gutter={[16, 16]}>
              <UICol span={8}>
                <UIStatistic
                  title={t('dashboard.platformStatus.totalPlugins', undefined, 'Total Plugins')}
                  value={registry.total}
                  valueStyle={{ fontSize: 20 }}
                />
              </UICol>
              <UICol span={8}>
                <UIStatistic
                  title={t('dashboard.platformStatus.withRest', undefined, 'With REST')}
                  value={registry.withRest}
                  valueStyle={{ fontSize: 20 }}
                />
              </UICol>
              <UICol span={8}>
                <UIStatistic
                  title={t('dashboard.platformStatus.withStudio', undefined, 'With Studio')}
                  value={registry.withStudio}
                  valueStyle={{ fontSize: 20 }}
                />
              </UICol>
            </UIRow>
          )}

          {registryDegraded && registry && (
            <UIAlert
              variant="warning"
              showIcon
              icon={<UIIcon name="alert-triangle" color="warning" />}
              message={
                registry.stale
                  ? t('dashboard.platformStatus.registryStale', undefined, 'Registry snapshot is stale')
                  : t('dashboard.platformStatus.registryPartial', undefined, 'Registry snapshot is partial')
              }
              description={t('dashboard.platformStatus.registryDegradedHint', undefined, 'Some plugins may not be fully loaded. Restart kb-dev to refresh.')}
            />
          )}

          {failedComponents.length > 0 && (
            <div>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 8 }}>
                <UIIcon name="bug" style={{ marginRight: 4 }} />
                {t('dashboard.platformStatus.loadErrors', undefined, 'Plugin load errors')}
              </div>
              {failedComponents.map(c => (
                <div
                  key={c.id}
                  style={{
                    padding: '8px 10px',
                    borderRadius: 6,
                    background: 'var(--error-bg, rgba(255,77,79,0.06))',
                    marginBottom: 6,
                    fontSize: 12,
                  }}
                >
                  <div style={{ fontWeight: 500, color: 'var(--text-primary)', marginBottom: 2 }}>
                    {c.id}
                  </div>
                  <div style={{ color: 'var(--error)', wordBreak: 'break-all' }}>
                    {c.lastError}
                  </div>
                </div>
              ))}
            </div>
          )}

          {!registryDegraded && failedComponents.length === 0 && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                color: 'var(--success)',
                fontSize: 13,
                padding: '8px 0',
              }}
            >
              <UIIcon name="check-circle" color="success" />
              <span>{t('dashboard.platformStatus.allOperational', undefined, 'All systems operational')}</span>
            </div>
          )}
        </div>
      )}
    </UICard>
  );
}
