import React from 'react';
import {
  UIAlert,
  UIButton,
  UICard,
  UIEmptyState,
  UIIcon,
  UIPageHeader,
  UITag,
} from '@kb-labs/sdk/studio';
import type { AuthoringWorkflowSummaryWire } from '../api/authoring-client';
import { formatPlural, type StudioLocale, type TranslateFn } from '../i18n/messages';
import styles from '../styles/studio.module.css';

export interface WorkflowGalleryProps {
  workflows: readonly AuthoringWorkflowSummaryWire[];
  loading: boolean;
  error?: string | null;
  locale?: StudioLocale;
  t: TranslateFn;
  onOpenWorkflow: (workflowId: string) => void;
  onCreateWorkflow: () => void;
}

function countPermissions(item: AuthoringWorkflowSummaryWire): number {
  const p = item.derivedPermissions;
  return (
    p.secrets.length +
    p.plugins.length +
    p.commands.length +
    p.subWorkflows.length +
    (p.usesShell ? 1 : 0) +
    (p.usesWorkspacePatch ? 1 : 0) +
    (p.usesApproval ? 1 : 0) +
    (p.usesWaitEvent ? 1 : 0)
  );
}

export const WorkflowGallery: React.FC<WorkflowGalleryProps> = ({
  workflows,
  loading,
  error,
  locale = 'en',
  t,
  onOpenWorkflow,
  onCreateWorkflow,
}) => {
  return (
    <div className={styles.galleryRoot} data-testid="workflow-gallery">
      <UIPageHeader
        title={t('gallery.title')}
        description={t('gallery.subtitle')}
        actions={
          <UIButton
            variant="primary"
            icon={<UIIcon name="plus" size="sm" />}
            onClick={onCreateWorkflow}
            data-testid="new-workflow-btn"
          >
            {t('gallery.newWorkflow')}
          </UIButton>
        }
      />

      {error && (
        <UIAlert
          variant="error"
          showIcon
          message={error}
          testId="gallery-error"
        />
      )}

      {loading ? (
        <div className={styles.galleryGrid} aria-busy="true" data-testid="gallery-loading">
          {[0, 1, 2].map((i) => (
            <UICard key={i} size="sm" loading>
              <div style={{ height: 76 }} />
            </UICard>
          ))}
        </div>
      ) : error && workflows.length === 0 ? null : workflows.length === 0 ? (
        <div data-testid="gallery-empty">
          <UIEmptyState
            icon={<UIIcon name="file-code-2" size="xl" />}
            title={t('gallery.emptyTitle')}
            description={t('gallery.emptyBody')}
            action={
              <UIButton
                icon={<UIIcon name="plus" size="sm" />}
                onClick={onCreateWorkflow}
                data-testid="gallery-empty-create-btn"
              >
                {t('gallery.newWorkflow')}
              </UIButton>
            }
          />
        </div>
      ) : (
        <div className={styles.galleryGrid} role="list">
          {workflows.map((wf) => {
            const permCount = countPermissions(wf);
            const hasEvents = false;
            return (
              <div
                key={wf.workflowId}
                role="listitem"
                data-testid={`gallery-card-${wf.workflowId}`}
              >
                <UICard
                  hoverable
                  size="sm"
                  className={styles.galleryCardSurface}
                  onClick={() => onOpenWorkflow(wf.workflowId)}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onOpenWorkflow(wf.workflowId);
                    }
                  }}
                >
                  <div className={styles.galleryCardTop}>
                    <div className={styles.galleryCardTitleWrap}>
                      <span className={styles.galleryCardTitle}>{wf.name}</span>
                      <span className={styles.galleryCardPath}>{wf.filePath}</span>
                    </div>
                    <UIIcon name="arrow-right" size="sm" className={styles.galleryCardArrow} />
                  </div>

                  {wf.description && (
                    <p className={styles.galleryCardDesc}>{wf.description}</p>
                  )}

                  <div className={styles.galleryBadges}>
                    <UITag icon={<UIIcon name="layers" size="xs" />} className={styles.compactTag}>
                      {`${formatPlural(t, locale, 'gallery.jobs', wf.jobCount)} · ${formatPlural(t, locale, 'gallery.steps', wf.stepCount)}`}
                    </UITag>
                    {wf.manualEnabled && (
                      <UITag icon={<UIIcon name="zap" size="xs" />} className={styles.compactTag}>
                        {t('gallery.triggerManual')}
                      </UITag>
                    )}
                    {hasEvents && (
                      <UITag icon={<UIIcon name="git-branch" size="xs" />} className={styles.compactTag}>
                        {formatPlural(t, locale, 'gallery.triggerEvent', 0)}
                      </UITag>
                    )}
                    {!wf.manualEnabled && !hasEvents && (
                      <UITag variant="neutral" className={styles.compactTag}>
                        {t('gallery.triggerInactive')}
                      </UITag>
                    )}
                    <UITag icon={<UIIcon name="shield" size="xs" />} className={styles.compactTag}>
                      {formatPlural(t, locale, 'gallery.permissions', permCount)}
                    </UITag>
                  </div>

                  {(wf.parseStatus === 'invalid' || wf.validationErrorCount > 0) && (
                    <div className={styles.galleryCardWarn}>
                      <UITag
                        variant="warning"
                        icon={<UIIcon name="alert-circle" size="xs" />}
                        className={styles.compactTag}
                      >
                        {wf.parseStatus === 'invalid'
                          ? t('gallery.invalidYaml')
                          : formatPlural(t, locale, 'gallery.validationErrors', wf.validationErrorCount)}
                      </UITag>
                    </div>
                  )}
                </UICard>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
