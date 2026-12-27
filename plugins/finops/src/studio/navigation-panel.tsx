import React, { useState } from 'react';
import {
  UIButton,
  UIIcon,
  useAsyncAction,
  useData,
  useMutateData,
  usePluginI18n,
  type StudioPanelProps,
} from '@kb-labs/sdk/studio';
import { overallLabel, type FinopsOverviewPayload } from './types';
import styles from './navigation-panel.module.css';

const DESTINATION_ICONS: Record<string, string> = {
  'finops.overview': 'DashboardOutlined',
  'finops.renewals': 'CalendarOutlined',
  'finops.ci': 'BarChartOutlined',
};

function Dot({ color, label }: { color: string; label: string }) {
  return (
    <span
      role="img"
      aria-label={label}
      className={styles.dot}
      style={{ background: color }}
    />
  );
}

export default function NavigationPanel({ pathname, destinations, navigate }: StudioPanelProps) {
  const { t } = usePluginI18n('@kb-labs/finops');
  const { data, refetch } = useData<FinopsOverviewPayload>('/v1/plugins/finops/overview', {
    retry: false,
    pollingMs: 60_000,
  });
  const syncMutation = useMutateData<Record<string, never>, unknown>('/v1/plugins/finops/sync', 'POST');
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const syncAction = useAsyncAction(
    async () => {
      await syncMutation.mutateAsync({});
      await refetch();
    },
    { errorMode: 'toast' },
  );

  const overall = overallLabel(data?.overall, t);
  const dueAlerts = (data?.renewals.overdueCount ?? 0) + (data?.renewals.dueSoonCount ?? 0);

  const renderMeta = (destId: string): React.ReactNode => {
    if (!data) return null;
    if (destId === 'finops.renewals' && dueAlerts > 0) {
      return (
        <span
          className={styles.metaBadge}
          style={{ color: data.renewals.overdueCount > 0 ? 'var(--error)' : 'var(--warning)' }}
        >
          {dueAlerts}
        </span>
      );
    }
    if (destId === 'finops.ci' && data.ci.totalBillableMinutes > 0) {
      return (
        <span
          className={styles.metaBadge}
          style={{ color: data.ci.wastedSharePct >= 35 ? 'var(--warning)' : 'var(--text-tertiary)' }}
        >
          {Math.round(data.ci.wastedSharePct)}%
        </span>
      );
    }
    return null;
  };

  return (
    <nav
      aria-label={t('nav.ariaLabel', undefined, 'FinOps navigation')}
      className={styles.nav}
    >
      <div className={styles.navList}>
        {destinations.map((dest) => {
          const isActive =
            pathname === dest.path ||
            (dest.id === 'finops.overview' && (pathname === '/p/finops' || pathname === '/p/finops/'));
          const isHovered = hoveredId === dest.id;
          const iconName = DESTINATION_ICONS[dest.id] ?? 'DashboardOutlined';

          return (
            <button
              key={dest.id}
              type="button"
              aria-current={isActive ? 'page' : undefined}
              onClick={() => navigate(dest.id)}
              onMouseEnter={() => setHoveredId(dest.id)}
              onMouseLeave={() => setHoveredId(null)}
              className={styles.navItem}
              style={{
                background: isActive ? 'var(--bg-tertiary)' : isHovered ? 'var(--bg-hover)' : 'transparent',
                color: isActive || isHovered ? 'var(--text-primary)' : 'var(--text-secondary)',
                fontWeight: isActive ? 500 : 400,
              }}
            >
              <UIIcon
                name={iconName}
                className={styles.navIcon}
                style={{ color: isActive ? 'var(--text-primary)' : 'var(--text-tertiary)' }}
              />
              <span className={styles.navLabel}>
                {dest.label}
              </span>
              {renderMeta(dest.id)}
            </button>
          );
        })}
      </div>

      <div className={styles.footer}>
        <div className={styles.status}>
          <Dot color={overall.color} label={overall.label} />
          <span className={styles.statusLabel}>
            {overall.label}
          </span>
        </div>
        <UIButton
          variant="text"
          size="small"
          aria-label={t('common.syncNow', undefined, 'Sync now')}
          title={t('common.syncNow', undefined, 'Sync now')}
          disabled={syncAction.isPending}
          icon={<UIIcon name="SyncOutlined" spin={syncAction.isPending} className={styles.syncIcon} />}
          onClick={() => void syncAction.run()}
          className={styles.syncButton}
        />
      </div>
    </nav>
  );
}
