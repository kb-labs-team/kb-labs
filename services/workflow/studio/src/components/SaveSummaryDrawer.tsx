import React, { useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import type {
  DerivedPermissionsSummary,
  GraphValidationIssue,
} from '@kb-labs/workflow-contracts/authoring';
import { AlertTriangle, CheckCircle2, RefreshCw, Shield, X } from 'lucide-react';
import type { SaveConflictDetails } from '../api/authoring-client';
import { computeUnifiedDiff } from '../graph/layout';
import { useDialogFocus } from '../hooks/use-dialog-focus';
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
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(open, dialogRef, onClose);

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

  if (!open) {
    return null;
  }

  const hasChanges = diffLines.length > 0;
  const canSubmit =
    parseStatus === 'valid' &&
    blockingErrors.length === 0 &&
    saveState.status !== 'saving' &&
    (hasChanges || isNewWorkflow || saveState.status === 'partial_error' || Boolean(conflict));

  const content = (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className={styles.saveDrawerBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t('save.title')}
      data-testid="save-summary-drawer"
    >
      <div className={styles.saveDrawer}>
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            padding: '14px 16px',
            borderBottom: '1px solid var(--border-primary, #27272a)',
          }}
        >
          <strong style={{ fontSize: 14 }}>{t('save.title')}</strong>
          <button
            type="button"
            className={styles.toolBtn}
            aria-label={t('save.close')}
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <div className={styles.saveDrawerBody}>
          {conflict && (
            <div className={styles.errorBox} role="alert" data-testid="save-conflict-banner">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
                <AlertTriangle size={14} aria-hidden="true" />
                {t('save.conflictTitle')}
              </div>
              <p style={{ margin: '6px 0' }}>{t('save.conflictBody')}</p>
              {conflict.reason && <div className={styles.stepSublabel}>{conflict.reason}</div>}
              <div style={{ display: 'flex', gap: 8, marginTop: 10 }}>
                <button
                  type="button"
                  className={styles.toolBtn}
                  onClick={onReloadFromConflict}
                  data-testid="conflict-reload-btn"
                >
                  <RefreshCw size={12} aria-hidden="true" />
                  {t('save.conflictReload')}
                </button>
                <button
                  type="button"
                  className={styles.primaryCta}
                  disabled={!canSubmit}
                  onClick={() => onConfirmSave({ forceOverwrite: true })}
                  data-testid="conflict-overwrite-btn"
                >
                  {t('save.conflictOverwrite')}
                </button>
              </div>
            </div>
          )}

          {blockingErrors.length > 0 && (
            <div className={styles.errorBox} role="alert">
              {t('save.validationBlocked', { count: blockingErrors.length })}
            </div>
          )}

          <section aria-label={t('save.permissionsTitle')} data-testid="save-permissions-section">
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12,
                fontWeight: 600,
                marginBottom: 8,
              }}
            >
              <Shield size={14} aria-hidden="true" />
              {t('save.permissionsTitle')}
            </div>
            {permissionItems.length === 0 ? (
              <div className={styles.stepSublabel}>{t('save.permissionsNone')}</div>
            ) : (
              <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}>
                {permissionItems.map((item) => (
                  <li key={item} style={{ marginBottom: 4 }}>
                    {item}
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section aria-label={t('save.diffTitle')} data-testid="save-diff-section">
            <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8 }}>
              {t('save.diffTitle')}
            </div>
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
              <div style={{ fontSize: 12, fontWeight: 600, marginBottom: 8 }}>
                {t('save.progressTitle')}
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                {saveState.plan.steps.map((step) => (
                  <div
                    key={step.id}
                    className={styles.layerRow}
                    style={{
                      padding: '6px 8px',
                      borderRadius: 6,
                      border: '1px solid var(--border-primary, #27272a)',
                    }}
                  >
                    <span className={styles.inputMono}>{step.kind}</span>
                    <span>{step.status}</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {saveState.status === 'committed' && (
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                fontSize: 12,
                color: 'var(--success, #22c55e)',
              }}
            >
              <CheckCircle2 size={14} aria-hidden="true" />
              {t('save.savedSuccess')}
            </div>
          )}

          {saveState.status === 'error' && saveState.errorMessage && (
            <div className={styles.errorBox} role="alert">
              {saveState.errorMessage}
            </div>
          )}
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'flex-end',
            gap: 8,
            padding: '12px 16px',
            borderTop: '1px solid var(--border-primary, #27272a)',
          }}
        >
          {saveState.status === 'partial_error' && saveState.plan && (
            <button
              type="button"
              className={styles.toolBtn}
              onClick={() => onConfirmSave({ retryPlanId: saveState.plan?.planId })}
              data-testid="retry-failed-changes-btn"
            >
              {t('save.retryFailed')}
            </button>
          )}
          <button type="button" className={styles.toolBtn} onClick={onClose}>
            {t('save.close')}
          </button>
          <button
            type="button"
            className={styles.primaryCta}
            disabled={!canSubmit || Boolean(conflict)}
            onClick={() => onConfirmSave()}
            data-testid="confirm-save-btn"
          >
            {saveState.status === 'saving' ? t('save.saving') : t('save.confirm')}
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
};
