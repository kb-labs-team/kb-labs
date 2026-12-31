import * as React from 'react';
import {
  UIButton,
  UIIcon,
  UIPage,
  UIPageHeader,
  UISegmented,
  UITabs,
  useData,
  usePluginI18n,
  useShellBack,
} from '@kb-labs/sdk/studio';
import type {
  CiReliabilityOverview,
  QACatalogDefaultScope,
  QAOverviewResponse,
} from '../../contracts/index.js';
import { useQAUrlState, type QAUrlPatch, type QAUrlState } from '../utils/url-state.js';
import { CasesView } from '../views/CasesView.js';
import { OverviewView } from '../views/OverviewView.js';
import { ReviewView } from '../views/ReviewView.js';
import { RunsView } from '../views/RunsView.js';
import { SettingsView } from '../views/SettingsView.js';
import styles from './QAPage.module.css';

interface QAWorkspaceFrameProps {
  urlState: QAUrlState;
  updateUrl: (patch: QAUrlPatch) => void;
  overviewQuery: ReturnType<typeof useData<QAOverviewResponse>>;
  ciOverviewQuery: ReturnType<typeof useData<CiReliabilityOverview>>;
}

function QAWorkspaceFrame({ urlState, updateUrl, overviewQuery, ciOverviewQuery }: QAWorkspaceFrameProps) {
  const { t } = usePluginI18n('@kb-labs/qa');
  useShellBack(null);

  const [refreshNonce, setRefreshNonce] = React.useState(0);

  const effectiveScope: QACatalogDefaultScope =
    urlState.scope ?? overviewQuery.data?.defaultScope ?? 'release';

  const showScopeToggle = urlState.tab === 'overview' || urlState.tab === 'cases';
  const pendingProposals = overviewQuery.data?.counts.pendingProposals ?? 0;

  const handleRefresh = () => {
    setRefreshNonce((prev) => prev + 1);
    void overviewQuery.refetch();
    void ciOverviewQuery.refetch();
  };

  const actions = (
    <div className={styles.headerActions}>
      {showScopeToggle && (
        <UISegmented
          size="sm"
          value={effectiveScope}
          onChange={(val) => updateUrl({ scope: val as QACatalogDefaultScope })}
          options={[
            { label: t('header.scopeRelease', undefined, 'Release'), value: 'release' },
            { label: t('header.scopeAll', undefined, 'All cases'), value: 'all' },
          ]}
        />
      )}
      <UIButton
        variant="default"
        size="sm"
        icon={<UIIcon name="ReloadOutlined" />}
        loading={overviewQuery.isFetching && !overviewQuery.isLoading}
        aria-label={t('header.refresh', undefined, 'Refresh')}
        title={t('header.refresh', undefined, 'Refresh')}
        onClick={handleRefresh}
      />
      <UIButton
        variant="default"
        size="sm"
        icon={<UIIcon name="SettingOutlined" />}
        aria-label={t('header.settings', undefined, 'Settings')}
        title={t('header.settings', undefined, 'Settings')}
        onClick={() => updateUrl({ view: 'settings' })}
      />
    </div>
  );

  const reviewLabel =
    pendingProposals > 0
      ? t('tabs.reviewCount', { count: pendingProposals }, 'Review ({count})')
      : t('tabs.review', undefined, 'Review');

  const tabs = (
    <UITabs
      syncUrl="search"
      items={[
        {
          key: 'overview',
          label: t('tabs.overview', undefined, 'Overview'),
          children: (
            <OverviewView
              data={overviewQuery.data}
              ciOverview={ciOverviewQuery.data}
              isLoading={overviewQuery.isLoading}
              isError={overviewQuery.isError}
              error={overviewQuery.error}
              scope={effectiveScope}
              onRetry={() => void overviewQuery.refetch()}
              onNavigateUrl={updateUrl}
            />
          ),
        },
        {
          key: 'cases',
          label: t('tabs.cases', undefined, 'Cases'),
          children: (
            <CasesView
              scope={effectiveScope}
              slice={urlState.slice}
              moduleFilter={urlState.module}
              statusFilter={urlState.status}
              queryText={urlState.q}
              selectedCaseId={urlState.caseId}
              refreshNonce={refreshNonce}
              onNavigateUrl={updateUrl}
              onProposalCreated={handleRefresh}
            />
          ),
        },
        {
          key: 'runs',
          label: t('tabs.runs', undefined, 'Runs'),
          children: (
            <RunsView
              selectedRunId={urlState.runId}
              refreshNonce={refreshNonce}
              onNavigateUrl={updateUrl}
            />
          ),
        },
        {
          key: 'review',
          label: reviewLabel,
          children: (
            <ReviewView
              selectedProposalId={urlState.proposalId}
              refreshNonce={refreshNonce}
              onNavigateUrl={updateUrl}
              onProposalDecided={() => void overviewQuery.refetch()}
            />
          ),
        },
      ]}
    />
  );

  return (
    <UIPage width="default" variant="default">
      <UIPageHeader
        title={t('header.title', undefined, 'QA')}
        description={t(
          'header.subtitle',
          undefined,
          'Product case coverage, test runs, and release readiness',
        )}
        actions={actions}
        tabs={tabs}
      />
    </UIPage>
  );
}

export default function QAPage() {
  const { state, updateUrl } = useQAUrlState();
  const overviewQuery = useData<QAOverviewResponse>('/v1/plugins/qa/overview');
  const ciOverviewQuery = useData<CiReliabilityOverview>('/v1/plugins/qa/ci/overview');

  if (state.view === 'settings') {
    return (
      <SettingsView
        onBack={() => updateUrl({ view: null })}
        onSettingsSaved={() => void overviewQuery.refetch()}
      />
    );
  }

  return (
    <QAWorkspaceFrame
      urlState={state}
      updateUrl={updateUrl}
      overviewQuery={overviewQuery}
      ciOverviewQuery={ciOverviewQuery}
    />
  );
}
