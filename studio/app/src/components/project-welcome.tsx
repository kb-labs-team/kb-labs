import { useState, type FormEvent, type ReactNode } from 'react';
import { ArrowRight, FolderOpen, Layers3, Plus, Sparkles } from 'lucide-react';
import { useAddProject, usePickProjectDirectory, useProjects } from '@kb-labs/studio-data-client';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import styles from './project-welcome.module.css';

export function ProjectGate({ children }: { children: ReactNode }) {
  const { projects } = useDataSources();
  const { projectId, setProjectId } = useProjectContext();
  const list = useProjects(projects);
  const add = useAddProject(projects);
  const pickDirectory = usePickProjectDirectory(projects);
  const [path, setPath] = useState('');
  const [showForm, setShowForm] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selected = projectId && list.data?.some((project) => project.id === projectId && project.pathExists);
  if (selected) return <>{children}</>;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const folder = path.trim();
    if (!folder) { setError('Enter the path to your project folder.'); return; }
    setError(null);
    try {
      const project = await add.mutateAsync({ path: folder, name: undefined });
      const refreshed = await list.refetch();
      if (!refreshed.data?.some((entry) => entry.id === project.id && entry.pathExists)) {
        throw new Error('Project was added, but could not be selected. Please try again.');
      }
      setProjectId(project.id);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not add this project. Please try again.');
    }
  }

  async function browse() {
    setError(null);
    try {
      const selectedPath = await pickDirectory.mutateAsync();
      if (selectedPath !== null) setPath(selectedPath);
    } catch {
      setError('Folder picker is unavailable. Enter the folder path manually.');
    }
  }

  const entries = list.data ?? [];
  const formVisible = showForm || entries.length === 0;
  return (
    <main className={styles.page} data-testid="project-welcome">
      <div className={styles.brand}><span className={styles.brandIcon}><Layers3 size={18} /></span> KB Labs <span className={styles.brandSuffix}>/ STUDIO</span></div>
      <div className={styles.layout}>
        <section className={styles.intro}>
          <div className={styles.eyebrow}><Sparkles size={14} /> YOUR WORKSPACE STARTS HERE</div>
          <h1>Welcome to<br /><span>KB Labs.</span></h1>
          <p>Bring your project into focus. Connect a folder to get a workspace for your tools, workflows, and insights.</p>
          <div className={styles.steps}>
            <div><span>01</span><strong>Choose your project</strong><small>Pick an existing workspace or add a folder.</small></div>
            <div><span>02</span><strong>Make yourself at home</strong><small>Everything you need, in one place.</small></div>
          </div>
        </section>
        <section className={styles.card} aria-label="Choose a project">
          <div className={styles.cardIcon}><FolderOpen size={23} /></div>
          <h2>Let’s find your project</h2>
          <p>Choose where you want to get started. Your files stay exactly where they are.</p>
          {list.isLoading && <div role="status" className={styles.notice}>Loading your projects…</div>}
          {list.isError && <div role="alert" className={styles.error}>Could not load projects. Check your connection and <button type="button" className={styles.link} onClick={() => void list.refetch()}>try again</button>.</div>}
          {!list.isLoading && !list.isError && <>
            {entries.length > 0 && <div className={styles.projectList}>
              <div className={styles.label}>YOUR PROJECTS</div>
              {entries.map((project) => <button key={project.id} type="button" className={styles.project} data-testid={`project-choice-${project.id}`} disabled={!project.pathExists} onClick={() => setProjectId(project.id)}>
                <FolderOpen size={19} /><span><strong>{project.name}</strong><small>{project.pathExists ? project.path : 'Folder unavailable'}</small></span><ArrowRight size={17} />
              </button>)}
            </div>}
            {entries.length > 0 && !formVisible && <button className={styles.secondary} type="button" onClick={() => setShowForm(true)}><Plus size={16} /> Add another project</button>}
            {formVisible && <form onSubmit={(event) => void submit(event)} className={styles.form}>
              <label htmlFor="project-folder">Project folder</label>
              <div className={styles.pathInput}>
                <input id="project-folder" data-testid="project-path" value={path} onChange={(event) => setPath(event.target.value)} placeholder="/path/to/your/project" autoComplete="off" />
                <button type="button" data-testid="project-browse" className={styles.browse} onClick={() => void browse()} disabled={pickDirectory.isPending}>Browse</button>
              </div>
              <small>Enter the folder path on the machine running KB Labs.</small>
              {error && <div role="alert" className={styles.error}>{error}</div>}
              <button type="submit" data-testid="project-add" className={styles.primary} disabled={add.isPending}>{add.isPending ? 'Adding project…' : 'Add project and continue'} <ArrowRight size={17} /></button>
            </form>}
          </>}
        </section>
      </div>
      <footer className={styles.footer}>A little more clarity for the work you do.</footer>
    </main>
  );
}
