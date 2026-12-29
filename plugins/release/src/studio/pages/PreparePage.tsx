/**
 * Dedicated Prepare page (`/p/release/prepare`).
 * Supports Release Train (multi-track) and Package flow (scope-aware).
 */

import * as React from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  UIButton,
  UIIcon,
  UIPage,
  UIPageHeader,
  UISelect,
  usePluginI18n,
} from '@kb-labs/sdk/studio';
import { ReleaseStepper } from '../components/ReleaseStepper';
import { ReleaseTrainStepper } from '../components/train/ReleaseTrainStepper';
import { useReleaseScope } from '../components/useReleaseScope';
import './ReleasePage.css';

type FlowMode = 'train' | 'legacy';

function PreparePage() {
  const { t } = usePluginI18n('@kb-labs/release');
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const flowMode: FlowMode = searchParams.get('mode') === 'legacy' ? 'legacy' : 'train';

  const {
    scopesLoading,
    selectedScope,
    setSelectedScope,
    currentScope,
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
        title={
          flowMode === 'legacy'
            ? t('page.prepare.legacyTitle', undefined, 'Package release')
            : t('page.prepare.newTitle', undefined, 'New release')
        }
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
            <UIButton
              icon={<UIIcon name="arrow-left" size="sm" />}
              onClick={() => navigate('/p/release')}
            >
              {t('page.prepare.backToReleases', undefined, 'Releases')}
            </UIButton>
          </div>
        }
      />

      <div className="kb-rel-stack">
        {flowMode === 'train' ? (
          <ReleaseTrainStepper />
        ) : (
          <ReleaseStepper selectedScope={selectedScope} selectedScopePath={currentScope?.path} />
        )}

        <div className="kb-rel-prepare-footer">
          <UIButton
            variant="text"
            size="small"
            onClick={() => setFlowMode(flowMode === 'legacy' ? 'train' : 'legacy')}
          >
            {flowMode === 'legacy'
              ? t('page.prepare.switchToTrain', undefined, 'Switch to Release Train')
              : t('page.prepare.switchToLegacy', undefined, 'Need legacy single-package flow?')}
          </UIButton>
        </div>
      </div>
    </UIPage>
  );
}

export default PreparePage;
