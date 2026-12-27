import React, { useEffect, useState } from 'react';
import {
  UIAlert,
  UIButton,
  UIModal,
  UITag,
} from '@kb-labs/sdk/studio';
import type { RerunMode } from '@kb-labs/workflow-contracts/authoring';
import {
  AlertTriangle,
  CheckCircle2,
  Play,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import type { RerunCompatibilityResponse } from '../api/authoring-client';
import type { TranslateFn } from '../i18n/messages';
import styles from '../styles/studio.module.css';

export interface RerunModalProps {
  open: boolean;
  runId: string;
  selectedNodeId: string | null;
  compatibility: RerunCompatibilityResponse | null;
  loading: boolean;
  submitting?: boolean;
  error?: string | null;
  successMessage?: string | null;
  t: TranslateFn;
  onSelectMode: (mode: RerunMode) => void;
  onConfirm: (mode: RerunMode) => void;
  onClose: () => void;
}

const RERUN_MODES: readonly { id: RerunMode; titleKey: string; descKey: string }[] = [
  {
    id: 'replay_original',
    titleKey: 'rerun.mode.replayOriginal',
    descKey: 'rerun.mode.replayOriginalDesc',
  },
  {
    id: 'run_again',
    titleKey: 'rerun.mode.runAgain',
    descKey: 'rerun.mode.runAgainDesc',
  },
  {
    id: 'rerun_from_here',
    titleKey: 'rerun.mode.rerunFromHere',
    descKey: 'rerun.mode.rerunFromHereDesc',
  },
];

export const RerunModal: React.FC<RerunModalProps> = ({
  open,
  runId,
  selectedNodeId,
  compatibility,
  loading,
  submitting = false,
  error,
  successMessage,
  t,
  onSelectMode,
  onConfirm,
  onClose,
}) => {
  const [mode, setMode] = useState<RerunMode>('rerun_from_here');

  useEffect(() => {
    if (open) {
      setMode('rerun_from_here');
      onSelectMode('rerun_from_here');
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, runId, selectedNodeId]);

  const handleChooseMode = (nextMode: RerunMode) => {
    setMode(nextMode);
    onSelectMode(nextMode);
  };

  const reusable = compatibility?.reusableNodeIds ?? [];
  const invalidated = compatibility?.invalidatedNodeIds ?? [];

  return (
    <UIModal
      open={open}
      title={t('rerun.title')}
      description={t('rerun.sourceRun', { runId })}
      width={560}
      destroyOnHidden
      testId="rerun-modal"
      onCancel={onClose}
      footer={[
        <UIButton key="close" onClick={onClose}>
          {t('save.close')}
        </UIButton>,
        <UIButton
          key="confirm"
          variant="primary"
          loading={submitting}
          disabled={
            loading ||
            submitting ||
            (mode === 'rerun_from_here' && compatibility?.compatible === false)
          }
          onClick={() => onConfirm(mode)}
          data-testid="rerun-confirm-btn"
        >
          {submitting ? t('rerun.starting') : t('rerun.confirm')}
        </UIButton>,
      ]}
    >
      <div className={styles.rerunBody}>
        <div className={styles.rerunModeList} role="radiogroup" aria-label={t('rerun.title')}>
          {RERUN_MODES.map((entry) => {
            const active = mode === entry.id;
            return (
              <button
                key={entry.id}
                type="button"
                role="radio"
                aria-checked={active}
                className={`${styles.rerunModeCard} ${active ? styles.rerunModeCardActive : ''}`}
                onClick={() => handleChooseMode(entry.id)}
                data-testid={`rerun-mode-${entry.id}`}
              >
                <div className={styles.rerunModeHeader}>
                  {entry.id === 'replay_original' && <RotateCcw size={13} aria-hidden="true" />}
                  {entry.id === 'run_again' && <RefreshCw size={13} aria-hidden="true" />}
                  {entry.id === 'rerun_from_here' && <Play size={13} aria-hidden="true" />}
                  <span>{t(entry.titleKey)}</span>
                </div>
                <div className={styles.rerunModeDesc}>{t(entry.descKey)}</div>
              </button>
            );
          })}
        </div>

        {loading && (
          <div className={styles.stepSublabel} data-testid="rerun-compat-loading">
            {t('rerun.checkingCompatibility')}
          </div>
        )}

        {error && (
          <UIAlert
            variant="error"
            showIcon
            message={error}
            testId="rerun-compat-error"
          />
        )}

        {successMessage && (
          <UIAlert
            variant="success"
            showIcon
            message={successMessage}
            testId="rerun-success-notice"
          />
        )}

        {compatibility && mode === 'rerun_from_here' && (
          <div className={styles.rerunCompatBox} data-testid="rerun-compatibility-preview">
            <div className={styles.rerunCompatRow}>
              <div className={styles.rerunCompatCol}>
                <div className={styles.rerunCompatLabel}>
                  <CheckCircle2 size={12} aria-hidden="true" className={styles.textSuccess} />
                  {t('rerun.reusableNodes', { count: reusable.length })}
                </div>
                {reusable.length === 0 ? (
                  <div className={styles.stepSublabel}>{t('rerun.none')}</div>
                ) : (
                  <ul className={styles.nodeIdList} data-testid="rerun-reusable-list">
                    {reusable.map((id) => (
                      <li key={id}>
                        <UITag variant="success" className={styles.compactTag}>{id}</UITag>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              <div className={styles.rerunCompatCol}>
                <div className={styles.rerunCompatLabel}>
                  <AlertTriangle size={12} aria-hidden="true" className={styles.textWarning} />
                  {t('rerun.invalidatedNodes', { count: invalidated.length })}
                </div>
                {invalidated.length === 0 ? (
                  <div className={styles.stepSublabel}>{t('rerun.none')}</div>
                ) : (
                  <ul className={styles.nodeIdList} data-testid="rerun-invalidated-list">
                    {invalidated.map((id) => (
                      <li key={id}>
                        <UITag variant="warning" className={styles.compactTag}>{id}</UITag>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>

            {compatibility.reasons.length > 0 && (
              <UIAlert
                variant="info"
                message={compatibility.reasons.map((r, i) => (
                  <div key={i}>{r}</div>
                ))}
                testId="rerun-reasons"
              />
            )}

            <div className={styles.rerunCheckGrid}>
              {(
                [
                  ['upstreamDependencies', 'rerun.check.upstream'],
                  ['inputsMatch', 'rerun.check.inputs'],
                  ['pluginVersionsMatch', 'rerun.check.versions'],
                  ['artifactIntegrityMatch', 'rerun.check.integrity'],
                  ['executionScopeMatch', 'rerun.check.scope'],
                  ['authorizationValid', 'rerun.check.auth'],
                ] as const
              ).map(([checkKey, labelKey]) => {
                const ok = compatibility.checkedChecks[checkKey];
                return (
                  <UITag
                    key={checkKey}
                    variant={ok ? 'success' : 'error'}
                    className={styles.compactTag}
                  >
                    {t(labelKey)}
                  </UITag>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </UIModal>
  );
};
