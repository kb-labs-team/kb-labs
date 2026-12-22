/**
 * Release Manager main page with scope-based workflow
 */

import * as React from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  UIPage,
  UIPageHeader,
  UITabs,
  UISelect,
  UISegmented,
  UISpace,
  UIAccordion,
  UIDescriptions,
  UIDescriptionsItem,
  UITag,
  useData,
} from '@kb-labs/sdk/studio';
import { ReleaseStepper } from '../components/ReleaseStepper';
import { ReleaseTrainStepper } from '../components/train/ReleaseTrainStepper';
import { HistoryTab } from '../components/HistoryTab';
import { OverviewTab } from '../components/OverviewTab';
import type { ScopesResponse } from '../../contracts/index.js';

const DEFAULT_TAB = 'overview';
type FlowMode = 'train' | 'legacy';

function ReleasePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedScope = searchParams.get('scope') ?? '';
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

  const setActiveTab = (tab: string) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (tab === DEFAULT_TAB) {
        next.delete('tab');
      } else {
        next.set('tab', tab);
      }
      return next;
    });
  };

  const goToFlow = () => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('tab', 'flow');
      next.delete('step');
      return next;
    });
  };

  const goToHistory = () => setActiveTab('history');

  const { data: scopesData, isLoading: scopesLoading } = useData<ScopesResponse>('/v1/plugins/release/scopes');

  React.useEffect(() => {
    if (scopesData?.scopes && scopesData.scopes.length > 0 && !selectedScope) {
      const rootScope = scopesData.scopes.find((s) => s.id === 'root');
      const firstScope = scopesData.scopes[0];
      setSelectedScope(rootScope?.id ?? firstScope?.id ?? '');
    }
  }, [scopesData]);

  const currentScope = scopesData?.scopes?.find((s) => s.id === selectedScope);

  const tabs = (
    <UITabs
      syncUrl="search"
      items={[
        {
          key: 'overview',
          label: 'Overview',
          children: (
            <OverviewTab
              scope={currentScope}
              selectedScope={selectedScope}
              scopesLoading={scopesLoading}
              onStartRelease={goToFlow}
              onViewHistory={goToHistory}
            />
          ),
        },
        {
          key: 'flow',
          label: 'Release Train',
          children: (
            <UISpace direction="vertical" size="middle" style={{ width: '100%' }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
                <UISegmented
                  size="small"
                  value={flowMode}
                  onChange={(val) => setFlowMode(val as FlowMode)}
                  options={[
                    { label: '6-step Release Train', value: 'train' },
                    { label: 'Legacy Package Flow', value: 'legacy' },
                  ]}
                />
              </div>

              {flowMode === 'train' ? (
                <ReleaseTrainStepper />
              ) : (
                <>
                  {currentScope && (
                    <UIAccordion
                      size="small"
                      style={{ marginBottom: 16 }}
                      items={[
                        {
                          key: 'scope-info',
                          label: currentScope.currentVersion
                            ? `${currentScope.name} v${currentScope.currentVersion}`
                            : currentScope.name,
                          extra: <UITag>{currentScope.type}</UITag>,
                          children: (
                            <UIDescriptions size="small" column={1} bordered>
                              <UIDescriptionsItem label="Package Name">{currentScope.id}</UIDescriptionsItem>
                              {currentScope.currentVersion && (
                                <UIDescriptionsItem label="Current Version">{currentScope.currentVersion}</UIDescriptionsItem>
                              )}
                              {currentScope.description && (
                                <UIDescriptionsItem label="Description">{currentScope.description}</UIDescriptionsItem>
                              )}
                              <UIDescriptionsItem label="Path">
                                <code style={{ fontSize: 12 }}>{currentScope.path}</code>
                              </UIDescriptionsItem>
                              <UIDescriptionsItem label="Type">
                                <UITag>{currentScope.type}</UITag>
                              </UIDescriptionsItem>
                            </UIDescriptions>
                          ),
                        },
                      ]}
                    />
                  )}
                  <ReleaseStepper selectedScope={selectedScope} selectedScopePath={currentScope?.path} />
                </>
              )}
            </UISpace>
          ),
        },
        {
          key: 'history',
          label: 'History',
          children: <HistoryTab selectedScope={selectedScope} />,
        },
      ]}
    />
  );

  return (
    <UIPage>
      <UIPageHeader
        title="Release Manager"
        description="Plan, execute, and audit releases across your workspace"
        actions={
          <UISelect
            style={{ width: 'min(320px, 100%)' }}
            placeholder="Select scope (package or monorepo)"
            value={selectedScope || undefined}
            onChange={(v) => setSelectedScope(v as string)}
            loading={scopesLoading}
            showSearch
            optionFilterProp="label"
            options={scopesData?.scopes?.map((s) => ({
              label: `${s.name} (${s.type})`,
              value: s.id,
            })) ?? []}
          />
        }
        tabs={tabs}
      />
    </UIPage>
  );
}
export default ReleasePage;
