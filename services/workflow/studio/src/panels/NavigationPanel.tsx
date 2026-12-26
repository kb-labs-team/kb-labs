import React, { useState } from 'react';
import { UIIcon, type StudioPanelProps } from '@kb-labs/sdk/studio';
import { useWorkflowStudioI18n } from '../i18n/messages';

const DESTINATION_ICONS: Record<string, string> = {
  'workflow.studio': 'ApartmentOutlined',
  'workflow.studio.detail': 'ApartmentOutlined',
  'workflow.catalog': 'AppstoreOutlined',
  'workflow.triggers': 'ThunderboltOutlined',
};

const SECTION_LABEL_STYLE: React.CSSProperties = {
  padding: '4px 10px',
  fontSize: 11,
  fontWeight: 500,
  lineHeight: '18px',
  letterSpacing: '0.04em',
  textTransform: 'uppercase',
  color: 'var(--text-tertiary)',
};

export default function NavigationPanel({
  pathname,
  destinations,
  navigate,
}: StudioPanelProps) {
  const { t } = useWorkflowStudioI18n();
  const [hoveredId, setHoveredId] = useState<string | null>(null);

  return (
    <nav
      aria-label={t('nav.ariaLabel')}
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100%',
        minHeight: 0,
        boxSizing: 'border-box',
        paddingTop: 2,
      }}
    >
      <div style={SECTION_LABEL_STYLE}>{t('nav.section.workflows')}</div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
        {destinations.map((dest) => {
          const isActive =
            pathname === dest.path ||
            (dest.id === 'workflow.studio' && pathname.startsWith('/p/workflows/studio'));
          const isHovered = hoveredId === dest.id;
          const iconName = DESTINATION_ICONS[dest.id] ?? 'ApartmentOutlined';

          return (
            <button
              key={dest.id}
              type="button"
              aria-current={isActive ? 'page' : undefined}
              onClick={() => navigate(dest.id)}
              onMouseEnter={() => setHoveredId(dest.id)}
              onMouseLeave={() => setHoveredId(null)}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                width: '100%',
                height: 32,
                padding: '0 10px',
                border: 0,
                borderRadius: 6,
                background: isActive
                  ? 'var(--bg-tertiary)'
                  : isHovered
                    ? 'var(--bg-hover)'
                    : 'transparent',
                color: isActive || isHovered ? 'var(--text-primary)' : 'var(--text-secondary)',
                fontSize: 13,
                lineHeight: '20px',
                fontWeight: isActive ? 500 : 400,
                textAlign: 'left',
                cursor: 'pointer',
              }}
            >
              <UIIcon
                name={iconName}
                style={{
                  fontSize: 15,
                  width: 16,
                  flexShrink: 0,
                  color: isActive ? 'var(--text-primary)' : 'var(--text-tertiary)',
                }}
              />
              <span
                style={{
                  flex: 1,
                  minWidth: 0,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {dest.label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
