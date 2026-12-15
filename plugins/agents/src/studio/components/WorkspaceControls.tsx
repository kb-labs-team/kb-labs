import React, { forwardRef, type ReactNode } from 'react';
import { UIButton, UIIcon, UIInput, UIPopover, UISegmented, UITypographyText } from '@kb-labs/sdk/studio';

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
    style={{ display: 'inline-flex', alignItems: 'center', gap: 5, paddingInline: 7, borderRadius: 6 }}>
    <UIIcon name={icon} size="sm" />
    <span>{children}</span>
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

export function WorkspaceControls({ workspace, onWorkspace, access, onAccess, disabled }: {
  workspace: WorkspaceOptions; onWorkspace: (value: WorkspaceOptions) => void;
  access: ToolAccess; onAccess: (value: ToolAccess) => void; disabled: boolean;
}) {
  return <>
    <UIPopover trigger="click" placement="topLeft" content={
      <ControlMenu>
        <ControlChoices label="Workspace" value={workspace.mode}
          options={[{ value: 'local', label: 'Current checkout' }, { value: 'worktree', label: 'Isolated worktree' }]}
          onChange={mode => onWorkspace({ ...workspace, mode: mode as WorkspaceOptions['mode'] })} />
        {workspace.mode === 'worktree' && <>
          <UITypographyText type="secondary">Changes will be made in an isolated worktree.</UITypographyText>
          <UIInput aria-label="Source ref" placeholder="Source ref (optional)" value={workspace.sourceRef ?? ''}
            onChange={sourceRef => onWorkspace({ ...workspace, sourceRef })} />
        </>}
      </ControlMenu>
    }>
      <ControlTrigger label="Workspace settings" icon="BranchesOutlined" disabled={disabled}>
        {workspace.mode === 'worktree' ? 'Worktree' : 'Checkout'}
      </ControlTrigger>
    </UIPopover>
    <UIPopover trigger="click" placement="topLeft" content={
      <ControlMenu>
        <ControlChoices label="Tool access" value={access}
          options={[{ value: 'ask', label: 'Ask' }, { value: 'auto', label: 'Auto' }, { value: 'full', label: 'Full' }]}
          onChange={value => onAccess(value as ToolAccess)} />
        <UITypographyText type="secondary">
          {access === 'ask' ? 'Writes require explicit permission.' : access === 'auto' ? 'Uncertain operations may use additional model tokens for classification and require confirmation.' : 'Hard restrictions still apply.'}
        </UITypographyText>
        <a href="/p/activity">Open Activity</a>
      </ControlMenu>
    }>
      <ControlTrigger label="Tool access" icon="SafetyOutlined" disabled={disabled}>
        {access[0]!.toUpperCase() + access.slice(1)}
      </ControlTrigger>
    </UIPopover>
  </>;
}
