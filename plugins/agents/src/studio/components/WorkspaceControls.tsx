import React, { forwardRef, type ReactNode } from 'react';
import { UIButton, UIIcon, UIInput, UIPopover, UISegmented, UITypographyText, usePluginI18n } from '@kb-labs/sdk/studio';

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
    style={{ display: 'inline-flex', alignItems: 'center', gap: 5, paddingInline: 7, borderRadius: 6,
      minWidth: 0, maxWidth: '100%' }}>
    <UIIcon name={icon} size="sm" />
    <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{children}</span>
    <UIIcon name="DownOutlined" size="xs" color="secondary" />
  </UIButton>;
});

/** Keep popovers inside the viewport when the composer sits near the center. */
export function ControlMenu({ children }: { children: ReactNode }) {
  return <div style={{
    width: 'min(300px, calc(100vw - 48px))', maxHeight: 'min(40dvh, 360px)',
    overflowY: 'auto', overscrollBehavior: 'contain', display: 'flex',
    flexDirection: 'column', gap: 12, padding: 4,
  }}>{children}</div>;
}

/** Labelled kit segments keep the current selection and keyboard focus visible. */
export function ControlChoices({ label, value, options, onChange }: {
  label: string; value: string; options: { value: string; label: string }[]; onChange: (value: string) => void;
}) {
  return <div style={{ display: 'grid', gap: 4 }}>
    <UITypographyText type="secondary" style={{ fontSize: 12, fontWeight: 600 }}>{label}</UITypographyText>
    <UISegmented block size="small" aria-label={label} value={value} onChange={next => onChange(String(next))}
      options={options.map(option => ({
        value: option.value,
        label: <span style={{ whiteSpace: 'normal', lineHeight: 1.3, display: 'flex',
          alignItems: 'center', justifyContent: 'center', minHeight: 24 }}>{option.label}</span>,
      }))} />
  </div>;
}

export function WorkspaceChoice({ workspace, onWorkspace, disabled, open, onOpenChange }: {
  workspace: WorkspaceOptions; onWorkspace: (value: WorkspaceOptions) => void; disabled: boolean;
  open?: boolean; onOpenChange?: (open: boolean) => void;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const currentBranch = t('workspace.currentBranch', undefined, 'Current branch');
  const isolatedWorktree = t('workspace.isolatedWorktree', undefined, 'Isolated worktree');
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
        {workspace.mode === 'worktree' ? isolatedWorktree : currentBranch}
      </ControlTrigger>
    </UIPopover>;
}

export function WorkspaceControls({ access, onAccess, disabled, onPermissions, accessOpen, onAccessOpenChange }: {
  access: ToolAccess; onAccess: (value: ToolAccess) => void; disabled: boolean; onPermissions: () => void;
  accessOpen?: boolean; onAccessOpenChange?: (open: boolean) => void;
}) {
  const { t } = usePluginI18n('@kb-labs/agents');
  const askLabel = t('workspace.accessAsk', undefined, 'Ask');
  const autoLabel = t('workspace.accessAuto', undefined, 'Auto');
  const fullLabel = t('workspace.accessFull', undefined, 'Full access');
  const toolAccessLabel = t('workspace.toolAccess', undefined, 'Tool access');
  return <UIPopover trigger="click" placement="topLeft" open={accessOpen} onOpenChange={onAccessOpenChange} content={
      <ControlMenu>
        <ControlChoices label={toolAccessLabel} value={access}
          options={[{ value: 'ask', label: askLabel }, { value: 'auto', label: autoLabel }, { value: 'full', label: fullLabel }]}
          onChange={value => onAccess(value as ToolAccess)} />
        <UITypographyText type="secondary">
          {access === 'ask'
            ? t('workspace.accessAskHint', undefined, 'Ask before running shell commands or changing files. Reads and session plans can proceed.')
            : access === 'auto'
              ? t('workspace.accessAutoHint', undefined, 'Rules allow routine work. A model checks shell commands and other uncertain operations. Risky actions need approval.')
              : t('workspace.accessFullHint', undefined, 'Hard restrictions still apply.')}
        </UITypographyText>
        <UIButton size="small" onClick={onPermissions}>{t('workspace.managePermissions', undefined, 'Manage command permissions')}</UIButton>
        <a href="/p/activity">{t('common.openActivity', undefined, 'Open Activity')}</a>
      </ControlMenu>
    }>
      <ControlTrigger label={toolAccessLabel} icon="SafetyOutlined" disabled={disabled}>
        {access === 'ask' ? askLabel : access === 'auto' ? autoLabel : fullLabel}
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
      <UITypographyText type="secondary" style={{ fontSize: 12 }}>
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
