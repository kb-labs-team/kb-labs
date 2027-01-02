import React from 'react';
import {
  UIIcon,
  usePluginI18n,
  type StudioSurfaceAttention,
  type StudioSurfaceDescriptor,
  type StudioSurfaceLifecycleState,
} from '@kb-labs/sdk/studio';
import styles from './ChatStatusBar.module.css';

export interface ChatStatusBarProps {
  branchLabel?: string | null;
  isWorktree?: boolean;
  runnerSummary?: string | null;
  surfaces: StudioSurfaceDescriptor[];
  surfaceAttention: Record<string, StudioSurfaceAttention>;
  surfaceLifecycle: Record<string, StudioSurfaceLifecycleState>;
  contextChipText?: string | null;
  statusMessage?: string | null;
  onOpenChanges?: () => void;
  onOpenSurface: (descriptor: StudioSurfaceDescriptor) => void;
  onOpenSettings?: () => void;
}

function surfaceDotTone(
  attention: StudioSurfaceAttention,
  lifecycle: StudioSurfaceLifecycleState,
): 'approval' | 'input' | 'error' | 'reconnecting' | 'ended' | 'active' {
  if (attention === 'needs_approval') { return 'approval'; }
  if (attention === 'needs_input') { return 'input'; }
  if (lifecycle === 'error') { return 'error'; }
  if (lifecycle === 'reconnecting') { return 'reconnecting'; }
  if (lifecycle === 'ended') { return 'ended'; }
  return 'active';
}

/**
 * Calm 28px hairline status bar beneath the active chat composer (`S-510.3`).
 * Surfaces workspace branch/worktree, locked runner/model, 1-click surface launchers
 * with honest lifecycle/attention dots, settings jump, and accessible run status feedback.
 */
export function ChatStatusBar({
  branchLabel,
  isWorktree = false,
  runnerSummary,
  surfaces,
  surfaceAttention,
  surfaceLifecycle,
  contextChipText,
  statusMessage,
  onOpenChanges,
  onOpenSurface,
  onOpenSettings,
}: ChatStatusBarProps) {
  const { t } = usePluginI18n('@kb-labs/agents');

  const dotAria = (tone: ReturnType<typeof surfaceDotTone>) => {
    switch (tone) {
      case 'approval': return t('inspector.attentionApproval', undefined, 'Approval needed');
      case 'input': return t('inspector.attentionInput', undefined, 'Input needed');
      case 'error': return t('surface.lifecycle.error', undefined, 'Error');
      case 'reconnecting': return t('surface.lifecycle.reconnecting', undefined, 'Reconnecting…');
      case 'ended': return t('surface.lifecycle.ended', undefined, 'Ended');
      case 'active': return t('surface.lifecycle.active', undefined, 'Active');
    }
  };

  return (
    <footer
      aria-label={t('statusBar.aria', undefined, 'Active chat status')}
      className={styles.bar}
    >
      <div className={styles.left}>
        {branchLabel && (onOpenChanges ? (
          <button
            type="button"
            className={styles.itemBtn}
            title={isWorktree
              ? `${t('workspace.isolatedWorktree', undefined, 'Worktree')} · ${branchLabel}`
              : branchLabel}
            onClick={onOpenChanges}
          >
            <UIIcon name="BranchesOutlined" size="xs" color="secondary" />
            <span className={styles.branchText}>{branchLabel}</span>
          </button>
        ) : (
          <span
            className={styles.itemBtn}
            title={isWorktree
              ? `${t('workspace.isolatedWorktree', undefined, 'Worktree')} · ${branchLabel}`
              : branchLabel}
          >
            <UIIcon name="BranchesOutlined" size="xs" color="secondary" />
            <span className={styles.branchText}>{branchLabel}</span>
          </span>
        ))}

        {runnerSummary && (
          <span className={styles.runnerText} title={runnerSummary}>
            {runnerSummary}
          </span>
        )}

        {surfaces.length > 0 && (
          <div className={styles.surfaceGroup}>
            {surfaces.slice(0, 3).map((surface) => {
              const attention = surfaceAttention[surface.instanceId] ?? 'idle';
              const lifecycle = surfaceLifecycle[surface.instanceId] ?? 'active';
              const tone = surfaceDotTone(attention, lifecycle);
              const title = surface.fallback?.title || surface.surfaceId;
              const statusText = dotAria(tone);
              return (
                <button
                  key={surface.instanceId}
                  type="button"
                  className={styles.surfacePill}
                  data-tone={tone}
                  aria-label={t(
                    'statusBar.openSurfaceAria',
                    { title, status: statusText },
                    `Open ${title} (${statusText})`,
                  )}
                  title={`${title} · ${statusText}`}
                  onClick={() => onOpenSurface(surface)}
                >
                  <UIIcon name="monitor" size="xs" color="secondary" />
                  <span className={styles.surfaceTitle}>{title}</span>
                  <span className={styles.surfaceDot} data-tone={tone} aria-hidden="true" />
                </button>
              );
            })}
            {surfaces.length > 3 && (
              <span className={styles.moreCount}>+{surfaces.length - 3}</span>
            )}
          </div>
        )}
      </div>

      <div className={styles.right}>
        <span role="status" aria-live="polite" className={styles.statusMessage}>
          {statusMessage ?? ''}
        </span>
        {contextChipText && onOpenSettings && (
          <button
            type="button"
            className={`${styles.itemBtn} ${styles.contextChip}`}
            onClick={onOpenSettings}
            title={t('settings.title', undefined, 'Agent settings')}
          >
            <span>{contextChipText}</span>
          </button>
        )}
      </div>
    </footer>
  );
}
