import { useState } from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import { Check, Ellipsis, Folder, FolderOpen, Pencil, Play, RotateCw, Trash2 } from 'lucide-react';
import {
  UIButton, UIDropdown, UIEmptyState, UIIcon, UIInput, UIModal,
  UIPage, UIPageHeader, UISkeleton, UIStatusBadge, UITable, UITimestamp,
  formatErrorMessage, useAsyncAction, type UITableColumn,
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
    <div>
      <div className={styles.actions}>
        {current ? <span className={styles.current}><Check size={14} />{t('projects.status.current', undefined, 'Current')}</span>
          : <UIButton size="sm" disabled={!pathExists || busy} onClick={onSwitch}>{t('projects.actions.switch', undefined, 'Switch')}</UIButton>}
        <UIDropdown trigger={['click']} menu={{ items: [
          { key: 'rename', label: t('projects.actions.rename', undefined, 'Rename'), icon: <Pencil size={15} />, onClick: () => open('rename') },
          { key: 'runtime', label: running ? t('projects.actions.restart', undefined, 'Restart') : t('projects.actions.start', undefined, 'Start'), disabled: !pathExists || transitioning,
            icon: running ? <RotateCw size={15} /> : <Play size={15} />,
            onClick: () => running ? open('restart') : void submit('start') },
          { type: 'divider' },
          { key: 'remove', label: t('projects.actions.remove', undefined, 'Remove'), danger: true, icon: <Trash2 size={15} />, onClick: () => open('remove') },
        ] }}>
          <UIButton variant="text" disabled={busy} aria-label={t('projects.actions.menuAria', { name: project.name }, `Actions for ${project.name}`)} icon={<Ellipsis size={17} />} />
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
  const { projects: source } = useDataSources();
  const { projectId, setProjectId } = useProjectContext();
  const { data: projects, isLoading, error, refetch } = useProjects(source);
  const [addOpen, setAddOpen] = useState(false);
  const [pending, setPending] = useState<Record<string, 'start' | 'restart' | null>>({});
  const columns: UITableColumn<ProjectEntry>[] = [
    { key: 'name', title: t('projects.columns.project', undefined, 'Project'), render: (_, project) => {
      const FolderIcon = projectId === project.id ? FolderOpen : Folder;
      return <div className={styles.identity}>
        <FolderIcon size={18} aria-hidden />
        <div>
          <div className={styles.name}>{project.name}</div>
          <div className={styles.path} title={project.path}>{project.path}</div>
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
    { key: 'actions', title: t('projects.columns.actions', undefined, 'Actions'), render: (_, project) => <ProjectActions project={project}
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
      {isLoading ? <UISkeleton active lines={5} /> : projects?.length ? (
        <UITable<ProjectEntry>
          ariaLabel={t('projects.page.tableAria', undefined, 'Registered projects')}
          columns={columns}
          dataSource={projects}
          rowKey="id"
          pagination={false}
          scroll={{ x: 720 }}
          mobileCardRender={(project) => {
            const FolderIcon = projectId === project.id ? FolderOpen : Folder;
            const action = pending[project.id];
            const state = action === 'start' ? 'starting' : action === 'restart' ? 'restarting' : project.runtime.state;
            const count = project.runtime.keptRunningSchedules;
            return (
              <div className={styles.mobileCard}>
                <div className={styles.mobileCardHeader}>
                  <div className={styles.identity} style={{ minWidth: 0, flex: '1 1 auto' }}>
                    <FolderIcon size={18} aria-hidden />
                    <div className={styles.name}>{project.name}</div>
                  </div>
                  <UIStatusBadge status={state} />
                </div>
                <div className={styles.path}>{project.path}</div>
                {!project.pathExists && <span className={styles.error}>{t('projects.status.folderMissing', undefined, 'Folder missing')}</span>}
                <div className={styles.mobileCardMeta}>
                  {count > 0 && <span>{t('projects.status.keptRunningSchedules', { count }, `${count} ${count === 1 ? 'schedule keeps' : 'schedules keep'} it running`)}</span>}
                  {project.pathExists && <span className={styles.declaration}>{project.declaration}</span>}
                  {project.lastUsedAt && (
                    <span><UITimestamp value={project.lastUsedAt} mode="compact" /></span>
                  )}
                </div>
                <div className={styles.mobileCardFooter}>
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
      <AddProjectModal open={addOpen} onClose={() => setAddOpen(false)}
        onAdded={project => { setProjectId(project.id); setAddOpen(false); }} />
    </UIPage>
  );
}
