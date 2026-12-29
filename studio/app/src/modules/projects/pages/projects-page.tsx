import { useState } from 'react';
import { Link, useInRouterContext } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import {
  UIButton, UIDrawer, UIDropdown, UIEmptyState, UIIcon, UIInput, UIModal,
  UIPage, UIPageHeader, UISkeletonTable, UIStatusBadge, UITable, UITimestamp,
  formatErrorMessage, useAsyncAction, type UITableColumn,
  UITooltip,
} from '@kb-labs/studio-ui-kit';
import { useManageProject, useProjects, useRemoveProject } from '@kb-labs/studio-data-client';
import type { ProjectEntry } from '@kb-labs/core-contracts';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { AddProjectModal, PROJECT_NAME_PATTERN } from '../components/add-project-modal';
import styles from './projects.module.css';

type Dialog = 'rename' | 'restart' | 'remove';

function describe(error: unknown, fallback: string) {
  return formatErrorMessage(error, fallback);
}

function ProjectActions({ project, current, onSwitch, onPending }: {
  project: ProjectEntry;
  current: boolean;
  onSwitch: () => void;
  onPending: (action: 'start' | 'restart' | null) => void;
}) {
  const { t } = useLocale();
  const { projects } = useDataSources();
  const manage = useManageProject(projects);
  const remove = useRemoveProject(projects);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [name, setName] = useState('');
  const { id, runtime, pathExists } = project;
  const running = runtime.state === 'ready';
  const transitioning = ['starting', 'restarting', 'reloading', 'stopping'].includes(runtime.state);
  const invalid = !PROJECT_NAME_PATTERN.test(name.trim());
  const projectAction = useAsyncAction(
    async (type: Dialog | 'start') => {
      if (type === 'start' || type === 'restart') { onPending(type); }
      try {
        if (type === 'remove') {
          await remove.mutateAsync(id);
        } else {
          const action = type === 'rename' ? { type, name: name.trim() } : { type };
          await manage.mutateAsync({ id, action });
        }
      } finally {
        if (type === 'start' || type === 'restart') { onPending(null); }
      }
    },
    {
      errorMode: 'inline',
      fallbackError: t('projects.page.requestFailed', undefined, 'Project request failed. Please try again.'),
      successMessage: (_, type) => {
        if (type === 'remove') {
          return t('projects.dialogs.unregisteredNotice', { name: project.name }, `Unregistered ${project.name}; files were not touched.`);
        }
        if (type !== 'rename') {
          return type === 'start'
            ? t('projects.dialogs.startedNotice', { name: project.name }, `${project.name} started.`)
            : t('projects.dialogs.restartedNotice', { name: project.name }, `${project.name} restarted.`);
        }
        return null;
      },
      onSuccess: () => setDialog(null),
    },
  );
  const busy = projectAction.isPending || manage.isPending || remove.isPending;
  const error = projectAction.error;
  const disabled = busy || (dialog === 'rename' && (invalid || name.trim() === project.name));

  function open(next: Dialog | null) {
    projectAction.clearError();
    setName(project.name);
    setDialog(next);
  }

  function submit(type: Dialog | 'start') {
    if (disabled) { return; }
    void projectAction.run(type);
  }

  const confirm = dialog === 'rename'
    ? t('projects.actions.save', undefined, 'Save')
    : dialog === 'restart'
      ? t('projects.actions.restart', undefined, 'Restart')
      : t('projects.actions.unregister', undefined, 'Unregister');

  return (
    <div onClick={event => event.stopPropagation()}>
      <div className={styles.actions}>
        {current ? <span className={styles.current}><UIIcon name="check" size="sm" />{t('projects.status.current', undefined, 'Current')}</span>
          : <UIButton size="sm" disabled={!pathExists || busy} onClick={onSwitch}>{t('projects.actions.switch', undefined, 'Switch')}</UIButton>}
        <UIDropdown trigger={['click']} menu={{ items: [
          { key: 'rename', label: t('projects.actions.rename', undefined, 'Rename'), icon: <UIIcon name="pencil" size="sm" />, onClick: () => open('rename') },
          { key: 'runtime', label: running ? t('projects.actions.restart', undefined, 'Restart') : t('projects.actions.start', undefined, 'Start'), disabled: !pathExists || transitioning,
            icon: <UIIcon name={running ? 'rotate-cw' : 'play'} size="sm" />,
            onClick: () => running ? open('restart') : void submit('start') },
          { type: 'divider' },
          { key: 'remove', label: t('projects.actions.remove', undefined, 'Remove'), danger: true, icon: <UIIcon name="trash" size="sm" />, onClick: () => open('remove') },
        ] }}>
          <UIButton variant="text" disabled={busy} aria-label={t('projects.actions.menuAria', { name: project.name }, `Actions for ${project.name}`)} icon={<UIIcon name="more-horizontal" size="base" />} />
        </UIDropdown>
        {dialog && <UIModal open centered width={440} closable={!busy} maskClosable={false}
          title={dialog === 'rename'
            ? t('projects.dialogs.renameTitle', undefined, 'Rename project')
            : t('projects.dialogs.confirmTitle', { action: confirm, name: project.name }, `${confirm} ${project.name}?`)}
          onCancel={() => !busy && open(null)}
          footer={<div className={styles.actions}>
            <UIButton disabled={busy} onClick={() => open(null)}>{t('projects.actions.cancel', undefined, 'Cancel')}</UIButton>
            <UIButton variant="primary" danger={dialog === 'remove'} disabled={disabled}
              loading={busy} onClick={() => void submit(dialog)}>{confirm}</UIButton>
          </div>}>
          <div className={styles.body}>
            {dialog === 'rename' ? <>
              <label htmlFor="project-name">{t('projects.dialogs.projectNameLabel', undefined, 'Project name')}</label>
              <UIInput id="project-name" autoFocus value={name} disabled={busy}
                onChange={value => { setName(value); projectAction.clearError(); }} onPressEnter={() => submit('rename')} />
              {invalid && <span className={styles.error}>{t('projects.dialogs.nameInvalid', undefined, 'Use 1–64 letters, numbers, dots, underscores or hyphens. Start with a letter or number.')}</span>}
              <span className={styles.meta}>{t('projects.dialogs.renameNote', undefined, 'Only the registered name changes. The folder stays at')}</span>
              <div className={styles.path}>{project.path}</div>
            </> : dialog === 'restart'
              ? t('projects.dialogs.restartBody', undefined, 'Restarting this project’s runtime may interrupt active work. Other projects will keep running.')
              : t('projects.dialogs.removeBody', undefined, 'This removes the project from Studio. Files and runtime state are kept.')}
            {error && <div className={styles.error} role="alert">{error}</div>}
          </div>
        </UIModal>}
      </div>
      {!dialog && error && <div role="alert" className={styles.error}>{error}</div>}
    </div>
  );
}

