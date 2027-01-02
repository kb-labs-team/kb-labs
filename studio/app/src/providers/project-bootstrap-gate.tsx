import * as React from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useLocale } from '@kb-labs/studio-hooks';
import { UIAuthShell, UIBox, UIButton, UIErrorState, UISkeletonList } from '@kb-labs/studio-ui-kit';
import type { ProjectEntry } from '@kb-labs/core-contracts';
import { useProjects } from '@kb-labs/studio-data-client';
import { AddProjectModal } from '@/modules/projects/components/add-project-modal';
import styles from '@/pages/account-pages.module.css';
import { useDataSources } from './data-sources-provider';
import { useProjectContext } from './project-context-provider';

export function isOrgScopedStudioPath(pathname: string): boolean {
  return (
    pathname === '/admin' ||
    pathname.startsWith('/admin/') ||
    pathname === '/account' ||
    pathname.startsWith('/account/') ||
    pathname === '/settings' ||
    pathname.startsWith('/settings/')
  );
}

export function ProjectBootstrapGate({ children }: { children: React.ReactNode }) {
  const { t } = useLocale();
  const { projects: source } = useDataSources();
  const query = useProjects(source);
  const { projectId, setProjectId } = useProjectContext();
  const location = useLocation();
  const navigate = useNavigate();

  const projects = query.data;
  const hasLoadedRegistry = query.isSuccess && Array.isArray(projects);
  const selectedProjectIsValid = Boolean(projects?.some((project) => project.id === projectId));
  const isOrgScopedRoute = isOrgScopedStudioPath(location.pathname);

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
      <UIAuthShell testId="project-registry-loading" role="status" maxWidth={420}>
        <p className={styles.loadingStatus}>
          {t('shell.projectGate.loading', undefined, 'Loading registered projects…')}
        </p>
        <UIBox mt={4}>
          <UISkeletonList rows={3} avatar="square" trailing="none" compact bordered={false} />
        </UIBox>
      </UIAuthShell>
    );
  }

  if (query.isError && (!projects || projects.length === 0 || !selectedProjectIsValid)) {
    return (
      <UIAuthShell maxWidth={440}>
        <UIErrorState
          layout="panel"
          title={t('shell.projectGate.unavailableTitle', undefined, 'Projects unavailable')}
          description={t(
            'shell.projectGate.unavailableDescription',
            undefined,
            'Studio could not load registered projects. Retry to try again.',
          )}
          action={(
            <UIButton variant="primary" loading={query.isFetching} onClick={() => void query.refetch()}>
              {t('common.retry', undefined, 'Retry')}
            </UIButton>
          )}
        />
      </UIAuthShell>
    );
  }

  if (hasLoadedRegistry && projects.length === 0) {
    if (isOrgScopedRoute) {
      return <>{children}</>;
    }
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
      <UIAuthShell testId="project-registry-loading" role="status" maxWidth={420}>
        <p className={styles.loadingStatus}>
          {t('shell.projectGate.preparing', undefined, 'Preparing your project…')}
        </p>
        <UIBox mt={4}>
          <UISkeletonList rows={2} avatar="square" trailing="none" compact bordered={false} />
        </UIBox>
      </UIAuthShell>
    );
  }

  return <>{children}</>;
}
