import { useState } from 'react';
import { UIAlert, UIButton, UIInput, UIModal } from '@kb-labs/studio-ui-kit';
import { useProjects } from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useAuth } from '@/auth/auth-provider';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { canManagePackage } from '../model/marketplace-access';
import { MarketplaceInstallDialog, type MarketplaceInstallRequest } from './marketplace-install-dialog';

export function MarketplaceDirectInstallModal({ open, onClose }: {
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const canInstall = canManagePackage(useAuth(), 'plugin');
  const { projects: projectsSource } = useDataSources();
  const { projectId } = useProjectContext();
  const { data: projects } = useProjects(projectsSource);
  const activeProject = projects?.find((project) => project.id === projectId);
  const [spec, setSpec] = useState('');
  const [request, setRequest] = useState<MarketplaceInstallRequest | null>(null);

  const handleReview = () => {
    const identity = spec.trim();
    if (!identity || !canInstall || !projectId) {
      return;
    }
    setRequest({ kind: 'plugin', identity, name: identity, source: 'direct' });
  };

  const handleClose = () => {
    setSpec('');
    onClose();
  };

  return (
    <>
      <UIModal
        open={open && !request}
        title={t('plugins.directInstall.modalTitle', undefined, 'Install package')}
        onCancel={handleClose}
        footer={(
          <>
            <UIButton onClick={handleClose}>{t('plugins.common.cancel', undefined, 'Cancel')}</UIButton>
            <UIButton
              variant="primary"
              disabled={!spec.trim() || !canInstall || !projectId}
              onClick={handleReview}
            >
              {t('plugins.directInstall.reviewInstall', undefined, 'Review install')}
            </UIButton>
          </>
        )}
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {projectId ? (
            <div style={{ fontSize: 13, color: 'var(--text-secondary)' }}>
              <span>{t('plugins.directInstall.targetProject', undefined, 'Target project')}: </span>
              <strong style={{ color: 'var(--text-primary)' }}>{activeProject?.name ?? projectId}</strong>
            </div>
          ) : (
            <UIAlert
              variant="warning"
              showIcon
              message={t('plugins.directInstall.selectProjectWarning', undefined, 'Select a project before installing a plugin.')}
            />
          )}

          <form
            onSubmit={(event) => {
              event.preventDefault();
              handleReview();
            }}
            style={{ display: 'flex', flexDirection: 'column', gap: 6 }}
          >
            <label htmlFor="marketplace-direct-spec" style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>
              {t('plugins.directInstall.packageSpecLabel', undefined, 'Package specification')}
            </label>
            <UIInput
              id="marketplace-direct-spec"
              value={spec}
              onChange={setSpec}
              placeholder="@scope/plugin, ./local-plugin, or ./pkg.tgz"
              allowClear
            />
            <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
              {t('plugins.directInstall.examples', undefined, 'Examples:')} <code>@kb-labs/commit</code>, <code>@kb-labs/commit@2.1.0</code>, <code>./my-plugin</code>
            </span>
          </form>
        </div>
      </UIModal>

      {request && (
        <MarketplaceInstallDialog
          request={request}
          onClose={() => {
            setRequest(null);
            handleClose();
          }}
        />
      )}
    </>
  );
}
