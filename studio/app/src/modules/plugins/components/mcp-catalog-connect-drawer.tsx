/**
 * @module @kb-labs/studio-app/modules/plugins/components/mcp-catalog-connect-drawer
 *
 * 1-click Marketplace MCP Server connect / request drawer (ADR-0069 / S-436).
 * Reuses existing RBAC (`platform-settings:write`, `plugins:write`, personal
 * `user` scope) and falls back to ADR-0068 proposals when the user lacks write
 * permission for a project.
 */

import * as React from 'react';
import {
  UIAlert,
  UIButton,
  UIDrawer,
  UIField,
  UIInput,
  UIMessage,
  UISegmented,
  UITag,
} from '@kb-labs/studio-ui-kit';
import {
  useCreatePlatformMcpProposal,
  usePlatformMcpServers,
  useSavePlatformMcpServer,
  useStartMcpOAuth,
  type PlatformMcpCatalogEntry,
  type PlatformMcpScope,
} from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useAuth } from '@/auth/auth-provider';
import { canWritePlatformMcp, canWriteProjectMcp } from '../model/marketplace-access';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import styles from './mcp-catalog-connect-drawer.module.css';

export interface McpCatalogConnectDrawerProps {
  entry: PlatformMcpCatalogEntry | null;
  onClose: () => void;
}

