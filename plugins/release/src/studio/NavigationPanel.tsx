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
import type {
  VersionsSyncRequest,
  VersionsSyncResponse,
} from '../contracts/index.js';
import type { ReliabilityAnalyticsResponse, ReliabilitySyncRequest, ReliabilitySyncResponse } from '../contracts/schema/reliability.schema.js';
import {
  formatRatePercent,
  resolveReliabilityHealthTone,
  type ReliabilityStatusDotTone,
} from './components/reliability-logic';

const PRIMARY_NAV_IDS = new Set([
  'release.overview',
  'release.reliability',
  'release.settings',
]);

const DESTINATION_ICONS: Record<string, string> = {
  'release.overview': 'RocketOutlined',
  'release.reliability': 'LineChartOutlined',
  'release.settings': 'SettingOutlined',
};

function toneColor(tone: ReliabilityStatusDotTone): string {
  switch (tone) {
    case 'success':
      return 'var(--success)';
    case 'warning':
      return 'var(--warning)';
    case 'error':
      return 'var(--error)';
    default:
      return 'var(--text-tertiary)';
  }
}

function HealthDot({ tone, label }: { tone: ReliabilityStatusDotTone; label: string }) {
  return (
    <span
      role="img"
      aria-label={label}
      style={{
        display: 'inline-block',
        width: 7,
        height: 7,
        borderRadius: '50%',
        background: toneColor(tone),
        flexShrink: 0,
      }}
    />
  );
}

export default function NavigationPanel({ pathname, destinations, navigate }: StudioPanelProps) {
  const { t } = usePluginI18n('@kb-labs/release');
  const { data, refetch } = useData<ReliabilityAnalyticsResponse>(
    '/v1/plugins/release/reliability?window=30d&limit=1',
    {
      retry: false,
      pollingMs: 60_000,
    },
  );
  const reliabilitySync = useMutateData<ReliabilitySyncRequest, ReliabilitySyncResponse>(
    '/v1/plugins/release/reliability/sync',
    'POST',
  );
  const versionsSync = useMutateData<VersionsSyncRequest, VersionsSyncResponse>(
    '/v1/plugins/release/versions/sync',
    'POST',
  );
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  const visibleDestinations = React.useMemo(
    () => destinations.filter((dest) => PRIMARY_NAV_IDS.has(dest.id)),
    [destinations],
  );

  const syncAction = useAsyncAction(
    async () => {
      let relErr: unknown = null;
      let verErr: unknown = null;

      try {
        await reliabilitySync.mutateAsync({ limit: 60 });
      } catch (err) {
        relErr = err;
      }

      try {
        await versionsSync.mutateAsync({});
      } catch (err) {
        verErr = err;
      }

      if (relErr !== null && verErr !== null) {
        throw relErr;
      }
      await refetch();
    },
    { errorMode: 'toast' },
  );

  const tone = resolveReliabilityHealthTone(data);
  const firstPassPct = data?.metrics ? formatRatePercent(data.metrics.firstPassSuccessRate) : null;

  const statusLabel = (() => {
    if (!data) {
      return t('nav.status.loading', undefined, 'Releases');
    }
    if (data.storageStatus === 'unavailable' || data.healthState === 'degraded') {
      return t('reliability.health.degraded', undefined, 'Storage unavailable');
    }
    if (data.healthState === 'insufficient-data') {
      return t('nav.status.insufficient', { count: data.sampleSize }, `Low data (n=${data.sampleSize})`);
    }
    if (tone === 'error') {
      return t('nav.status.degraded', { value: firstPassPct ?? '—' }, `Degraded · ${firstPassPct ?? '—'}`);
    }
    if (tone === 'warning') {
      return t('nav.status.watch', { value: firstPassPct ?? '—' }, `Needs attention · ${firstPassPct ?? '—'}`);
    }
    return t('nav.status.healthy', { value: firstPassPct ?? '—' }, `Healthy · ${firstPassPct ?? '—'}`);
  })();

  const renderMeta = (destId: string): React.ReactNode => {
    if (!data || destId !== 'release.reliability' || !data.metrics || firstPassPct === '—') {
      return null;
    }
    return (
      <span
        style={{
          fontSize: 11,
          fontVariantNumeric: 'tabular-nums',
          color:
            tone === 'error'
              ? 'var(--error)'
              : tone === 'warning'
                ? 'var(--warning)'
                : 'var(--text-tertiary)',
          flexShrink: 0,
        }}
      >
        {firstPassPct}
      </span>
    );
  };

  return (
    <nav
      aria-label={t('nav.ariaLabel', undefined, 'Release navigation')}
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
        {visibleDestinations.map((dest) => {
          const isActive =
            pathname === dest.path ||
            (dest.id === 'release.overview' &&
              (pathname === '/p/release' ||
                pathname === '/p/release/' ||
                pathname === '/p/release/versions' ||
                pathname === '/p/release/prepare'));
          const isHovered = hoveredId === dest.id;
          const iconName = DESTINATION_ICONS[dest.id] ?? 'RocketOutlined';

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
          <HealthDot tone={tone} label={statusLabel} />
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {statusLabel}
          </span>
        </div>
        <UIButton
          variant="text"
          size="small"
          aria-label={t('nav.syncAria', undefined, 'Sync releases and reliability')}
          title={t('releases.sync', undefined, 'Sync')}
          disabled={syncAction.isPending}
          icon={<UIIcon name="SyncOutlined" spin={syncAction.isPending} style={{ fontSize: 13 }} />}
          onClick={() => void syncAction.run()}
          style={{ width: 26, height: 26, padding: 0, flexShrink: 0, color: 'var(--text-tertiary)' }}
        />
      </div>
    </nav>
  );
}
