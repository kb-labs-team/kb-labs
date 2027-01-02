/**
 * @module @kb-labs/studio-app/pages/account-connections-page
 *
 * Personal user-scoped additive MCP connections page (ADR-0068 / S-430.4):
 *   - Strictly private to `(tenantId, projectId, userId)`.
 *   - Never shadows platform or project server IDs (surfaces `409` clearly).
 *   - Honors `mcpPolicy.allowUserMcpServers` (shows calm explanation when off).
 *   - Uses `${KB_MCP_*}` secret references only; confirmed discovery testing.
 */

import * as React from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  UIAccordion,
  UIAlert,
  UIButton,
  UICheckbox,
  UIConfirmModal,
  UIDrawer,
  UIEmptyState,
  UIField,
  UIInput,
  UIInputTextArea,
  UIMessage,
  UIModal,
  UIPage,
  UIPageHeader,
  UISelect,
  UISkeletonList,
  UIStatusMark,
  UISwitch,
  UITabs,
  UITag,
} from '@kb-labs/studio-ui-kit';
import {
  useDisconnectMcpOAuth,
  usePlatformMcpServers,
  useProjects,
  useRemovePlatformMcpServer,
  useSavePlatformMcpServer,
  useStartMcpOAuth,
  useTestPlatformMcpServer,
  type PlatformMcpDiscovery,
  type PlatformMcpServerConfig,
} from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useAuth } from '@/auth/auth-provider';
import { getStudioAccess } from '@/auth/studio-access';
import { EXTERNAL_MCP_CLIENTS, type ExternalMcpClient } from '@/modules/admin/external-mcp-config';
import { ExternalMcpConnectPanel } from '@/modules/admin/external-mcp-connect-panel';
import { McpJsonImportDrawer } from '@/modules/plugins/components/mcp-json-import-drawer';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import styles from './account-connections-page.module.css';

const TOOLS_PAGE_SIZE = 20;

function toBaseServerConfig(server: PlatformMcpServerConfig): PlatformMcpServerConfig {
  const { id, name, transport, command, args, url, auth, catalogId, description, enabled, allowedTools } = server;
  return {
    id,
    name,
    transport,
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined ? { args: [...args] } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(auth !== undefined ? { auth: { ...auth } } : {}),
    ...(catalogId !== undefined ? { catalogId } : {}),
    ...(description !== undefined ? { description } : {}),
    enabled,
    allowedTools: [...allowedTools],
  };
}

function isPolicyDisabledError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const message = err instanceof Error ? err.message : String((err as { message?: unknown }).message ?? '');
  return /disabled by platform policy|allowUserMcpServers/i.test(message);
}

function emptyDraft(securedMode: boolean): PlatformMcpServerConfig {
  return {
    id: '',
    name: '',
    transport: securedMode ? 'http' : 'stdio',
    ...(securedMode ? { url: '' } : { command: '' }),
    enabled: true,
    allowedTools: [],
  };
}

