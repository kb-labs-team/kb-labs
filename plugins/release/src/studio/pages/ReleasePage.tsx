/**
 * Release Overview page (`/p/release`) — human-first landing view.
 * Preserves legacy `?tab=versions|reliability|prepare|settings` deep links
 * by redirecting cleanly to the dedicated Studio V2 route.
 */

import * as React from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import {
  UIButton,
  UIPage,
  UIPageHeader,
  UISelect,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import { OverviewTab } from '../components/OverviewTab';
import { resolveReleaseTab } from '../components/release-ui-logic';
import { useReleaseScope } from '../components/useReleaseScope';
import './ReleasePage.css';

const TAB_ROUTE_MAP: Record<string, string> = {
  versions: '/p/release/versions',
  reliability: '/p/release/reliability',
  prepare: '/p/release/prepare',
  settings: '/p/release/settings',
};

function ReleasePage() {
  const { t } = usePluginI18n('@kb-labs/release');
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [bannerActive, setBannerActive] = React.useState(false);

  const rawTab = searchParams.get('tab');
  const resolvedTab = resolveReleaseTab(rawTab);
  const redirectTarget = rawTab ? TAB_ROUTE_MAP[resolvedTab] : undefined;

  const {
    scopesLoading,
    selectedScope,
    setSelectedScope,
    currentScope,
    scopeOptions,
  } = useReleaseScope(t('page.scope.workspace', undefined, 'Workspace'));

  if (redirectTarget) {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('tab');
    const qs = nextParams.toString();
    return <Navigate to={qs ? `${redirectTarget}?${qs}` : redirectTarget} replace />;
  }

  const goToPrepare = () => {
    const next = new URLSearchParams();
    if (selectedScope) {
      next.set('scope', selectedScope);
    }
    const qs = next.toString();
    navigate(qs ? `/p/release/prepare?${qs}` : '/p/release/prepare');
  };

  const goToTrainApproval = (trainId: string) => {
    const next = new URLSearchParams();
    if (selectedScope) {
      next.set('scope', selectedScope);
    }
    next.set('trainId', trainId);
    next.set('trainStep', 'approval');
    navigate(`/p/release/prepare?${next.toString()}`);
  };

  const goToPromote = (version: string) => {
    navigate(`/p/release/versions?promote=${encodeURIComponent(version)}`);
  };

  const goToReliability = () => {
    navigate('/p/release/reliability');
  };

  return (
    <UIPage width="wide">
      <UIPageHeader
        title={t('page.overview.title', undefined, 'Releases')}
        description={t(
          'page.overview.description',
          undefined,
          'Channel health, recent changes, and release approvals',
        )}
        actions={
          <div className="kb-rel-header-actions">
            <UISelect
              style={{ width: 'min(220px, 100%)', minWidth: 168 }}
              placeholder={t('page.scopePlaceholder', undefined, 'Select scope')}
              value={selectedScope || undefined}
              onChange={(v) => setSelectedScope(v as string)}
              loading={scopesLoading}
              showSearch
              optionFilterProp="label"
              options={scopeOptions}
            />
            <UIButton
              variant={bannerActive ? 'default' : 'primary'}
              onClick={goToPrepare}
            >
              {t('page.cta.prepare', undefined, 'Prepare release')}
            </UIButton>
          </div>
        }
      />
      <OverviewTab
        scope={currentScope}
        selectedScope={selectedScope}
        scopesLoading={scopesLoading}
        onPrepareRelease={goToPrepare}
        onOpenTrainApproval={goToTrainApproval}
        onOpenPromote={goToPromote}
        onViewReliability={goToReliability}
        onBannerActive={setBannerActive}
      />
    </UIPage>
  );
}

export default ReleasePage;
