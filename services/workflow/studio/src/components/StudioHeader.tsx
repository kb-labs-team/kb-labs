import React, { useState } from 'react';
import {
  ChevronLeft,
  Code2,
  GitBranch,
  Layers,
  ListTree,
  Package,
  Play,
  Plus,
  Redo2,
  Save,
  Sparkles,
  Undo2,
} from 'lucide-react';
import type { TranslateFn } from '../i18n/messages';
import type { StudioLayers, StudioMode } from '../state/use-studio-store';
import styles from '../styles/studio.module.css';

export interface StudioHeaderProps {
  workflowId: string;
  filePath?: string;
  revision?: string;
  documentHash: string;
  liveRunSourceHash?: string;
  mode: StudioMode;
  layers: StudioLayers;
  isDirty: boolean;
  changeCount: number;
  canUndo: boolean;
  canRedo: boolean;
  splitYamlOpen: boolean;
  outlineOpen: boolean;
  isVisualReadOnly: boolean;
  pendingAiProposalCount?: number;
  isStartingRun?: boolean;
  t: TranslateFn;
  onModeChange: (mode: StudioMode) => void;
  onToggleLayer: (layer: Exclude<keyof StudioLayers, 'controlFlow'>) => void;
  onUndo: () => void;
  onRedo: () => void;
  onToggleSplitYaml: () => void;
  onToggleOutline: () => void;
  onOpenPalette: () => void;
  onOpenSaveDrawer: () => void;
  onOpenAiReview?: () => void;
  onOpenPublishReview?: () => void;
  onBackToGallery?: () => void;
  onRunDryRun?: () => void;
  onRunLive?: () => void;
  onCompareWithRun?: () => void;
}

const MODES: readonly { id: StudioMode; labelKey: string }[] = [
  { id: 'edit', labelKey: 'header.mode.edit' },
  { id: 'dry-run', labelKey: 'header.mode.dryRun' },
  { id: 'live-run', labelKey: 'header.mode.liveRun' },
];

