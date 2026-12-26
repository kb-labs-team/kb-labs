import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { UIIcon, type StudioPanelProps } from '@kb-labs/sdk/studio';
import { useWorkflowStudioI18n } from '../i18n/messages';

const UNIFIED_WORKFLOW_ITEMS = [
  { id: 'workflows.runs', labelKey: 'nav.runs', fallback: 'Runs', icon: 'PlayCircleOutlined', path: '/p/workflows/runs' },
  { id: 'workflows.definitions', labelKey: 'nav.catalog', fallback: 'Definitions', icon: 'AppstoreOutlined', path: '/p/workflows/definitions' },
  { id: 'workflows.jobs', labelKey: 'nav.jobs', fallback: 'Jobs', icon: 'UnorderedListOutlined', path: '/p/workflows/jobs' },
  { id: 'workflows.triggers', labelKey: 'nav.triggers', fallback: 'Triggers', icon: 'ThunderboltOutlined', path: '/p/workflows/triggers' },
  { id: 'workflow.studio', labelKey: 'nav.studio', fallback: 'Studio', icon: 'ApartmentOutlined', path: '/p/workflows/studio' },
] as const;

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
}: StudioPanelProps) {
  const { t } = useWorkflowStudioI18n();
  const routerNavigate = useNavigate();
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
        {UNIFIED_WORKFLOW_ITEMS.map((item) => {
          const isActive =
            pathname === item.path ||
            pathname.startsWith(`${item.path}/`);
          const isHovered = hoveredId === item.id;

          return (
            <button
              key={item.id}
              type="button"
              aria-current={isActive ? 'page' : undefined}
              onClick={() => routerNavigate(item.path)}
              onMouseEnter={() => setHoveredId(item.id)}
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
                name={item.icon}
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
                {t(item.labelKey, undefined, item.fallback)}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