export function ProjectsPage() {
  const { t } = useLocale();
  const inRouter = useInRouterContext();
  const { projects: source } = useDataSources();
  const { projectId, setProjectId } = useProjectContext();
  const { data: projects, isLoading, error, refetch } = useProjects(source);
  const [addOpen, setAddOpen] = useState(false);
  const [pending, setPending] = useState<Record<string, 'start' | 'restart' | null>>({});
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const selectedProject = selectedProjectId
    ? projects?.find((project) => project.id === selectedProjectId) ?? null
    : null;
  const columns: UITableColumn<ProjectEntry>[] = [
    { key: 'name', title: t('projects.columns.project', undefined, 'Project'), render: (_, project) => {
      const folderIconName = projectId === project.id ? 'folder-open' : 'folder';
      return <div className={styles.identity}>
        <UIIcon name={folderIconName} size="lg" />
        <div>
          <div className={styles.name}>{project.name}</div>
          <UITooltip title={project.path}>
            <div className={styles.path}>{project.path}</div>
          </UITooltip>
          {!project.pathExists && <span className={styles.error}>{t('projects.status.folderMissing', undefined, 'Folder missing')}</span>}
        </div>
      </div>;
    } },
    { key: 'runtime', title: t('projects.columns.runtime', undefined, 'Runtime'), render: (_, project) => {
      const action = pending[project.id];
      const state = action === 'start' ? 'starting' : action === 'restart' ? 'restarting' : project.runtime.state;
      const count = project.runtime.keptRunningSchedules;
      return <div aria-live="polite">
        <div className={styles.status}><UIStatusBadge status={state} /></div>
        {count > 0 && <div className={styles.meta}>{t('projects.status.keptRunningSchedules', { count }, `${count} ${count === 1 ? 'schedule keeps' : 'schedules keep'} it running`)}</div>}
      </div>;
    } },
    { key: 'declaration', title: t('projects.columns.declaration', undefined, '.kb/'), render: (_, project) =>
      <span className={styles.declaration}>{project.pathExists ? t(`projects.declaration.${project.declaration}`, undefined, project.declaration) : '—'}</span> },
    { key: 'lastUsed', title: t('projects.columns.lastUsed', undefined, 'Last used'), render: (_, project) => {
      const lastUsedAt = project.lastUsedAt;
      return <span className={styles.meta}>{lastUsedAt
        ? <UITimestamp value={lastUsedAt} mode="compact" /> : t('projects.status.never', undefined, 'Never')}</span>;
    } },
    { key: 'actions', title: t('projects.columns.actions', undefined, 'Actions'), align: 'right', render: (_, project) => <ProjectActions project={project}
      current={projectId === project.id} onSwitch={() => setProjectId(project.id)}
      onPending={action => setPending(previous => ({ ...previous, [project.id]: action }))} /> },
  ];

  return (
    <UIPage>
      <UIPageHeader
        title={t('projects.page.title', undefined, 'Projects')}
        description={t('projects.page.description', undefined, 'Registered workspaces and local runtime status')}
        actions={
        <UIButton variant="primary" icon={<UIIcon name="PlusOutlined" />} onClick={() => setAddOpen(true)}>
          {t('projects.page.addProject', undefined, 'Add project')}
        </UIButton>
      } />
      {error && <div role="alert" className={styles.error}>{describe(error, t('projects.page.requestFailed', undefined, 'Project request failed. Please try again.'))}
        <UIButton variant="text" onClick={() => void refetch()}>{t('projects.page.retry', undefined, 'Retry')}</UIButton>
      </div>}
      {isLoading ? <UISkeletonTable columns={['2fr', '2fr', '110px', '110px']} rows={5} /> : projects?.length ? (
        <UITable<ProjectEntry>
          ariaLabel={t('projects.page.tableAria', undefined, 'Registered projects')}
          columns={columns}
          dataSource={projects}
          rowKey="id"
          pagination={false}
          scroll={{ x: 720 }}
          onRow={(project) => ({
            onClick: () => setSelectedProjectId(project.id),
            className: styles.clickableRow,
          })}
          mobileCardRender={(project) => {
            const folderIconName = projectId === project.id ? 'folder-open' : 'folder';
            const action = pending[project.id];
            const state = action === 'start' ? 'starting' : action === 'restart' ? 'restarting' : project.runtime.state;
            const count = project.runtime.keptRunningSchedules;
            return (
              <div className={styles.mobileCard}>
                <div className={styles.mobileCardHeader}>
                  <div className={styles.identity} style={{ minWidth: 0, flex: '1 1 auto' }}>
                    <UIIcon name={folderIconName} size="lg" />
                    <div className={styles.name}>{project.name}</div>
                  </div>
                  <UIStatusBadge status={state} />
                </div>
                <div className={styles.path}>{project.path}</div>
                {!project.pathExists && <span className={styles.error}>{t('projects.status.folderMissing', undefined, 'Folder missing')}</span>}
                <div className={styles.mobileCardMeta}>
                  {count > 0 && <span>{t('projects.status.keptRunningSchedules', { count }, `${count} ${count === 1 ? 'schedule keeps' : 'schedules keep'} it running`)}</span>}
                  {project.pathExists && <span className={styles.declaration}>{t(`projects.declaration.${project.declaration}`, undefined, project.declaration)}</span>}
                  {project.lastUsedAt && (
                    <span><UITimestamp value={project.lastUsedAt} mode="compact" /></span>
                  )}
                </div>
                <div className={styles.mobileCardFooter} onClick={event => event.stopPropagation()}>
                  <ProjectActions
                    project={project}
                    current={projectId === project.id}
                    onSwitch={() => setProjectId(project.id)}
                    onPending={next => setPending(previous => ({ ...previous, [project.id]: next }))}
                  />
                </div>
              </div>
            );
          }}
        />
      ) : !error && <UIEmptyState title={t('projects.page.emptyTitle', undefined, 'No projects registered')} description={t('projects.page.emptyDescription', undefined, 'Add a project folder to see it here.')} />}
      <UIDrawer
        open={selectedProject !== null}
        title={selectedProject?.name ?? ''}
        placement="right"
        width={440}
        onClose={() => setSelectedProjectId(null)}
        aria-label={selectedProject
          ? t('projects.drawer.ariaLabel', { name: selectedProject.name }, `Project details: ${selectedProject.name}`)
          : undefined}
      >
        {selectedProject && (() => {
          const action = pending[selectedProject.id];
          const state = action === 'start' ? 'starting' : action === 'restart' ? 'restarting' : selectedProject.runtime.state;
          const count = selectedProject.runtime.keptRunningSchedules;
          const schedulesLinkLabel = t('projects.drawer.schedulesLink', undefined, 'View schedules');
          return (
            <div className={styles.detailDrawer} data-testid="project-detail-drawer">
              <div className={styles.detailSection}>
                <span className={styles.detailLabel}>{t('projects.drawer.path', undefined, 'Path')}</span>
                <div className={styles.path}>{selectedProject.path}</div>
                {!selectedProject.pathExists && (
                  <span className={styles.error}>{t('projects.status.folderMissing', undefined, 'Folder missing')}</span>
                )}
              </div>
              <div className={styles.detailSection}>
                <span className={styles.detailLabel}>{t('projects.drawer.runtime', undefined, 'Runtime')}</span>
                <div className={styles.status}><UIStatusBadge status={state} /></div>
              </div>
              <div className={styles.detailSection}>
                <span className={styles.detailLabel}>{t('projects.drawer.declaration', undefined, '.kb/ configuration')}</span>
                <span className={`${styles.detailValue} ${styles.declaration}`}>
                  {selectedProject.pathExists
                    ? t(`projects.declaration.${selectedProject.declaration}`, undefined, selectedProject.declaration)
                    : '—'}
                </span>
              </div>
              <div className={styles.detailSection}>
                <span className={styles.detailLabel}>{t('projects.drawer.schedules', undefined, 'Active schedules')}</span>
                <div className={styles.detailValue}>
                  {count > 0
                    ? t('projects.status.keptRunningSchedules', { count }, `${count} ${count === 1 ? 'schedule keeps' : 'schedules keep'} it running`)
                    : t('projects.drawer.noActiveSchedules', undefined, 'No schedules keeping runtime warm')}
                </div>
                {inRouter ? (
                  <Link
                    to="/p/workflows/crons"
                    className={styles.detailLink}
                    onClick={() => setSelectedProjectId(null)}
                  >
                    <UIIcon name="calendar-clock" size="sm" />
                    <span>{schedulesLinkLabel}</span>
                  </Link>
                ) : (
                  <a href="/p/workflows/crons" className={styles.detailLink}>
                    <UIIcon name="calendar-clock" size="sm" />
                    <span>{schedulesLinkLabel}</span>
                  </a>
                )}
              </div>
              <div className={styles.detailSection}>
                <span className={styles.detailLabel}>{t('projects.drawer.lastUsed', undefined, 'Last used')}</span>
                <span className={styles.detailValue}>
                  {selectedProject.lastUsedAt
                    ? <UITimestamp value={selectedProject.lastUsedAt} mode="compact" />
                    : t('projects.status.never', undefined, 'Never')}
                </span>
              </div>
              <div className={styles.detailActions}>
                <ProjectActions
                  project={selectedProject}
                  current={projectId === selectedProject.id}
                  onSwitch={() => setProjectId(selectedProject.id)}
                  onPending={next => setPending(previous => ({ ...previous, [selectedProject.id]: next }))}
                />
              </div>
            </div>
          );
        })()}
      </UIDrawer>
      <AddProjectModal open={addOpen} onClose={() => setAddOpen(false)}
        onAdded={project => { setProjectId(project.id); setAddOpen(false); }} />
    </UIPage>
  );
}
