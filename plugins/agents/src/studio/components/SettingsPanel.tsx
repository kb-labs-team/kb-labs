import React from 'react';
import { UICard } from '@kb-labs/sdk/studio';

export const settingsPanelHeaderStyle: React.CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 4,
  minWidth: 0,
};

export const settingsPanelTitleStyle: React.CSSProperties = {
  margin: 0,
  fontSize: 15,
  lineHeight: '22px',
  fontWeight: 600,
  color: 'var(--text-primary)',
};

export const settingsPanelDividerStyle: React.CSSProperties = {
  borderTop: '1px solid var(--border-primary)',
  paddingTop: 16,
};

export const inlineCodeStyle: React.CSSProperties = {
  fontFamily: 'var(--font-mono, monospace)',
  fontSize: '0.92em',
  padding: '1px 5px',
  borderRadius: 4,
  background: 'var(--bg-tertiary)',
  border: '1px solid var(--border-primary)',
  color: 'var(--text-primary)',
  whiteSpace: 'nowrap',
};

export function SettingsPanel({
  children,
  className,
  style,
}: {
  children: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
}) {
  return <UICard className={className} style={{ minWidth: 0, ...style }}>{children}</UICard>;
}
