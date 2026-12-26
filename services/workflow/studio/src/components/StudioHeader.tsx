import React, { useMemo } from 'react';
import { UIActionBar, type UIActionBarGroup } from '@kb-labs/sdk/studio';
import {
  ChevronLeft,
  Code2,
  Layers,
  ListTree,
  Maximize2,
  Minimize2,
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
  isFullscreen?: boolean;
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
  onToggleFullscreen?: () => void;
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
  isFullscreen = false,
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
  onToggleFullscreen,
  onOpenPalette,
  onOpenSaveDrawer,
  onOpenAiReview,
  onOpenPublishReview,
  onBackToGallery,
  onRunDryRun,
  onRunLive,
  onCompareWithRun,
}) => {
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

  const layersContent = useMemo(
    () => (
      <div className={styles.layersPopover} data-testid="layers-popover">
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
    ),
    [layers, onToggleLayer, t],
  );

  const actionGroups = useMemo<UIActionBarGroup[]>(() => {
    const groups: UIActionBarGroup[] = [];

    if (mode === 'edit') {
      groups.push({
        id: 'history',
        items: [
          {
            id: 'undo',
            label: t('header.undo'),
            icon: <Undo2 size={14} aria-hidden="true" />,
            iconOnly: true,
            shortcut: '⌘Z',
            disabled: !canUndo,
            priority: 20,
            onClick: onUndo,
          },
          {
            id: 'redo',
            label: t('header.redo'),
            icon: <Redo2 size={14} aria-hidden="true" />,
            iconOnly: true,
            shortcut: '⌘⇧Z',
            disabled: !canRedo,
            priority: 20,
            onClick: onRedo,
          },
        ],
      });
    }

    if (onOpenAiReview && pendingAiProposalCount > 0) {
      groups.push({
        id: 'ai',
        items: [
          {
            id: 'ai-review',
            label: t('header.aiReview'),
            icon: <Sparkles size={14} aria-hidden="true" />,
            badge: (
              <span className={styles.countBadge} data-testid="ai-proposal-count-badge">
                {pendingAiProposalCount}
              </span>
            ),
            priority: 40,
            testId: 'open-ai-review-btn',
            onClick: onOpenAiReview,
          },
        ],
      });
    }

    const viewItems: UIActionBarGroup['items'] = [
      {
        id: 'outline',
        label: t('canvas.outlineToggle'),
        icon: <ListTree size={14} aria-hidden="true" />,
        iconOnly: true,
        active: outlineOpen,
        priority: 10,
        testId: 'toggle-outline-btn',
        onClick: onToggleOutline,
      },
      ...(mode !== 'live-run'
        ? [
            {
              id: 'yaml',
              label: t('header.splitYaml'),
              icon: <Code2 size={14} aria-hidden="true" />,
              iconOnly: true,
              shortcut: '⌘\\',
              active: splitYamlOpen,
              priority: 30,
              testId: 'toggle-yaml-btn',
              onClick: onToggleSplitYaml,
            },
          ]
        : []),
      {
        id: 'layers',
        label: t('header.layers'),
        icon: <Layers size={14} aria-hidden="true" />,
        iconOnly: true,
        priority: 15,
        popoverAriaLabel: t('layers.title'),
        popoverContent: layersContent,
        testId: 'layers-popover-btn',
      },
      ...(onToggleInspector
        ? [
            {
              id: 'inspector',
              label: t('inspector.toggle'),
              icon: <PanelRight size={14} aria-hidden="true" />,
              iconOnly: true,
              active: inspectorOpen,
              priority: 25,
              testId: 'toggle-inspector-btn',
              onClick: onToggleInspector,
            },
          ]
        : []),
      ...(onToggleFullscreen
        ? [
            {
              id: 'fullscreen',
              label: isFullscreen ? t('header.fullscreenExit') : t('header.fullscreenEnter'),
              icon: isFullscreen ? (
                <Minimize2 size={14} aria-hidden="true" />
              ) : (
                <Maximize2 size={14} aria-hidden="true" />
              ),
              iconOnly: true,
              shortcut: '⇧F',
              active: isFullscreen,
              priority: 35,
              testId: 'toggle-fullscreen-btn',
              onClick: onToggleFullscreen,
            },
          ]
        : []),
    ];
    groups.push({ id: 'view', items: viewItems });

    const authoringItems = [
      ...(mode === 'edit'
        ? [
            {
              id: 'add-step',
              label: t('header.addStep'),
              icon: <Plus size={14} aria-hidden="true" />,
              variant: 'default' as const,
              shortcut: '⌘K',
              disabled: isVisualReadOnly,
              priority: 50,
              testId: 'open-step-palette-btn',
              onClick: onOpenPalette,
            },
          ]
        : []),
      ...(onOpenPublishReview && mode === 'edit'
        ? [
            {
              id: 'publish',
              label: t('header.publish'),
              icon: <Package size={14} aria-hidden="true" />,
              overflowOnly: true,
              testId: 'open-publish-btn',
              onClick: onOpenPublishReview,
            },
          ]
        : []),
    ];
    if (authoringItems.length > 0) {
      groups.push({ id: 'authoring', items: authoringItems });
    }

    const primaryItem =
      mode === 'dry-run' && onRunDryRun
        ? {
            id: 'run-dry-run',
            label: t('header.runDryRun'),
            icon: <Play size={13} aria-hidden="true" />,
            variant: 'primary' as const,
            disabled: isVisualReadOnly,
            pin: true,
            testId: 'run-dry-run-btn',
            onClick: onRunDryRun,
          }
        : mode === 'live-run' && onRunLive
          ? {
              id: 'run-live',
              label: isStartingRun ? t('liveRun.starting') : t('liveRun.runNow'),
              icon: <Play size={13} aria-hidden="true" />,
              variant: 'primary' as const,
              disabled: isStartingRun || isVisualReadOnly,
              pin: true,
              testId: 'header-run-live-btn',
              onClick: onRunLive,
            }
          : {
              id: 'save',
              label: t('header.save'),
              icon: <Save size={13} aria-hidden="true" />,
              variant: 'primary' as const,
              pin: true,
              testId: 'open-save-drawer-btn',
              onClick: onOpenSaveDrawer,
            };

    groups.push({ id: 'primary', items: [primaryItem] });

    return groups;
  }, [
    canRedo,
    canUndo,
    inspectorOpen,
    isFullscreen,
    isStartingRun,
    isVisualReadOnly,
    layersContent,
    mode,
    onOpenAiReview,
    onOpenPalette,
    onOpenPublishReview,
    onOpenSaveDrawer,
    onRedo,
    onRunDryRun,
    onRunLive,
    onToggleFullscreen,
    onToggleInspector,
    onToggleOutline,
    onToggleSplitYaml,
    onUndo,
    outlineOpen,
    pendingAiProposalCount,
    splitYamlOpen,
    t,
  ]);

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
        <UIActionBar
          groups={actionGroups}
          size="md"
          align="end"
          overflowLabel={t('header.moreActions')}
          overflowTestId="header-more-btn"
        />
      </div>
    </header>
  );
};
