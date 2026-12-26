import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import {
  UIAlert,
  UIButton,
  UICopyButton,
  UIEmptyState,
  UIIcon,
  UIMessage,
  UIPage,
  UIPageHeader,
  UISkeleton,
  UITabs,
  UITag,
  UITooltip,
  type UITabItem,
} from '@kb-labs/studio-ui-kit';
import {
  useMcpCatalog,
  usePlatformMcpServers,
  useStartMcpOAuth,
  type PlatformEffectiveMcpServerConfig,
  type PlatformMcpCatalogEntry,
  type PlatformMcpScope,
  type PlatformMcpServerAuthConfig,
  type PlatformMcpServerConfig,
} from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useAuth } from '@/auth/auth-provider';
import { getStudioAccess } from '@/auth/studio-access';
import { PLATFORM_ADMIN_PATHS } from '@/modules/admin/platform-paths';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { canWritePlatformMcp, canWriteProjectMcp } from '../model/marketplace-access';
import { useMarketplaceVisit } from '../model/marketplace-recent';
import { MarketplaceBackLink } from '../components/marketplace-detail-helpers';
import { McpCatalogConnectDrawer } from '../components/mcp-catalog-connect-drawer';
import { toSafeExternalHttpUrl } from '../components/plugin-detail/plugin-status-strip';
import styles from '../components/marketplace-detail.module.css';

