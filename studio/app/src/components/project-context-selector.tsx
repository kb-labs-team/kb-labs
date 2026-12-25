import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIDrawer, UIDropdown, UITooltip } from '@kb-labs/studio-ui-kit';
import { Check, ChevronsUpDown, FlaskConical, FolderKanban } from 'lucide-react';
import { useProjects } from '@kb-labs/studio-data-client';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import styles from './ui/kb-sidebar.module.css';

export function ProjectContextSelector({
  ariaLabel: ariaLabelProp,
  collapsed = false,
  variant = 'sidebar',
  onManageProjects,
}: {
  ariaLabel?: string;
  collapsed?: boolean;
  variant?: 'sidebar' | 'compact' | 'bar';
  onManageProjects?: () => void;
}) {
  const { t } = useLocale();
  const ariaLabel = ariaLabelProp ?? t('shell.activeProject', undefined, 'Active project');
  const manageProjectsLabel = t('shell.manageProjects', undefined, 'Manage projects');
  const handleManageProjects = () => {
    setDropdownOpen(false);
    if (onManageProjects) {
      onManageProjects();
    } else if (typeof window !== 'undefined') {
      window.location.assign('/projects');
    }
  };
  const { projects } = useDataSources();
  const { data, isLoading } = useProjects(projects);
  const { projectId, setProjectId } = useProjectContext();
  const [dropdownOpen, setDropdownOpen] = React.useState(false);

  React.useEffect(() => {
    if (data?.length && (!projectId || !data.some((project) => project.id === projectId))) {
      setProjectId(data[0]!.id);
    }
  }, [data, projectId, setProjectId]);

  const projectsList = data ?? [];
  const activeProject = projectsList.find((project) => project.id === projectId);
  const label = isLoading
    ? t('shell.loadingProjects', undefined, 'Loading projects')
    : (activeProject?.name ?? (projectsList.length
      ? t('shell.selectProject', undefined, 'Select project')
      : t('shell.noProjects', undefined, 'No projects')));

  if (variant === 'compact') {
    const initial = activeProject?.name?.trim().charAt(0).toUpperCase();
    return (
      <>
        <button
          type="button"
          className={styles.projectCompact}
          aria-label={`${ariaLabel}: ${label}`}
          disabled={isLoading || projectsList.length === 0}
          onClick={() => setDropdownOpen(true)}
        >
          <span className={styles.projectCompactMark} aria-hidden="true">
            {initial || <FlaskConical size={11} strokeWidth={1.9} />}
          </span>
          <span className={styles.projectCompactLabel}>{label}</span>
          <ChevronsUpDown size={12} strokeWidth={1.8} className={styles.projectSelectorChevron} aria-hidden="true" />
        </button>
        <UIDrawer
          title={t('shell.selectProject', undefined, 'Select project')}
          placement="bottom"
          height="auto"
          open={dropdownOpen}
          onClose={() => setDropdownOpen(false)}
          mobileBottomSheet
        >
          <div role="menu" aria-label={ariaLabel} className={styles.projectSheetList}>
            {projectsList.map((project) => {
              const selected = project.id === projectId;
              const mark = project.name?.trim().charAt(0).toUpperCase() || '?';
              return (
                <button
                  key={project.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className={[styles.projectSheetItem, selected && styles.projectSheetItemActive].filter(Boolean).join(' ')}
                  disabled={isLoading}
                  onClick={() => {
                    setProjectId(project.id);
                    setDropdownOpen(false);
                  }}
                >
                  <span className={styles.projectSheetItemMain}>
                    <span className={styles.projectSheetMark} aria-hidden="true">{mark}</span>
                    <span className={styles.projectSheetItemLabel}>{project.name}</span>
                  </span>
                  {selected && <Check size={16} strokeWidth={2.2} className={styles.projectSheetCheck} aria-hidden="true" />}
                </button>
              );
            })}
            <button
              type="button"
              role="menuitem"
              className={styles.projectSheetItem}
              onClick={handleManageProjects}
            >
              <span className={styles.projectSheetItemMain}>
                <span className={styles.projectSheetMark} aria-hidden="true">
                  <FolderKanban size={13} strokeWidth={1.8} />
                </span>
                <span className={styles.projectSheetItemLabel}>{manageProjectsLabel}</span>
              </span>
            </button>
          </div>
        </UIDrawer>
      </>
    );
  }

  if (variant === 'bar') {
    const initial = activeProject?.name?.trim().charAt(0).toUpperCase();
    return (
      <UIDropdown
        trigger={['click']}
        open={dropdownOpen}
        onOpenChange={setDropdownOpen}
        placement="bottomLeft"
        menu={{
          selectedKeys: projectId ? [projectId] : [],
          items: [
            ...projectsList.map((project) => ({
              key: project.id,
              label: project.name,
              disabled: isLoading,
              onClick: () => {
                setProjectId(project.id);
                setDropdownOpen(false);
              },
            })),
            { type: 'divider' as const, key: 'manage-projects-divider' },
            {
              key: 'manage-projects',
              label: manageProjectsLabel,
              icon: <FolderKanban size={14} strokeWidth={1.8} aria-hidden="true" />,
              onClick: handleManageProjects,
            },
          ],
        }}
      >
        <button
          type="button"
          className={styles.projectBar}
          aria-label={`${ariaLabel}: ${label}`}
          disabled={isLoading || projectsList.length === 0}
        >
          <span className={styles.projectBarMark} aria-hidden="true">
            {initial || <FlaskConical size={11} strokeWidth={1.9} />}
          </span>
          <span className={styles.projectBarLabel}>{label}</span>
          <ChevronsUpDown size={12} strokeWidth={1.8} className={styles.projectSelectorChevron} aria-hidden="true" />
        </button>
      </UIDropdown>
    );
  }

  return (
    <UIDropdown
      trigger={['click']}
      open={dropdownOpen}
      onOpenChange={setDropdownOpen}
      placement="bottomLeft"
      align={collapsed ? { offset: [80, -40] } : undefined}
      menu={{
        selectedKeys: projectId ? [projectId] : [],
        items: [
          ...projectsList.map(project => ({
            key: project.id, label: project.name, disabled: isLoading,
            onClick: () => { setProjectId(project.id); setDropdownOpen(false); },
          })),
          { type: 'divider' as const, key: 'manage-projects-divider' },
          {
            key: 'manage-projects',
            label: manageProjectsLabel,
            icon: <FolderKanban size={14} strokeWidth={1.8} aria-hidden="true" />,
            onClick: handleManageProjects,
          },
        ],
      }}
    >
      <UITooltip title={label} placement="right" trigger={['hover', 'focus']} open={dropdownOpen ? false : undefined}>
        <button type="button" className={`${styles.projectSelector} ${collapsed ? styles.projectSelectorCollapsed : ''}`} aria-label={`${ariaLabel}: ${label}`} disabled={isLoading || projectsList.length === 0}>
          <span className={styles.projectMark}><FlaskConical size={14} strokeWidth={1.8} aria-hidden="true" /></span>
          {!collapsed && <span className={styles.projectSelectorLabel}>{label}</span>}
          {!collapsed && <ChevronsUpDown size={14} className={styles.projectSelectorChevron} aria-hidden="true" />}
        </button>
      </UITooltip>
    </UIDropdown>
  );
}
