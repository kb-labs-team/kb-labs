import React, { useMemo } from 'react';
import {
  UIActionBar,
  UIButton,
  UIIcon,
  UISegmented,
  UISwitch,
  UITag,
  type UIActionBarGroup,
} from '@kb-labs/sdk/studio';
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
            <UISwitch
              size="sm"
              checked={layers[key]}
              onChange={() => onToggleLayer(key)}
              data-testid={`layer-switch-${key}`}
            />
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
            icon: <UIIcon name="undo-2" size="sm" />,
            iconOnly: true,
            shortcut: '⌘Z',
            disabled: !canUndo,
            priority: 20,
            onClick: onUndo,
          },
          {
            id: 'redo',
            label: t('header.redo'),
            icon: <UIIcon name="redo-2" size="sm" />,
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
            icon: <UIIcon name="sparkles" size="sm" />,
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
        icon: <UIIcon name="list-tree" size="sm" />,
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
              icon: <UIIcon name="code" size="sm" />,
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
        icon: <UIIcon name="layers" size="sm" />,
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
              icon: <UIIcon name="panel-right" size="sm" />,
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
              icon: <UIIcon name={isFullscreen ? 'minimize-2' : 'maximize-2'} size="sm" />,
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
              icon: <UIIcon name="plus" size="sm" />,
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
              icon: <UIIcon name="package" size="sm" />,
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
            icon: <UIIcon name="play" size="sm" />,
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
              icon: <UIIcon name="play" size="sm" />,
              variant: 'primary' as const,
              disabled: isStartingRun || isVisualReadOnly,
              pin: true,
              testId: 'header-run-live-btn',
              onClick: onRunLive,
            }
          : {
              id: 'save',
              label: t('header.save'),
              icon: <UIIcon name="save" size="sm" />,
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
              <UIIcon name="chevron-left" size="base" />
            </button>
          )}
          <span className={styles.fileName} title={filePath ?? displayFile}>
            {displayFile}
          </span>
        </nav>
        <UITag
          variant={isDirty ? 'warning' : 'neutral'}
          className={styles.draftTag}
          data-testid="draft-status-pill"
        >
          {draftLabel}
        </UITag>
      </div>

      <div className={styles.headerCenter}>
        <UISegmented
          size="sm"
          value={mode}
          aria-label={t('header.modeAria')}
          options={MODES.map((entry) => ({
            value: entry.id,
            label: t(entry.labelKey),
          }))}
          onChange={(val) => onModeChange(val as StudioMode)}
          className={styles.modeSegmented}
        />

        {draftDivergedFromRun && (
          <UIButton
            size="sm"
            onClick={onCompareWithRun}
            data-testid="compare-with-run-btn"
          >
            {t('header.compareWithRun')}
          </UIButton>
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
