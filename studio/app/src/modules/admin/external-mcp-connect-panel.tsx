/**
 * @module @kb-labs/studio-app/modules/admin/external-mcp-connect-panel
 *
 * Shared external coding agent MCP onboarding, Host-owned 1-click local CLI
 * registration (`S-413.8`), and PAT minting panel (`S-413.2`) reused by both:
 *   - Account -> Personal MCP servers (`/account/connections?tab=connect`)
 *   - Admin   -> Platform & Project MCP (`/admin/platform/mcp?tab=connect`)
 */

import * as React from 'react';
import { Link } from 'react-router-dom';
import {
  UIAccordion,
  UIAlert,
  UIButton,
  UICodeBlock,
  UICopyButton,
  UIEmptyState,
  UIField,
  UIInput,
  UIMessage,
  UIModal,
  UISegmented,
  UISelect,
  UISkeletonList,
  UIStatusMark,
} from '@kb-labs/studio-ui-kit';
import {
  useExternalMcpClients,
  useInstallExternalMcpClient,
  useRemoveExternalMcpClient,
  type ExternalMcpClientConnectionStatus,
  type ExternalMcpClientStatusItem,
  type ExternalMcpTokenMode,
  type ManagedExternalMcpClient,
  type PlatformDataSource,
} from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useAuth } from '@/auth/auth-provider';
import { authClient } from '@/auth/shared-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import {
  EXTERNAL_MCP_CLIENTS,
  buildExternalMcpEnvVarName,
  buildExternalMcpSlotName,
  generateExternalMcpConfig,
  type ExternalMcpClient,
} from './external-mcp-config';
import {
  McpPermissionPicker,
  filterGrantablePermissions,
  normalizeCatalogPermissions,
  type NormalizedPermissionOption,
  type RawRbacCatalog,
} from './mcp-permission-picker';
import styles from './platform-mcp-page.module.css';

type TokenScopeMode = 'role' | 'permissions' | 'all';

interface TokenRoleOption {
  id: string;
  roleId: string;
  slug: string;
  title: string;
  scope: string;
  permissions: string[];
}

interface TokenProfilesPayload {
  profiles?: Array<{ id: string; label: string; description?: string }>;
  roles?: TokenRoleOption[];
  catalog?: RawRbacCatalog;
}

function isManagedClient(client: ExternalMcpClient): client is ManagedExternalMcpClient {
  return client === 'claude' || client === 'codex' || client === 'gemini' || client === 'agy';
}

function pluralRule(count: number, locale: string): 'one' | 'few' | 'many' | 'other' {
  try {
    const rule = new Intl.PluralRules(locale === 'ru' ? 'ru' : 'en').select(count);
    if (rule === 'one' || rule === 'few' || rule === 'many') {
      return rule;
    }
    return 'other';
  } catch {
    return count === 1 ? 'one' : 'other';
  }
}

function formatPermissionCount(
  count: number,
  locale: string,
  t: ReturnType<typeof useLocale>['t'],
): string {
  const rule = pluralRule(count, locale);
  if (rule === 'one') {
    return t('admin.mcp.permCountOne', { count }, `${count} permission`);
  }
  if (rule === 'few') {
    return t('admin.mcp.permCountFew', { count }, `${count} permissions`);
  }
  return t('admin.mcp.permCountMany', { count }, `${count} permissions`);
}

function statusMeta(
  status: ExternalMcpClientConnectionStatus,
  t: ReturnType<typeof useLocale>['t'],
): { tone: 'success' | 'warning' | 'default' | 'error'; label: string } {
  switch (status) {
    case 'configured':
      return {
        tone: 'success',
        label: t('admin.mcp.cliStatusConfigured', undefined, 'Configured in CLI'),
      };
    case 'configured_needs_token':
      return {
        tone: 'warning',
        label: t('admin.mcp.cliStatusNeedsToken', undefined, 'Configured in CLI · token needed'),
      };
    case 'configured_drift':
      return {
        tone: 'warning',
        label: t('admin.mcp.cliStatusDrift', undefined, 'Outdated endpoint'),
      };
    case 'not_installed':
      return {
        tone: 'default',
        label: t('admin.mcp.cliStatusNotInstalled', undefined, 'CLI not found'),
      };
    default:
      return {
        tone: 'default',
        label: t('admin.mcp.cliStatusNotConfigured', undefined, 'Not connected'),
      };
  }
}

