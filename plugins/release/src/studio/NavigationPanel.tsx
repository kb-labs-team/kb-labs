import React from 'react';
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
import './pages/ReleasePage.css';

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

function HealthDot({ tone, label }: { tone: ReliabilityStatusDotTone; label: string }) {
  const toneClass =
    tone === 'success'
      ? ' kb-rel-nav-dot--success'
      : tone === 'warning'
        ? ' kb-rel-nav-dot--warning'
        : tone === 'error'
          ? ' kb-rel-nav-dot--error'
          : '';
  return <span role="img" aria-label={label} className={`kb-rel-nav-dot${toneClass}`} />;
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
    const metaToneClass =
      tone === 'error'
        ? ' kb-rel-nav-meta--error'
        : tone === 'warning'
          ? ' kb-rel-nav-meta--warning'
          : '';
    return <span className={`kb-rel-nav-meta${metaToneClass}`}>{firstPassPct}</span>;
  };

  return (
    <nav aria-label={t('nav.ariaLabel', undefined, 'Release navigation')} className="kb-rel-nav">
      <div className="kb-rel-nav-list">
        {visibleDestinations.map((dest) => {
          const isActive =
            pathname === dest.path ||
            (dest.id === 'release.overview' &&
              (pathname === '/p/release' ||
                pathname === '/p/release/' ||
                pathname === '/p/release/versions' ||
                pathname === '/p/release/prepare'));
          const iconName = DESTINATION_ICONS[dest.id] ?? 'RocketOutlined';

          return (
            <button
              key={dest.id}
              type="button"
              aria-current={isActive ? 'page' : undefined}
              onClick={() => navigate(dest.id)}
              className={`kb-rel-nav-item${isActive ? ' kb-rel-nav-item--active' : ''}`}
            >
              <UIIcon name={iconName} className="kb-rel-nav-icon" />
              <span className="kb-rel-nav-label">{dest.label}</span>
              {renderMeta(dest.id)}
            </button>
          );
        })}
      </div>

      <div className="kb-rel-nav-footer">
        <div className="kb-rel-nav-status">
          <HealthDot tone={tone} label={statusLabel} />
          <span className="kb-rel-nav-status-label">{statusLabel}</span>
        </div>
        <UIButton
          variant="text"
          size="small"
          aria-label={t('nav.syncAria', undefined, 'Sync releases and reliability')}
          title={t('releases.sync', undefined, 'Sync')}
          disabled={syncAction.isPending}
          icon={<UIIcon name="SyncOutlined" spin={syncAction.isPending} className="kb-rel-nav-sync-icon" />}
          onClick={() => void syncAction.run()}
          className="kb-rel-nav-sync-btn"
        />
      </div>
    </nav>
  );
}
