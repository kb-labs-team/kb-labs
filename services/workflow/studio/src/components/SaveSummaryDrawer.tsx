import React, { useEffect, useMemo, useRef } from 'react';
import {
  UIAlert,
  UIButton,
  UIDrawer,
  UITag,
} from '@kb-labs/sdk/studio';
import type {
  DerivedPermissionsSummary,
  GraphValidationIssue,
} from '@kb-labs/workflow-contracts/authoring';
import { RefreshCw, Shield } from 'lucide-react';
import type { SaveConflictDetails } from '../api/authoring-client';
import { computeUnifiedDiff } from '../graph/layout';
import type { TranslateFn } from '../i18n/messages';
import type { SaveState } from '../state/use-studio-store';
import styles from '../styles/studio.module.css';

export interface SaveSummaryDrawerProps {
  open: boolean;
  savedRawYaml: string;
  draftRawYaml: string;
  derivedPermissions: DerivedPermissionsSummary;
  validationIssues: readonly GraphValidationIssue[];
  parseStatus: 'valid' | 'invalid';
  saveState: SaveState;
  conflict: SaveConflictDetails | null;
  isNewWorkflow?: boolean;
  t: TranslateFn;
  onClose: () => void;
  onConfirmSave: (options?: { forceOverwrite?: boolean; retryPlanId?: string }) => void;
  onReloadFromConflict: () => void;
}