export const StudioHeader: React.FC<StudioHeaderProps> = ({
  workflowId,
  filePath,
  revision,
  documentHash,
  liveRunSourceHash,
  mode,
  layers,
  isDirty,
  changeCount,
  canUndo,
  canRedo,
  splitYamlOpen,
  outlineOpen,
  isVisualReadOnly,
  pendingAiProposalCount = 0,
  isStartingRun = false,
  t,
  onModeChange,
  onToggleLayer,
  onUndo,
  onRedo,
  onToggleSplitYaml,
  onToggleOutline,
  onOpenPalette,
  onOpenSaveDrawer,
  onOpenAiReview,
  onOpenPublishReview,
  onBackToGallery,
  onRunDryRun,
  onRunLive,
  onCompareWithRun,
}) => {
  const [layersOpen, setLayersOpen] = useState(false);

  const shortHash = documentHash ? documentHash.slice(0, 7) : 'draft';
  const displayFile = filePath ?? `${workflowId}.yaml`;
  const draftLabel = isDirty
    ? changeCount === 1
      ? t('header.draftOneChange')
      : t('header.draftChanges', { count: Math.max(1, changeCount) })
    : t('header.saved');

  const draftDivergedFromRun =
    mode === 'live-run' &&
    Boolean(liveRunSourceHash) &&
    Boolean(documentHash) &&
    liveRunSourceHash !== documentHash;

  return (
    <header className={styles.header} data-testid="studio-header">
      <div className={styles.headerLeft}>
        <nav aria-label={t('header.breadcrumbAria')} className={styles.breadcrumb}>
          {onBackToGallery && (
            <button
              type="button"
              className={styles.backChevronBtn}
              aria-label={t('header.backToGallery')}
              title={t('header.backToGallery')}
              onClick={onBackToGallery}
              data-testid="back-to-gallery-btn"
            >
              <ChevronLeft size={16} aria-hidden="true" />
            </button>
          )}
          <span className={styles.fileName} title={displayFile}>
            {displayFile}
          </span>
        </nav>
        <span
          className={`${styles.draftPill} ${isDirty ? styles.draftPillDirty : ''}`}
          data-testid="draft-status-pill"
        >
          {draftLabel}
        </span>
      </div>

      <div className={styles.headerCenter}>
        <div role="tablist" aria-label={t('header.modeAria')} className={styles.segmented}>
          {MODES.map((entry) => {
            const active = mode === entry.id;
            return (
              <button
                key={entry.id}
                type="button"
                role="tab"
                aria-selected={active}
                className={`${styles.segmentedBtn} ${active ? styles.segmentedBtnActive : ''}`}
                onClick={() => onModeChange(entry.id)}
              >
                {t(entry.labelKey)}
              </button>
            );
          })}
        </div>

        <span className={styles.provenancePill} data-testid="source-provenance-pill">
          <GitBranch size={12} aria-hidden="true" />
          {t('header.sourceProvenance', {
            revision: revision ?? 'local',
            hash: shortHash,
          })}
        </span>

        {draftDivergedFromRun && (
          <button
            type="button"
            className={styles.toolBtn}
            onClick={onCompareWithRun}
            data-testid="compare-with-run-btn"
          >
            {t('header.compareWithRun')}
          </button>
        )}
      </div>

      <div className={styles.headerRight}>
        <button
          type="button"
          className={styles.toolBtn}
          aria-label={t('header.undo')}
          title={`${t('header.undo')} (⌘Z)`}
          disabled={!canUndo}
          onClick={onUndo}
        >
          <Undo2 size={14} aria-hidden="true" />
        </button>
        <button
          type="button"
          className={styles.toolBtn}
          aria-label={t('header.redo')}
          title={`${t('header.redo')} (⌘⇧Z)`}
          disabled={!canRedo}
          onClick={onRedo}
        >
          <Redo2 size={14} aria-hidden="true" />
        </button>

        {onOpenAiReview && pendingAiProposalCount > 0 && (
          <button
            type="button"
            className={styles.toolBtn}
            aria-label={t('header.aiReview')}
            title={t('header.aiReview')}
            onClick={onOpenAiReview}
            data-testid="open-ai-review-btn"
          >
            <Sparkles size={14} aria-hidden="true" />
            <span className={styles.btnLabelDesktop}>{t('header.aiReview')}</span>
            <span className={styles.countBadge} data-testid="ai-proposal-count-badge">
              {pendingAiProposalCount}
            </span>
          </button>
        )}

        <button
          type="button"
          className={`${styles.toolBtn} ${outlineOpen ? styles.toolBtnActive : ''}`}
          aria-pressed={outlineOpen}
          aria-label={t('canvas.outlineToggle')}
          title={t('canvas.outlineToggle')}
          onClick={onToggleOutline}
          data-testid="toggle-outline-btn"
        >
          <ListTree size={14} aria-hidden="true" />
          <span className={styles.btnLabelDesktop}>{t('canvas.outlineToggle')}</span>
        </button>

        <button
          type="button"
          className={`${styles.toolBtn} ${splitYamlOpen ? styles.toolBtnActive : ''}`}
          aria-pressed={splitYamlOpen}
          aria-label={t('header.splitYaml')}
          title={`${t('header.splitYaml')} (⌘\\)`}
          onClick={onToggleSplitYaml}
          data-testid="toggle-yaml-btn"
        >
          <Code2 size={14} aria-hidden="true" />
          <span className={styles.btnLabelDesktop}>{t('header.splitYaml')}</span>
        </button>

        <button
          type="button"
          className={`${styles.toolBtn} ${layersOpen ? styles.toolBtnActive : ''}`}
          aria-expanded={layersOpen}
          aria-label={t('header.layers')}
          title={t('header.layers')}
          onClick={() => setLayersOpen((prev) => !prev)}
          data-testid="layers-popover-btn"
        >
          <Layers size={14} aria-hidden="true" />
          <span className={styles.btnLabelDesktop}>{t('header.layers')}</span>
        </button>

        {layersOpen && (
          <div className={styles.layersPopover} role="dialog" aria-label={t('layers.title')}>
            <div className={styles.layerRow}>
              <span>{t('layers.controlFlow')}</span>
              <span>{t('layers.controlFlowHint')}</span>
            </div>
            {(
              [
                ['dataFlow', 'layers.dataFlow'],
                ['artifacts', 'layers.artifacts'],
                ['trustBoundaries', 'layers.trustBoundaries'],
                ['heatmap', 'layers.heatmap'],
              ] as const
            ).map(([key, labelKey]) => (
              <label key={key} className={styles.layerRow}>
                <span>{t(labelKey)}</span>
                <input
                  type="checkbox"
                  checked={layers[key]}
                  onChange={() => onToggleLayer(key)}
                />
              </label>
            ))}
          </div>
        )}

        {onOpenPublishReview && (
          <button
            type="button"
            className={styles.toolBtn}
            aria-label={t('header.publish')}
            title={t('header.publish')}
            onClick={onOpenPublishReview}
            data-testid="open-publish-btn"
          >
            <Package size={14} aria-hidden="true" />
            <span className={styles.btnLabelDesktop}>{t('header.publish')}</span>
          </button>
        )}

        <button
          type="button"
          className={styles.toolBtn}
          aria-label={t('header.addStep')}
          title={`${t('header.addStep')} (⌘K)`}
          disabled={isVisualReadOnly || mode !== 'edit'}
          onClick={onOpenPalette}
          data-testid="open-step-palette-btn"
        >
          <Plus size={14} aria-hidden="true" />
          <span className={styles.btnLabelDesktop}>{t('header.addStep')}</span>
        </button>

        {mode === 'dry-run' && onRunDryRun ? (
          <button
            type="button"
            className={styles.primaryCta}
            disabled={isVisualReadOnly}
            onClick={onRunDryRun}
            data-testid="run-dry-run-btn"
          >
            <Play size={13} aria-hidden="true" />
            {t('header.runDryRun')}
          </button>
        ) : mode === 'live-run' && onRunLive ? (
          <button
            type="button"
            className={styles.primaryCta}
            disabled={isStartingRun || isVisualReadOnly}
            onClick={onRunLive}
            data-testid="header-run-live-btn"
          >
            <Play size={13} aria-hidden="true" />
            {isStartingRun ? t('liveRun.starting') : t('liveRun.runNow')}
          </button>
        ) : (
          <button
            type="button"
            className={styles.primaryCta}
            onClick={onOpenSaveDrawer}
            data-testid="open-save-drawer-btn"
          >
            <Save size={13} aria-hidden="true" />
            {t('header.save')}
          </button>
        )}
      </div>
    </header>
  );
};
