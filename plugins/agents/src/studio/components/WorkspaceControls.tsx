import React, { forwardRef, type ReactNode } from 'react';
import { UIButton, UIIcon, UIInput, UIPopover, UISegmented, UITooltip, UITypographyText, usePluginI18n } from '@kb-labs/sdk/studio';
import styles from './WorkspaceControls.module.css';

export interface WorkspaceOptions {
  mode: 'local' | 'worktree';
  sourceRef?: string;
}
export type ToolAccess = 'ask' | 'auto' | 'full';

/** Compact trigger shared by the composer settings menus. */
export const ControlTrigger = forwardRef<HTMLButtonElement, React.ComponentPropsWithoutRef<typeof UIButton> & {
  label: string; icon: string; children: ReactNode;
}>(function ControlTrigger({ label, icon, children, ...props }, ref) {
  return <UIButton {...props} ref={ref} size="small" variant="text" aria-label={label}
    title={typeof children === 'string' ? children : undefined}
    className={styles.trigger}>
    <UIIcon name={icon} size="sm" />
    <span className={styles.triggerLabel}>{children}</span>
    <UIIcon name="DownOutlined" size="xs" color="secondary" />
  </UIButton>;
});

/** Keep popovers inside the viewport when the composer sits near the center. */
export function ControlMenu({ children }: { children: ReactNode }) {
  return <div className={styles.menu}>{children}</div>;
}

/** Labelled kit segments keep the current selection and keyboard focus visible. */
export function ControlChoices({ label, value, options, onChange, tooltip }: {
  label: string; value: string; options: { value: string; label: string }[]; onChange: (value: string) => void;
  tooltip?: string;
}) {
  return <div className={styles.choices}>
    <div className={styles.choicesLabelRow}>
      <UITypographyText type="secondary" className={styles.choicesLabel}>{label}</UITypographyText>
      {tooltip && (
        <UITooltip title={tooltip} trigger={['hover', 'focus']}>
          <span tabIndex={0} role="img" aria-label={tooltip} className={styles.choicesHelpIcon}>
            <UIIcon name="QuestionCircleOutlined" size="xs" color="tertiary" />
          </span>
        </UITooltip>
      )}
    </div>
    <UISegmented block size="small" name={label} aria-label={label} value={value} onChange={next => onChange(String(next))}
      options={options.map(option => ({
        value: option.value,
        label: <span className={styles.segmentLabel}>{option.label}</span>,
      }))} />
  </div>;
}

