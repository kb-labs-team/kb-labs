import React, { useEffect, useRef, useState } from 'react';
import {
  ChevronLeft,
  Code2,
  Layers,
  ListTree,
  MoreHorizontal,
  Package,
  PanelRight,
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
  inspectorOpen?: boolean;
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
  onToggleInspector?: () => void;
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
  inspectorOpen = true,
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
  onToggleInspector,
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
  const [moreOpen, setMoreOpen] = useState(false);
  const layersAnchorRef = useRef<HTMLDivElement>(null);
  const moreAnchorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!layersOpen && !moreOpen) {
      return;
    }
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (layersOpen && layersAnchorRef.current && !layersAnchorRef.current.contains(target)) {
        setLayersOpen(false);
      }
      if (moreOpen && moreAnchorRef.current && !moreAnchorRef.current.contains(target)) {
        setMoreOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setLayersOpen(false);
        setMoreOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [layersOpen, moreOpen]);

  const displayFile = filePath ? filePath.replace(/^\.kb\/workflows\//, '') : `${workflowId}.yaml`;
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
          <span className={styles.fileName} title={filePath ?? displayFile}>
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
        {mode === 'edit' && (
          <>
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
          </>
        )}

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
        </button>

        {mode !== 'live-run' && (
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
          </button>
        )}

        <div ref={layersAnchorRef} className={styles.popoverAnchor}>
          <button
            type="button"
            className={`${styles.toolBtn} ${layersOpen ? styles.toolBtnActive : ''}`}
            aria-expanded={layersOpen}
            aria-label={t('header.layers')}
            title={t('header.layers')}
            onClick={() => {
              setMoreOpen(false);
              setLayersOpen((prev) => !prev);
            }}
            data-testid="layers-popover-btn"
          >
            <Layers size={14} aria-hidden="true" />
          </button>

          {layersOpen && (
            <div
              className={styles.layersPopover}
              role="dialog"
              aria-label={t('layers.title')}
              data-testid="layers-popover"
            >
              <div className={styles.popoverTitle}>{t('layers.title')}</div>
              <div className={styles.layerRow}>
                <span>{t('layers.controlFlow')}</span>
                <span className={styles.layerStaticHint}>{t('layers.controlFlowHint')}</span>
              </div>
              {(
                [
                  ['dataFlow', 'layers.dataFlow'],
                  ['artifacts', 'layers.artifacts'],
                  ['trustBoundaries', 'layers.trustBoundaries'],
                  ['heatmap', 'layers.heatmap'],
                ] as const
              ).map(([key, labelKey]) => (
                <label key={key} className={styles.layerRowToggle}>
                  <span>{t(labelKey)}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={layers[key]}
                    className={`${styles.switchTrack} ${layers[key] ? styles.switchTrackOn : ''}`}
                    onClick={() => onToggleLayer(key)}
                    data-testid={`layer-switch-${key}`}
                  >
                    <span className={styles.switchThumb} />
                  </button>
                </label>
              ))}
            </div>
          )}
        </div>

        {onOpenPublishReview && mode === 'edit' && (
          <div ref={moreAnchorRef} className={styles.popoverAnchor}>
            <button
              type="button"
              className={`${styles.toolBtn} ${moreOpen ? styles.toolBtnActive : ''}`}
              aria-expanded={moreOpen}
              aria-label={t('header.moreActions')}
              title={t('header.moreActions')}
              onClick={() => {
                setLayersOpen(false);
                setMoreOpen((prev) => !prev);
              }}
              data-testid="header-more-btn"
            >
              <MoreHorizontal size={14} aria-hidden="true" />
            </button>

            {moreOpen && (
              <div className={styles.morePopover} role="menu" aria-label={t('header.moreActions')}>
                <button
                  type="button"
                  role="menuitem"
                  className={styles.moreMenuItem}
                  onClick={() => {
                    setMoreOpen(false);
                    onOpenPublishReview();
                  }}
                  data-testid="open-publish-btn"
                >
                  <Package size={14} aria-hidden="true" />
                  <span>{t('header.publish')}</span>
                </button>
              </div>
            )}
          </div>
        )}

        {onToggleInspector && (
          <button
            type="button"
            className={`${styles.toolBtn} ${inspectorOpen ? styles.toolBtnActive : ''}`}
            aria-pressed={inspectorOpen}
            aria-label={t('inspector.toggle')}
            title={t('inspector.toggle')}
            onClick={onToggleInspector}
            data-testid="toggle-inspector-btn"
          >
            <PanelRight size={14} aria-hidden="true" />
          </button>
        )}

        {mode === 'edit' && (
          <button
            type="button"
            className={styles.toolBtn}
            aria-label={t('header.addStep')}
            title={`${t('header.addStep')} (⌘K)`}
            disabled={isVisualReadOnly}
            onClick={onOpenPalette}
            data-testid="open-step-palette-btn"
          >
            <Plus size={14} aria-hidden="true" />
            <span className={styles.btnLabelDesktop}>{t('header.addStep')}</span>
          </button>
        )}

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
