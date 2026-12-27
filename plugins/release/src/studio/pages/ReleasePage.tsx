/**
 * Unified Releases page (`/p/release`) — calm landing view combining channel
 * health, reliability strip, unified versions & history feed, and one Sync action.
 * Preserves legacy `?tab=versions|reliability|prepare|settings` deep links.
 */

import * as React from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom';
import {
  UIButton,
  UIIcon,
  UIPage,
  UIPageHeader,
  useAsyncAction,
  useMutateData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import type {
  ReliabilitySyncRequest,
  ReliabilitySyncResponse,
  VersionsSyncRequest,
  VersionsSyncResponse,
} from '../../contracts/index.js';
import { OverviewTab } from '../components/OverviewTab';
import { resolveReleaseTab } from '../components/release-ui-logic';
import { useReleaseScope } from '../components/useReleaseScope';
import './ReleasePage.css';

const TAB_ROUTE_MAP: Record<string, string> = {
  versions: '/p/release',
  reliability: '/p/release/reliability',
  prepare: '/p/release/prepare',
  settings: '/p/release/settings',
};

function ReleasePage() {
  const { t } = usePluginI18n('@kb-labs/release');
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [bannerActive, setBannerActive] = React.useState(false);
  const [syncVersion, setSyncVersion] = React.useState(0);

  const rawTab = searchParams.get('tab');
  const resolvedTab = resolveReleaseTab(rawTab);
  const redirectTarget = rawTab ? TAB_ROUTE_MAP[resolvedTab] : undefined;

  const {
    scopesLoading,
    selectedScope,
    currentScope,
  } = useReleaseScope(t('page.scope.workspace', undefined, 'Workspace'));

  const { mutateAsync: syncVersions } = useMutateData<VersionsSyncRequest, VersionsSyncResponse>(
    '/v1/plugins/release/versions/sync',
    'POST',
  );
  const { mutateAsync: syncReliability } = useMutateData<ReliabilitySyncRequest, ReliabilitySyncResponse>(
    '/v1/plugins/release/reliability/sync',
    'POST',
  );

  const unifiedSyncAction = useAsyncAction(
    async () => {
      let executionsSynced: number | null = null;
      let versionsSynced: number | null = null;
      let relErr: unknown = null;
      let verErr: unknown = null;

      try {
        const relRes = await syncReliability({ limit: 60 });
        executionsSynced = relRes.executionsSynced;
      } catch (err) {
        relErr = err;
      }

      try {
        const verRes = await syncVersions({});
        versionsSynced = verRes.versionsSynced;
      } catch (err) {
        verErr = err;
      }

      if (relErr !== null && verErr !== null) {
        throw relErr;
      }
      setSyncVersion((n) => n + 1);
      return { versionsSynced, executionsSynced };
    },
    {
      errorMode: 'toast',
      successMessage: (res) => {
        if (res.versionsSynced !== null && res.executionsSynced !== null) {
          return t(
            'releases.syncSuccess',
            { versions: res.versionsSynced, runs: res.executionsSynced },
            `Synced ${res.versionsSynced} versions and ${res.executionsSynced} runs`,
          );
        }
        return t('releases.syncPartialSuccess', undefined, 'Releases synced');
      },
    },
  );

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
    next.set('trainStep', 'ship');
    navigate(`/p/release/prepare?${next.toString()}`);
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
          'Channel health, published versions, and release approvals',
        )}
        actions={
          <div className="kb-rel-header-actions">
            <UIButton
              loading={unifiedSyncAction.isPending}
              icon={<UIIcon name="SyncOutlined" spin={unifiedSyncAction.isPending} />}
              onClick={() => void unifiedSyncAction.run()}
            >
              {t('releases.sync', undefined, 'Sync')}
            </UIButton>
            <UIButton
              variant={bannerActive ? 'default' : 'primary'}
              onClick={goToPrepare}
            >
              {t('page.cta.newRelease', undefined, 'New release')}
            </UIButton>
          </div>
        }
      />
      <OverviewTab
        scope={currentScope}
        selectedScope={selectedScope}
        scopesLoading={scopesLoading}
        syncVersion={syncVersion}
        onPrepareRelease={goToPrepare}
        onOpenTrainApproval={goToTrainApproval}
        onViewReliability={goToReliability}
        onBannerActive={setBannerActive}
      />
    </UIPage>
  );
}

export default ReleasePage;
