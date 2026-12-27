import React from 'react';
import { useNavigate } from 'react-router-dom';
import { UIIcon, type StudioPanelProps } from '@kb-labs/sdk/studio';
import { useWorkflowStudioI18n } from '../i18n/messages';
import styles from './NavigationPanel.module.css';

const UNIFIED_WORKFLOW_ITEMS = [
  { id: 'workflows.runs', labelKey: 'nav.runs', fallback: 'Runs', icon: 'PlayCircleOutlined', path: '/p/workflows/runs' },
  { id: 'workflows.definitions', labelKey: 'nav.catalog', fallback: 'Definitions', icon: 'AppstoreOutlined', path: '/p/workflows/definitions' },
  { id: 'workflows.jobs', labelKey: 'nav.jobs', fallback: 'Jobs', icon: 'UnorderedListOutlined', path: '/p/workflows/jobs' },
  { id: 'workflows.triggers', labelKey: 'nav.triggers', fallback: 'Triggers', icon: 'ThunderboltOutlined', path: '/p/workflows/triggers' },
  { id: 'workflow.studio', labelKey: 'nav.studio', fallback: 'Studio', icon: 'BranchesOutlined', path: '/p/workflows/studio' },
] as const;

export default function NavigationPanel({
  pathname,
}: StudioPanelProps) {
  const { t } = useWorkflowStudioI18n();
  const routerNavigate = useNavigate();

  return (
    <nav aria-label={t('nav.ariaLabel')} className={styles.nav}>
      <div className={styles.list}>
        {UNIFIED_WORKFLOW_ITEMS.map((item) => {
          const isActive =
            pathname === item.path ||
            pathname.startsWith(`${item.path}/`) ||
            (item.id === 'workflows.runs' && pathname === '/p/workflows') ||
            (item.id === 'workflows.triggers' &&
              (pathname === '/p/workflows/crons' || pathname.startsWith('/p/workflows/crons/')));

          return (
            <button
              key={item.id}
              type="button"
              aria-current={isActive ? 'page' : undefined}
              onClick={() => routerNavigate(item.path)}
              className={`${styles.item} ${isActive ? styles.itemActive : ''}`}
            >
              <UIIcon
                name={item.icon}
                className={`${styles.icon} ${isActive ? styles.iconActive : ''}`}
              />
              <span className={styles.label}>
                {t(item.labelKey, undefined, item.fallback)}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
