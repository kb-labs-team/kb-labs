/**
 * Dedicated Prepare page (`/p/release/prepare`).
 * Supports Release Train (multi-track) and Package flow (scope-aware).
 */

import * as React from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  UIAccordion,
  UIDescriptions,
  UIDescriptionsItem,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISelect,
  UISpace,
  UITag,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import { ReleaseStepper } from '../components/ReleaseStepper';
import { ReleaseTrainStepper } from '../components/train/ReleaseTrainStepper';
import { useReleaseScope } from '../components/useReleaseScope';
import './ReleasePage.css';

type FlowMode = 'train' | 'legacy';

function PreparePage() {
  const { t } = usePluginI18n('@kb-labs/release');
  const [searchParams, setSearchParams] = useSearchParams();
  const flowMode: FlowMode = searchParams.get('mode') === 'legacy' ? 'legacy' : 'train';

  const {
    scopesLoading,
    selectedScope,
    setSelectedScope,
    currentScope,
    currentScopeVersion,
    scopeOptions,
  } = useReleaseScope(t('page.scope.workspace', undefined, 'Workspace'));

  const setFlowMode = (mode: FlowMode) => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (mode === 'train') {
        next.delete('mode');
        next.delete('step');
      } else {
        next.set('mode', 'legacy');
        next.delete('trainStep');
      }
      return next;
    });
  };

  return (
    <UIPage width="wide">
      <UIPageHeader
        title={t('page.prepare.title', undefined, 'Prepare a release')}
        description={t(
          'page.prepare.subtitle',
          undefined,
          'Configure scope, review changes, rehearse safely, and approve before publishing.',
        )}
        actions={
          <div className="kb-rel-header-actions">
            {flowMode === 'legacy' && (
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
            )}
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
        }
      />

      <div className="kb-rel-stack">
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
    </UIPage>
  );
}

export default PreparePage;
