import { useState } from 'react';
import { Check, Ellipsis, Folder, FolderOpen, Pencil, Play, RotateCw, Trash2 } from 'lucide-react';
import {
  UIBadge, UIButton, UIDropdown, UIEmptyState, UIIcon, UIInput, UIMessage, UIModal,
  UIPage, UIPageHeader, UISkeleton, UITable, type UITableColumn,
} from '@kb-labs/studio-ui-kit';
import { KBError, useManageProject, useProjects, useRemoveProject } from '@kb-labs/studio-data-client';
import type { ProjectEntry, ProjectRuntimeState } from '@kb-labs/core-contracts';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { AddProjectModal, PROJECT_NAME_PATTERN } from '../components/add-project-modal';
import styles from './projects.module.css';

const runtimeLabels: Record<ProjectRuntimeState, string> = {
  ready: 'Running', stopped: 'Stopped', failed: 'Failed',
  starting: 'Starting', restarting: 'Restarting', stopping: 'Stopping',
};

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
type Dialog = 'rename' | 'restart' | 'remove';

function describe(error: unknown) {
  const message = error instanceof Error ? error.message : 'Project request failed. Please try again.';
  return error instanceof KBError && error.hint ? [message, error.hint].join(' ') : message;
}

function ProjectActions({ project, current, onSwitch, onPending }: {
  project: ProjectEntry;
  current: boolean;
  onSwitch: () => void;
  onPending: (action: 'start' | 'restart' | null) => void;
}) {
  const { projects } = useDataSources();
  const manage = useManageProject(projects);
  const remove = useRemoveProject(projects);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const { id, runtime, pathExists } = project;
  const busy = manage.isPending || remove.isPending;
  const running = runtime.state === 'ready';
  const transitioning = ['starting', 'restarting', 'stopping'].includes(runtime.state);
  const invalid = !PROJECT_NAME_PATTERN.test(name.trim());
  const disabled = busy || (dialog === 'rename' && (invalid || name.trim() === project.name));

  function open(next: Dialog | null) {
    setError('');
    setName(project.name);
    setDialog(next);
  }

  async function submit(type: Dialog | 'start') {
    if (disabled) { return; }
    setError('');
    if (type === 'start' || type === 'restart') { onPending(type); }
    try {
      if (type === 'remove') {
        await remove.mutateAsync(id);
        UIMessage.success(`Unregistered ${project.name}; files were not touched.`);
      } else {
        const action = type === 'rename' ? { type, name: name.trim() } : { type };
        await manage.mutateAsync({ id, action });
        if (type !== 'rename') {
          UIMessage.success(`${project.name} ${type === 'start' ? 'started' : 'restarted'}.`);
        }
      }
      setDialog(null);
    } catch (reason) {
      setError(describe(reason));
    } finally {
      if (type === 'start' || type === 'restart') { onPending(null); }
    }
  }

  const confirm = dialog === 'rename' ? 'Save' : dialog === 'restart' ? 'Restart' : 'Unregister';

  return (
    <div>
      <div className={styles.actions}>
        {current ? <span className={styles.current}><Check size={14} />Current</span>
          : <UIButton size="sm" disabled={!pathExists || busy} onClick={onSwitch}>Switch</UIButton>}
        <UIDropdown trigger={['click']} menu={{ items: [
          { key: 'rename', label: 'Rename', icon: <Pencil size={15} />, onClick: () => open('rename') },
          { key: 'runtime', label: running ? 'Restart' : 'Start', disabled: !pathExists || transitioning,
            icon: running ? <RotateCw size={15} /> : <Play size={15} />,
            onClick: () => running ? open('restart') : void submit('start') },
          { type: 'divider' },
          { key: 'remove', label: 'Remove', danger: true, icon: <Trash2 size={15} />, onClick: () => open('remove') },
        ] }}>
          <UIButton variant="text" disabled={busy} aria-label={`Actions for ${project.name}`} icon={<Ellipsis size={17} />} />
        </UIDropdown>
        {dialog && <UIModal open centered width={440} closable={!busy} maskClosable={false}
          title={dialog === 'rename' ? 'Rename project' : `${confirm} ${project.name}?`}
          onCancel={() => !busy && open(null)}
          footer={<div className={styles.actions}>
            <UIButton disabled={busy} onClick={() => open(null)}>Cancel</UIButton>
            <UIButton variant="primary" danger={dialog === 'remove'} disabled={disabled}
              loading={busy} onClick={() => void submit(dialog)}>{confirm}</UIButton>
          </div>}>
          <div className={styles.body}>
            {dialog === 'rename' ? <>
              <label htmlFor="project-name">Project name</label>
              <UIInput id="project-name" autoFocus value={name} disabled={busy}
                onChange={value => { setName(value); setError(''); }} onPressEnter={() => void submit('rename')} />
              {invalid && <span className={styles.error}>Use 1–64 letters, numbers, dots, underscores or hyphens. Start with a letter or number.</span>}
              <span className={styles.meta}>Only the registered name changes. The folder stays at</span>
              <div className={styles.path}>{project.path}</div>
            </> : dialog === 'restart'
              ? 'Restarting this project’s runtime may interrupt active work. Other projects will keep running.'
              : 'This removes the project from Studio. Files and runtime state are kept.'}
            {error && <div className={styles.error} role="alert">{error}</div>}
          </div>
        </UIModal>}
      </div>
      {!dialog && error && <div role="alert" className={styles.error}>{error}</div>}
    </div>
  );
}