function safeDecode(raw: string | undefined): string {
  if (!raw) { return ''; }
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function buildMcpJsonSnippet(
  id: string,
  catalogEntry: PlatformMcpCatalogEntry | undefined,
  installedServer: PlatformMcpServerConfig | undefined,
): string {
  const transport = installedServer?.transport ?? catalogEntry?.transport ?? 'http';
  const url = installedServer?.url ?? catalogEntry?.url;
  const entry: Record<string, unknown> = {
    transport,
    ...(url ? { url } : {}),
    ...(installedServer?.command ? { command: installedServer.command } : {}),
    ...(installedServer?.args?.length ? { args: installedServer.args } : {}),
  };
  return JSON.stringify({ mcpServers: { [id]: entry } }, null, 2);
}

function authLabel(
  auth: PlatformMcpServerAuthConfig | undefined,
  t: ReturnType<typeof useLocale>['t'],
): string {
  if (auth?.type === 'oauth') { return 'OAuth 2.1'; }
  if (auth?.type === 'envRef') { return t('plugins.mcpDetail.authEnvRef', undefined, 'Environment variable'); }
  return t('plugins.mcpDetail.authNone', undefined, 'None');
}

export function McpServerDetailPage() {
  const { t } = useLocale();
  const params = useParams();
  const navigate = useNavigate();
  const sources = useDataSources();
  const auth = useAuth();
  const canViewPlatform = getStudioAccess(auth).canViewPlatform;
  const { projectId } = useProjectContext();
  const serverId = safeDecode(params.serverId).trim();
  const [activeTab, setActiveTab] = useState<string>('overview');
  const [drawerEntry, setDrawerEntry] = useState<PlatformMcpCatalogEntry | null>(null);
  const [oauthError, setOauthError] = useState<string | null>(null);
  const startOAuthMutation = useStartMcpOAuth(sources.platform);

  const userScopeKey = auth.status === 'authenticated' ? auth.user?.userId : undefined;
  const catalogQuery = useMcpCatalog(sources.platform, undefined, Boolean(serverId));
  const sharedServersQuery = usePlatformMcpServers(
    sources.platform,
    projectId ? 'project' : 'platform',
    projectId,
    userScopeKey,
  );
  const personalServersQuery = usePlatformMcpServers(
    projectId && auth.status === 'authenticated' ? sources.platform : undefined,
    'user',
    projectId,
    userScopeKey,
  );

  const catalogEntry = serverId
    ? catalogQuery.data?.entries.find((entry) => entry.id === serverId)
    : undefined;
  const sharedList: Array<PlatformMcpServerConfig | PlatformEffectiveMcpServerConfig> =
    sharedServersQuery.data?.effectiveServers ?? sharedServersQuery.data?.servers ?? [];
  const personalList: Array<PlatformMcpServerConfig | PlatformEffectiveMcpServerConfig> =
    personalServersQuery.data?.servers ?? [];
  const installedShared = serverId
    ? sharedList.find((server) => server.id === serverId || server.catalogId === serverId)
    : undefined;
  const installedPersonal = !installedShared && serverId
    ? personalList.find((server) => server.id === serverId || server.catalogId === serverId)
    : undefined;
  const installedServer = installedShared ?? installedPersonal;
  const installedScope: PlatformMcpScope | undefined = installedShared
    ? ('source' in installedShared && (installedShared.source === 'platform' || installedShared.source === 'project' || installedShared.source === 'user')
      ? installedShared.source
      : (projectId ? 'project' : 'platform'))
    : installedPersonal
      ? 'user'
      : undefined;

  const displayName = catalogEntry?.name || installedServer?.name || serverId;
  const rawDescription = catalogEntry?.description || installedServer?.description || '';
  const description = catalogEntry
    ? t(`plugins.mcpCatalog.curated.${catalogEntry.id}`, undefined, rawDescription)
    : rawDescription;

  useMarketplaceVisit(
    catalogEntry || installedServer ? displayName : undefined,
    serverId ? `mcp:${serverId}` : undefined,
    'ApiOutlined',
  );

  const isLoading = !catalogEntry && !installedServer && (
    catalogQuery.isLoading
    || sharedServersQuery.isLoading
    || personalServersQuery.isLoading
  );
  const hasLoadError = !catalogEntry && !installedServer && (
    catalogQuery.isError && (sharedServersQuery.isError || !sharedServersQuery.data)
  );

  if (isLoading) {
    return (
      <UIPage className={styles.page}>
        <MarketplaceBackLink />
        <UISkeleton active lines={6} />
      </UIPage>
    );
  }

  if (hasLoadError) {
    return (
      <UIPage className={styles.page}>
        <MarketplaceBackLink />
        <UIEmptyState
          title={t('plugins.mcpDetail.unavailableTitle', undefined, 'MCP server unavailable')}
          description={catalogQuery.error instanceof Error
            ? catalogQuery.error.message
            : t('plugins.mcpDetail.unavailableDesc', undefined, 'Could not load MCP server details.')}
        />
        <div style={{ marginTop: 12, display: 'flex', gap: 8 }}>
          <UIButton
            variant="primary"
            onClick={() => {
              void catalogQuery.refetch();
              void sharedServersQuery.refetch();
            }}
          >
            {t('plugins.common.retry', undefined, 'Retry')}
          </UIButton>
          <UIButton onClick={() => navigate('/marketplace?tab=discover&kind=mcp-server')}>
            {t('plugins.marketplace.backToMarketplace', undefined, 'Back to Marketplace')}
          </UIButton>
        </div>
      </UIPage>
    );
  }

  if (!serverId || (!catalogEntry && !installedServer)) {
    return (
      <UIPage className={styles.page}>
        <MarketplaceBackLink />
        <UIEmptyState
          title={t('plugins.mcpDetail.notFoundTitle', undefined, 'MCP server not found')}
          description={t('plugins.mcpDetail.notFoundDesc', undefined, 'This MCP server is not available in the catalog or active scope.')}
        />
        <div style={{ marginTop: 12 }}>
          <UIButton onClick={() => navigate('/marketplace?tab=discover&kind=mcp-server')}>
            {t('plugins.marketplace.backToMarketplace', undefined, 'Back to Marketplace')}
          </UIButton>
        </div>
      </UIPage>
    );
  }

  const allowPersonalScope = Boolean(
    projectId
    && !personalServersQuery.isError
    && personalServersQuery.data?.mcpPolicy?.allowUserMcpServers === true,
  );
  const canConnect = canWriteProjectMcp(auth) || canWritePlatformMcp(auth) || allowPersonalScope;
  const endpointUrl = installedServer?.url ?? catalogEntry?.url;
  const transport = installedServer?.transport ?? catalogEntry?.transport ?? 'http';
  const authConfig = installedServer?.auth ?? catalogEntry?.auth;
  const cliConfigCmd = 'kb mcp config';
  const sourceLabel = catalogEntry
    ? catalogEntry.sourceId === 'curated'
      ? t('plugins.mcpCatalog.sourceCurated', undefined, catalogEntry.sourceLabel)
      : catalogEntry.sourceLabel
    : t('plugins.mcpDetail.sourceConfigured', undefined, 'Configured');
  const safeDocsUrl = toSafeExternalHttpUrl(catalogEntry?.docsUrl);
  const oauthStatusMap = installedScope === 'user'
    ? personalServersQuery.data?.oauthStatus
    : sharedServersQuery.data?.oauthStatus;
  const oauthGrant = installedServer ? oauthStatusMap?.[installedServer.id] : undefined;
  const oauthConnected = Boolean(
    installedServer?.auth?.credentialMode === 'shared-optional'
      ? (oauthGrant?.shared?.connected || oauthGrant?.personal?.connected)
      : (oauthGrant?.personal?.connected || oauthGrant?.shared?.connected),
  );
  const needsOAuthAuthorization = Boolean(
    installedServer && installedServer.auth?.type === 'oauth' && !oauthConnected,
  );

  const handleAuthorize = async () => {
    if (!installedServer || !installedScope) { return; }
    setOauthError(null);
    try {
      const started = await startOAuthMutation.mutateAsync({
        scope: installedScope,
        projectId: installedScope === 'platform' ? null : projectId,
        serverId: installedServer.id,
        grantKind: installedServer.auth?.credentialMode === 'shared-optional' ? 'service-account' : 'per-user',
        returnPath: installedScope === 'user' ? '/account/connections' : '/marketplace',
      });
      const authUrl = typeof started?.authorizationUrl === 'string' ? started.authorizationUrl.trim() : '';
      if (!/^https?:\/\//i.test(authUrl)) {
        throw new Error(
          t('plugins.mcpCatalog.oauthUrlMissingError', undefined, 'OAuth provider did not return a valid authorization URL.'),
        );
      }
      window.location.assign(authUrl);
    } catch (err) {
      const msg = err instanceof Error ? err.message : t('plugins.mcpCatalog.connectError', undefined, 'Failed to connect MCP server.');
      setOauthError(msg);
      void UIMessage.error(msg);
    }
  };

  const statusText = needsOAuthAuthorization
    ? t('plugins.mcpDetail.authRequired', undefined, 'Authorization required')
    : installedScope === 'platform'
      ? t('plugins.mcpDetail.connectedPlatform', undefined, 'Connected · Platform')
      : installedScope === 'user'
        ? t('plugins.mcpDetail.connectedPersonal', undefined, 'Connected · Personal')
        : installedScope === 'project'
          ? t('plugins.mcpDetail.connectedProject', undefined, 'Connected · Project')
          : t('plugins.detail.statusAvailable', undefined, 'Available');
  const envRefKeys = Object.keys(installedServer?.envRefs ?? {});
  const headerRefKeys = Object.keys(installedServer?.headerRefs ?? {});
  const managePath = installedScope === 'user'
    ? '/account/connections'
    : canViewPlatform
      ? PLATFORM_ADMIN_PATHS.MCP
      : undefined;
  const mcpJsonSnippet = buildMcpJsonSnippet(serverId, catalogEntry, installedServer);

  const tabItems: UITabItem[] = [
    {
      key: 'overview',
      label: t('plugins.common.overview', undefined, 'Overview'),
      children: (
        <div className={styles.adapterOverview}>
          <p className={styles.adapterDescription}>
            {description || t('plugins.discover.noDescription', undefined, 'No description provided.')}
          </p>

          {catalogEntry && catalogEntry.tags.length > 0 && (
            <div className={styles.tagList}>
              {catalogEntry.tags.map((tag) => (
                <UITag key={tag}>{tag}</UITag>
              ))}
            </div>
          )}

          <div className={styles.adapterSection}>
            <h3 className={styles.adapterSectionTitle}>
              {t('plugins.mcpDetail.connectionDetails', undefined, 'Connection details')}
            </h3>
            <div className={styles.configTableWrap}>
              <table className={styles.configTable}>
                <tbody>
                  <tr>
                    <th>{t('plugins.mcpDetail.transport', undefined, 'Transport')}</th>
                    <td><code>{transport.toUpperCase()}</code></td>
                  </tr>
                  {endpointUrl && (
                    <tr>
                      <th>{t('plugins.mcpDetail.endpoint', undefined, 'Endpoint')}</th>
                      <td><code>{endpointUrl}</code></td>
                    </tr>
                  )}
                  {installedServer?.command && (
                    <tr>
                      <th>{t('plugins.mcpDetail.command', undefined, 'Command')}</th>
                      <td>
                        <code>
                          {[installedServer.command, ...(installedServer.args ?? [])].join(' ')}
                        </code>
                      </td>
                    </tr>
                  )}
                  <tr>
                    <th>{t('plugins.mcpDetail.auth', undefined, 'Authentication')}</th>
                    <td>
                      <div className={styles.tagList}>
                        <UITag variant={authConfig?.type === 'oauth' ? 'info' : 'default'}>
                          {authLabel(authConfig, t)}
                        </UITag>
                        {authConfig?.type === 'oauth' && authConfig.credentialMode && (
                          <UITag>
                            {authConfig.credentialMode === 'shared-optional'
                              ? t('plugins.mcpCatalog.oauthShared', undefined, 'Shared service account')
                              : t('plugins.mcpCatalog.oauthPerUser', undefined, 'Per-user (default)')}
                          </UITag>
                        )}
                      </div>
                    </td>
                  </tr>
                  {authConfig?.scopes && authConfig.scopes.length > 0 && (
                    <tr>
                      <th>{t('plugins.mcpDetail.oauthScopes', undefined, 'OAuth scopes')}</th>
                      <td>
                        <div className={styles.tagList}>
                          {authConfig.scopes.map((scopeName) => (
                            <code key={scopeName} className={styles.trustPermChip}>{scopeName}</code>
                          ))}
                        </div>
                      </td>
                    </tr>
                  )}
                  {installedServer && (
                    <>
                      <tr>
                        <th>{t('plugins.detail.status', undefined, 'Status')}</th>
                        <td>
                          {statusText}
                          {' · '}
                          {installedServer.enabled
                            ? t('plugins.common.enabled', undefined, 'Enabled')
                            : t('plugins.common.disabled', undefined, 'Disabled')}
                        </td>
                      </tr>
                      <tr>
                        <th>{t('plugins.mcpDetail.allowedTools', undefined, 'Allowed tools')}</th>
                        <td>
                          {installedServer.allowedTools.length > 0 ? (
                            <div className={styles.tagList}>
                              {installedServer.allowedTools.map((tool) => (
                                <code key={tool} className={styles.trustPermChip}>{tool}</code>
                              ))}
                            </div>
                          ) : (
                            t('plugins.mcpDetail.allToolsAllowed', undefined, 'All tools allowed')
                          )}
                        </td>
                      </tr>
                    </>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <p className={styles.mcpDescriptorNote}>
            {t(
              'plugins.mcpDetail.descriptorNote',
              undefined,
              'Remote MCP servers are registered as descriptors only — no npm package is installed on disk.',
            )}
          </p>
        </div>
      ),
    },
    {
      key: 'config',
      label: t('plugins.mcpDetail.configurationTab', undefined, 'Configuration'),
      children: (
        <div className={styles.adapterOverview}>
          <div className={styles.mcpSnippetWrap}>
            <div className={styles.mcpSnippetHeader}>
              <span>mcp.json</span>
              <UICopyButton
                value={mcpJsonSnippet}
                size="small"
                aria-label={t('plugins.mcpDetail.copyConfig', undefined, 'Copy mcp.json snippet')}
                copiedLabel={t('plugins.detail.cliCopied', undefined, 'Copied')}
              />
            </div>
            <pre className={styles.mcpSnippetPre}><code>{mcpJsonSnippet}</code></pre>
          </div>

          {(envRefKeys.length > 0 || headerRefKeys.length > 0) && (
            <div className={styles.adapterSection}>
              <h3 className={styles.adapterSectionTitle}>
                {t('plugins.mcpDetail.secretRefsTitle', undefined, 'Referenced environment & header keys')}
              </h3>
              <div className={styles.tagList}>
                {envRefKeys.map((key) => (
                  <code key={`env:${key}`} className={styles.trustPermChip}>{key}</code>
                ))}
                {headerRefKeys.map((key) => (
                  <code key={`hdr:${key}`} className={styles.trustPermChip}>{key}</code>
                ))}
              </div>
            </div>
          )}

          <p className={styles.mcpDescriptorNote}>
            {t(
              'plugins.mcpDetail.configNote',
              undefined,
              'Use this descriptor in Cursor, Claude, VS Code, or Studio Import mcp.json. Secret values are never included here.',
            )}
          </p>
        </div>
      ),
    },
  ];

  return (
    <UIPage className={styles.page}>
      <MarketplaceBackLink />
      <UIPageHeader
        title={displayName}
        description={description}
        actions={(
          <>
            {needsOAuthAuthorization && installedServer && (
              <UIButton
                variant="primary"
                loading={startOAuthMutation.isPending}
                onClick={() => { void handleAuthorize(); }}
              >
                {t('plugins.mcpCatalog.connectAndAuth', { name: displayName }, `Authorize with ${displayName}`)}
              </UIButton>
            )}
            {catalogEntry && !needsOAuthAuthorization && (
              <UIButton
                variant={installedServer ? 'default' : 'primary'}
                onClick={() => setDrawerEntry(catalogEntry)}
              >
                {canConnect
                  ? t('plugins.mcpCatalog.connectOnly', undefined, 'Connect')
                  : t('plugins.mcpCatalog.requestForProject', undefined, 'Request for project')}
              </UIButton>
            )}
            {installedServer && managePath && (
              <UIButton
                variant={catalogEntry || needsOAuthAuthorization ? 'default' : 'primary'}
                onClick={() => navigate(managePath)}
              >
                {installedScope === 'user'
                  ? t('plugins.mcpDetail.managePersonal', undefined, 'Manage connections')
                  : t('plugins.mcpDetail.manageInPlatform', undefined, 'Manage in Platform MCP')}{' '}
                <UIIcon name="arrow-right" size="xs" />
              </UIButton>
            )}
          </>
        )}
      />

      {oauthError && (
        <UIAlert variant="error" showIcon message={oauthError} style={{ marginBottom: 16 }} />
      )}

      <div className={styles.detailLayout}>
        <div className={styles.detailMain}>
          <UITabs
            activeKey={activeTab}
            onChange={setActiveTab}
            items={tabItems}
          />
        </div>

        <aside className={styles.facts} aria-label={t('plugins.mcpDetail.detailsAria', undefined, 'MCP server details')}>
          <h3 className={styles.factsHeading}>{t('plugins.common.details', undefined, 'Details')}</h3>

          {endpointUrl && (
            <div className={styles.cliBox}>
              <UITooltip title={endpointUrl}>
                <code className={styles.cliCode}>{endpointUrl}</code>
              </UITooltip>
              <UICopyButton
                value={endpointUrl}
                size="small"
                aria-label={t('plugins.mcpDetail.copyEndpoint', undefined, 'Copy endpoint URL')}
                copiedLabel={t('plugins.detail.cliCopied', undefined, 'Copied')}
              />
            </div>
          )}

          <div className={styles.cliBox}>
            <UITooltip title={cliConfigCmd}>
              <code className={styles.cliCode}>{cliConfigCmd}</code>
            </UITooltip>
            <UICopyButton
              value={cliConfigCmd}
              size="small"
              aria-label={t('plugins.detail.copyCliCommand', undefined, 'Copy CLI command')}
              copiedLabel={t('plugins.detail.cliCopied', undefined, 'Copied')}
            />
          </div>

          <dl>
            <div className={styles.fact}>
              <dt>{t('plugins.detail.status', undefined, 'Status')}</dt>
              <dd>
                <span className={styles.statusInline}>
                  <span className={`${styles.statusDot}${installedServer && !needsOAuthAuthorization ? ` ${styles.statusDotInstalled}` : ''}`} />
                  <span>{statusText}</span>
                </span>
              </dd>
            </div>

            <div className={styles.fact}>
              <dt>{t('plugins.mcpDetail.serverId', undefined, 'Server ID')}</dt>
              <dd style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <code>{serverId}</code>
                <UICopyButton
                  value={serverId}
                  size="small"
                  aria-label={t('plugins.mcpDetail.copyServerId', undefined, 'Copy Server ID')}
                  copiedLabel={t('plugins.detail.cliCopied', undefined, 'Copied')}
                />
              </dd>
            </div>

            <div className={styles.fact}>
              <dt>{t('plugins.mcpDetail.kind', undefined, 'Kind')}</dt>
              <dd>{t('plugins.kind.mcpServer', undefined, 'MCP server')}</dd>
            </div>

            <div className={styles.fact}>
              <dt>{t('plugins.mcpDetail.transport', undefined, 'Transport')}</dt>
              <dd>{transport.toUpperCase()}</dd>
            </div>

            <div className={styles.fact}>
              <dt>{t('plugins.mcpDetail.auth', undefined, 'Authentication')}</dt>
              <dd>{authLabel(authConfig, t)}</dd>
            </div>

            {catalogEntry?.publisher && (
              <div className={styles.fact}>
                <dt>{t('plugins.common.publisher', undefined, 'Publisher')}</dt>
                <dd>{catalogEntry.publisher}</dd>
              </div>
            )}

            <div className={styles.fact}>
              <dt>{t('plugins.common.source', undefined, 'Source')}</dt>
              <dd>
                <div className={styles.tagList} style={{ alignItems: 'center' }}>
                  <span>{sourceLabel}</span>
                  {catalogEntry?.verified && (
                    <UITag variant="success">{t('plugins.mcpCatalog.verified', undefined, 'Verified')}</UITag>
                  )}
                </div>
              </dd>
            </div>

            {catalogEntry?.category && (
              <div className={styles.fact}>
                <dt>{t('plugins.mcpDetail.category', undefined, 'Category')}</dt>
                <dd>{catalogEntry.category}</dd>
              </div>
            )}

            {(safeDocsUrl || managePath) && (
              <div className={styles.fact}>
                <dt>{t('plugins.common.links', undefined, 'Links')}</dt>
                <dd>
                  <div className={styles.factGroup}>
                    {safeDocsUrl && (
                      <a className={styles.factLink} href={safeDocsUrl} target="_blank" rel="noopener noreferrer">
                        <UIIcon name="GlobalOutlined" size="sm" />
                        {t('plugins.mcpDetail.documentation', undefined, 'Documentation')}
                      </a>
                    )}
                    {managePath && (
                      <Link className={styles.factLink} to={managePath}>
                        <UIIcon name="SettingOutlined" size="sm" />
                        {installedScope === 'user'
                          ? t('plugins.mcpDetail.managePersonal', undefined, 'Manage connections')
                          : t('plugins.mcpDetail.manageInPlatform', undefined, 'Manage in Platform MCP')}
                      </Link>
                    )}
                  </div>
                </dd>
              </div>
            )}
          </dl>
        </aside>
      </div>

      <McpCatalogConnectDrawer entry={drawerEntry} onClose={() => setDrawerEntry(null)} />
    </UIPage>
  );
}