export const SaveSummaryDrawer: React.FC<SaveSummaryDrawerProps> = ({
  open,
  savedRawYaml,
  draftRawYaml,
  derivedPermissions,
  validationIssues,
  parseStatus,
  saveState,
  conflict,
  isNewWorkflow = false,
  t,
  onClose,
  onConfirmSave,
  onReloadFromConflict,
}) => {
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      prevFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    } else if (!open && wasOpenRef.current) {
      prevFocusRef.current?.focus();
      prevFocusRef.current = null;
    }
    wasOpenRef.current = open;
  }, [open]);

  const diffLines = useMemo(
    () => computeUnifiedDiff(savedRawYaml, draftRawYaml),
    [savedRawYaml, draftRawYaml],
  );

  const blockingErrors = useMemo(
    () => validationIssues.filter((i) => i.severity === 'error'),
    [validationIssues],
  );

  const permissionItems = useMemo(() => {
    const items: string[] = [];
    if (derivedPermissions.usesShell) {
      items.push(t('save.permissionsShell'));
    }
    if (derivedPermissions.usesWorkspacePatch) {
      items.push(t('save.permissionsWorkspacePatch'));
    }
    if (derivedPermissions.usesApproval) {
      items.push(t('save.permissionsApproval'));
    }
    if (derivedPermissions.usesWaitEvent) {
      items.push(t('save.permissionsWaitEvent'));
    }
    if (derivedPermissions.secrets.length > 0) {
      items.push(t('save.permissionsSecrets', { list: derivedPermissions.secrets.join(', ') }));
    }
    if (derivedPermissions.plugins.length > 0) {
      items.push(t('save.permissionsPlugins', { list: derivedPermissions.plugins.join(', ') }));
    }
    if (derivedPermissions.commands.length > 0) {
      items.push(t('save.permissionsCommands', { list: derivedPermissions.commands.join(', ') }));
    }
    if (derivedPermissions.subWorkflows.length > 0) {
      items.push(
        t('save.permissionsSubWorkflows', { list: derivedPermissions.subWorkflows.join(', ') }),
      );
    }
    return items;
  }, [derivedPermissions, t]);

  const hasChanges = diffLines.length > 0;
  const canSubmit =
    parseStatus === 'valid' &&
    blockingErrors.length === 0 &&
    saveState.status !== 'saving' &&
    (hasChanges || isNewWorkflow || saveState.status === 'partial_error' || Boolean(conflict));

  return (
    <UIDrawer
      open={open}
      onClose={onClose}
      destroyOnHidden
      placement="right"
      width={480}
      mobileBottomSheet
      title={t('save.title')}
      footer={
        <div className={styles.drawerFooterActions}>
          {saveState.status === 'partial_error' && saveState.plan && (
            <UIButton
              onClick={() => onConfirmSave({ retryPlanId: saveState.plan?.planId })}
              data-testid="retry-failed-changes-btn"
            >
              {t('save.retryFailed')}
            </UIButton>
          )}
          <UIButton onClick={onClose}>{t('save.close')}</UIButton>
          <UIButton
            variant="primary"
            loading={saveState.status === 'saving'}
            disabled={!canSubmit || Boolean(conflict)}
            onClick={() => onConfirmSave()}
            data-testid="confirm-save-btn"
          >
            {saveState.status === 'saving' ? t('save.saving') : t('save.confirm')}
          </UIButton>
        </div>
      }
    >
      <div
        className={styles.saveDrawerBody}
        data-testid="save-summary-drawer"
        tabIndex={-1}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation();
            onClose();
          }
        }}
      >
        {conflict && (
          <UIAlert
            variant="error"
            showIcon
            testId="save-conflict-banner"
            title={t('save.conflictTitle')}
            message={
              <div className={styles.stackSm}>
                <span>{t('save.conflictBody')}</span>
                {conflict.reason && <span className={styles.stepSublabel}>{conflict.reason}</span>}
                <div className={styles.inlineActions}>
                  <UIButton
                    size="sm"
                    icon={<RefreshCw size={12} aria-hidden="true" />}
                    onClick={onReloadFromConflict}
                    data-testid="conflict-reload-btn"
                  >
                    {t('save.conflictReload')}
                  </UIButton>
                  <UIButton
                    size="sm"
                    variant="primary"
                    disabled={!canSubmit}
                    onClick={() => onConfirmSave({ forceOverwrite: true })}
                    data-testid="conflict-overwrite-btn"
                  >
                    {t('save.conflictOverwrite')}
                  </UIButton>
                </div>
              </div>
            }
          />
        )}

        {blockingErrors.length > 0 && (
          <UIAlert
            variant="error"
            showIcon
            message={t('save.validationBlocked', { count: blockingErrors.length })}
          />
        )}

        <section aria-label={t('save.permissionsTitle')} data-testid="save-permissions-section">
          <div className={styles.sectionHeading}>
            <Shield size={14} aria-hidden="true" />
            {t('save.permissionsTitle')}
          </div>
          {permissionItems.length === 0 ? (
            <div className={styles.stepSublabel}>{t('save.permissionsNone')}</div>
          ) : (
            <div className={styles.chipBar}>
              {permissionItems.map((item) => (
                <UITag key={item} variant="neutral" className={styles.compactTag}>
                  {item}
                </UITag>
              ))}
            </div>
          )}
        </section>

        <section aria-label={t('save.diffTitle')} data-testid="save-diff-section">
          <div className={styles.sectionHeading}>{t('save.diffTitle')}</div>
          {diffLines.length === 0 ? (
            <div className={styles.stepSublabel}>{t('save.noChanges')}</div>
          ) : (
            <pre className={styles.diffPre}>
              {diffLines.map((line, idx) => (
                <div
                  key={idx}
                  className={
                    line.kind === 'add'
                      ? styles.diffLineAdd
                      : line.kind === 'remove'
                        ? styles.diffLineRemove
                        : undefined
                  }
                >
                  {line.kind === 'add' ? '+ ' : line.kind === 'remove' ? '- ' : '  '}
                  {line.text}
                </div>
              ))}
            </pre>
          )}
        </section>

        {saveState.plan && (
          <section aria-label={t('save.progressTitle')} data-testid="save-progress-section">
            <div className={styles.sectionHeading}>{t('save.progressTitle')}</div>
            <div className={styles.stackSm}>
              {saveState.plan.steps.map((step) => (
                <div key={step.id} className={styles.progressStepRow}>
                  <span className={styles.inputMono}>{step.kind}</span>
                  <UITag
                    variant={
                      step.status === 'failed'
                        ? 'error'
                        : step.status === 'succeeded'
                          ? 'success'
                          : 'neutral'
                    }
                    className={styles.compactTag}
                  >
                    {step.status}
                  </UITag>
                </div>
              ))}
            </div>
          </section>
        )}

        {saveState.status === 'committed' && (
          <UIAlert variant="success" showIcon message={t('save.savedSuccess')} />
        )}

        {saveState.status === 'error' && saveState.errorMessage && (
          <UIAlert variant="error" showIcon message={saveState.errorMessage} />
        )}
      </div>
    </UIDrawer>
  );
};
