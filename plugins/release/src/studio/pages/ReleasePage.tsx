/**
 * Releases — human-first Studio product screen.
 *
 * Hierarchy:
 *   Tier 1: Typographic header, quiet scope switcher, single inverse primary CTA
 *   Tier 2: Pending approval banner (when real data exists) + 3-channel status strip
 *   Tier 3: Release timeline & changelog reader (Overview) / Versions / Prepare
 *   Tier 4: Technical details collapsed inside drawers & accordions
 */

import * as React from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  UIAccordion,
  UIButton,
  UIDescriptions,
  UIDescriptionsItem,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISelect,
  UISpace,
  UITabs,
  UITag,
  useData,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import { ReleaseStepper } from '../components/ReleaseStepper';
import { ReleaseTrainStepper } from '../components/train/ReleaseTrainStepper';
import { OverviewTab } from '../components/OverviewTab';
import { VersionsTab } from '../components/VersionsTab';
import { ReliabilityTab } from '../components/ReliabilityTab';
import { resolveDisplayCurrentVersion, resolveReleaseTab, type ReleasePageTab } from '../components/release-ui-logic';
import type { ScopesResponse, VersionsListResponse } from '../../contracts/index.js';
import './ReleasePage.css';

type FlowMode = 'train' | 'legacy';

