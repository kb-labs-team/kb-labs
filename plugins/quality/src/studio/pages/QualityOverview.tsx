import * as React from 'react';
import {
  UIActionOverflow,
  UIButton,
  UIIcon,
  UIPage,
  UIPageHeader,
  UISegmented,
  UITabs,
  UITag,
  useData,
  useMutateData,
  usePermissions,
  usePluginI18n,
  useScopedHotkey,
  useShellBack,
} from '@kb-labs/sdk/studio';
import {
  QUALITY_BASE_PATH,
  QUALITY_RBAC_PERMISSIONS,
  QUALITY_ROUTES,
  type OverviewResponse,
  type ProviderRefreshRequest,
  type ProviderRefreshResponse,
  type QualityWindow,
} from '../../contracts/index.js';
import { ArchitectureView } from '../components/ArchitectureView';
import { AuditView } from '../components/AuditView';
import { HotspotsView } from '../components/HotspotsView';
import { OverviewView } from '../components/OverviewView';
import { SettingsView } from '../components/SettingsView';
import { StandardsView } from '../components/StandardsView';
import {
  buildQualitySearch,
  useQualityUrlState,
  type QualityTabKey,
  type QualityUrlParams,
} from '../components/quality-helpers';
import styles from '../components/QualityStudio.module.css';

export interface QualityOverviewProps {
  /** Optional query override used by deterministic component/SSR tests. */
  initialSearch?: string;
}

