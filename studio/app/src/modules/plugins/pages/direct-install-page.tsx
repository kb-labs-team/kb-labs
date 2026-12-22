import { useState } from 'react';
import { Link } from 'react-router-dom';
import { UIAlert, UIButton, UIInput, UIPage, UIPageHeader } from '@kb-labs/studio-ui-kit';
import { useProjects } from '@kb-labs/studio-data-client';
import { MarketplaceInstallDialog, type MarketplaceInstallRequest } from '../components/marketplace-install-dialog';
import { MarketplaceBackLink } from '../components/marketplace-detail-helpers';
import { useAuth } from '@/auth/auth-provider';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { canManagePackage } from '../model/marketplace-access';
import styles from './direct-install-page.module.css';

export function DirectInstallPage() {
  const canInstall = canManagePackage(useAuth(), 'plugin');
  const { projects: projectsSource } = useDataSources();
  const { projectId } = useProjectContext();
  const { data: projects } = useProjects(projectsSource);
  const activeProject = projects?.find((project) => project.id === projectId);

  const [spec, setSpec] = useState('');
  const [request, setRequest] = useState<MarketplaceInstallRequest | null>(null);

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title="Install a plugin"
        description="Add a plugin directly by package specification."
      />
      <MarketplaceBackLink />

      <div className={styles.formWrap}>
        {projectId ? (
          <div className={styles.targetRow}>
            <span className={styles.targetLabel}>Target project</span>
            <span className={styles.targetValue}>
              <span>{activeProject?.name ?? projectId}</span>
              {activeProject && <span className={styles.targetId}>{activeProject.id}</span>}
            </span>
          </div>
        ) : (
          <UIAlert
            variant="warning"
            showIcon
            message="Select a project before installing a plugin."
          />
        )}

        <form
          className={styles.field}
          onSubmit={(event) => {
            event.preventDefault();
            const identity = spec.trim();
            if (identity && canInstall && projectId) {
              setRequest({ kind: 'plugin', identity, name: identity, source: 'direct' });
            }
          }}
        >
          <label htmlFor="plugin-spec" className={styles.label}>
            Package specification
          </label>
          <div className={styles.inputRow}>
            <div className={styles.inputWrap}>
              <UIInput
                id="plugin-spec"
                value={spec}
                onChange={setSpec}
                placeholder="@scope/plugin"
                allowClear
              />
            </div>
            <UIButton
              variant="primary"
              htmlType="submit"
              disabled={!spec.trim() || !canInstall || !projectId}
            >
              Review install
            </UIButton>
          </div>
          <p className={styles.hint}>
            Examples: <code>@kb-labs/commit</code> or <code>@kb-labs/commit@2.1.0</code>
          </p>
        </form>

        <div className={styles.footer}>
          Prefer browsing first?{' '}
          <Link to="/marketplace?tab=discover" className={styles.footerLink}>
            Browse Marketplace
          </Link>
        </div>
      </div>

      {request && <MarketplaceInstallDialog request={request} onClose={() => setRequest(null)} />}
    </UIPage>
  );
}