export function WorkspaceChoice({ workspace, onWorkspace, disabled, open, onOpenChange, branchName }: {
  workspace: WorkspaceOptions; onWorkspace: (value: WorkspaceOptions) => void; disabled: boolean;
  open?: boolean; onOpenChange?: (open: boolean) => void;
  branchName?: string;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const currentBranch = t('workspace.currentBranch', undefined, 'Current branch');
  const isolatedWorktree = t('workspace.isolatedWorktree', undefined, 'Isolated worktree');
  const triggerText = workspace.mode === 'worktree' ? isolatedWorktree : (branchName || currentBranch);
  return <UIPopover trigger="click" placement="topLeft" open={open} onOpenChange={onOpenChange} content={
      <ControlMenu>
        <ControlChoices label={t('workspace.label', undefined, 'Workspace')} value={workspace.mode}
          options={[{ value: 'local', label: currentBranch }, { value: 'worktree', label: isolatedWorktree }]}
          onChange={mode => onWorkspace({ ...workspace, mode: mode as WorkspaceOptions['mode'] })} />
        {workspace.mode === 'worktree' && <>
          <UITypographyText type="secondary">{t('workspace.worktreeHint', undefined, 'Changes will be made in an isolated worktree.')}</UITypographyText>
          <UIInput aria-label={t('workspace.sourceRefAria', undefined, 'Source ref')} placeholder={t('workspace.sourceRefPlaceholder', undefined, 'Source ref (optional)')} value={workspace.sourceRef ?? ''}
            onChange={sourceRef => onWorkspace({ ...workspace, sourceRef })} />
        </>}
      </ControlMenu>
    }>
      <ControlTrigger label={t('workspace.settingsAria', undefined, 'Workspace settings')} icon="BranchesOutlined" disabled={disabled}>
        {triggerText}
      </ControlTrigger>
    </UIPopover>;
}

export function WorkspaceControls({
  access,
  onAccess,
  disabled,
  onPermissions,
  accessOpen,
  onAccessOpenChange,
  allowedPolicies,
  readOnly,
  onReadOnlyChange,
  supportsReadOnly = true,
  readOnlyLocked = false,
}: {
  access: ToolAccess; onAccess: (value: ToolAccess) => void; disabled: boolean; onPermissions: () => void;
  accessOpen?: boolean; onAccessOpenChange?: (open: boolean) => void;
  allowedPolicies?: readonly ToolAccess[];
  readOnly?: boolean;
  onReadOnlyChange?: (readOnly: boolean) => void;
  supportsReadOnly?: boolean;
  readOnlyLocked?: boolean;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const readOnlyLabel = t('workspace.accessReadOnly', undefined, 'Read-only');
  const askLabel = t('workspace.accessAsk', undefined, 'Ask');
  const autoLabel = t('workspace.accessAuto', undefined, 'Auto');
  const fullLabel = t('workspace.accessFull', undefined, 'Full access');
  const toolAccessLabel = t('workspace.toolAccess', undefined, 'Tool access');
  const effectiveReadOnly = Boolean(readOnly || readOnlyLocked);
  const allExecuteOptions: Array<{ value: ToolAccess; label: string }> = [
    { value: 'ask', label: askLabel },
    { value: 'auto', label: autoLabel },
    { value: 'full', label: fullLabel },
  ];
  const executeOptions = allowedPolicies?.length
    ? allExecuteOptions.filter((opt) => allowedPolicies.includes(opt.value))
    : allExecuteOptions;
  const includeReadOnly = supportsReadOnly !== false || effectiveReadOnly;
  const visibleOptions: Array<{ value: string; label: string }> = readOnlyLocked
    ? [{ value: 'read-only', label: readOnlyLabel }]
    : [
        ...(includeReadOnly ? [{ value: 'read-only', label: readOnlyLabel }] : []),
        ...executeOptions,
      ];
  const activeValue = effectiveReadOnly ? 'read-only' : access;
  const triggerText = effectiveReadOnly
    ? readOnlyLabel
    : access === 'ask' ? askLabel : access === 'auto' ? autoLabel : fullLabel;
  return <UIPopover trigger="click" placement="topLeft" open={accessOpen} onOpenChange={onAccessOpenChange} content={
      <ControlMenu>
        {readOnlyLocked ? (
          <div className={styles.choices}>
            <div className={styles.choicesLabelRow}>
              <UITypographyText type="secondary" className={styles.choicesLabel}>{toolAccessLabel}</UITypographyText>
            </div>
            <UISegmented
              block
              disabled
              size="small"
              name={toolAccessLabel}
              aria-label={toolAccessLabel}
              value="read-only"
              options={[{
                value: 'read-only',
                label: <span className={styles.segmentLabel}>{readOnlyLabel}</span>,
              }]}
            />
          </div>
        ) : (
          <ControlChoices label={toolAccessLabel} value={activeValue}
            options={visibleOptions}
            onChange={value => {
              if (value === 'read-only') {
                onReadOnlyChange?.(true);
              } else {
                onReadOnlyChange?.(false);
                onAccess(value as ToolAccess);
              }
            }} />
        )}
        <UITypographyText type="secondary">
          {readOnlyLocked
            ? t('workspace.accessReadOnlyLockedHint', undefined, 'This chat was started in Read-only mode. File edits and commands stay blocked; start a new chat to allow changes.')
            : effectiveReadOnly
              ? t('workspace.accessReadOnlyHint', undefined, 'Read, search, and analyze only. File edits and mutating commands are blocked.')
              : access === 'ask'
                ? t('workspace.accessAskHint', undefined, 'Ask before running shell commands or changing files. Reads and session plans can proceed.')
                : access === 'auto'
                  ? t('workspace.accessAutoHint', undefined, 'Rules allow routine work. A model checks shell commands and other uncertain operations. Risky actions need approval.')
                  : t('workspace.accessFullHint', undefined, 'Hard restrictions still apply.')}
        </UITypographyText>
        {!effectiveReadOnly && (
          <UIButton size="small" block onClick={onPermissions}>{t('workspace.managePermissions', undefined, 'Manage command permissions')}</UIButton>
        )}
      </ControlMenu>
    }>
      <ControlTrigger label={toolAccessLabel} icon="SafetyOutlined" disabled={disabled}>
        {triggerText}
      </ControlTrigger>
    </UIPopover>;
}

export type ThreadAccessProfileOption = 'all' | 'dev' | 'read-only';

export function AccessProfileChoice({ value, onChange, disabled, locked }: {
  value: ThreadAccessProfileOption;
  onChange: (value: ThreadAccessProfileOption) => void;
  disabled: boolean;
  locked?: boolean;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const label = t('workspace.profileLabel', undefined, 'Access profile');
  const labels: Record<ThreadAccessProfileOption, string> = {
    all: t('workspace.profileAll', undefined, 'All'),
    dev: t('workspace.profileDev', undefined, 'Dev'),
    'read-only': t('workspace.profileReadOnly', undefined, 'Read-only'),
  };
  if (locked) {
    return (
      <UITypographyText type="secondary" className={styles.lockedText}>
        {label}: {labels[value]}
      </UITypographyText>
    );
  }
  return (
    <UIPopover trigger="click" placement="topLeft" content={
      <ControlMenu>
        <ControlChoices
          label={label}
          value={value}
          options={[
            { value: 'all', label: labels.all },
            { value: 'dev', label: labels.dev },
            { value: 'read-only', label: labels['read-only'] },
          ]}
          onChange={(next) => onChange(next as ThreadAccessProfileOption)}
        />
        <UITypographyText type="secondary">
          {value === 'read-only'
            ? t('workspace.profileReadOnlyHint', undefined, 'Read, search, and report only. Mutations and thread sending are blocked.')
            : value === 'dev'
              ? t('workspace.profileDevHint', undefined, 'Standard development tools; MCP configuration changes are blocked.')
              : t('workspace.profileAllHint', undefined, 'All tools allowed by your selected tool policy.')}
        </UITypographyText>
      </ControlMenu>
    }>
      <ControlTrigger label={label} icon="LockOutlined" disabled={disabled}>
        {labels[value]}
      </ControlTrigger>
    </UIPopover>
  );
}