export function McpCatalogConnectDrawer({ entry, onClose }: McpCatalogConnectDrawerProps) {
  const { t } = useLocale();
  const auth = useAuth();
  const sources = useDataSources();
  const { projectId } = useProjectContext();
  const saveMutation = useSavePlatformMcpServer(sources.platform);
  const proposalMutation = useCreatePlatformMcpProposal(sources.platform);
  const startOAuthMutation = useStartMcpOAuth(sources.platform);

  const canWritePlatform = canWritePlatformMcp(auth);
  const canWriteProject = canWriteProjectMcp(auth);
  const userScopeKey = auth.status === 'authenticated' ? auth.user?.userId : undefined;
  const userMcpQuery = usePlatformMcpServers(
    sources.platform,
    'user',
    entry ? projectId : null,
    userScopeKey,
  );
  const adminMcpQuery = usePlatformMcpServers(
    sources.platform,
    canWritePlatform ? 'platform' : 'project',
    entry && !canWritePlatform && canWriteProject ? projectId : null,
    userScopeKey,
  );
  const allowPersonalScope = Boolean(
    projectId
    && !userMcpQuery.isError
    && userMcpQuery.data?.mcpPolicy?.allowUserMcpServers === true,
  );
  const allowSharedOAuthGrants =
    adminMcpQuery.data?.mcpPolicy?.allowSharedOAuthGrants === true
    || userMcpQuery.data?.mcpPolicy?.allowSharedOAuthGrants === true;

  // Always show `project` first so regular members default straight to "Request for project" (S-436.4).
  const availableScopes: PlatformMcpScope[] = React.useMemo(() => {
    const out: PlatformMcpScope[] = [];
    if (projectId) {
      out.push('project');
    }
    if (canWritePlatform) {
      out.push('platform');
    }
    if (allowPersonalScope) {
      out.push('user');
    }
    return out;
  }, [allowPersonalScope, canWritePlatform, projectId]);

  const [scope, setScope] = React.useState<PlatformMcpScope>(() => availableScopes[0] ?? 'project');
  const [credentialMode, setCredentialMode] = React.useState<'per-user' | 'shared-optional'>('per-user');
  const [reason, setReason] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (entry) {
      setScope(availableScopes[0] ?? 'project');
      setCredentialMode('per-user');
      setReason('');
      setError(null);
    }
  }, [entry?.id]);

  React.useEffect(() => {
    if (entry && availableScopes.length > 0 && !availableScopes.includes(scope)) {
      setScope(availableScopes[0]!);
    }
  }, [availableScopes, entry, scope]);

  React.useEffect(() => {
    if (!allowSharedOAuthGrants && credentialMode === 'shared-optional') {
      setCredentialMode('per-user');
    }
  }, [allowSharedOAuthGrants, credentialMode]);

  if (!entry) {
    return null;
  }

  const canDirectConnect =
    (scope === 'platform' && canWritePlatform)
    || (scope === 'project' && (canWriteProject || canWritePlatform) && Boolean(projectId))
    || (scope === 'user' && allowPersonalScope);

  const isOAuth = entry.auth.type === 'oauth';

  const effectiveCredentialMode =
    scope !== 'user' && allowSharedOAuthGrants ? credentialMode : ('per-user' as const);

  const buildConfig = () => ({
    id: entry.id,
    name: entry.name,
    transport: entry.transport,
    url: entry.url,
    auth: isOAuth
      ? {
          ...entry.auth,
          credentialMode: effectiveCredentialMode,
        }
      : entry.auth,
    catalogId: entry.id,
    description: entry.description,
    enabled: true,
    allowedTools: [],
  });

  const handleConnect = async (authorizeNow: boolean) => {
    setError(null);
    try {
      const config = buildConfig();
      await saveMutation.mutateAsync({
        scope,
        projectId: scope === 'platform' ? null : projectId,
        config,
      });
      if (authorizeNow && isOAuth) {
        const started = await startOAuthMutation.mutateAsync({
          scope,
          projectId: scope === 'platform' ? null : projectId,
          serverId: config.id,
          grantKind: effectiveCredentialMode === 'shared-optional' ? 'service-account' : 'per-user',
          returnPath: scope === 'user' ? '/account/connections' : '/marketplace',
        });
        const authUrl = typeof started?.authorizationUrl === 'string' ? started.authorizationUrl.trim() : '';
        if (!/^https?:\/\//i.test(authUrl)) {
          throw new Error(
            t('plugins.mcpCatalog.oauthUrlMissingError', undefined, 'OAuth provider did not return a valid authorization URL.'),
          );
        }
        window.location.assign(authUrl);
        return;
      }
      UIMessage.success(
        isOAuth
          ? t('plugins.mcpCatalog.savedPendingAuthToast', { name: entry.name }, `${entry.name} saved. Authorize when ready.`)
          : t('plugins.mcpCatalog.connectedToast', { name: entry.name }, `${entry.name} connected.`),
      );
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('plugins.mcpCatalog.connectError', undefined, 'Failed to connect MCP server.');
      setError(msg);
      void UIMessage.error(msg);
    }
  };

  const handleRequestForProject = async () => {
    if (!projectId) {
      return;
    }
    setError(null);
    try {
      await proposalMutation.mutateAsync({
        scope: 'project',
        projectId,
        operation: 'add',
        serverId: entry.id,
        config: buildConfig(),
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
      UIMessage.success(
        t('plugins.mcpCatalog.requestedToast', { name: entry.name }, `Requested ${entry.name} for this project.`),
      );
      onClose();
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('plugins.mcpCatalog.requestError', undefined, 'Failed to submit request.');
      setError(msg);
      void UIMessage.error(msg);
    }
  };

  const busy = saveMutation.isPending || proposalMutation.isPending || startOAuthMutation.isPending;
  const localizedDescription = t(`plugins.mcpCatalog.curated.${entry.id}`, undefined, entry.description);
  const scopeLabel = (s: PlatformMcpScope) =>
    s === 'project'
      ? t('admin.mcp.scopeProjectShort', undefined, 'Project')
      : s === 'platform'
        ? t('admin.mcp.scopePlatform', undefined, 'Platform')
        : t('plugins.mcpCatalog.scopePersonal', undefined, 'Personal');

  return (
    <UIDrawer
      open={Boolean(entry)}
      onClose={onClose}
      title={t('plugins.mcpCatalog.connectTitle', { name: entry.name }, `Connect ${entry.name}`)}
      width={460}
      footer={
        <div className={styles.footer}>
          <UIButton onClick={onClose}>
            {t('common.cancel', undefined, 'Cancel')}
          </UIButton>
          {canDirectConnect ? (
            isOAuth ? (
              <>
                <UIButton
                  loading={saveMutation.isPending && !startOAuthMutation.isPending}
                  disabled={busy}
                  onClick={() => void handleConnect(false)}
                >
                  {t('plugins.mcpCatalog.saveWithoutAuth', undefined, 'Save without authorizing')}
                </UIButton>
                <UIButton
                  variant="primary"
                  loading={startOAuthMutation.isPending}
                  disabled={busy}
                  onClick={() => void handleConnect(true)}
                >
                  {t('plugins.mcpCatalog.connectAndAuthorize', undefined, 'Connect & authorize')}
                </UIButton>
              </>
            ) : (
              <UIButton
                variant="primary"
                loading={saveMutation.isPending}
                disabled={busy}
                onClick={() => void handleConnect(false)}
              >
                {t('plugins.mcpCatalog.connectOnly', undefined, 'Connect')}
              </UIButton>
            )
          ) : (
            <UIButton
              variant="primary"
              loading={proposalMutation.isPending}
              disabled={!projectId}
              onClick={() => void handleRequestForProject()}
            >
              {t('plugins.mcpCatalog.requestForProject', undefined, 'Request for project')}
            </UIButton>
          )}
        </div>
      }
    >
      <div className={styles.body}>
        {error && <UIAlert variant="error" showIcon message={error} />}
        <div className={styles.header}>
          <div className={styles.badges}>
            <UITag>{entry.transport.toUpperCase()}</UITag>
            {isOAuth && <UITag>OAuth 2.1</UITag>}
            {entry.verified && <UITag>{t('plugins.mcpCatalog.verified', undefined, 'Verified')}</UITag>}
          </div>
          <p className={styles.description}>{localizedDescription}</p>
          <code className={styles.url}>{entry.url}</code>
        </div>

        {availableScopes.length > 0 && (
          <UIField label={t('plugins.mcpCatalog.scopeLabel', undefined, 'Connection scope')}>
            {availableScopes.length === 1 ? (
              <div className={styles.singleScope}>
                <UITag>{scopeLabel(availableScopes[0]!)}</UITag>
              </div>
            ) : (
              <div className={styles.segmentedScroll}>
                <UISegmented
                  value={scope}
                  onChange={(val) => setScope(val as PlatformMcpScope)}
                  options={availableScopes.map((s) => ({
                    value: s,
                    label: scopeLabel(s),
                  }))}
                />
              </div>
            )}
          </UIField>
        )}

        {isOAuth && scope !== 'user' && canDirectConnect && allowSharedOAuthGrants && (
          <UIField label={t('plugins.mcpCatalog.oauthModeLabel', undefined, 'OAuth access')}>
            <div className={styles.segmentedScroll}>
              <UISegmented
                value={effectiveCredentialMode}
                onChange={(val) => setCredentialMode(val as 'per-user' | 'shared-optional')}
                options={[
                  { value: 'per-user', label: t('plugins.mcpCatalog.oauthPerUser', undefined, 'Per-user (default)') },
                  { value: 'shared-optional', label: t('plugins.mcpCatalog.oauthShared', undefined, 'Shared service account') },
                ]}
              />
            </div>
            {effectiveCredentialMode === 'shared-optional' && (
              <div className={styles.oauthWarning}>
                <UIAlert
                  variant="warning"
                  showIcon
                  message={t(
                    'plugins.mcpCatalog.oauthSharedWarning',
                    undefined,
                    'A shared service-account token lets authorized members and delegated automations access this server using the account you authorize.',
                  )}
                />
              </div>
            )}
          </UIField>
        )}

        {!canDirectConnect && projectId && (
          <UIField label={t('plugins.mcpCatalog.requestReasonLabel', undefined, 'Reason (optional)')}>
            <UIInput
              value={reason}
              onChange={setReason}
              placeholder={t('plugins.mcpCatalog.requestReasonPlaceholder', undefined, 'Why does this project need this MCP server?')}
            />
          </UIField>
        )}
      </div>
    </UIDrawer>
  );
}
