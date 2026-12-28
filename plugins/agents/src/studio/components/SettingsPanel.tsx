import React from 'react';

export const settingsPanelStyle: React.CSSProperties = {
  background: 'var(--bg-secondary)',
  border: '1px solid var(--border-primary)',
  borderRadius: 10,
  padding: 16,
  minWidth: 0,
};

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
  return <section className={className} style={{ ...settingsPanelStyle, ...style }}>{children}</section>;
}