function ReleasePage() {
  const { t } = usePluginI18n('@kb-labs/release');
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedScope = searchParams.get('scope') ?? '';
  const activeTab = resolveReleaseTab(searchParams.get('tab'));
  const flowMode: FlowMode = searchParams.get('mode') === 'legacy' ? 'legacy' : 'train';

  const setFlowMode = (mode: FlowMode) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (mode === 'train') {
        next.delete('mode');
      } else {
        next.set('mode', mode);
      }
      return next;
    });
  };

  const setSelectedScope = (scope: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('scope', scope);
      next.delete('step');
      return next;
    });
  };

  const setActiveTab = (tab: ReleasePageTab) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (tab === 'overview') {
        next.delete('tab');
      } else {
        next.set('tab', tab);
      }
      next.delete('promote');
      return next;
    });
  };

  const goToPrepare = () => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('tab', 'prepare');
      next.delete('step');
      return next;
    });
  };

  const goToTrainApproval = (trainId: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('tab', 'prepare');
      next.set('trainId', trainId);
      next.set('trainStep', 'approval');
      next.delete('mode');
      return next;
    });
  };

  const goToPromote = (version: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('tab', 'versions');
      next.set('promote', version);
      return next;
    });
  };

  const { data: scopesData, isLoading: scopesLoading } = useData<ScopesResponse>('/v1/plugins/release/scopes');
  const { data: versionsData } = useData<VersionsListResponse>('/v1/plugins/release/versions');

  React.useEffect(() => {
    if (scopesData?.scopes && scopesData.scopes.length > 0 && !selectedScope) {
      const rootScope = scopesData.scopes.find((s) => s.id === 'root');
      const firstScope = scopesData.scopes[0];
      setSelectedScope(rootScope?.id ?? firstScope?.id ?? '');
    }
  }, [scopesData, selectedScope]);

  const currentScope = scopesData?.scopes?.find((s) => s.id === selectedScope);
  const currentScopeVersion = React.useMemo(
    () =>
      resolveDisplayCurrentVersion({
        scopeVersion: currentScope?.currentVersion,
        scopeType: currentScope?.type,
        versions: versionsData?.versions,
        channels: versionsData?.channels,
      }),
    [currentScope?.currentVersion, currentScope?.type, versionsData?.versions, versionsData?.channels],
  );

  const scopeOptions = React.useMemo(
    () =>
      scopesData?.scopes?.map((s) => ({
        label: s.id === 'root' ? (s.name || t('page.scope.workspace', undefined, 'Workspace')) : s.name,
        value: s.id,
      })) ?? [],
    [scopesData?.scopes, t],
  );

  const tabs = (
    <UITabs
      activeKey={activeTab}
      onChange={(key) => setActiveTab(resolveReleaseTab(key))}
      items={[
        {
          key: 'overview',
          label: t('page.tabs.overview', undefined, 'Overview'),
          children: (
            <OverviewTab
              scope={currentScope}
              selectedScope={selectedScope}
              scopesLoading={scopesLoading}
              onPrepareRelease={goToPrepare}
              onOpenTrainApproval={goToTrainApproval}
              onOpenPromote={goToPromote}
              onViewReliability={() => setActiveTab('reliability')}
            />
          ),
        },
        {
          key: 'versions',
          label: t('page.tabs.versions', undefined, 'Versions'),
          children: <VersionsTab />,
        },
        {
          key: 'reliability',
          label: t('page.tabs.reliability', undefined, 'Reliability'),
          children: <ReliabilityTab />,
        },
        {
          key: 'prepare',
          label: t('page.tabs.prepare', undefined, 'Prepare'),
          children: (
            <div className="kb-rel-stack">
              <div className="kb-rel-inline-meta">
                <span className="kb-rel-approval-desc">
                  {t(
                    'page.prepare.subtitle',
                    undefined,
                    'Configure scope, review changes, rehearse safely, and approve before publishing.',
                  )}
                </span>
                <UISegmented
                  size="small"
                  value={flowMode}
                  onChange={(val) => setFlowMode(val as FlowMode)}
                  options={[
                    { label: t('page.flowMode.train', undefined, 'Release Train'), value: 'train' },
                    { label: t('page.flowMode.legacy', undefined, 'Package flow'), value: 'legacy' },
                  ]}
                />
              </div>

              {flowMode === 'train' ? (
                <ReleaseTrainStepper />
              ) : (
                <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
                  {currentScope && (
                    <div className="kb-rel-disclosure">
                      <UIAccordion
                        ghost
                        size="small"
                        items={[
                          {
                            key: 'scope-info',
                            label: currentScopeVersion
                              ? `${currentScope.name} v${currentScopeVersion}`
                              : currentScope.name,
                            extra: <UITag>{currentScope.type}</UITag>,
                            children: (
                              <UIDescriptions size="small" column={1} bordered>
                                <UIDescriptionsItem label={t('page.scope.packageName', undefined, 'Package name')}>
                                  {currentScope.id}
                                </UIDescriptionsItem>
                                {currentScopeVersion && (
                                  <UIDescriptionsItem label={t('page.scope.currentVersion', undefined, 'Current version')}>
                                    <span className="kb-rel-mono">{currentScopeVersion}</span>
                                  </UIDescriptionsItem>
                                )}
                                {currentScope.description && (
                                  <UIDescriptionsItem label={t('page.scope.description', undefined, 'Description')}>
                                    {currentScope.description}
                                  </UIDescriptionsItem>
                                )}
                                <UIDescriptionsItem label={t('page.scope.path', undefined, 'Path')}>
                                  <span className="kb-rel-mono">{currentScope.path}</span>
                                </UIDescriptionsItem>
                                <UIDescriptionsItem label={t('page.scope.type', undefined, 'Type')}>
                                  <UITag>{currentScope.type}</UITag>
                                </UIDescriptionsItem>
                              </UIDescriptions>
                            ),
                          },
                        ]}
                      />
                    </div>
                  )}
                  <ReleaseStepper selectedScope={selectedScope} selectedScopePath={currentScope?.path} />
                </UISpace>
              )}
            </div>
          ),
        },
      ]}
    />
  );

  return (
    <UIPage>
      <UIPageHeader
        title={t('page.title', undefined, 'Releases')}
        description={t('page.description', undefined, 'Channel health, recent changes, and release approvals')}
        actions={
          <div className="kb-rel-header-actions">
            <UISelect
              style={{ width: 'min(220px, 100%)' }}
              placeholder={t('page.scopePlaceholder', undefined, 'Select scope')}
              value={selectedScope || undefined}
              onChange={(v) => setSelectedScope(v as string)}
              loading={scopesLoading}
              showSearch
              optionFilterProp="label"
              options={scopeOptions}
            />
            {activeTab !== 'prepare' && (
              <UIButton variant="primary" onClick={goToPrepare}>
                {t('page.cta.prepare', undefined, 'Prepare release')}
              </UIButton>
            )}
          </div>
        }
        tabs={tabs}
      />
    </UIPage>
  );
}

export default ReleasePage;