export function AccountConnectionsPage() {
  const { t } = useLocale();
  const auth = useAuth();
  const userScopeKey = auth.user ? `${auth.user.tenantId ?? ''}:${auth.user.userId ?? ''}` : 'anon';
  const sources = useDataSources();
  const { projectId } = useProjectContext();
  const projectsQuery = useProjects(sources.projects);
  const projects = React.useMemo(() => projectsQuery.data ?? [], [projectsQuery.data]);
  const currentProject = projects.find((p) => p.id === projectId);
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab: 'servers' | 'connect' = searchParams.get('tab') === 'connect' ? 'connect' : 'servers';
  const rawClientParam = searchParams.get('client');
  const initialClient: ExternalMcpClient = EXTERNAL_MCP_CLIENTS.some((c) => c.id === rawClientParam)
    ? (rawClientParam as ExternalMcpClient)
    : 'claude';
  const [connectProjectId, setConnectProjectId] = React.useState<string | null>(null);
  const effectiveConnectProjectId = connectProjectId ?? projectId ?? projects[0]?.id ?? null;
  const [fallbackCopy, setFallbackCopy] = React.useState<{ label: string; text: string } | null>(null);
  const mcpQuery = usePlatformMcpServers(sources.platform, 'user', projectId, userScopeKey);
  const saveMutation = useSavePlatformMcpServer(sources.platform);
  const removeMutation = useRemovePlatformMcpServer(sources.platform);
  const testMutation = useTestPlatformMcpServer(sources.platform);
  const startOAuthMutation = useStartMcpOAuth(sources.platform);
  const disconnectOAuthMutation = useDisconnectMcpOAuth(sources.platform);
  const [importOpen, setImportOpen] = React.useState(false);

  React.useEffect(() => {
    const oauthResult = searchParams.get('oauth');
    if (!oauthResult) {
      return;
    }
    const serverId = searchParams.get('serverId') ?? '';
    const reason = searchParams.get('reason') ?? '';
    if (oauthResult === 'connected') {
      UIMessage.success(
        t('admin.mcp.oauthConnectedToast', { name: serverId || 'MCP' }, `Connected ${serverId || 'MCP'} via OAuth 2.1.`),
      );
    } else if (oauthResult === 'error') {
      UIMessage.error(
        t('admin.mcp.oauthErrorToast', { reason: reason || 'failed' }, `OAuth authorization failed (${reason || 'failed'}).`),
      );
    }
    const next = new URLSearchParams(searchParams);
    next.delete('oauth');
    next.delete('serverId');
    next.delete('grantKind');
    next.delete('reason');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams, t]);

  const snapshot = mcpQuery.data;
  const oauthStatusMap = snapshot?.oauthStatus ?? {};
  const securedMode = snapshot?.securedMode ?? false;
  const policyDisabledByError = mcpQuery.isError && isPolicyDisabledError(mcpQuery.error);
  const policyAllowed = !policyDisabledByError && snapshot?.mcpPolicy?.allowUserMcpServers !== false;
  const sharedServerIds = snapshot?.sharedServerIds ?? [];
  const servers = snapshot?.servers ?? [];

  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [draft, setDraft] = React.useState<PlatformMcpServerConfig>(() => emptyDraft(false));
  const [argsText, setArgsText] = React.useState('');
  const [formError, setFormError] = React.useState<string | null>(null);

  const [confirmTestOpen, setConfirmTestOpen] = React.useState(false);
  const [pendingTestConfig, setPendingTestConfig] = React.useState<PlatformMcpServerConfig | null>(null);
  const [discovery, setDiscovery] = React.useState<PlatformMcpDiscovery | null>(null);
  const [discoveryError, setDiscoveryError] = React.useState<string | null>(null);
  const [toolFilter, setToolFilter] = React.useState('');
  const [toolPage, setToolPage] = React.useState(1);

  const [removeTarget, setRemoveTarget] = React.useState<PlatformMcpServerConfig | null>(null);

  const openNewServer = () => {
    setDraft(emptyDraft(securedMode));
    setArgsText('');
    setDiscovery(null);
    setDiscoveryError(null);
    setFormError(null);
    setToolFilter('');
    setToolPage(1);
    setDrawerOpen(true);
  };

  const openEditServer = (server: PlatformMcpServerConfig) => {
    const clean = toBaseServerConfig(server);
    setDraft(clean);
    setArgsText((clean.args ?? []).join('\n'));
    setDiscovery(null);
    setDiscoveryError(null);
    setFormError(null);
    setToolFilter('');
    setToolPage(1);
    setDrawerOpen(true);
  };

  const buildConfigFromDraft = (): PlatformMcpServerConfig | null => {
    const name = draft.name.trim();
    const id = draft.id.trim() || name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    if (!id || !name) {
      setFormError(t('settings.connections.requiredFields', undefined, 'Provide a server name and valid ID.'));
      return null;
    }
    if (sharedServerIds.includes(id)) {
      setFormError(
        t(
          'settings.connections.conflictError',
          undefined,
          'A platform or project MCP server already uses this ID. Choose a unique personal server ID.',
        ),
      );
      return null;
    }
    if (draft.transport === 'stdio') {
      const command = draft.command?.trim() ?? '';
      if (!command) {
        setFormError(t('settings.connections.commandRequired', undefined, 'Provide a command for stdio transport.'));
        return null;
      }
      const args = argsText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      return {
        id,
        name,
        transport: 'stdio',
        command,
        ...(args.length > 0 ? { args } : {}),
        enabled: draft.enabled,
        allowedTools: draft.allowedTools,
      };
    }
    const url = draft.url?.trim() ?? '';
    if (!url) {
      setFormError(t('settings.connections.urlRequired', undefined, 'Provide an HTTP(S) URL for this transport.'));
      return null;
    }
    return {
      id,
      name,
      transport: draft.transport,
      url,
      ...(draft.auth?.type === 'oauth'
        ? { auth: { ...draft.auth, type: 'oauth' as const, credentialMode: 'per-user' as const } }
        : {}),
      enabled: draft.enabled,
      allowedTools: draft.allowedTools,
    };
  };

  const handleRequestTest = () => {
    setFormError(null);
    const config = buildConfigFromDraft();
    if (!config) {
      return;
    }
    setPendingTestConfig(config);
    setConfirmTestOpen(true);
  };

  const handleConfirmTest = async () => {
    setConfirmTestOpen(false);
    if (!pendingTestConfig || !projectId) {
      return;
    }
    setDiscoveryError(null);
    try {
      const res = await testMutation.mutateAsync({
        scope: 'user',
        projectId,
        config: pendingTestConfig,
      });
      setDiscovery(res.discovery);
      setToolPage(1);
    } catch (err) {
      setDiscovery(null);
      setDiscoveryError(
        err instanceof Error ? err.message : t('settings.connections.testFailed', undefined, 'Connection failed'),
      );
    }
  };

  const handleSave = async () => {
    setFormError(null);
    if (!projectId) {
      return;
    }
    const config = buildConfigFromDraft();
    if (!config) {
      return;
    }
    try {
      await saveMutation.mutateAsync({
        scope: 'user',
        projectId,
        config,
      });
      UIMessage.success(
        t('settings.connections.savedToast', { name: config.name }, `Saved personal server ${config.name}.`),
      );
      setDrawerOpen(false);
    } catch (err) {
      const message = err instanceof Error ? err.message : t('settings.connections.saveFailed', undefined, 'Failed to save personal server.');
      setFormError(message);
    }
  };

  const handleToggleEnabled = async (server: PlatformMcpServerConfig) => {
    if (!projectId) {
      return;
    }
    try {
      const clean = toBaseServerConfig(server);
      await saveMutation.mutateAsync({
        scope: 'user',
        projectId,
        config: { ...clean, enabled: !clean.enabled },
      });
    } catch (err) {
      UIMessage.error(
        err instanceof Error ? err.message : t('settings.connections.saveFailed', undefined, 'Failed to save personal server.'),
      );
    }
  };

  const handleConfirmRemove = async () => {
    if (!removeTarget || !projectId) {
      return;
    }
    const target = removeTarget;
    setRemoveTarget(null);
    try {
      await removeMutation.mutateAsync({
        scope: 'user',
        projectId,
        id: target.id,
      });
      UIMessage.success(
        t('settings.connections.removedToast', { name: target.name }, `Removed personal server ${target.name}.`),
      );
    } catch (err) {
      UIMessage.error(
        err instanceof Error ? err.message : t('settings.connections.removeFailed', undefined, 'Failed to remove personal server.'),
      );
    }
  };

  const filteredTools = React.useMemo(() => {
    if (!discovery) {
      return [];
    }
    const q = toolFilter.trim().toLowerCase();
    if (!q) {
      return discovery.tools;
    }
    return discovery.tools.filter(
      (tool) =>
        tool.name.toLowerCase().includes(q)
        || (tool.description?.toLowerCase().includes(q) ?? false),
    );
  }, [discovery, toolFilter]);

  const totalToolPages = Math.max(1, Math.ceil(filteredTools.length / TOOLS_PAGE_SIZE));
  const currentToolPage = Math.min(toolPage, totalToolPages);
  const visibleTools = filteredTools.slice(
    (currentToolPage - 1) * TOOLS_PAGE_SIZE,
    currentToolPage * TOOLS_PAGE_SIZE,
  );

  const toggleAllowedTool = (toolName: string, checked: boolean) => {
    setDraft((prev) => ({
      ...prev,
      allowedTools: checked
        ? [...new Set([...prev.allowedTools, toolName])]
        : prev.allowedTools.filter((item) => item !== toolName),
    }));
  };

  const handleStartOAuth = async (server: PlatformMcpServerConfig) => {
    if (!projectId) {
      return;
    }
    try {
      const started = await startOAuthMutation.mutateAsync({
        scope: 'user',
        projectId,
        serverId: server.id,
        grantKind: 'per-user',
        returnPath: '/account/connections',
      });
      window.location.assign(started.authorizationUrl);
    } catch (err) {
      UIMessage.error(err instanceof Error ? err.message : t('admin.mcp.oauthStartFailed', undefined, 'Failed to start OAuth authorization.'));
    }
  };

  const handleDisconnectOAuth = async (server: PlatformMcpServerConfig) => {
    if (!projectId) {
      return;
    }
    try {
      await disconnectOAuthMutation.mutateAsync({
        scope: 'user',
        projectId,
        serverId: server.id,
        grantKind: 'per-user',
      });
      UIMessage.success(t('admin.mcp.oauthDisconnectedToast', { name: server.name }, `Disconnected ${server.name}.`));
    } catch (err) {
      UIMessage.error(err instanceof Error ? err.message : t('admin.mcp.oauthDisconnectFailed', undefined, 'Failed to disconnect OAuth grant.'));
    }
  };

  const handleTabChange = (key: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', key === 'connect' ? 'connect' : 'servers');
    setSearchParams(next, { replace: true });
  };

  const connectBuiltinUrl = effectiveConnectProjectId
    ? (effectiveConnectProjectId === projectId && snapshot?.builtin?.url
        ? snapshot.builtin.url
        : `${typeof window !== 'undefined' ? window.location.origin : ''}/api/v1/projects/${encodeURIComponent(effectiveConnectProjectId)}/mcp`)
    : null;
  const access = React.useMemo(() => getStudioAccess(auth), [auth]);
  const connectCanMintTokens =
    snapshot?.canMintTokens
    ?? Boolean(access.canManageApiTokens);

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title={t('settings.connections.title', undefined, 'My connections')}
        description={t(
          'settings.connections.description',
          undefined,
          'Manage your personal MCP servers for the active project or connect external CLI agents to KB Labs MCP.',
        )}
        actions={
          activeTab === 'servers' && projectId && policyAllowed ? (
            <div className={styles.headerActions}>
              <UIButton onClick={() => setImportOpen(true)}>
                {t('admin.mcp.importButton', undefined, 'Import mcp.json')}
              </UIButton>
              <UIButton variant="primary" onClick={openNewServer}>
                {t('settings.connections.addServer', undefined, 'Add personal server')}
              </UIButton>
            </div>
          ) : undefined
        }
        tabs={
          <UITabs
            activeKey={activeTab}
            onChange={handleTabChange}
            items={[
              { key: 'servers', label: t('settings.connections.tabServers', undefined, 'My MCP servers') },
              { key: 'connect', label: t('settings.connections.tabConnect', undefined, 'Connect external agent') },
            ]}
          />
        }
      />

      {activeTab === 'connect' ? (
        <ExternalMcpConnectPanel
          projects={projects.map((p) => ({ id: p.id, name: p.name }))}
          projectsLoading={projectsQuery.isLoading}
          projectId={effectiveConnectProjectId}
          onProjectChange={(nextId) => setConnectProjectId(nextId)}
          builtinUrl={connectBuiltinUrl}
          builtinLoading={effectiveConnectProjectId === projectId && mcpQuery.isLoading}
          mcpAuthRequired={snapshot?.mcpAuthRequired ?? true}
          canMintTokens={connectCanMintTokens}
          securedMode={securedMode}
          initialClient={initialClient}
          onFallbackCopy={setFallbackCopy}
        />
      ) : !projectId ? (
        <section className={styles.panel}>
          <div className={styles.emptyState}>
            <UIEmptyState
              title={t('settings.connections.selectProjectTitle', undefined, 'Select a project')}
              description={t(
                'settings.connections.selectProjectDescription',
                undefined,
                'Choose an active project from the switcher to manage your personal MCP connections for it.',
              )}
            />
          </div>
        </section>
      ) : mcpQuery.isLoading ? (
        <section className={styles.panel}>
          <div className={styles.panelBody}>
            <UISkeletonList rows={3} avatar="square" trailing="action" bordered={false} />
          </div>
        </section>
      ) : policyDisabledByError || !policyAllowed ? (
        <UIAlert
          variant="info"
          message={t('settings.connections.policyDisabledTitle', undefined, 'Personal MCP connections are disabled')}
          description={t(
            'settings.connections.policyDisabledDescription',
            undefined,
            'Your platform administrator has disabled user-scoped MCP servers in platform policy. Shared platform and project servers remain available.',
          )}
        />
      ) : mcpQuery.isError ? (
        <section className={styles.panel}>
          <div className={styles.panelBody}>
            <UIAlert
              variant="error"
              message={t('settings.connections.loadError', undefined, 'Failed to load personal connections')}
              description={mcpQuery.error instanceof Error ? mcpQuery.error.message : undefined}
            />
          </div>
        </section>
      ) : (
        <>
          <section className={styles.panel}>
            {servers.length === 0 ? (
              <div className={styles.emptyState}>
                <UIEmptyState
                  title={t('settings.connections.emptyTitle', undefined, 'No personal MCP servers')}
                  description={t(
                    'settings.connections.emptyDescription',
                    undefined,
                    'Add a personal HTTP/SSE or local stdio MCP server to use additional tools under your account.',
                  )}
                />
              </div>
            ) : (
              <ul className={styles.list}>
                {servers.map((server) => (
                  <li key={server.id} className={styles.row}>
                    <div className={styles.rowMain}>
                      <div className={styles.rowTitleLine}>
                        <span className={styles.rowName}>{server.name}</span>
                        <UITag>{server.transport.toUpperCase()}</UITag>
                        <UIStatusMark
                          tone={server.enabled ? 'success' : 'default'}
                          label={
                            server.enabled
                              ? t('settings.connections.statusEnabled', undefined, 'Enabled')
                              : t('settings.connections.statusDisabled', undefined, 'Disabled')
                          }
                        />
                      </div>
                      <div className={styles.rowMeta}>
                        <span className={styles.rowId}>{server.id}</span>
                        <span>·</span>
                        <span>
                          {server.allowedTools.length === 1
                            ? t('settings.connections.allowedToolCountOne', { count: 1 }, '1 allowed tool')
                            : server.allowedTools.length > 1
                              ? t('settings.connections.allowedToolCount', { count: server.allowedTools.length }, `${server.allowedTools.length} allowed tools`)
                              : t('settings.connections.noToolsSelected', undefined, 'No tools allowed')}
                        </span>
                      </div>
                    </div>
                    <div className={styles.rowActions}>
                      {server.auth?.type === 'oauth' && (
                        oauthStatusMap[server.id]?.personal?.connected ? (
                          <UIButton
                            variant="text"
                            size="small"
                            loading={disconnectOAuthMutation.isPending}
                            onClick={() => void handleDisconnectOAuth(server)}
                          >
                            {t('admin.mcp.oauthDisconnect', undefined, 'Disconnect')}
                          </UIButton>
                        ) : (
                          <UIButton
                            variant="default"
                            size="small"
                            loading={startOAuthMutation.isPending}
                            onClick={() => void handleStartOAuth(server)}
                          >
                            {t('admin.mcp.oauthAuthorize', undefined, 'Authorize')}
                          </UIButton>
                        )
                      )}
                      <UIButton variant="text" size="small" onClick={() => openEditServer(server)}>
                        {t('settings.connections.edit', undefined, 'Edit')}
                      </UIButton>
                      <UIButton variant="text" size="small" onClick={() => void handleToggleEnabled(server)}>
                        {server.enabled
                          ? t('settings.connections.disable', undefined, 'Disable')
                          : t('settings.connections.enable', undefined, 'Enable')}
                      </UIButton>
                      <UIButton
                        variant="text"
                        size="small"
                        className={styles.quietDangerBtn}
                        onClick={() => setRemoveTarget(server)}
                      >
                        {t('settings.connections.remove', undefined, 'Remove')}
                      </UIButton>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {sharedServerIds.length > 0 && (
            <UIAccordion
              className={styles.reservedDetails}
              items={[{
                key: 'reserved',
                label: t('admin.mcp.reservedIdsToggle', { count: sharedServerIds.length }, `Reserved shared server IDs (${sharedServerIds.length})`),
                children: (
                  <p className={styles.reservedNote}>
                    {t(
                      'settings.connections.reservedIdsLabel',
                      { ids: sharedServerIds.join(', ') },
                      `Reserved shared IDs (cannot be overridden): ${sharedServerIds.join(', ')}`,
                    )}
                  </p>
                ),
              }]}
            />
          )}
        </>
      )}

      <UIDrawer
        open={drawerOpen}
        title={
          draft.id
            ? t('settings.connections.editServerTitle', { name: draft.name || draft.id }, `Edit ${draft.name || draft.id}`)
            : t('settings.connections.addServerTitle', undefined, 'Add personal MCP server')
        }
        onClose={() => setDrawerOpen(false)}
        width={520}
        footer={
          <div className={styles.drawerFooter}>
            <UIButton variant="default" onClick={handleRequestTest} loading={testMutation.isPending}>
              {t('settings.connections.testConnection', undefined, 'Test connection')}
            </UIButton>
            <div className={styles.drawerFooterGroup}>
              <UIButton variant="default" onClick={() => setDrawerOpen(false)}>
                {t('common.cancel', undefined, 'Cancel')}
              </UIButton>
              <UIButton variant="primary" onClick={() => void handleSave()} loading={saveMutation.isPending}>
                {t('settings.connections.saveServer', undefined, 'Save server')}
              </UIButton>
            </div>
          </div>
        }
      >
        <div className={styles.drawerBody}>
          {formError && <UIAlert variant="error" message={formError} />}

          <div className={styles.switchRow}>
            <span className={styles.switchLabel}>{t('settings.connections.enabledLabel', undefined, 'Enabled')}</span>
            <UISwitch
              checked={draft.enabled}
              onChange={(checked: boolean) => setDraft((prev) => ({ ...prev, enabled: checked }))}
            />
          </div>

          <UIField label={t('settings.connections.serverNameLabel', undefined, 'Server name')} htmlFor="conn-name">
            <UIInput
              id="conn-name"
              value={draft.name}
              onChange={(value: string) => setDraft((prev) => ({ ...prev, name: value }))}
              placeholder="My Notion"
            />
          </UIField>

          <UIField label={t('settings.connections.serverIdLabel', undefined, 'Server ID')} htmlFor="conn-id">
            <UIInput
              id="conn-id"
              value={draft.id}
              onChange={(value: string) => setDraft((prev) => ({ ...prev, id: value }))}
              placeholder="my-notion"
            />
          </UIField>

          <UIField label={t('settings.connections.transportLabel', undefined, 'Transport')} htmlFor="conn-transport">
            <UISelect
              id="conn-transport"
              fullWidth
              value={draft.transport}
              onChange={(value) => setDraft((prev) => ({ ...prev, transport: value as PlatformMcpServerConfig['transport'] }))}
              options={[
                ...(securedMode ? [] : [{ value: 'stdio', label: 'stdio' }]),
                { value: 'http', label: 'HTTP' },
                { value: 'sse', label: 'SSE' },
              ]}
            />
          </UIField>

          {draft.transport === 'stdio' ? (
            <>
              <UIField label={t('settings.connections.commandLabel', undefined, 'Command')} htmlFor="conn-command">
                <UIInput
                  id="conn-command"
                  value={draft.command ?? ''}
                  onChange={(value: string) => setDraft((prev) => ({ ...prev, command: value }))}
                  placeholder="npx"
                />
              </UIField>
              <UIField label={t('settings.connections.argsLabel', undefined, 'Arguments (one per line)')} htmlFor="conn-args">
                <UIInputTextArea
                  id="conn-args"
                  rows={3}
                  value={argsText}
                  onChange={(e) => setArgsText(e.target.value)}
                />
              </UIField>
            </>
          ) : (
            <>
              <UIField label={t('settings.connections.urlLabel', undefined, 'Endpoint URL')} htmlFor="conn-url">
                <UIInput
                  id="conn-url"
                  value={draft.url ?? ''}
                  onChange={(value: string) => setDraft((prev) => ({ ...prev, url: value }))}
                  placeholder="https://mcp.example.com/mcp"
                />
              </UIField>
              <UIField label={t('admin.mcp.authTypeLabel', undefined, 'Authentication')} htmlFor="conn-auth-type">
                <UISelect
                  id="conn-auth-type"
                  fullWidth
                  value={draft.auth?.type ?? 'none'}
                  onChange={(value) =>
                    setDraft((prev) => ({
                      ...prev,
                      auth: value === 'oauth' ? { type: 'oauth', credentialMode: 'per-user' } : { type: 'none' },
                    }))
                  }
                  options={[
                    { value: 'none', label: t('admin.mcp.authNone', undefined, 'None') },
                    { value: 'oauth', label: 'OAuth 2.1' },
                  ]}
                />
              </UIField>
            </>
          )}

          <p className={styles.fieldHint}>
            {t(
              'settings.connections.hostSecretsDisallowed',
              undefined,
              'Personal connections cannot reference host environment variables or header secret refs.',
            )}
          </p>

          {discoveryError && <UIAlert variant="error" message={discoveryError} />}

          {discovery && (
            <div className={styles.discoveryBox}>
              <div className={styles.discoveryHeader}>
                <UIStatusMark tone="success" label={t('settings.connections.connected', undefined, 'Connected')} />
                <span className={styles.discoveryStats}>
                  {t(
                    'settings.connections.discoveryStats',
                    {
                      selected: draft.allowedTools.length,
                      total: discovery.tools.length,
                      tokens: discovery.definitionTokens,
                    },
                    `${draft.allowedTools.length} / ${discovery.tools.length} selected · ~${discovery.definitionTokens} tokens`,
                  )}
                </span>
              </div>
              <UIInput
                value={toolFilter}
                onChange={(value: string) => {
                  setToolFilter(value);
                  setToolPage(1);
                }}
                placeholder={t('settings.connections.filterToolsPlaceholder', undefined, 'Filter discovered tools…')}
              />
              <ul className={styles.toolList}>
                {visibleTools.map((tool) => (
                  <li key={tool.name} className={styles.toolItem}>
                    <UICheckbox
                      checked={draft.allowedTools.includes(tool.name)}
                      onChange={(checked: boolean) => toggleAllowedTool(tool.name, checked)}
                    >
                      {tool.name}
                    </UICheckbox>
                    {tool.description && <div className={styles.toolDesc}>{tool.description}</div>}
                  </li>
                ))}
              </ul>
              {totalToolPages > 1 && (
                <div className={styles.pagination}>
                  <UIButton
                    size="small"
                    variant="default"
                    disabled={currentToolPage <= 1}
                    onClick={() => setToolPage((p) => Math.max(1, p - 1))}
                  >
                    {t('settings.connections.prevPage', undefined, 'Previous')}
                  </UIButton>
                  <span>
                    {currentToolPage} / {totalToolPages}
                  </span>
                  <UIButton
                    size="small"
                    variant="default"
                    disabled={currentToolPage >= totalToolPages}
                    onClick={() => setToolPage((p) => Math.min(totalToolPages, p + 1))}
                  >
                    {t('settings.connections.nextPage', undefined, 'Next')}
                  </UIButton>
                </div>
              )}
            </div>
          )}
        </div>
      </UIDrawer>

      <UIConfirmModal
        open={confirmTestOpen}
        title={t('settings.connections.confirmTestTitle', undefined, 'Test this personal MCP connection?')}
        description={t(
          'settings.connections.confirmTestDesc',
          undefined,
          'Testing will connect to the configured endpoint (or launch the local command) to list available tools. Draft settings are not saved.',
        )}
        confirmLabel={t('settings.connections.confirmConnection', undefined, 'Confirm connection')}
        cancelLabel={t('common.cancel', undefined, 'Cancel')}
        onConfirm={() => void handleConfirmTest()}
        onCancel={() => setConfirmTestOpen(false)}
      />

      <UIConfirmModal
        open={removeTarget !== null}
        danger
        title={t(
          'settings.connections.removeConfirmTitle',
          { name: removeTarget?.name ?? '' },
          `Remove personal server "${removeTarget?.name ?? ''}"?`,
        )}
        description={t(
          'settings.connections.removeConfirmDesc',
          undefined,
          'This removes the personal MCP server from your account for this project.',
        )}
        confirmLabel={t('settings.connections.remove', undefined, 'Remove')}
        cancelLabel={t('common.cancel', undefined, 'Cancel')}
        onConfirm={() => void handleConfirmRemove()}
        onCancel={() => setRemoveTarget(null)}
      />
      <McpJsonImportDrawer
        open={importOpen}
        scope="user"
        projectId={projectId}
        onClose={() => setImportOpen(false)}
      />
      <UIModal
        open={Boolean(fallbackCopy)}
        title={fallbackCopy?.label ?? ''}
        onCancel={() => setFallbackCopy(null)}
        footer={
          <UIButton variant="primary" onClick={() => setFallbackCopy(null)}>
            {t('common.close', undefined, 'Close')}
          </UIButton>
        }
      >
        {fallbackCopy && (
          <UIInputTextArea
            readOnly
            autoSize={{ minRows: 2, maxRows: 6 }}
            value={fallbackCopy.text}
            aria-label={fallbackCopy.label}
          />
        )}
      </UIModal>
    </UIPage>
  );
}
