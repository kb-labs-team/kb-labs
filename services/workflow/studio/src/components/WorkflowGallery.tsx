import React from 'react';
import {
  AlertCircle,
  ArrowRight,
  FileCode2,
  GitBranch,
  Layers,
  Plus,
  Shield,
  Zap,
} from 'lucide-react';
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
      <header className={styles.galleryHeader}>
        <div className={styles.galleryHeaderText}>
          <h1 className={styles.galleryTitle}>{t('gallery.title')}</h1>
          <p className={styles.gallerySubtitle}>{t('gallery.subtitle')}</p>
        </div>

        <button
          type="button"
          className={styles.primaryCta}
          onClick={onCreateWorkflow}
          data-testid="new-workflow-btn"
        >
          <Plus size={14} aria-hidden="true" />
          {t('gallery.newWorkflow')}
        </button>
      </header>

      {error && (
        <div className={styles.errorBox} role="alert" data-testid="gallery-error">
          <AlertCircle size={14} aria-hidden="true" />
          <span>{error}</span>
        </div>
      )}

      {loading ? (
        <div className={styles.galleryGrid} aria-busy="true" data-testid="gallery-loading">
          {[0, 1, 2].map((i) => (
            <div key={i} className={styles.gallerySkeletonCard} />
          ))}
        </div>
      ) : error && workflows.length === 0 ? null : workflows.length === 0 ? (
        <div className={styles.galleryEmpty} data-testid="gallery-empty">
          <FileCode2 size={28} aria-hidden="true" className={styles.galleryEmptyIcon} />
          <div className={styles.galleryEmptyTitle}>{t('gallery.emptyTitle')}</div>
          <p className={styles.galleryEmptyBody}>{t('gallery.emptyBody')}</p>
          <button
            type="button"
            className={styles.toolBtn}
            onClick={onCreateWorkflow}
            data-testid="gallery-empty-create-btn"
          >
            <Plus size={14} aria-hidden="true" />
            {t('gallery.newWorkflow')}
          </button>
        </div>
      ) : (
        <div className={styles.galleryGrid} role="list">
          {workflows.map((wf) => {
            const permCount = countPermissions(wf);
            const hasEvents = false;
            return (
              <button
                key={wf.workflowId}
                type="button"
                role="listitem"
                className={styles.galleryCard}
                onClick={() => onOpenWorkflow(wf.workflowId)}
                data-testid={`gallery-card-${wf.workflowId}`}
              >
                <div className={styles.galleryCardTop}>
                  <div className={styles.galleryCardTitleWrap}>
                    <span className={styles.galleryCardTitle}>{wf.name}</span>
                    <span className={styles.galleryCardPath}>{wf.filePath}</span>
                  </div>
                  <ArrowRight size={14} aria-hidden="true" className={styles.galleryCardArrow} />
                </div>

                {wf.description && (
                  <p className={styles.galleryCardDesc}>{wf.description}</p>
                )}

                <div className={styles.galleryBadges}>
                  <span className={styles.metaBadge}>
                    <Layers size={11} aria-hidden="true" />
                    {`${formatPlural(t, locale, 'gallery.jobs', wf.jobCount)} · ${formatPlural(t, locale, 'gallery.steps', wf.stepCount)}`}
                  </span>
                  {wf.manualEnabled && (
                    <span className={styles.metaBadge}>
                      <Zap size={11} aria-hidden="true" />
                      {t('gallery.triggerManual')}
                    </span>
                  )}
                  {hasEvents && (
                    <span className={styles.metaBadge}>
                      <GitBranch size={11} aria-hidden="true" />
                      {formatPlural(t, locale, 'gallery.triggerEvent', 0)}
                    </span>
                  )}
                  {!wf.manualEnabled && !hasEvents && (
                    <span className={styles.metaBadgeMuted}>
                      {t('gallery.triggerInactive')}
                    </span>
                  )}
                  <span className={styles.metaBadge}>
                    <Shield size={11} aria-hidden="true" />
                    {formatPlural(t, locale, 'gallery.permissions', permCount)}
                  </span>
                </div>

                {(wf.parseStatus === 'invalid' || wf.validationErrorCount > 0) && (
                  <div className={styles.galleryCardWarn}>
                    <AlertCircle size={12} aria-hidden="true" />
                    <span>
                      {wf.parseStatus === 'invalid'
                        ? t('gallery.invalidYaml')
                        : formatPlural(t, locale, 'gallery.validationErrors', wf.validationErrorCount)}
                    </span>
                  </div>
                )}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};
