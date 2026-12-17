import * as React from 'react';
import { UIDropdown, UITooltip } from '@kb-labs/studio-ui-kit';
import { ChevronsUpDown, FlaskConical } from 'lucide-react';
import { useProjects } from '@kb-labs/studio-data-client';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import styles from './ui/kb-sidebar.module.css';

export function ProjectContextSelector({ ariaLabel = 'Active project', collapsed = false }: { ariaLabel?: string; collapsed?: boolean }) {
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
  const label = isLoading ? 'Loading projects' : (activeProject?.name ?? (projectsList.length ? 'Select project' : 'No projects'));

  return (
    <UIDropdown
        trigger={['click']}
        open={dropdownOpen}
        onOpenChange={setDropdownOpen}
        placement="bottomLeft"
        align={collapsed ? { offset: [80, -40] } : undefined}
        menu={{
          selectedKeys: projectId ? [projectId] : [],
          items: projectsList.map(project => ({
            key: project.id, label: project.name, disabled: isLoading,
            onClick: () => { setProjectId(project.id); setDropdownOpen(false); },
          })),
        }}
      >
        <UITooltip title={label} placement="right" trigger={['hover', 'focus']} open={dropdownOpen ? false : undefined}><button type="button" className={`${styles.projectSelector} ${collapsed ? styles.projectSelectorCollapsed : ''}`} aria-label={`${ariaLabel}: ${label}`} disabled={isLoading || projectsList.length === 0}>
          <span className={styles.projectMark}><FlaskConical size={14} strokeWidth={1.8} aria-hidden="true" /></span>
          {!collapsed && <span className={styles.projectSelectorLabel}>{label}</span>}
          {!collapsed && <ChevronsUpDown size={14} className={styles.projectSelectorChevron} aria-hidden="true" />}
        </button></UITooltip>
    </UIDropdown>
  );
}