export default function QualityOverview({ initialSearch }: QualityOverviewProps = {}) {
  const { t } = usePluginI18n('@kb-labs/quality');
  const { hasPermission } = usePermissions();
  const { params, rawSearch, currentPath, updateParams } = useQualityUrlState(initialSearch);
  const [refreshToken, setRefreshToken] = React.useState(0);
  const [isRefreshingAll, setIsRefreshingAll] = React.useState(false);

  const canManage =
    hasPermission(QUALITY_RBAC_PERMISSIONS.MANAGE) || hasPermission('plugins:write');
  const canTighten =
    canManage || hasPermission(QUALITY_RBAC_PERMISSIONS.RATCHET_TIGHTEN);

  const isSettingsView = params.view === 'settings';

  // Preserve prior tab & window so shell back restores them cleanly
  const priorNavRef = React.useRef<{ tab: QualityTabKey; window: QualityWindow }>({
    tab: params.tab,
    window: params.window,
  });

  if (!isSettingsView) {
    priorNavRef.current = {
      tab: params.tab,
      window: params.window,
    };
  }

  const backSearch = buildQualitySearch(rawSearch, {
    view: null,
    tab: priorNavRef.current.tab,
    window: priorNavRef.current.window,
  });
  const backDestination = `${currentPath}${backSearch}`;

  const handleCloseSettings = React.useCallback(() => {
    updateParams({
      view: null,
      tab: priorNavRef.current.tab,
      window: priorNavRef.current.window,
    });
  }, [updateParams]);

  useShellBack(
    isSettingsView
      ? {
          to: backDestination,
          onBack: handleCloseSettings,
          label: t('settings.backToQuality', undefined, 'Back to Quality'),
        }
      : null,
  );

  const overviewQuery = useData<OverviewResponse>(
    `${QUALITY_BASE_PATH}${QUALITY_ROUTES.OVERVIEW}`,
    {
      params: { window: params.window },
      enabled: !isSettingsView,
    },
  );

  const refreshProvidersMutation = useMutateData<
    ProviderRefreshRequest,
    ProviderRefreshResponse
  >(`${QUALITY_BASE_PATH}${QUALITY_ROUTES.PROVIDERS_REFRESH}`, 'POST');

  const handleRefreshTelemetry = React.useCallback(async () => {
    setIsRefreshingAll(true);
    try {
      if (canTighten) {
        try {
          await refreshProvidersMutation.mutateAsync({ provider: 'all' });
        } catch {
          // Fall back to refetching active queries even if provider refresh fails
        }
      }
      setRefreshToken((prev) => prev + 1);
      if (params.tab === 'overview') {
        await overviewQuery.refetch();
      } else {
        void overviewQuery.refetch();
      }
    } finally {
      setIsRefreshingAll(false);
    }
  }, [canTighten, overviewQuery, params.tab, refreshProvidersMutation]);

  useScopedHotkey(
    'r',
    () => {
      if (!isSettingsView) {
        void handleRefreshTelemetry();
      }
    },
    { enabled: !isSettingsView },
  );

  const handleNavigateTab = React.useCallback(
    (
      nextTab: QualityTabKey,
      extra?: Partial<Record<keyof QualityUrlParams, string | null | undefined>>,
    ) => {
      updateParams({
        view: null,
        tab: nextTab,
        zone: null,
        filter: null,
        file: null,
        standard: null,
        rule: null,
        q: null,
        ...extra,
      });
    },
    [updateParams],
  );

  if (isSettingsView) {
    const requestedSettingsSection =
      params.filter === 'budgets' ||
      params.filter === 'guards' ||
      params.filter === 'classification'
        ? params.filter
        : 'all';
    return (
      <UIPage width="default">
        <SettingsView
          canManage={canManage}
          initialSection={requestedSettingsSection}
          onViewStandards={() => handleNavigateTab('standards')}
          onSaved={() => {
            setRefreshToken((prev) => prev + 1);
            void overviewQuery.refetch();
          }}
        />
      </UIPage>
    );
  }

  const isInitialOverviewLoading = overviewQuery.isLoading && !overviewQuery.data;
  const isNonGitRepo = overviewQuery.data?.meta.isGitRepo === false;
  const tabUsesWindow = params.tab === 'overview' || params.tab === 'hotspots';

  const windowControl = !tabUsesWindow || isInitialOverviewLoading ? null : isNonGitRepo ? (
    <UITag variant="neutral">
      {t('header.currentSnapshot', undefined, 'Current snapshot')}
    </UITag>
  ) : (
    <UISegmented
      size="small"
      value={params.window}
      options={[
        { label: t('window.7d', undefined, '7d'), value: '7d' },
        { label: t('window.30d', undefined, '30d'), value: '30d' },
        { label: t('window.90d', undefined, '90d'), value: '90d' },
      ]}
      onChange={(val) => updateParams({ window: String(val) as QualityWindow })}
    />
  );

  const headerPrimaryControls = (
    <div className={styles.headerWindowControls}>
      {windowControl}
      <UIButton
        variant="text"
        size="small"
        className={styles.headerRefreshBtn}
        icon={<UIIcon name="refresh" />}
        aria-label={t('header.refresh', undefined, 'Refresh quality telemetry')}
        loading={isRefreshingAll}
        onClick={() => void handleRefreshTelemetry()}
      />
    </div>
  );

  const headerActions = canManage ? (
    <UIActionOverflow
      collapseBelow="md"
      menuLabel={t('header.actionsAria', undefined, 'Quality controls')}
      primary={headerPrimaryControls}
      items={[
        {
          key: 'settings',
          label: t('header.settings', undefined, 'Settings'),
          icon: <UIIcon name="settings" />,
          onClick: () =>
            updateParams({
              view: 'settings',
              tab: params.tab,
              window: params.window,
            }),
        },
      ]}
    />
  ) : (
    headerPrimaryControls
  );

  const tabs = (
    <UITabs
      activeKey={params.tab}
      onChange={(nextKey) => {
        const validKey = nextKey as QualityTabKey;
        updateParams({
          tab: validKey,
          zone: null,
          filter: null,
          file: null,
          standard: null,
          rule: null,
          q: null,
        });
      }}
      items={[
        {
          key: 'overview',
          label: t('tabs.overview', undefined, 'Overview'),
          children: (
            <OverviewView
              window={params.window}
              data={overviewQuery.data}
              isLoading={overviewQuery.isLoading}
              isError={overviewQuery.isError}
              error={overviewQuery.error}
              onRetry={() => void overviewQuery.refetch()}
              onNavigateTab={handleNavigateTab}
            />
          ),
        },
        {
          key: 'architecture',
          label: t('tabs.architecture', undefined, 'Architecture'),
          children: (
            <ArchitectureView
              focusedZoneId={params.zone}
              canManage={canManage}
              refreshToken={refreshToken}
              onFocusZone={(zoneId) => updateParams({ zone: zoneId })}
              onOpenSettings={() =>
                updateParams({
                  view: 'settings',
                  tab: 'architecture',
                  filter: 'classification',
                  window: params.window,
                })
              }
              onNavigateTab={handleNavigateTab}
            />
          ),
        },
        {
          key: 'hotspots',
          label: t('tabs.hotspots', undefined, 'Hotspots'),
          children: (
            <HotspotsView
              window={params.window}
              urlFilter={params.filter}
              urlZone={params.zone}
              urlFile={params.file}
              urlQuery={params.q}
              refreshToken={refreshToken}
              knownIsGitRepo={overviewQuery.data?.meta.isGitRepo}
              onUpdateParams={updateParams}
            />
          ),
        },
        {
          key: 'standards',
          label: t('tabs.standards', undefined, 'Standards'),
          children: (
            <StandardsView
              urlFilter={params.filter}
              urlStandard={params.standard}
              canManage={canManage}
              canTighten={canTighten}
              refreshToken={refreshToken}
              onUpdateParams={updateParams}
              onAfterMutate={() => void overviewQuery.refetch()}
            />
          ),
        },
        {
          key: 'audit',
          label: t('tabs.audit', undefined, 'Audit'),
          children: (
            <AuditView
              urlFilter={params.filter}
              urlRule={params.rule}
              refreshToken={refreshToken}
              onUpdateParams={updateParams}
            />
          ),
        },
      ]}
    />
  );

  return (
    <UIPage width="default">
      <UIPageHeader
        title={t('page.title', undefined, 'Quality')}
        description={
          <span className={styles.pageHeaderDesc}>
            {t(
              'page.description',
              undefined,
              'Codebase anatomy, architectural boundaries, file hotspots, and shrink-only debt ceilings.',
            )}
          </span>
        }
        actions={<div className={styles.headerActions}>{headerActions}</div>}
        tabs={tabs}
      />
    </UIPage>
  );
}
