import * as React from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { UIButton } from '@kb-labs/studio-ui-kit';
import type { ProjectEntry } from '@kb-labs/core-contracts';
import { useProjects } from '@kb-labs/studio-data-client';
import { AddProjectModal } from '@/modules/projects/components/add-project-modal';
import { useDataSources } from './data-sources-provider';
import { useProjectContext } from './project-context-provider';

export function ProjectBootstrapGate({ children }: { children: React.ReactNode }) {
  const { projects: source } = useDataSources();
  const query = useProjects(source);
  const { projectId, setProjectId } = useProjectContext();
  const location = useLocation();
  const navigate = useNavigate();

  const projects = query.data;
  const hasLoadedRegistry = query.isSuccess && Array.isArray(projects);
  const selectedProjectIsValid = Boolean(projects?.some((project) => project.id === projectId));

  React.useEffect(() => {
    if (!hasLoadedRegistry) {
      return;
    }
    if (projects.length === 0) {
      if (projectId !== null) {
        setProjectId(null);
      }
      return;
    }
    if (!selectedProjectIsValid) {
      setProjectId(projects[0]!.id);
    }
  }, [hasLoadedRegistry, projectId, projects, selectedProjectIsValid, setProjectId]);

  if (query.isLoading || (!hasLoadedRegistry && !query.isError)) {
    return (
      <main data-testid="project-registry-loading" role="status" style={screenStyle}>
        <p>Loading registered projects…</p>
      </main>
    );
  }

  if (query.isError && (!projects || projects.length === 0 || !selectedProjectIsValid)) {
    return (
      <main style={screenStyle}>
        <section style={cardStyle}>
          <h1>Projects unavailable</h1>
          <p>Studio could not load registered projects. Retry to try again.</p>
          <UIButton variant="primary" loading={query.isFetching} onClick={() => void query.refetch()}>
            Retry
          </UIButton>
        </section>
      </main>
    );
  }

  if (hasLoadedRegistry && projects.length === 0) {
    return (
      <AddProjectModal
        open
        presentation="onboarding"
        onClose={() => undefined}
        onAdded={(project: ProjectEntry) => {
          setProjectId(project.id);
          const destination = `${location.pathname}${location.search}${location.hash}`;
          navigate(destination === '' ? '/' : destination, { replace: true });
        }}
      />
    );
  }

  if (!selectedProjectIsValid) {
    return (
      <main data-testid="project-registry-loading" role="status" style={screenStyle}>
        <p>Preparing your project…</p>
      </main>
    );
  }

  return <>{children}</>;
}

const screenStyle: React.CSSProperties = {
  minHeight: '100vh',
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 24,
  background: 'var(--bg-primary)',
};

const cardStyle: React.CSSProperties = {
  width: 'min(100%, 420px)',
  padding: 32,
  border: '1px solid var(--border-primary)',
  borderRadius: 16,
  background: 'var(--bg-primary)',
  boxShadow: 'var(--shadow-elevated)',
};
