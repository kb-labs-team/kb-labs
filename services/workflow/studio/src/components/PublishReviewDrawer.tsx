import React, { useMemo, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertTriangle,
  CheckCircle2,
  Package,
  Shield,
  X,
} from 'lucide-react';
import type { PublishPreviewResponse } from '../api/authoring-client';
import { useDialogFocus } from '../hooks/use-dialog-focus';
import type { TranslateFn } from '../i18n/messages';
import styles from '../styles/studio.module.css';

export interface PublishReviewDrawerProps {
  open: boolean;
  preview: PublishPreviewResponse | null;
  loading: boolean;
  error?: string | null;
  statusMessage?: string | null;
  t: TranslateFn;
  onClose: () => void;
  onPublishCandidate: (artifactDigest: string) => void;
}

interface PermissionDiffRow {
  capability: string;
  declared: boolean;
  derived: boolean;
  mismatch: boolean;
}

function buildPermissionDiffRows(preview: PublishPreviewResponse): PermissionDiffRow[] {
  const { permissionDiff } = preview;
  const declaredSet = new Set(permissionDiff.declared);
  const derivedSet = new Set(permissionDiff.derived);
  const all = new Set<string>([
    ...permissionDiff.declared,
    ...permissionDiff.derived,
    ...permissionDiff.added,
    ...permissionDiff.removed,
  ]);
  return [...all].sort().map((capability) => {
    const declared = declaredSet.has(capability);
    const derived = derivedSet.has(capability);
    return {
      capability,
      declared,
      derived,
      mismatch: declared !== derived,
    };
  });
}

function inferFindingCategory(code: string): string {
  const upper = code.toUpperCase();
  if (upper.includes('SECRET') || upper.includes('TOKEN') || upper.includes('KEY')) {
    return 'secret';
  }
  if (upper.includes('PATH') || upper.includes('LOCAL')) {
    return 'local_path';
  }
  if (upper.includes('BIND') || upper.includes('TRIGGER')) {
    return 'hidden_binding';
  }
  if (upper.includes('PERM')) {
    return 'permission_mismatch';
  }
  return code.toLowerCase();
}

