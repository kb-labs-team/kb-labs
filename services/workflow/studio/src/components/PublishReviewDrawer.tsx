import React, { useMemo } from 'react';
import {
  UIAlert,
  UIButton,
  UICodeBlock,
  UIDrawer,
  UITag,
} from '@kb-labs/sdk/studio';
import { CheckCircle2, Package, Shield } from 'lucide-react';
import type { PublishPreviewResponse } from '../api/authoring-client';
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
  const permissionRows = useMemo(
    () => (preview ? buildPermissionDiffRows(preview) : []),
    [preview],
  );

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

  return (
    <UIDrawer
      open={open}
      onClose={onClose}
      destroyOnHidden
      placement="right"
      width={480}
      mobileBottomSheet
      title={
        <span className={styles.inlineTitle}>
          <Package size={15} aria-hidden="true" />
          {t('publish.title')}
        </span>
      }
      footer={
        <div className={styles.drawerFooterActions}>
          <UIButton onClick={onClose}>{t('save.close')}</UIButton>
          <UIButton
            variant="primary"
            disabled={loading || !preview || hasBlocking}
            onClick={() => preview && onPublishCandidate(preview.artifactDigest)}
            data-testid="publish-candidate-btn"
          >
            {t('publish.confirm')}
          </UIButton>
        </div>
      }
    >
      <div className={styles.saveDrawerBody} data-testid="publish-review-drawer">
        {loading && (
          <div className={styles.stepSublabel} data-testid="publish-loading">
            {t('publish.scanning')}
          </div>
        )}

        {error && (
          <UIAlert variant="error" showIcon message={error} testId="publish-error" />
        )}

        {statusMessage && (
          <UIAlert
            variant="info"
            showIcon
            icon={<Package size={14} aria-hidden="true" />}
            message={statusMessage}
            testId="publish-status-notice"
          />
        )}

        {preview && (
          <>
            <div className={styles.publishMetaGrid}>
              <UITag variant="neutral" className={styles.compactTag}>
                {metadataName}@{metadataVersion}
              </UITag>
              <UITag variant="info" className={styles.compactTag}>
                {t('publish.channel', { channel: metadataChannel })}
              </UITag>
              <UITag className={styles.monoTag} data-testid="publish-digest">
                {preview.artifactDigest.slice(0, 14)}
              </UITag>
            </div>

            {preview.artifact.enabled === false && (
              <UIAlert variant="info" showIcon message={t('publish.triggersDisabledNotice')} />
            )}

            {hasBlocking && (
              <UIAlert
                variant="error"
                showIcon
                message={t('publish.blockedBanner')}
                testId="publish-blocked-banner"
              />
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
                          <UITag
                            variant={finding.severity === 'blocking' ? 'error' : 'warning'}
                            className={styles.compactTag}
                          >
                            {finding.severity === 'blocking'
                              ? t('publish.severity.blocking')
                              : t('publish.severity.warning')}
                          </UITag>
                        </div>
                        <div className={styles.findingLocation}>
                          {finding.file}:{finding.line}
                        </div>
                        <div className={styles.findingMessage}>{finding.message}</div>
                        {finding.snippet && (
                          <UICodeBlock
                            code={finding.snippet}
                            copyable
                            wrappable
                            defaultWrap
                            maxHeight={260}
                          />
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
                            <UITag
                              variant={row.mismatch ? 'error' : 'success'}
                              className={styles.compactTag}
                            >
                              {row.mismatch
                                ? t('publish.status.mismatch')
                                : t('publish.status.ok')}
                            </UITag>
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
                    <UITag key={f} variant="neutral" className={styles.compactTag}>
                      {f}
                    </UITag>
                  ))}
                </div>
              </section>
            )}
          </>
        )}
      </div>
    </UIDrawer>
  );
};
