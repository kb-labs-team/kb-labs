import * as React from 'react';
import { useInRouterContext, useSearchParams } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIButton, UIDrawer, UIDropdown, UIIcon, UITooltip } from '@kb-labs/studio-ui-kit';
import { useProjects } from '@kb-labs/studio-data-client';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import styles from './ui/kb-sidebar.module.css';

function RouterSessionParamCleaner({ clearRef }: { clearRef: React.MutableRefObject<(() => void) | null> }) {
  const [searchParams, setSearchParams] = useSearchParams();
  const paramsRef = React.useRef(searchParams);
  paramsRef.current = searchParams;
  React.useEffect(() => {
    clearRef.current = () => {
      if (paramsRef.current.has('session')) {
        const next = new URLSearchParams(paramsRef.current);
        next.delete('session');
        setSearchParams(next, { replace: true });
      }
    };
    return () => {
      clearRef.current = null;
    };
  }, [clearRef, setSearchParams]);
  return null;
}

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
  const inRouter = useInRouterContext();
  const routerClearSessionRef = React.useRef<(() => void) | null>(null);
  const [dropdownOpen, setDropdownOpen] = React.useState(false);

  const selectProject = React.useCallback((nextProjectId: string) => {
    if (nextProjectId !== projectId) {
      if (routerClearSessionRef.current) {
        routerClearSessionRef.current();
      } else if (typeof window !== 'undefined') {
        const url = new URL(window.location.href);
        if (url.searchParams.has('session')) {
          url.searchParams.delete('session');
          window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
        }
      }
    }
    setProjectId(nextProjectId);
  }, [projectId, setProjectId]);

  const sessionCleaner = inRouter ? <RouterSessionParamCleaner clearRef={routerClearSessionRef} /> : null;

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
        {sessionCleaner}
        <UIButton
          variant="text"
          htmlType="button"
          className={styles.projectCompact}
          aria-label={`${ariaLabel}: ${label}`}
          disabled={isLoading || projectsList.length === 0}
          onClick={() => setDropdownOpen(true)}
        >
          <span className={styles.projectCompactMark} aria-hidden="true">
            {initial || <UIIcon name="flask" size="xs" />}
          </span>
          <span className={styles.projectCompactLabel}>{label}</span>
          <UIIcon name="chevrons-up-down" size="xs" className={styles.projectSelectorChevron} />
        </UIButton>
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
                <UIButton
                  key={project.id}
                  variant="text"
                  htmlType="button"
                  role="menuitemradio"
                  aria-checked={selected}
                  className={[styles.projectSheetItem, selected && styles.projectSheetItemActive].filter(Boolean).join(' ')}
                  disabled={isLoading}
                  onClick={() => {
                    selectProject(project.id);
                    setDropdownOpen(false);
                  }}
                >
                  <span className={styles.projectSheetItemMain}>
                    <span className={styles.projectSheetMark} aria-hidden="true">{mark}</span>
                    <span className={styles.projectSheetItemLabel}>{project.name}</span>
                  </span>
                  {selected && <UIIcon name="check" size="base" className={styles.projectSheetCheck} />}
                </UIButton>
              );
            })}
            <UIButton
              variant="text"
              htmlType="button"
              role="menuitem"
              className={styles.projectSheetItem}
              onClick={handleManageProjects}
            >
              <span className={styles.projectSheetItemMain}>
                <span className={styles.projectSheetMark} aria-hidden="true">
                  <UIIcon name="folder-kanban" size="xs" />
                </span>
                <span className={styles.projectSheetItemLabel}>{manageProjectsLabel}</span>
              </span>
            </UIButton>
          </div>
        </UIDrawer>
      </>
    );
  }

  if (variant === 'bar') {
    const initial = activeProject?.name?.trim().charAt(0).toUpperCase();
    return (
      <>
        {sessionCleaner}
        <UIDropdown
          trigger={['click']}
          open={dropdownOpen}
          onOpenChange={setDropdownOpen}
          placement="bottomLeft"
          destroyOnHidden
          menu={{
            selectedKeys: projectId ? [projectId] : [],
            items: [
              ...projectsList.map((project) => ({
                key: project.id,
                label: project.name,
                disabled: isLoading,
                onClick: () => {
                  setDropdownOpen(false);
                  selectProject(project.id);
                },
              })),
              { type: 'divider' as const, key: 'manage-projects-divider' },
              {
                key: 'manage-projects',
                label: manageProjectsLabel,
                icon: <UIIcon name="folder-kanban" size="sm" />,
                onClick: handleManageProjects,
              },
            ],
          }}
        >
          <UIButton
            variant="text"
            htmlType="button"
            className={styles.projectBar}
            aria-label={`${ariaLabel}: ${label}`}
            disabled={isLoading || projectsList.length === 0}
          >
            <span className={styles.projectBarMark} aria-hidden="true">
              {initial || <UIIcon name="flask" size="xs" />}
            </span>
            <span className={styles.projectBarLabel}>{label}</span>
            <UIIcon name="chevrons-up-down" size="xs" className={styles.projectSelectorChevron} />
          </UIButton>
        </UIDropdown>
      </>
    );
  }

  return (
    <>
      {sessionCleaner}
      <UIDropdown
        trigger={['click']}
        open={dropdownOpen}
        onOpenChange={setDropdownOpen}
        placement="bottomLeft"
        destroyOnHidden
        align={collapsed ? { offset: [80, -40] } : undefined}
        menu={{
          selectedKeys: projectId ? [projectId] : [],
          items: [
            ...projectsList.map(project => ({
              key: project.id, label: project.name, disabled: isLoading,
              onClick: () => { setDropdownOpen(false); selectProject(project.id); },
            })),
            { type: 'divider' as const, key: 'manage-projects-divider' },
            {
              key: 'manage-projects',
              label: manageProjectsLabel,
              icon: <UIIcon name="folder-kanban" size="sm" />,
              onClick: handleManageProjects,
            },
          ],
        }}
      >
        <UITooltip title={label} placement="right" trigger={['hover', 'focus']} open={dropdownOpen ? false : undefined}>
          <UIButton variant="text" htmlType="button" className={`${styles.projectSelector} ${collapsed ? styles.projectSelectorCollapsed : ''}`} aria-label={`${ariaLabel}: ${label}`} disabled={isLoading || projectsList.length === 0}>
            <span className={styles.projectMark}><UIIcon name="flask" size="sm" /></span>
            {!collapsed && <span className={styles.projectSelectorLabel}>{label}</span>}
            {!collapsed && <UIIcon name="chevrons-up-down" size="sm" className={styles.projectSelectorChevron} />}
          </UIButton>
        </UITooltip>
      </UIDropdown>
    </>
  );
}
