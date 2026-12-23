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
      style={{
        display: 'inline-block',
        width: 7,
        height: 7,
        borderRadius: '50%',
        background: color,
        flexShrink: 0,
      }}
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
          style={{
            fontSize: 11,
            fontVariantNumeric: 'tabular-nums',
            color: data.renewals.overdueCount > 0 ? 'var(--error)' : 'var(--warning)',
            flexShrink: 0,
          }}
        >
          {dueAlerts}
        </span>
      );
    }
    if (destId === 'finops.ci' && data.ci.totalBillableMinutes > 0) {
      return (
        <span
          style={{
            fontSize: 11,
            fontVariantNumeric: 'tabular-nums',
            color: data.ci.wastedSharePct >= 35 ? 'var(--warning)' : 'var(--text-tertiary)',
            flexShrink: 0,
          }}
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
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100%',
        minHeight: 0,
        boxSizing: 'border-box',
        paddingTop: 2,
      }}
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1, flex: 1 }}>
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
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                width: '100%',
                height: 32,
                padding: '0 10px',
                border: 0,
                borderRadius: 6,
                background: isActive ? 'var(--bg-tertiary)' : isHovered ? 'var(--bg-hover)' : 'transparent',
                color: isActive || isHovered ? 'var(--text-primary)' : 'var(--text-secondary)',
                fontSize: 13,
                lineHeight: '20px',
                fontWeight: isActive ? 500 : 400,
                textAlign: 'left',
                cursor: 'pointer',
                transition: 'background var(--motion-fast) var(--ease-out), color var(--motion-fast) var(--ease-out)',
              }}
            >
              <UIIcon
                name={iconName}
                style={{
                  fontSize: 15,
                  width: 16,
                  flexShrink: 0,
                  color: isActive ? 'var(--text-primary)' : 'var(--text-tertiary)',
                }}
              />
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {dest.label}
              </span>
              {renderMeta(dest.id)}
            </button>
          );
        })}
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 8,
          borderTop: '1px solid var(--border-primary)',
          padding: '8px 6px 2px',
          marginTop: 8,
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            minWidth: 0,
            fontSize: 12,
            color: 'var(--text-secondary)',
          }}
        >
          <Dot color={overall.color} label={overall.label} />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {overall.label}
          </span>
        </div>
        <UIButton
          variant="text"
          size="small"
          aria-label={t('common.syncNow', undefined, 'Sync now')}
          title={t('common.syncNow', undefined, 'Sync now')}
          disabled={syncAction.isPending}
          icon={<UIIcon name="SyncOutlined" spin={syncAction.isPending} style={{ fontSize: 13 }} />}
          onClick={() => void syncAction.run()}
          style={{ width: 26, height: 26, padding: 0, flexShrink: 0, color: 'var(--text-tertiary)' }}
        />
      </div>
    </nav>
  );
}
