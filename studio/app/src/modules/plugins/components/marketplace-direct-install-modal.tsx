import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { UIAlert, UIButton, UIInput, UIModal, UISegmented, useUIMessage } from '@kb-labs/studio-ui-kit';
import { useProjects } from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useAuth } from '@/auth/auth-provider';
import { getCsrfHeaders } from '@/auth/http-client';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { fetchTrustStore } from '../api/trust-sources-client';
import { canManageInstalledPackage, canManagePackage } from '../model/marketplace-access';
import { packageDetailPath } from '../model/marketplace-catalog';
import { MarketplaceInstallDialog, type MarketplaceInstallRequest } from './marketplace-install-dialog';

type InstallMode = 'spec' | 'local';
type ImportScope = 'project' | 'platform';

export function MarketplaceDirectInstallModal({ open, onClose }: {
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [messageApi, contextHolder] = useUIMessage();
  const auth = useAuth();
  const canInstall = canManagePackage(auth, 'plugin');
  const canLinkPlatform = canManageInstalledPackage(auth, 'plugin', 'platform');
  const { projects: projectsSource } = useDataSources();
  const { projectId } = useProjectContext();
  const { data: projects } = useProjects(projectsSource);
  const activeProject = projects?.find((project) => project.id === projectId);

  const trustQuery = useQuery({
    queryKey: ['marketplace', 'trust'],
    queryFn: fetchTrustStore,
    enabled: open,
    staleTime: 30_000,
    retry: false,
  });
  const isLocalTopology = trustQuery.data?.topology === 'local';

  const [mode, setMode] = useState<InstallMode>('spec');
  const [spec, setSpec] = useState('');
  const [folderPath, setFolderPath] = useState('');
  const [importScope, setImportScope] = useState<ImportScope>(projectId ? 'project' : 'platform');
  const [pickerPending, setPickerPending] = useState(false);
  const [pickerError, setPickerError] = useState(false);
  const [linking, setLinking] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [request, setRequest] = useState<MarketplaceInstallRequest | null>(null);

  const effectiveMode: InstallMode = isLocalTopology ? mode : 'spec';
  const effectiveScope: ImportScope = importScope === 'platform' && canLinkPlatform
    ? 'platform'
    : 'project';

  const handleClose = () => {
    setSpec('');
    setFolderPath('');
    setPickerError(false);
    setLinkError(null);
    setMode('spec');
    onClose();
  };

  const handleReview = () => {
    const identity = spec.trim();
    if (!identity || !canInstall || !projectId) {
      return;
    }
    setRequest({ kind: 'plugin', identity, name: identity, source: 'direct' });
  };

  const handleChooseFolder = async () => {
    setPickerPending(true);
    setPickerError(false);
    setLinkError(null);
    try {
      const selected = await projectsSource.pickFolder();
      if (selected) {
        setFolderPath(selected);
      }
    } catch {
      setPickerError(true);
    } finally {
      setPickerPending(false);
    }
  };

  const handleImportFolder = async () => {
    const trimmedPath = folderPath.trim();
    if (!trimmedPath || linking) return;
    if (effectiveScope === 'project' && !projectId) return;
    setLinking(true);
    setLinkError(null);
    try {
      const res = effectiveScope === 'platform'
        ? await fetch('/api/v1/marketplace/packages/link', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', ...getCsrfHeaders() },
            body: JSON.stringify({ scope: 'platform', path: trimmedPath, external: true }),
          })
        : await fetch('/api/v1/plugins/link', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'content-type': 'application/json', ...getCsrfHeaders() },
            body: JSON.stringify({ projectId, path: trimmedPath }),
          });
      const body = await res.json().catch(() => ({})) as {
        ok?: boolean;
        id?: string;
        data?: { id?: string };
        error?: { message?: string; hint?: string };
      };
      if (!res.ok) {
        const message = body?.error?.message
          ?? t('plugins.directInstall.importHttpError', { status: res.status }, 'Failed to import folder ({status})');
        const hint = body?.error?.hint;
        throw new Error(hint ? `${message} ${hint}` : message);
      }
      const linkedId = body?.data?.id ?? body?.id;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['marketplace'] }),
        queryClient.invalidateQueries({ queryKey: ['projectPlugins'] }),
        queryClient.invalidateQueries({ queryKey: ['studio-registry-v2'] }),
      ]);
      messageApi.success(
        linkedId
          ? t('plugins.directInstall.importedToast', { id: linkedId }, 'Imported {id}')
          : t('plugins.directInstall.importedGenericToast', undefined, 'Local package imported'),
      );
      handleClose();
      if (linkedId) {
        navigate(`${packageDetailPath(linkedId, '/marketplace')}&scope=${effectiveScope}`);
      }
    } catch (err) {
      setLinkError(err instanceof Error ? err.message : t('plugins.directInstall.importError', undefined, 'Could not import local folder.'));
    } finally {
      setLinking(false);
    }
  };

  const canImport = Boolean(folderPath.trim())
    && (effectiveScope === 'platform' ? canLinkPlatform : Boolean(projectId && canInstall));

  return (
    <>
      {contextHolder}
      <UIModal
        open={open && !request}
        title={t('plugins.directInstall.modalTitle', undefined, 'Install package')}
        onCancel={handleClose}
        width={540}
        footer={effectiveMode === 'local' ? (
          <>
            <UIButton onClick={handleClose} disabled={linking}>
              {t('plugins.common.cancel', undefined, 'Cancel')}
            </UIButton>
            <UIButton
              variant="primary"
              loading={linking}
              disabled={!canImport || pickerPending}
              onClick={() => { void handleImportFolder(); }}
            >
              {t('plugins.directInstall.importAction', undefined, 'Import package')}
            </UIButton>
          </>
        ) : (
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
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {isLocalTopology && (
            <UISegmented
              block
              value={effectiveMode}
              onChange={(val) => {
                setMode(val as InstallMode);
                setLinkError(null);
                setPickerError(false);
              }}
              options={[
                { label: t('plugins.directInstall.modeSpec', undefined, 'Install by spec'), value: 'spec' },
                { label: t('plugins.directInstall.modeLocal', undefined, 'Import local folder'), value: 'local' },
              ]}
            />
          )}

          {effectiveMode === 'spec' ? (
            <>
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
                  placeholder={t('plugins.directInstall.specPlaceholder', undefined, '@scope/plugin, @scope/plugin@1.2.3, or ./pkg.tgz')}
                  allowClear
                />
                <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                  {t('plugins.directInstall.examples', undefined, 'Examples:')} <code>@kb-labs/commit</code>, <code>@kb-labs/commit@2.1.0</code>, <code>./my-plugin.tgz</code>
                </span>
              </form>
            </>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <label htmlFor="marketplace-import-folder" style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>
                  {t('plugins.directInstall.folderLabel', undefined, 'Package folder')}
                </label>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <UIInput
                      id="marketplace-import-folder"
                      value={folderPath}
                      onChange={(val) => {
                        setFolderPath(val);
                        setPickerError(false);
                        setLinkError(null);
                      }}
                      placeholder="/absolute/path/to/plugin"
                      allowClear
                    />
                  </div>
                  <UIButton disabled={pickerPending || linking} onClick={() => { void handleChooseFolder(); }}>
                    {pickerPending
                      ? t('plugins.directInstall.openingPicker', undefined, 'Opening…')
                      : t('plugins.directInstall.chooseFolder', undefined, 'Choose folder…')}
                  </UIButton>
                </div>
                <span style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>
                  {t('plugins.directInstall.folderHint', undefined, 'Select a local directory containing package.json and manifest.json (plugin or adapter).')}
                </span>
              </div>

              {canLinkPlatform && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>
                    {t('plugins.common.scope', undefined, 'Scope')}
                  </span>
                  <UISegmented
                    value={effectiveScope}
                    onChange={(val) => setImportScope(val as ImportScope)}
                    options={[
                      { label: activeProject?.name ? `${t('plugins.scope.project', undefined, 'Project')} (${activeProject.name})` : t('plugins.scope.project', undefined, 'Project'), value: 'project', disabled: !projectId },
                      { label: t('plugins.scope.platform', undefined, 'Platform'), value: 'platform' },
                    ]}
                  />
                </div>
              )}

              {pickerError && (
                <UIAlert
                  variant="warning"
                  showIcon
                  message={t('plugins.directInstall.pickerUnavailable', undefined, 'Folder picker unavailable on this Host. Paste an absolute path to the package folder.')}
                />
              )}

              <UIAlert
                variant="info"
                showIcon
                message={t('plugins.directInstall.untrustedNotice', undefined, 'Imported local packages start as Untrusted until you review permissions and approve them on the package page.')}
              />

              {linkError && <UIAlert variant="error" showIcon message={linkError} />}
            </div>
          )}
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
