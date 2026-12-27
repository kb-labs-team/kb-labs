import * as React from 'react';
import { useLocale } from '@kb-labs/studio-hooks';
import { UISpinIndicator } from '@kb-labs/studio-ui-kit';
import { useIsFetching, useQueryClient, type Query } from '@tanstack/react-query';
import { useProjectContext } from './project-context-provider';
import styles from './project-switch-loading.module.css';

/** Hides the previous page while queries for the newly selected project settle. */
export function ProjectSwitchLoading({ children }: { children: React.ReactNode }) {
  const { t } = useLocale();
  const {
    projectId,
    isSwitchingProject,
    finishProjectSwitch,
  } = useProjectContext();
  const client = useQueryClient();
  const isProjectQuery = React.useCallback((query: Query) => {
    if (!projectId) return false;
    return query.queryKey.some((part) => typeof part === 'string' && (
      part === projectId || part.includes(`/projects/${encodeURIComponent(projectId)}/`)
    ));
  }, [projectId]);
  const fetching = useIsFetching({ predicate: isProjectQuery });
  const loading = isSwitchingProject;
  const loadingLabel = t('shell.projectSwitchLoading', undefined, 'Loading project data');

  React.useEffect(() => {
    // Children remain mounted while hidden so their query observers can subscribe.
    // A cached page or a page without project queries may start no request.
    if (isSwitchingProject && client.isFetching({ predicate: isProjectQuery }) === 0) {
      finishProjectSwitch();
    }
  }, [client, fetching, finishProjectSwitch, isProjectQuery, isSwitchingProject]);

  return (
    <div className={styles.container} aria-busy={loading}>
      {loading && (
        <div role="status" aria-label={loadingLabel} className={styles.overlay}>
          <div className={styles.spinnerBox}>
            <UISpinIndicator size="large" />
            <span>{loadingLabel}</span>
          </div>
        </div>
      )}
      <div aria-hidden={loading} className={loading ? `${styles.content} ${styles.hidden}` : styles.content}>
        {children}
      </div>
    </div>
  );
}