export function ProjectsPage() {
  const { projects: source } = useDataSources();
  const { projectId, setProjectId } = useProjectContext();
  const { data: projects, isLoading, error, refetch } = useProjects(source);
  const [addOpen, setAddOpen] = useState(false);
  const [pending, setPending] = useState<Record<string, 'start' | 'restart' | null>>({});
  const columns: UITableColumn<ProjectEntry>[] = [
    { key: 'name', title: 'Project', render: (_, project) => {
      const FolderIcon = projectId === project.id ? FolderOpen : Folder;
      return <div className={styles.identity}>
        <FolderIcon size={18} aria-hidden />
        <div>
          <div className={styles.name}>{project.name}</div>
          <div className={styles.path} title={project.path}>{project.path}</div>
          {!project.pathExists && <span className={styles.error}>Folder missing</span>}
        </div>
      </div>;
    } },
    { key: 'runtime', title: 'Runtime', render: (_, project) => {
      const action = pending[project.id];
      const state = action === 'start' ? 'starting' : action === 'restart' ? 'restarting' : project.runtime.state;
      const count = project.runtime.keptRunningSchedules;
      const variant = state === 'ready' ? 'success' : state === 'failed' ? 'error' : state === 'stopped' ? 'default' : 'warning';
      return <div aria-live="polite">
        <div className={styles.status}><UIBadge variant={variant}>{runtimeLabels[state]}</UIBadge></div>
        {count > 0 && <div className={styles.meta}>{count} {count === 1 ? 'schedule keeps' : 'schedules keep'} it running</div>}
      </div>;
    } },
    { key: 'declaration', title: '.kb/', render: (_, project) =>
      <span className={styles.declaration}>{project.pathExists ? project.declaration : '—'}</span> },
    { key: 'lastUsed', title: 'Last used', render: (_, project) => {
      const lastUsedAt = project.lastUsedAt;
      return <span className={styles.meta}>{lastUsedAt
        ? <time dateTime={lastUsedAt} title={lastUsedAt}>{dateFormat.format(new Date(lastUsedAt))}</time> : 'Never'}</span>;
    } },
    { key: 'actions', title: 'Actions', render: (_, project) => <ProjectActions project={project}
      current={projectId === project.id} onSwitch={() => setProjectId(project.id)}
      onPending={action => setPending(previous => ({ ...previous, [project.id]: action }))} /> },
  ];

  return (
    <UIPage style={{ maxWidth: 1120 }}>
      <UIPageHeader title="Projects" actions={
        <UIButton variant="primary" icon={<UIIcon name="PlusOutlined" />} onClick={() => setAddOpen(true)}>
          Add project
        </UIButton>
      } />
      {error && <div role="alert" className={styles.error}>{describe(error)}
        <UIButton variant="text" onClick={() => void refetch()}>Retry</UIButton>
      </div>}
      {isLoading ? <UISkeleton active lines={5} /> : projects?.length ? (
        <UITable<ProjectEntry> ariaLabel="Registered projects" columns={columns} dataSource={projects}
          rowKey="id" pagination={false} scroll={{ x: 720 }} />
      ) : !error && <UIEmptyState title="No projects registered" description="Add a project folder to see it here." />}
      <AddProjectModal open={addOpen} onClose={() => setAddOpen(false)}
        onAdded={project => { setProjectId(project.id); setAddOpen(false); }} />
    </UIPage>
  );
}