export interface ExternalMcpConnectPanelProps {
  projects: Array<{ id: string; name: string }>;
  projectsLoading?: boolean;
  projectId: string | null;
  onProjectChange?: (projectId: string) => void;
  builtinUrl: string | null;
  builtinLoading?: boolean;
  builtinError?: string | null;
  mcpAuthRequired: boolean;
  canMintTokens: boolean;
  securedMode?: boolean;
  platformSource?: PlatformDataSource;
  initialClient?: ExternalMcpClient;
  onFallbackCopy?: (payload: { label: string; text: string }) => void;
}

export function ExternalMcpConnectPanel({
  projects,
  projectsLoading = false,
  projectId,
  onProjectChange,
  builtinUrl,
  builtinLoading = false,
  builtinError = null,
  mcpAuthRequired,
  canMintTokens,
  securedMode = false,
  platformSource,
  initialClient = 'claude',
  onFallbackCopy,
}: ExternalMcpConnectPanelProps) {
  const { locale, t } = useLocale();
  const auth = useAuth();
  const dataSources = React.useContext(DataSourcesContext);
  const resolvedPlatformSource = platformSource ?? dataSources?.platform;
  const connectProject = projects.find((p) => p.id === projectId);

  const [selectedClient, setSelectedClient] = React.useState<ExternalMcpClient>(initialClient);
  React.useEffect(() => {
    setSelectedClient(initialClient);
  }, [initialClient]);

  const [tokenMode, setTokenMode] = React.useState<ExternalMcpTokenMode>('shared');
  const [tokenName, setTokenName] = React.useState('');
  const [tokenScopeMode, setTokenScopeMode] = React.useState<TokenScopeMode>('role');
  const [selectedRoleId, setSelectedRoleId] = React.useState('');
  const [selectedPermissions, setSelectedPermissions] = React.useState<string[]>([]);
  const [tokenRoles, setTokenRoles] = React.useState<TokenRoleOption[]>([]);
  const [rawCatalog, setRawCatalog] = React.useState<RawRbacCatalog | null>(null);
  const [catalogFromFallback, setCatalogFromFallback] = React.useState(false);
  const [catalogUnavailable, setCatalogUnavailable] = React.useState(false);
  const [mintingToken, setMintingToken] = React.useState(false);
  const [mintError, setMintError] = React.useState<string | null>(null);
  const [revealedToken, setRevealedToken] = React.useState<string | null>(null);
  const mintGenerationRef = React.useRef(0);

  const [pendingAction, setPendingAction] = React.useState<
    {
      kind: 'install' | 'remove';
      item: ExternalMcpClientStatusItem;
      projectId: string;
      tokenMode: ExternalMcpTokenMode;
    } | null
  >(null);
  const [cliActionError, setCliActionError] = React.useState<string | null>(null);
  const currentProfilesKey = `${tokenMode}:${tokenMode === 'isolated' ? (projectId ?? '') : 'all'}`;
  const [loadedProfilesKey, setLoadedProfilesKey] = React.useState<string | null>(null);

  const cliInspectEnabled = Boolean(
    !securedMode && projectId && resolvedPlatformSource?.getExternalMcpClients,
  );
  const clientsQuery = useExternalMcpClients(
    resolvedPlatformSource,
    projectId,
    tokenMode,
    cliInspectEnabled,
  );
  const installMutation = useInstallExternalMcpClient(resolvedPlatformSource);
  const removeMutation = useRemoveExternalMcpClient(resolvedPlatformSource);

  const activeClientStatus = React.useMemo(() => {
    if (!isManagedClient(selectedClient)) {
      return null;
    }
    return clientsQuery.data?.clients.find((c) => c.client === selectedClient) ?? null;
  }, [clientsQuery.data, selectedClient]);

  const activeSlotName = React.useMemo(() => {
    if (!projectId) {
      return 'kb-labs';
    }
    if (activeClientStatus?.slotName) {
      return activeClientStatus.slotName;
    }
    return buildExternalMcpSlotName(projectId, connectProject?.name);
  }, [activeClientStatus, projectId, connectProject?.name]);

  const activeEnvVarName = React.useMemo(() => {
    if (!projectId) {
      return 'KB_MCP_TOKEN';
    }
    if (activeClientStatus?.envVarName) {
      return activeClientStatus.envVarName;
    }
    return buildExternalMcpEnvVarName(projectId, connectProject?.name, tokenMode);
  }, [activeClientStatus, projectId, connectProject?.name, tokenMode]);

  const catalogPermissions: NormalizedPermissionOption[] = React.useMemo(() => {
    if (!rawCatalog) {
      return [];
    }
    const normalized = normalizeCatalogPermissions(rawCatalog, locale);
    if (catalogFromFallback && auth.status === 'authenticated') {
      return filterGrantablePermissions(normalized, auth.permissions);
    }
    return normalized;
  }, [rawCatalog, locale, catalogFromFallback, auth]);

  React.useEffect(() => {
    mintGenerationRef.current += 1;
    setMintingToken(false);
    setRevealedToken(null);
    setMintError(null);
    setCliActionError(null);
    setPendingAction(null);
  }, [projectId, tokenMode]);

  React.useEffect(() => {
    if (!canMintTokens) {
      return;
    }
    let cancelled = false;
    setLoadedProfilesKey(null);
    setTokenRoles([]);
    setSelectedRoleId('');
    setRawCatalog(null);
    setSelectedPermissions([]);
    setCatalogFromFallback(false);
    setCatalogUnavailable(false);
    const query = tokenMode === 'isolated' && projectId
      ? `?projectId=${encodeURIComponent(projectId)}`
      : '';
    void (async () => {
      let receivedCatalog = false;
      try {
        const profiles = await authClient.fetch<TokenProfilesPayload>(`/auth/token-profiles${query}`);
        if (cancelled) {
          return;
        }
        if (Array.isArray(profiles.roles)) {
          const roles = profiles.roles;
          setTokenRoles(roles);
          if (roles.length > 0) {
            const firstRoleId = roles[0]!.roleId || roles[0]!.id;
            setSelectedRoleId(firstRoleId);
          }
        }
        if (profiles.catalog) {
          receivedCatalog = true;
          setRawCatalog(profiles.catalog);
          setCatalogFromFallback(false);
          setCatalogUnavailable(false);
        }
        setLoadedProfilesKey(currentProfilesKey);
      } catch {
        // Optional in local setups lacking profiles endpoint.
      }
      if (!receivedCatalog && !cancelled) {
        try {
          const catalog = await authClient.fetch<RawRbacCatalog>('/v1/admin/rbac/catalog');
          if (!cancelled) {
            setRawCatalog(catalog);
            setCatalogFromFallback(true);
            setCatalogUnavailable(false);
            setLoadedProfilesKey(currentProfilesKey);
          }
        } catch {
          if (!cancelled) {
            setCatalogUnavailable(true);
          }
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [canMintTokens, projectId, tokenMode, currentProfilesKey]);

  React.useEffect(() => {
    const allowed = new Set(catalogPermissions.map((opt) => opt.value));
    setSelectedPermissions((prev) => {
      if (prev.length === 0) {
        return prev;
      }
      const pruned = prev.filter((perm) => allowed.has(perm));
      return pruned.length === prev.length ? prev : pruned;
    });
  }, [catalogPermissions]);

  const generated = builtinUrl
    ? generateExternalMcpConfig(selectedClient, builtinUrl, {
        authRequired: mcpAuthRequired,
        serverName: isManagedClient(selectedClient) ? activeSlotName : 'kb-labs',
        envVarName: activeEnvVarName,
      })
    : null;

  const isAlreadyConfigured =
    activeClientStatus?.status === 'configured'
    || activeClientStatus?.status === 'configured_needs_token';

  const profilesReady = loadedProfilesKey === currentProfilesKey;
  const canSubmitMint =
    Boolean(projectId)
    && (
      tokenScopeMode === 'all'
      || (profilesReady && tokenScopeMode === 'role' && Boolean(selectedRoleId))
      || (profilesReady && tokenScopeMode === 'permissions' && selectedPermissions.length > 0)
    );

  const handleMintToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!projectId || !canSubmitMint) {
      return;
    }
    const gen = ++mintGenerationRef.current;
    setMintingToken(true);
    setMintError(null);
    setRevealedToken(null);
    try {
      const body: Record<string, unknown> = {
        name: tokenName.trim() || t('admin.mcp.defaultTokenName', undefined, 'MCP token'),
        allowedProjectIds: tokenMode === 'isolated' ? [projectId] : null,
        purpose: 'mcp',
      };
      if (tokenScopeMode === 'role') {
        body.profile = `role:${selectedRoleId}`;
      } else if (tokenScopeMode === 'permissions') {
        body.allowedPermissions = selectedPermissions;
      } else {
        body.profile = 'all';
      }
      const created = await authClient.fetch<{ token: string }>('/auth/tokens', {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (mintGenerationRef.current === gen) {
        setRevealedToken(created.token);
      }
    } catch (err) {
      if (mintGenerationRef.current === gen) {
        setMintError(err instanceof Error ? err.message : t('admin.mcp.mintFailed', undefined, 'Failed to create token.'));
      }
    } finally {
      if (mintGenerationRef.current === gen) {
        setMintingToken(false);
      }
    }
  };

  const handleConfirmCliAction = async () => {
    if (!pendingAction) {
      return;
    }
    const { kind, item, projectId: targetProjectId, tokenMode: targetTokenMode } = pendingAction;
    setPendingAction(null);
    setCliActionError(null);
    try {
      if (kind === 'install') {
        const res = await installMutation.mutateAsync({
          projectId: targetProjectId,
          client: item.client,
          tokenMode: targetTokenMode,
        });
        if (res.client.status === 'configured' || res.client.status === 'configured_needs_token') {
          UIMessage.success(
            t('admin.mcp.cliInstallSuccess', { client: item.label }, `Connected KB Labs MCP in ${item.label}.`),
          );
        } else {
          const msg = res.client.configWarning
            ?? t(
              'admin.mcp.cliInstallIncomplete',
              { client: item.label, status: statusMeta(res.client.status, t).label },
              `Command ran for ${item.label}, but status is still ${statusMeta(res.client.status, t).label}.`,
            );
          setCliActionError(msg);
          UIMessage.warning(msg);
        }
      } else {
        const res = await removeMutation.mutateAsync({
          projectId: targetProjectId,
          client: item.client,
          tokenMode: targetTokenMode,
        });
        if (res.removed) {
          UIMessage.success(
            t('admin.mcp.cliRemoveSuccess', { client: item.label }, `Disconnected KB Labs MCP from ${item.label}.`),
          );
        } else {
          UIMessage.info(
            t('admin.mcp.cliAlreadyDisconnected', { client: item.label }, `Slot was already absent in ${item.label}.`),
          );
        }
      }
    } catch (err) {
      setCliActionError(
        err instanceof Error
          ? err.message
          : kind === 'install'
            ? t('admin.mcp.cliInstallError', { client: item.label }, `Failed to connect ${item.label}.`)
            : t('admin.mcp.cliRemoveError', { client: item.label }, `Failed to disconnect ${item.label}.`),
      );
    }
  };

  const showOneClickSection = !securedMode && isManagedClient(selectedClient) && Boolean(resolvedPlatformSource?.getExternalMcpClients);

  const manualSnippetsContent = generated ? (
    <>
      {generated.command && (
        <UICodeBlock
          title={t('admin.mcp.cliCommandLabel', undefined, 'CLI command')}
          language="bash"
          code={generated.command}
          defaultWrap
          wrappable={false}
          copyable
        />
      )}
      <UICodeBlock
        title={generated.configPathHint}
        language={generated.format}
        code={generated.config}
        defaultWrap
        maxHeight={220}
        wrappable={false}
        copyable
      />
    </>
  ) : null;

  return (
    <div className={styles.tabBody}>
      {(projects.length > 1 || builtinUrl) && (
        <div className={styles.connectTopBar}>
          {projects.length > 1 && onProjectChange && (
            <div className={styles.connectProjectSelect}>
              <UISelect
                id="mcp-connect-project"
                fullWidth
                aria-label={t('admin.mcp.connectProjectLabel', undefined, 'Project')}
                value={projectId ?? undefined}
                onChange={(value) => onProjectChange(String(value))}
                options={projects.map((p) => ({ value: p.id, label: p.name }))}
              />
            </div>
          )}
          {builtinUrl && (
            <div className={styles.endpointChip}>
              <span className={styles.endpointChipLabel}>
                {t('admin.mcp.endpointLabel', undefined, 'Endpoint')}
              </span>
              <code className={styles.endpointChipUrl}>{builtinUrl}</code>
              <UICopyButton
                value={builtinUrl}
                size="small"
                aria-label={t('admin.mcp.copyEndpointAria', undefined, 'Copy MCP endpoint URL')}
                onCopyError={() =>
                  onFallbackCopy?.({
                    label: t('admin.mcp.endpointLabel', undefined, 'MCP endpoint'),
                    text: builtinUrl,
                  })
                }
              />
            </div>
          )}
        </div>
      )}

      {!projectId ? (
        <section className={styles.panel}>
          {projectsLoading ? (
            <div className={styles.panelBody}>
              <UISkeletonList
                rows={3}
                trailing="action"
                bordered={false}
                label={t('admin.mcp.loadingProposals', undefined, 'Loading requests…')}
              />
            </div>
          ) : (
            <div className={styles.emptyState}>
              <UIEmptyState
                title={t('admin.mcp.selectProjectTitle', undefined, 'No projects available')}
                description={t(
                  'admin.mcp.selectProjectDescription',
                  undefined,
                  'Register a project to generate its external MCP endpoint and scoped access token.',
                )}
              />
            </div>
          )}
        </section>
      ) : !builtinUrl ? (
        <section className={styles.panel}>
          <div className={styles.panelBody}>
            {builtinLoading ? (
              <UISkeletonList
                rows={3}
                trailing="action"
                bordered={false}
                label={t('admin.mcp.loadingProposals', undefined, 'Loading requests…')}
              />
            ) : (
              <UIAlert
                variant="error"
                message={t('admin.mcp.connectEndpointUnavailableTitle', undefined, 'Could not load MCP endpoint')}
                description={
                  builtinError
                  ?? t(
                    'admin.mcp.connectEndpointUnavailableDesc',
                    undefined,
                    'Check that Gateway and Host are running, then retry.',
                  )
                }
              />
            )}
          </div>
        </section>
      ) : (
        <>
          <section className={styles.panel}>
            <div className={styles.panelHeader}>
              <div className={styles.panelTitleBlock}>
                <h2 className={styles.panelTitle}>
                  {t('admin.mcp.connectClientTitle', undefined, 'External coding agent setup')}
                </h2>
                <p className={styles.panelDesc}>
                  {t(
                    'admin.mcp.connectClientDesc',
                    { project: connectProject?.name ?? projectId },
                    `Connect an external client to ${connectProject?.name ?? projectId} using environment variable references instead of plaintext secrets.`,
                  )}
                </p>
              </div>
            </div>
            <div className={styles.panelBodyStack}>
              <div className={styles.segmentedScroll}>
                <UISegmented
                  aria-label={t('admin.mcp.clientAriaLabel', undefined, 'External MCP client')}
                  value={selectedClient}
                  onChange={(val) => setSelectedClient(val as ExternalMcpClient)}
                  options={EXTERNAL_MCP_CLIENTS.map((client) => ({
                    value: client.id,
                    label: client.label,
                  }))}
                />
              </div>

              {mcpAuthRequired && (
                <div className={styles.tokenModeRow}>
                  <span className={styles.tokenModeLabel}>
                    {t('admin.mcp.tokenModeLabel', undefined, 'Token variable scope')}
                  </span>
                  <div className={styles.segmentedScroll}>
                    <UISegmented
                      aria-label={t('admin.mcp.tokenModeLabel', undefined, 'Token variable scope')}
                      disabled={mintingToken}
                      value={tokenMode}
                      onChange={(val) => setTokenMode(val as ExternalMcpTokenMode)}
                      options={[
                        { value: 'shared', label: t('admin.mcp.tokenModeSharedShort', undefined, 'Shared (KB_MCP_TOKEN)') },
                        { value: 'isolated', label: t('admin.mcp.tokenModeIsolatedShort', undefined, 'This project') },
                      ]}
                    />
                  </div>
                </div>
              )}

              {showOneClickSection && (
                <>
                  {clientsQuery.isLoading ? (
                    <UISkeletonList
                      rows={1}
                      trailing="action"
                      bordered={false}
                      label={t('admin.mcp.cliStatusLoading', undefined, 'Checking local CLI status…')}
                    />
                  ) : clientsQuery.isError ? (
                    <UIAlert
                      variant="info"
                      message={t('admin.mcp.cliStatusUnavailable', undefined, 'Could not inspect local CLI status.')}
                      description={clientsQuery.error instanceof Error ? clientsQuery.error.message : undefined}
                    />
                  ) : activeClientStatus ? (
                    <div className={styles.cliStatusCard}>
                      <div className={styles.cliStatusMain}>
                        <UIStatusMark
                          tone={statusMeta(activeClientStatus.status, t).tone}
                          label={statusMeta(activeClientStatus.status, t).label}
                        />
                        <div className={styles.cliStatusMeta}>
                          {t(
                            'admin.mcp.cliConfigMeta',
                            { slot: activeClientStatus.matchedSlot ?? activeClientStatus.slotName, path: activeClientStatus.configPathHint },
                            `Slot ${activeClientStatus.matchedSlot ?? activeClientStatus.slotName} · ${activeClientStatus.configPathHint}`,
                          )}
                        </div>
                        {activeClientStatus.status === 'configured_needs_token' && (
                          <span className={styles.fieldHint}>
                            {t(
                              'admin.mcp.cliTokenMissingHint',
                              {
                                envVar: activeClientStatus.configuredEnvVar ?? activeClientStatus.envVarName,
                                client: activeClientStatus.label,
                              },
                              `Export ${activeClientStatus.configuredEnvVar ?? activeClientStatus.envVarName} in your shell before starting ${activeClientStatus.label}.`,
                            )}
                          </span>
                        )}
                        {activeClientStatus.configWarning && (
                          <span className={styles.fieldHint}>{activeClientStatus.configWarning}</span>
                        )}
                      </div>
                      {activeClientStatus.installed && projectId && (
                        <div className={styles.cliStatusActions}>
                          {activeClientStatus.status === 'not_configured' ? (
                            <UIButton
                              variant="primary"
                              loading={installMutation.isPending}
                              onClick={() => setPendingAction({ kind: 'install', item: activeClientStatus, projectId, tokenMode })}
                            >
                              {t('admin.mcp.cliConnectAction', { client: activeClientStatus.label }, `Connect in ${activeClientStatus.label}`)}
                            </UIButton>
                          ) : activeClientStatus.status === 'configured_drift' ? (
                            <>
                              <UIButton
                                variant="primary"
                                loading={installMutation.isPending}
                                onClick={() => setPendingAction({ kind: 'install', item: activeClientStatus, projectId, tokenMode })}
                              >
                                {t('admin.mcp.cliUpdateAction', undefined, 'Update setup')}
                              </UIButton>
                              <UIButton
                                variant="text"
                                className={styles.quietDangerBtn}
                                loading={removeMutation.isPending}
                                onClick={() => setPendingAction({ kind: 'remove', item: activeClientStatus, projectId, tokenMode })}
                              >
                                {t('admin.mcp.cliDisconnectAction', undefined, 'Disconnect')}
                              </UIButton>
                            </>
                          ) : (
                            <>
                              <UIButton
                                variant="default"
                                loading={installMutation.isPending}
                                onClick={() => setPendingAction({ kind: 'install', item: activeClientStatus, projectId, tokenMode })}
                              >
                                {t('admin.mcp.cliReconfigureAction', undefined, 'Reconfigure')}
                              </UIButton>
                              <UIButton
                                variant="text"
                                className={styles.quietDangerBtn}
                                loading={removeMutation.isPending}
                                onClick={() => setPendingAction({ kind: 'remove', item: activeClientStatus, projectId, tokenMode })}
                              >
                                {t('admin.mcp.cliDisconnectAction', undefined, 'Disconnect')}
                              </UIButton>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                  ) : null}

                  {cliActionError && <UIAlert variant="error" message={cliActionError} />}
                </>
              )}

              {generated && (
                isAlreadyConfigured ? (
                  <UIAccordion
                    items={[{
                      key: 'manual',
                      label: t('admin.mcp.cliManualAccordion', undefined, 'Manual command & config snippet'),
                      children: <div className={styles.proposalToolsBody}>{manualSnippetsContent}</div>,
                    }]}
                  />
                ) : (
                  manualSnippetsContent
                )
              )}
            </div>
          </section>

          <section className={styles.panel}>
            <div className={styles.panelHeader}>
              <div className={styles.panelTitleBlock}>
                <h2 className={styles.panelTitle}>
                  {tokenMode === 'isolated'
                    ? t('admin.mcp.mintTokenTitleIsolated', undefined, 'Project-isolated MCP token')
                    : t('admin.mcp.mintTokenTitleShared', undefined, 'Shared MCP token')}
                </h2>
                <p className={styles.panelDesc}>
                  {tokenMode === 'isolated'
                    ? t(
                        'admin.mcp.mintTokenDescIsolated',
                        { envVar: activeEnvVarName },
                        `Create a personal access token scoped strictly to this project. Export it as ${activeEnvVarName} in your shell — secrets are shown once and never stored.`,
                      )
                    : t(
                        'admin.mcp.mintTokenDescShared',
                        { envVar: activeEnvVarName },
                        `Create a personal access token usable across all of your projects. Export it as ${activeEnvVarName} in your shell — secrets are shown once and never stored.`,
                      )}{' '}
                  <Link to="/account/tokens" style={{ color: 'var(--text-primary)', textDecoration: 'underline' }}>
                    {t('admin.mcp.manageTokensLink', undefined, 'Manage API tokens')}
                  </Link>
                </p>
              </div>
            </div>
            <div className={styles.panelBody}>
              {!canMintTokens ? (
                <UIAlert
                  variant="info"
                  message={t(
                    'admin.mcp.mintUnavailable',
                    undefined,
                    'Sign in with a human account (not a delegated token) to mint a new MCP token.',
                  )}
                />
              ) : (
                <form className={styles.tokenForm} onSubmit={(e) => void handleMintToken(e)}>
                  <div className={styles.tokenTopGrid}>
                    <UIField label={t('admin.mcp.tokenNameLabel', undefined, 'Token name')} htmlFor="mcp-token-name">
                      <UIInput
                        id="mcp-token-name"
                        value={tokenName}
                        onChange={setTokenName}
                        placeholder={t('admin.mcp.tokenNamePlaceholder', undefined, 'e.g. Claude Code')}
                      />
                    </UIField>
                    <UIField label={t('admin.mcp.tokenScopeLabel', undefined, 'Permissions scope')}>
                      <div className={styles.segmentedScroll}>
                        <UISegmented
                          value={tokenScopeMode}
                          onChange={(value) => setTokenScopeMode(value as TokenScopeMode)}
                          options={[
                            { value: 'role', label: t('admin.mcp.scopeRole', undefined, 'By role') },
                            { value: 'permissions', label: t('admin.mcp.scopePermissions', undefined, 'Custom') },
                            { value: 'all', label: t('admin.mcp.scopeAll', undefined, 'Full access') },
                          ]}
                        />
                      </div>
                    </UIField>
                  </div>

                  {tokenScopeMode === 'role' && tokenRoles.length > 0 && (
                    <UIField label={t('admin.mcp.selectRoleLabel', undefined, 'Role')} htmlFor="mcp-token-role">
                      <UISelect
                        id="mcp-token-role"
                        fullWidth
                        value={selectedRoleId}
                        onChange={(value) => setSelectedRoleId(String(value))}
                        options={tokenRoles.map((role) => ({
                          value: role.roleId || role.id,
                          label: `${role.title || role.slug} · ${formatPermissionCount(role.permissions.length, locale, t)}`,
                        }))}
                      />
                    </UIField>
                  )}

                  {tokenScopeMode === 'permissions' && (
                    <UIField label={t('admin.mcp.selectPermissionsLabel', undefined, 'Allowed permissions')}>
                      {catalogUnavailable ? (
                        <UIAlert
                          variant="info"
                          message={t(
                            'admin.mcp.catalogUnavailable',
                            undefined,
                            'Individual permission selection is unavailable for this account. Choose a role instead.',
                          )}
                        />
                      ) : (
                        <McpPermissionPicker
                          options={catalogPermissions}
                          selected={selectedPermissions}
                          onChange={setSelectedPermissions}
                        />
                      )}
                    </UIField>
                  )}

                  {mintError && <UIAlert variant="error" message={mintError} />}

                  <div className={styles.tokenFooter}>
                    <span className={styles.tokenFooterHint}>
                      {tokenScopeMode === 'all'
                        ? t('admin.mcp.scopeAllHint', undefined, 'Token inherits all of your permissions in this project.')
                        : tokenScopeMode === 'permissions' && selectedPermissions.length === 0
                          ? t('admin.mcp.selectAtLeastOnePerm', undefined, 'Select at least one permission to continue.')
                          : ''}
                    </span>
                    <UIButton variant="primary" htmlType="submit" loading={mintingToken} disabled={!canSubmitMint}>
                      {t('admin.mcp.createToken', undefined, 'Create MCP token')}
                    </UIButton>
                  </div>

                  {revealedToken && (
                    <div className={styles.tokenRevealed}>
                      <UIAlert
                        variant="warning"
                        message={t('admin.mcp.tokenRevealedTitle', undefined, 'Copy this token now — it is shown only once')}
                      />
                      <UICodeBlock
                        title={activeEnvVarName}
                        language="bash"
                        code={`export ${activeEnvVarName}=${revealedToken}`}
                        defaultWrap
                        wrappable={false}
                        copyable
                      />
                      <div>
                        <UICopyButton
                          variant="default"
                          size="small"
                          value={revealedToken}
                          label={t('admin.mcp.copyToken', undefined, 'Copy token')}
                          onCopyError={() =>
                            onFallbackCopy?.({
                              label: activeEnvVarName,
                              text: revealedToken,
                            })
                          }
                        />
                      </div>
                    </div>
                  )}
                </form>
              )}
            </div>
          </section>
        </>
      )}

      <UIModal
        open={Boolean(pendingAction)}
        centered
        destroyOnHidden
        width={560}
        closable={!installMutation.isPending && !removeMutation.isPending}
        maskClosable={false}
        title={
          pendingAction?.kind === 'remove'
            ? t('admin.mcp.cliConfirmRemoveTitle', { client: pendingAction.item.label }, `Disconnect KB Labs MCP from ${pendingAction.item.label}?`)
            : pendingAction?.item.status === 'configured_drift'
              ? t('admin.mcp.cliConfirmUpdateTitle', { client: pendingAction.item.label }, `Update KB Labs MCP in ${pendingAction.item.label}?`)
              : t('admin.mcp.cliConfirmInstallTitle', { client: pendingAction?.item.label ?? '' }, `Connect KB Labs MCP in ${pendingAction?.item.label ?? ''}?`)
        }
        onCancel={() => {
          if (!installMutation.isPending && !removeMutation.isPending) {
            setPendingAction(null);
          }
        }}
        footer={
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <UIButton
              disabled={installMutation.isPending || removeMutation.isPending}
              onClick={() => setPendingAction(null)}
            >
              {t('admin.platform.cancel', undefined, 'Cancel')}
            </UIButton>
            <UIButton
              variant="primary"
              danger={pendingAction?.kind === 'remove'}
              loading={installMutation.isPending || removeMutation.isPending}
              onClick={() => void handleConfirmCliAction()}
            >
              {pendingAction?.kind === 'remove'
                ? t('admin.mcp.cliConfirmRemoveButton', undefined, 'Disconnect')
                : t('admin.mcp.cliConfirmInstallButton', undefined, 'Run & connect')}
            </UIButton>
          </div>
        }
      >
        {pendingAction && (
          <div className={styles.confirmModalBody}>
            <p className={styles.confirmModalHint}>
              {pendingAction.kind === 'remove'
                ? t(
                    'admin.mcp.cliConfirmRemoveDesc',
                    { slot: pendingAction.item.matchedSlot ?? pendingAction.item.slotName, path: pendingAction.item.configPathHint },
                    `KB Labs Host will remove only slot ${pendingAction.item.matchedSlot ?? pendingAction.item.slotName} from ${pendingAction.item.configPathHint}. Other projects stay untouched.`,
                  )
                : t(
                    'admin.mcp.cliConfirmInstallDesc',
                    { path: pendingAction.item.configPathHint, envVar: pendingAction.item.envVarName },
                    `KB Labs Host will run this command locally to update ${pendingAction.item.configPathHint}. Only the ${pendingAction.item.envVarName} variable reference is written — never a plaintext token.`,
                  )}
            </p>
            <UICodeBlock
              title={pendingAction.item.configPathHint}
              language="bash"
              code={
                pendingAction.kind === 'remove'
                  ? pendingAction.item.removeCommandPreview
                  : pendingAction.item.installCommandPreview
              }
              defaultWrap
              wrappable={false}
              copyable
            />
          </div>
        )}
      </UIModal>
    </div>
  );
}