export const PublishReviewDrawer: React.FC<PublishReviewDrawerProps> = ({
  open,
  preview,
  loading,
  error,
  statusMessage,
  t,
  onClose,
  onPublishCandidate,
}) => {
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogFocus(open, dialogRef, onClose);

  const permissionRows = useMemo(
    () => (preview ? buildPermissionDiffRows(preview) : []),
    [preview],
  );

  if (!open) {
    return null;
  }

  const hasBlockingFindings = Boolean(
    preview && preview.findings.some((f) => f.severity === 'blocking'),
  );
  const hasPermissionMismatch = Boolean(preview?.permissionDiff.hasMismatch);
  const hasBlocking = Boolean(
    preview && (!preview.canPublish || hasBlockingFindings || hasPermissionMismatch),
  );

  const metadataName =
    typeof preview?.artifact.metadata.name === 'string' && preview.artifact.metadata.name.trim()
      ? preview.artifact.metadata.name
      : preview?.workflowId ?? '';
  const metadataVersion =
    typeof preview?.artifact.metadata.version === 'string'
      ? preview.artifact.metadata.version
      : '0.0.0';
  const metadataChannel =
    typeof preview?.artifact.metadata.channel === 'string'
      ? preview.artifact.metadata.channel
      : 'candidate';
  const strippedFields = Array.isArray(preview?.artifact.metadata.strippedFields)
    ? preview.artifact.metadata.strippedFields.filter((f): f is string => typeof f === 'string')
    : [];

  const content = (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className={styles.saveDrawerBackdrop}
      role="dialog"
      aria-modal="true"
      aria-label={t('publish.title')}
      data-testid="publish-review-drawer"
    >
      <div className={styles.saveDrawer}>
        <div className={styles.drawerHeader}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Package size={15} aria-hidden="true" />
            <strong className={styles.drawerTitle}>{t('publish.title')}</strong>
          </div>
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
          {loading && (
            <div className={styles.stepSublabel} data-testid="publish-loading">
              {t('publish.scanning')}
            </div>
          )}

          {error && (
            <div className={styles.errorBox} role="alert" data-testid="publish-error">
              {error}
            </div>
          )}

          {statusMessage && (
            <div className={styles.noticeBox} role="status" data-testid="publish-status-notice">
              <Package size={14} aria-hidden="true" />
              <span>{statusMessage}</span>
            </div>
          )}

          {preview && (
            <>
              <div className={styles.publishMetaGrid}>
                <div className={styles.metaBadge}>
                  {metadataName}@{metadataVersion}
                </div>
                <div className={styles.metaBadge}>
                  {t('publish.channel', { channel: metadataChannel })}
                </div>
                <div className={styles.provenancePill} data-testid="publish-digest">
                  {preview.artifactDigest.slice(0, 14)}
                </div>
              </div>

              {preview.artifact.enabled === false && (
                <div className={styles.noticeBox} role="status">
                  {t('publish.triggersDisabledNotice')}
                </div>
              )}

              {hasBlocking && (
                <div
                  className={styles.errorBox}
                  role="alert"
                  data-testid="publish-blocked-banner"
                >
                  <AlertTriangle size={14} aria-hidden="true" />
                  <span>{t('publish.blockedBanner')}</span>
                </div>
              )}

              <section aria-label={t('publish.findingsTitle')} data-testid="publish-findings-section">
                <div className={styles.sectionHeading}>
                  <Shield size={13} aria-hidden="true" />
                  {t('publish.findingsTitle')} ({preview.findings.length})
                </div>
                {preview.findings.length === 0 ? (
                  <div className={styles.cleanScanBadge} data-testid="publish-clean-scan">
                    <CheckCircle2 size={13} aria-hidden="true" />
                    {t('publish.noFindings')}
                  </div>
                ) : (
                  <div className={styles.findingList}>
                    {preview.findings.map((finding, index) => {
                      const category = inferFindingCategory(finding.code);
                      return (
                        <div
                          key={`${finding.code}:${finding.file}:${finding.line}:${index}`}
                          className={
                            finding.severity === 'blocking'
                              ? styles.findingCardBlocking
                              : styles.findingCardWarning
                          }
                          data-testid={`publish-finding-${category}`}
                        >
                          <div className={styles.findingTopRow}>
                            <span className={styles.findingCategory}>
                              {t(`publish.category.${category}`, undefined, finding.code)}
                            </span>
                            <span className={styles.findingSeverity}>
                              {finding.severity === 'blocking'
                                ? t('publish.severity.blocking')
                                : t('publish.severity.warning')}
                            </span>
                          </div>
                          <div className={styles.findingLocation}>
                            {finding.file}:{finding.line}
                          </div>
                          <div className={styles.findingMessage}>{finding.message}</div>
                          {finding.snippet && (
                            <pre className={styles.diffPre}>{finding.snippet}</pre>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </section>

              <section aria-label={t('publish.permissionDiffTitle')} data-testid="publish-permission-diff">
                <div className={styles.sectionHeading}>{t('publish.permissionDiffTitle')}</div>
                {permissionRows.length === 0 ? (
                  <div className={styles.stepSublabel}>{t('save.permissionsNone')}</div>
                ) : (
                  <div className={styles.tableWrap}>
                    <table className={styles.permTable}>
                      <thead>
                        <tr>
                          <th>{t('publish.col.capability')}</th>
                          <th>{t('publish.col.declared')}</th>
                          <th>{t('publish.col.derived')}</th>
                          <th>{t('publish.col.status')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {permissionRows.map((row) => (
                          <tr
                            key={row.capability}
                            className={row.mismatch ? styles.permRowMismatch : undefined}
                          >
                            <td className={styles.inputMono}>{row.capability}</td>
                            <td>{row.declared ? t('publish.yes') : t('publish.no')}</td>
                            <td>{row.derived ? t('publish.yes') : t('publish.no')}</td>
                            <td>
                              {row.mismatch
                                ? t('publish.status.mismatch')
                                : t('publish.status.ok')}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </section>

              {strippedFields.length > 0 && (
                <section aria-label={t('publish.strippedTitle')}>
                  <div className={styles.sectionHeading}>{t('publish.strippedTitle')}</div>
                  <div className={styles.chipBar}>
                    {strippedFields.map((f) => (
                      <span key={f} className={styles.metaBadgeMuted}>
                        {f}
                      </span>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}
        </div>

        <div className={styles.drawerFooter}>
          <button type="button" className={styles.toolBtn} onClick={onClose}>
            {t('save.close')}
          </button>
          <button
            type="button"
            className={styles.primaryCta}
            disabled={loading || !preview || hasBlocking}
            onClick={() => preview && onPublishCandidate(preview.artifactDigest)}
            data-testid="publish-candidate-btn"
          >
            {t('publish.confirm')}
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content;
};
