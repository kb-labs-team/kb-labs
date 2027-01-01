/**
 * @module @kb-labs/studio-app/modules/admin/platform-mcp-page
 *
 * Studio Shell-owned Platform & Project MCP management page (ADR-0067):
 *   - Tab `servers`: Platform / Project scope switcher (`UISegmented`), built-in
 *     KB Labs MCP activation with explicit confirmation (`S-374.9`), server list
 *     with clear inheritance provenance, scrollable form/JSON drawer (`S-374.7`),
 *     confirmed connection testing (`S-374.3`), and searchable/paginated
 *     allowlist for large catalogs (`>32` tools).
 *   - Tab `connect`: External coding agent onboarding snippets (`S-413.1`,
 *     `S-413.2`) rendered strictly with UI Kit `UISegmented`, `UICodeBlock`,
 *     `UICopyButton`, and grouped `McpPermissionPicker` + project-scoped PAT
 *     minting via Studio's own `authClient`.
 */

import * as React from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import {
  UIAlert,
  UIButton,
  UICheckbox,
  UICodeBlock,
  UIConfirmModal,
  UICopyButton,
  UIDrawer,
  UIEmptyState,
  UIField,
  UIInput,
  UIInputTextArea,
  UIMessage,
  UIPage,
  UIPageHeader,
  UISegmented,
  UISelect,
  UISkeletonList,
  UIStatusMark,
  UISwitch,
  UITabs,
  UITag,
} from '@kb-labs/studio-ui-kit';
import {
  useApprovePlatformMcpProposal,
  useDeclinePlatformMcpProposal,
  useDisconnectMcpOAuth,
  usePlatformMcpProposals,
  usePlatformMcpServers,
  useProjects,
  useRemovePlatformMcpServer,
  useSavePlatformMcpServer,
  useStartMcpOAuth,
  useTestPlatformMcpServer,
  useUpdatePlatformMcpPolicy,
  type PlatformMcpDiscovery,
  type PlatformMcpProposal,
  type PlatformMcpScope,
  type PlatformMcpServerConfig,
} from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useAuth } from '@/auth/auth-provider';
import { authClient } from '@/auth/shared-client';
import { getStudioAccess } from '@/auth/studio-access';
import { McpJsonImportDrawer } from '@/modules/plugins/components/mcp-json-import-drawer';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import {
  EXTERNAL_MCP_CLIENTS,
  buildBuiltinMcpClipboardJson,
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

const TOOLS_PAGE_SIZE = 20;
const OFFICIAL_MCP_REGISTRY_FEED_URL = 'https://registry.modelcontextprotocol.io/v0/servers';

type McpTabKey = 'servers' | 'connect';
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

function formatAllowedToolsCount(
  count: number,
  locale: string,
  t: ReturnType<typeof useLocale>['t'],
): string {
  if (count === 0) {
    return t('admin.mcp.noToolsSelected', undefined, 'No tools allowed');
  }
  const rule = pluralRule(count, locale);
  if (rule === 'one') {
    return t('admin.mcp.allowedToolCountOne', { count }, `${count} allowed tool`);
  }
  if (rule === 'few') {
    return t('admin.mcp.allowedToolCountFew', { count }, `${count} allowed tools`);
  }
  return t('admin.mcp.allowedToolCount', { count }, `${count} allowed tools`);
}

function parseLinesToMap(text: string): Record<string, string> | undefined {
  const entries: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim();
    if (key && val) {
      entries[key] = val;
    }
  }
  return Object.keys(entries).length > 0 ? entries : undefined;
}

function mapToLines(map?: Record<string, string>): string {
  if (!map) {
    return '';
  }
  return Object.entries(map)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

function toBaseServerConfig(server: PlatformMcpServerConfig): PlatformMcpServerConfig {
  const {
    id,
    name,
    transport,
    command,
    args,
    url,
    envRefs,
    headerRefs,
    auth,
    catalogId,
    description,
    enabled,
    allowedTools,
  } = server;
  return {
    id,
    name,
    transport,
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined ? { args: [...args] } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(envRefs !== undefined ? { envRefs: { ...envRefs } } : {}),
    ...(headerRefs !== undefined ? { headerRefs: { ...headerRefs } } : {}),
    ...(auth !== undefined ? { auth: { ...auth, ...(auth.scopes ? { scopes: [...auth.scopes] } : {}) } } : {}),
    ...(catalogId !== undefined ? { catalogId } : {}),
    ...(description !== undefined ? { description } : {}),
    enabled,
    allowedTools: [...allowedTools],
  };
}

function emptyServerDraft(securedMode: boolean): PlatformMcpServerConfig {
  return {
    id: '',
    name: '',
    transport: securedMode ? 'http' : 'stdio',
    ...(securedMode ? { url: '' } : { command: '' }),
    enabled: true,
    allowedTools: [],
  };
}

export function PlatformMcpPage() {
  const { locale, t } = useLocale();
  const auth = useAuth();
  const access = getStudioAccess(auth);
  const sources = useDataSources();
  const { projectId } = useProjectContext();
  const projectsQuery = useProjects(sources.projects);
  const projects = React.useMemo(() => projectsQuery.data ?? [], [projectsQuery.data]);
  const [connectProjectId, setConnectProjectId] = React.useState<string | null>(null);
  const effectiveConnectProjectId = connectProjectId ?? projectId ?? projects[0]?.id ?? null;
  const currentProject = projects.find((project) => project.id === projectId);
  const connectProject = projects.find((project) => project.id === effectiveConnectProjectId);
  const [searchParams, setSearchParams] = useSearchParams();

  const canManagePlatform = access.canViewPlatform;
  const activeTab: McpTabKey = searchParams.get('tab') === 'connect' ? 'connect' : 'servers';
  const defaultScope: PlatformMcpScope = canManagePlatform ? 'platform' : 'project';
  const [scope, setScope] = React.useState<PlatformMcpScope>(() => {
    const param = searchParams.get('scope');
    if (param === 'project' && projectId) {
      return 'project';
    }
    if (param === 'platform' && canManagePlatform) {
      return 'platform';
    }
    return defaultScope;
  });

  // Ensure scope falls back cleanly if project changes or platform access absent.
  React.useEffect(() => {
    if (!canManagePlatform && scope === 'platform') {
      setScope('project');
    } else if (!projectId && scope === 'project' && canManagePlatform) {
      setScope('platform');
    }
  }, [canManagePlatform, projectId, scope]);

  const queryScope: PlatformMcpScope = scope === 'project' && projectId ? 'project' : 'platform';
  const userScopeKey = auth.user ? `${auth.user.tenantId ?? ''}:${auth.user.userId ?? ''}` : 'anon';
  const proposalScope: 'platform' | 'project' = queryScope === 'project' ? 'project' : 'platform';
  const mcpQuery = usePlatformMcpServers(sources.platform, queryScope, projectId, userScopeKey);
  const proposalsQuery = usePlatformMcpProposals(
    sources.platform,
    proposalScope,
    proposalScope === 'project' ? projectId : null,
  );
  const projectBuiltinQuery = usePlatformMcpServers(
    sources.platform,
    'project',
    activeTab === 'connect' && (queryScope === 'platform' || effectiveConnectProjectId !== projectId)
      ? effectiveConnectProjectId
      : null,
  );
  const saveMutation = useSavePlatformMcpServer(sources.platform);
  const removeMutation = useRemovePlatformMcpServer(sources.platform);
  const testMutation = useTestPlatformMcpServer(sources.platform);
  const policyMutation = useUpdatePlatformMcpPolicy(sources.platform);
  const startOAuthMutation = useStartMcpOAuth(sources.platform);
  const disconnectOAuthMutation = useDisconnectMcpOAuth(sources.platform);
  const approveProposalMutation = useApprovePlatformMcpProposal(sources.platform);
  const declineProposalMutation = useDeclinePlatformMcpProposal(sources.platform);
  const [importOpen, setImportOpen] = React.useState(false);
  const [domainsInput, setDomainsInput] = React.useState('');
  const [oauthScopesText, setOauthScopesText] = React.useState('');
  const [expandedProposalIds, setExpandedProposalIds] = React.useState<Set<string>>(() => new Set());
  const [proposalToolFilters, setProposalToolFilters] = React.useState<Record<string, string>>({});
  const pendingProposals = React.useMemo(
    () => (proposalsQuery.data?.proposals ?? []).filter((item) => item.status === 'pending'),
    [proposalsQuery.data?.proposals],
  );

  const snapshot = mcpQuery.data;
  const oauthStatusMap = snapshot?.oauthStatus ?? {};
  const securedMode = snapshot?.securedMode ?? false;

  React.useEffect(() => {
    const domains = snapshot?.mcpPolicy?.allowedRemoteDomains ?? [];
    setDomainsInput(domains.join(', '));
  }, [snapshot?.mcpPolicy?.allowedRemoteDomains?.join(',')]);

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
  const builtin =
    activeTab === 'connect' && effectiveConnectProjectId !== projectId
      ? projectBuiltinQuery.data?.builtin
      : (projectBuiltinQuery.data?.builtin ?? snapshot?.builtin);
  const mcpAuthRequired = projectBuiltinQuery.data?.mcpAuthRequired ?? snapshot?.mcpAuthRequired ?? true;
  const canMintTokens = projectBuiltinQuery.data?.canMintTokens ?? snapshot?.canMintTokens ?? false;

  const projectOverrides = React.useMemo(
    () => new Map((snapshot?.servers ?? []).map((s) => [s.id, s])),
    [snapshot?.servers],
  );
  const inheritedPlatform = React.useMemo(
    () => new Map((snapshot?.inheritedPlatformServers ?? []).map((s) => [s.id, s])),
    [snapshot?.inheritedPlatformServers],
  );
  const displayedServers = React.useMemo(() => {
    if (!snapshot) {
      return [];
    }
    if (queryScope === 'platform') {
      return snapshot.servers.map((server) => ({ server, provenance: 'platform' as const }));
    }
    const effective = snapshot.effectiveServers ?? snapshot.servers.map((s) => ({ ...s, source: 'project' as const }));
    return effective.map((server) => {
      const hasOverride = projectOverrides.has(server.id);
      const hasInherited = inheritedPlatform.has(server.id);
      const provenance = hasOverride
        ? hasInherited
          ? ('override' as const)
          : ('project' as const)
        : ('inherited' as const);
      return { server, provenance };
    });
  }, [snapshot, queryScope, projectOverrides, inheritedPlatform]);

  const builtinEnabled = displayedServers.some((item) => item.server.id === 'kb-labs' && item.server.enabled);

  // Clipboard fallback state (for restricted contexts where Clipboard API & execCommand fail)
  const [fallbackCopy, setFallbackCopy] = React.useState<{ label: string; text: string } | null>(null);

  // Built-in activation confirmation modal (S-374.9)
  const [builtinModalOpen, setBuiltinModalOpen] = React.useState(false);
  const [builtinAuthorizationOpen, setBuiltinAuthorizationOpen] = React.useState(false);
  const [builtinPermissions, setBuiltinPermissions] = React.useState<string[]>([]);
  const [builtinAuthorizationPending, setBuiltinAuthorizationPending] = React.useState(false);
  const [builtinAuthorizationError, setBuiltinAuthorizationError] = React.useState<string | null>(null);
  const [builtinAuthorized, setBuiltinAuthorized] = React.useState(false);
  const builtinAuthorizationGeneration = React.useRef(0);

  React.useEffect(() => {
    builtinAuthorizationGeneration.current += 1;
    setBuiltinAuthorizationOpen(false);
    setBuiltinPermissions([]);
    setBuiltinAuthorizationPending(false);
    setBuiltinAuthorizationError(null);
    setBuiltinAuthorized(false);
  }, [projectId, queryScope]);

  // Editor drawer state
  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [editorMode, setEditorMode] = React.useState<'form' | 'json'>('form');
  const [draft, setDraft] = React.useState<PlatformMcpServerConfig>(() => emptyServerDraft(false));
  const [argsText, setArgsText] = React.useState('');
  const [refsText, setRefsText] = React.useState('');
  const [jsonText, setJsonText] = React.useState('');
  const [formError, setFormError] = React.useState<string | null>(null);

  // Connection test confirmation & discovery state (S-374.3)
  const [confirmTestOpen, setConfirmTestOpen] = React.useState(false);
  const [pendingTestConfig, setPendingTestConfig] = React.useState<PlatformMcpServerConfig | null>(null);
  const [discovery, setDiscovery] = React.useState<PlatformMcpDiscovery | null>(null);
  const [discoveryError, setDiscoveryError] = React.useState<string | null>(null);
  const [toolFilter, setToolFilter] = React.useState('');
  const [toolPage, setToolPage] = React.useState(1);

  // Remove confirmation modal
  const [removeTarget, setRemoveTarget] = React.useState<{
    server: PlatformMcpServerConfig;
    isRestore: boolean;
  } | null>(null);

  // External Connect tab state (S-413.2)
  const [selectedClient, setSelectedClient] = React.useState<ExternalMcpClient>(() => {
    const param = searchParams.get('client');
    return EXTERNAL_MCP_CLIENTS.some((c) => c.id === param) ? (param as ExternalMcpClient) : 'claude';
  });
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

  // Clear revealed secrets & clipboard fallbacks whenever project or tab changes.
  React.useEffect(() => {
    mintGenerationRef.current += 1;
    setRevealedToken(null);
    setFallbackCopy(null);
    setMintError(null);
  }, [effectiveConnectProjectId, activeTab]);

  // Load role profiles and attenuated RBAC catalog through Studio's own authClient when on Connect tab.
  React.useEffect(() => {
    if ((activeTab !== 'connect' && !builtinAuthorizationOpen) || !canMintTokens) {
      return;
    }
    let cancelled = false;
    const query = effectiveConnectProjectId
      ? `?projectId=${encodeURIComponent(effectiveConnectProjectId)}`
      : '';
    void (async () => {
      let receivedCatalog = false;
      try {
        const profiles = await authClient.fetch<TokenProfilesPayload>(`/auth/token-profiles${query}`);
        if (cancelled) {
          return;
        }
        if (Array.isArray(profiles.roles)) {
          setTokenRoles(profiles.roles);
          if (!selectedRoleId && profiles.roles.length > 0) {
            setSelectedRoleId(profiles.roles[0]!.roleId || profiles.roles[0]!.id);
          }
        }
        if (profiles.catalog) {
          receivedCatalog = true;
          setRawCatalog(profiles.catalog);
          setCatalogFromFallback(false);
          setCatalogUnavailable(false);
        }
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
  }, [activeTab, canMintTokens, selectedRoleId, builtinAuthorizationOpen, effectiveConnectProjectId]);

  const handleTabChange = (key: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', key === 'connect' ? 'connect' : 'servers');
    setSearchParams(next, { replace: true });
  };

  const handleScopeChange = (nextScope: PlatformMcpScope) => {
    setScope(nextScope);
    const next = new URLSearchParams(searchParams);
    next.set('scope', nextScope);
    setSearchParams(next, { replace: true });
  };

  const openNewServer = () => {
    const initial = emptyServerDraft(securedMode);
    setDraft(initial);
    setArgsText('');
    setRefsText('');
    setOauthScopesText('');
    setJsonText(JSON.stringify(initial, null, 2));
    setEditorMode('form');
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
    setRefsText(mapToLines(clean.transport === 'stdio' ? clean.envRefs : clean.headerRefs));
    setOauthScopesText((clean.auth?.scopes ?? []).join(' '));
    setJsonText(JSON.stringify(clean, null, 2));
    setEditorMode('form');
    setDiscovery(null);
    setDiscoveryError(null);
    setFormError(null);
    setToolFilter('');
    setToolPage(1);
    setDrawerOpen(true);
  };

  const buildConfigFromEditor = (): PlatformMcpServerConfig | null => {
    if (editorMode === 'json') {
      try {
        const parsed = JSON.parse(jsonText) as PlatformMcpServerConfig;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          setFormError(t('admin.mcp.invalidJson', undefined, 'Fix invalid JSON before saving.'));
          return null;
        }
        if (
          parsed.auth?.type === 'oauth'
          && snapshot?.mcpPolicy?.allowSharedOAuthGrants !== true
          && parsed.auth.credentialMode === 'shared-optional'
        ) {
          return {
            ...parsed,
            auth: {
              ...parsed.auth,
              credentialMode: 'per-user',
            },
          };
        }
        return parsed;
      } catch {
        setFormError(t('admin.mcp.invalidJson', undefined, 'Fix invalid JSON before saving.'));
        return null;
      }
    }
    const id = draft.id.trim() || draft.name.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    const name = draft.name.trim();
    if (!id || !name) {
      setFormError(t('admin.mcp.requiredFields', undefined, 'Provide a server name and valid ID.'));
      return null;
    }
    const parsedRefs = parseLinesToMap(refsText);
    if (draft.transport === 'stdio') {
      const command = draft.command?.trim() ?? '';
      if (!command) {
        setFormError(t('admin.mcp.commandRequired', undefined, 'Provide a command for stdio transport.'));
        return null;
      }
      const parsedArgs = argsText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      return {
        id,
        name,
        transport: 'stdio',
        command,
        ...(parsedArgs.length > 0 ? { args: parsedArgs } : {}),
        ...(parsedRefs ? { envRefs: parsedRefs } : {}),
        enabled: draft.enabled,
        allowedTools: draft.allowedTools,
      };
    }
    const url = draft.url?.trim() ?? '';
    if (!url) {
      setFormError(t('admin.mcp.urlRequired', undefined, 'Provide an HTTP(S) URL for this transport.'));
      return null;
    }
    const parsedScopes = oauthScopesText
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const nextAuth =
      draft.auth?.type === 'oauth'
        ? {
            ...draft.auth,
            type: 'oauth' as const,
            credentialMode:
              snapshot?.mcpPolicy?.allowSharedOAuthGrants === true
                ? (draft.auth.credentialMode ?? 'per-user')
                : 'per-user',
            ...(parsedScopes.length > 0 ? { scopes: parsedScopes } : { scopes: undefined }),
          }
        : parsedRefs
          ? { type: 'envRef' as const }
          : draft.auth?.type === 'none'
            ? { type: 'none' as const }
            : undefined;
    return {
      id,
      name,
      transport: draft.transport,
      url,
      ...(nextAuth?.type !== 'oauth' && parsedRefs ? { headerRefs: parsedRefs } : {}),
      ...(nextAuth ? { auth: nextAuth } : {}),
      ...(draft.catalogId ? { catalogId: draft.catalogId } : {}),
      ...(draft.description ? { description: draft.description } : {}),
      enabled: draft.enabled,
      allowedTools: draft.allowedTools,
    };
  };

  const handleSwitchEditorMode = (nextMode: 'form' | 'json') => {
    setFormError(null);
    if (nextMode === 'json') {
      const current = buildConfigFromEditor();
      setJsonText(JSON.stringify(current ?? draft, null, 2));
      setEditorMode('json');
      return;
    }
    try {
      const parsed = JSON.parse(jsonText) as PlatformMcpServerConfig;
      setDraft({ ...parsed, allowedTools: Array.isArray(parsed.allowedTools) ? parsed.allowedTools : [] });
      setArgsText((parsed.args ?? []).join('\n'));
      setRefsText(mapToLines(parsed.transport === 'stdio' ? parsed.envRefs : parsed.headerRefs));
      setEditorMode('form');
    } catch {
      setFormError(t('admin.mcp.invalidJson', undefined, 'Fix invalid JSON before switching to form view.'));
    }
  };

  const handleRequestTest = () => {
    setFormError(null);
    const config = buildConfigFromEditor();
    if (!config) {
      return;
    }
    setPendingTestConfig(config);
    setConfirmTestOpen(true);
  };

  const handleConfirmTest = async () => {
    setConfirmTestOpen(false);
    if (!pendingTestConfig) {
      return;
    }
    setDiscoveryError(null);
    try {
      const result = await testMutation.mutateAsync({
        scope: queryScope,
        projectId: queryScope === 'project' ? projectId : null,
        config: pendingTestConfig,
      });
      setDiscovery(result.discovery);
      setToolPage(1);
    } catch (err) {
      setDiscovery(null);
      setDiscoveryError(err instanceof Error ? err.message : t('admin.mcp.testFailed', undefined, 'Connection failed.'));
    }
  };

  const handleSave = async () => {
    setFormError(null);
    const config = buildConfigFromEditor();
    if (!config) {
      return;
    }
    try {
      await saveMutation.mutateAsync({
        scope: queryScope,
        projectId: queryScope === 'project' ? projectId : null,
        config,
      });
      UIMessage.success(t('admin.mcp.savedToast', { name: config.name }, `${config.name} saved.`));
      setDrawerOpen(false);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t('admin.mcp.saveFailed', undefined, 'Failed to save server.'));
    }
  };

  const handleToggleEnabled = async (server: PlatformMcpServerConfig) => {
    try {
      const clean = toBaseServerConfig(server);
      await saveMutation.mutateAsync({
        scope: queryScope,
        projectId: queryScope === 'project' ? projectId : null,
        config: { ...clean, enabled: !clean.enabled },
      });
    } catch (err) {
      UIMessage.error(err instanceof Error ? err.message : t('admin.mcp.saveFailed', undefined, 'Failed to save server.'));
    }
  };

  const handleConfirmBuiltin = async () => {
    setBuiltinModalOpen(false);
    if (!builtin || !projectId) {
      return;
    }
    try {
      await saveMutation.mutateAsync({
        scope: 'project',
        projectId,
        config: {
          id: 'kb-labs',
          name: 'KB Labs',
          transport: 'http',
          url: builtin.url,
          enabled: true,
          allowedTools: [],
        },
      });
      UIMessage.success(t('admin.mcp.builtinConnectedToast', undefined, 'Built-in KB Labs MCP enabled for this project.'));
    } catch (err) {
      UIMessage.error(err instanceof Error ? err.message : t('admin.mcp.saveFailed', undefined, 'Failed to save server.'));
    }
  };

  const handleAuthorizeBuiltin = async () => {
    if (!projectId || queryScope !== 'project' || securedMode || !builtinEnabled || !canMintTokens ||
        !builtinPermissions.length || builtinPermissions.some(permission => permission.includes('*'))) {
      return;
    }
    const generation = ++builtinAuthorizationGeneration.current;
    setBuiltinAuthorizationPending(true);
    setBuiltinAuthorizationError(null);
    try {
      const receipt = await authClient.fetch<{ bound: boolean }>('/auth/tokens', {
        method: 'POST',
        body: JSON.stringify({
          name: 'KB Labs built-in MCP',
          purpose: 'mcp',
          allowedProjectIds: [projectId],
          allowedPermissions: builtinPermissions,
          expiresInDays: 30,
          delivery: 'builtin-mcp',
        }),
      });
      if (!receipt.bound) { throw new Error(t('admin.mcp.builtinAuthorizationFailed', undefined, 'Could not authorize built-in MCP.')); }
      if (builtinAuthorizationGeneration.current === generation) {
        setBuiltinAuthorized(true);
        setBuiltinAuthorizationOpen(false);
        setBuiltinPermissions([]);
        UIMessage.success(t('admin.mcp.builtinAuthorized', undefined, 'Authorized for 30 days. Test the connection, then select allowed tools. Revoke the token in API Tokens.'));
      }
    } catch (error) {
      if (builtinAuthorizationGeneration.current === generation) {
        setBuiltinAuthorizationError(error instanceof Error ? error.message :
          t('admin.mcp.builtinAuthorizationFailed', undefined, 'Could not authorize built-in MCP.'));
      }
    } finally {
      if (builtinAuthorizationGeneration.current === generation) { setBuiltinAuthorizationPending(false); }
    }
  };

  const handleConfirmRemove = async () => {
    if (!removeTarget) {
      return;
    }
    const target = removeTarget;
    setRemoveTarget(null);
    try {
      await removeMutation.mutateAsync({
        scope: queryScope,
        projectId: queryScope === 'project' ? projectId : null,
        id: target.server.id,
      });
      UIMessage.success(
        target.isRestore
          ? t('admin.mcp.restoredToast', { name: target.server.name }, `Restored platform default for ${target.server.name}.`)
          : t('admin.mcp.removedToast', { name: target.server.name }, `${target.server.name} removed.`),
      );
    } catch (err) {
      UIMessage.error(err instanceof Error ? err.message : t('admin.mcp.removeFailed', undefined, 'Failed to remove server.'));
    }
  };

  const canSubmitMint =
    Boolean(effectiveConnectProjectId)
    && (
      tokenScopeMode === 'all'
      || (tokenScopeMode === 'role' && Boolean(selectedRoleId))
      || (tokenScopeMode === 'permissions' && selectedPermissions.length > 0)
    );

  const handleMintToken = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!effectiveConnectProjectId || !canSubmitMint) {
      return;
    }
    const gen = ++mintGenerationRef.current;
    setMintingToken(true);
    setMintError(null);
    setRevealedToken(null);
    try {
      const body: Record<string, unknown> = {
        name: tokenName.trim() || t('admin.mcp.defaultTokenName', undefined, 'MCP token'),
        allowedProjectIds: [effectiveConnectProjectId],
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
    setDraft((prev) => {
      const allowedTools = checked
        ? [...new Set([...prev.allowedTools, toolName])]
        : prev.allowedTools.filter((item) => item !== toolName);
      if (editorMode === 'json') {
        try {
          const parsed = JSON.parse(jsonText) as Record<string, unknown>;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            setJsonText(JSON.stringify({ ...parsed, allowedTools }, null, 2));
          }
        } catch {
          // Keep user's unparsed JSON text until fixed.
        }
      }
      return { ...prev, allowedTools };
    });
  };

  const generated = builtin
    ? generateExternalMcpConfig(selectedClient, builtin.url, { authRequired: mcpAuthRequired })
    : null;

  const provenanceLabel = (kind: 'platform' | 'project' | 'inherited' | 'override'): string => {
    if (kind === 'platform') {
      return t('admin.mcp.provenancePlatform', undefined, 'Platform default');
    }
    if (kind === 'inherited') {
      return t('admin.mcp.provenanceInherited', undefined, 'Inherited from platform');
    }
    if (kind === 'override') {
      return t('admin.mcp.provenanceOverride', undefined, 'Project override');
    }
    return t('admin.mcp.provenanceProject', undefined, 'Project server');
  };

  const handleToggleUserMcpPolicy = async (checked: boolean) => {
    try {
      await policyMutation.mutateAsync({ allowUserMcpServers: checked });
      UIMessage.success(
        checked
          ? t('admin.mcp.policyUpdatedEnabled', undefined, 'Personal user MCP servers enabled.')
          : t('admin.mcp.policyUpdatedDisabled', undefined, 'Personal user MCP servers disabled.'),
      );
    } catch (err) {
      UIMessage.error(
        err instanceof Error ? err.message : t('admin.mcp.policyUpdateFailed', undefined, 'Failed to update MCP policy.'),
      );
    }
  };

  const handleToggleSharedOAuthPolicy = async (checked: boolean) => {
    try {
      await policyMutation.mutateAsync({ allowSharedOAuthGrants: checked });
      UIMessage.success(t('admin.mcp.policySavedToast', undefined, 'MCP policy updated.'));
    } catch (err) {
      UIMessage.error(
        err instanceof Error ? err.message : t('admin.mcp.policyUpdateFailed', undefined, 'Failed to update MCP policy.'),
      );
    }
  };

  const handleSaveAllowedDomains = async () => {
    const parsedDomains = domainsInput
      .split(/[\s,]+/)
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean);
    try {
      await policyMutation.mutateAsync({ allowedRemoteDomains: parsedDomains });
      UIMessage.success(t('admin.mcp.policySavedToast', undefined, 'MCP policy updated.'));
    } catch (err) {
      UIMessage.error(
        err instanceof Error ? err.message : t('admin.mcp.policyUpdateFailed', undefined, 'Failed to update MCP policy.'),
      );
    }
  };

  const handleToggleOfficialRegistryFeed = async (enabled: boolean) => {
    const existing = snapshot?.mcpPolicy?.catalogFeeds ?? [];
    const others = existing.filter((f) => f.id !== 'official-registry' && f.url !== OFFICIAL_MCP_REGISTRY_FEED_URL);
    const nextFeeds = [
      ...others,
      {
        id: 'official-registry',
        name: 'Official MCP Registry',
        url: OFFICIAL_MCP_REGISTRY_FEED_URL,
        enabled,
      },
    ];
    try {
      await policyMutation.mutateAsync({ catalogFeeds: nextFeeds });
      UIMessage.success(t('admin.mcp.policySavedToast', undefined, 'MCP policy updated.'));
    } catch (err) {
      UIMessage.error(
        err instanceof Error ? err.message : t('admin.mcp.policyUpdateFailed', undefined, 'Failed to update MCP policy.'),
      );
    }
  };

  const handleStartOAuth = async (
    server: PlatformMcpServerConfig,
    grantKind: 'per-user' | 'service-account',
  ) => {
    try {
      const started = await startOAuthMutation.mutateAsync({
        scope: queryScope,
        projectId: queryScope === 'project' ? projectId : null,
        serverId: server.id,
        grantKind,
        returnPath: '/admin/platform/mcp',
      });
      window.location.assign(started.authorizationUrl);
    } catch (err) {
      UIMessage.error(
        err instanceof Error ? err.message : t('admin.mcp.oauthStartFailed', undefined, 'Failed to start OAuth authorization.'),
      );
    }
  };

  const handleDisconnectOAuth = async (
    server: PlatformMcpServerConfig,
    grantKind: 'per-user' | 'service-account',
  ) => {
    try {
      await disconnectOAuthMutation.mutateAsync({
        scope: queryScope,
        projectId: queryScope === 'project' ? projectId : null,
        serverId: server.id,
        grantKind,
      });
      UIMessage.success(t('admin.mcp.oauthDisconnectedToast', { name: server.name }, `Disconnected ${server.name}.`));
    } catch (err) {
      UIMessage.error(
        err instanceof Error ? err.message : t('admin.mcp.oauthDisconnectFailed', undefined, 'Failed to disconnect OAuth grant.'),
      );
    }
  };

  const handleProposalAction = async (proposal: PlatformMcpProposal, action: 'approve' | 'decline') => {
    const label = proposal.config?.name ?? proposal.serverId;
    try {
      if (action === 'approve') {
        await approveProposalMutation.mutateAsync({
          id: proposal.proposalId,
          scope: proposal.scope,
          projectId: proposal.projectId ?? null,
        });
        UIMessage.success(
          t('admin.mcp.proposalApprovedToast', { name: label }, `Approved MCP proposal for ${label}.`),
        );
      } else {
        await declineProposalMutation.mutateAsync({
          id: proposal.proposalId,
          scope: proposal.scope,
          projectId: proposal.projectId ?? null,
        });
        UIMessage.success(
          t('admin.mcp.proposalDeclinedToast', { name: label }, `Declined MCP proposal for ${label}.`),
        );
      }
    } catch (err) {
      UIMessage.error(
        err instanceof Error ? err.message : t('admin.mcp.proposalActionFailed', undefined, 'Failed to update proposal.'),
      );
    }
  };

  const toggleProposalTools = (proposalId: string) => {
    setExpandedProposalIds((prev) => {
      const next = new Set(prev);
      if (next.has(proposalId)) {
        next.delete(proposalId);
      } else {
        next.add(proposalId);
      }
      return next;
    });
  };

  const activeScopeLabel =
    queryScope === 'platform'
      ? t('admin.mcp.scopePlatformNote', undefined, 'Platform defaults apply to all projects unless overridden by a project.')
      : t(
          'admin.mcp.scopeProjectNote',
          { project: currentProject?.name ?? projectId ?? '' },
          `Changes apply to ${currentProject?.name ?? projectId ?? 'this project'}. Disabling an inherited server keeps a disabled override.`,
        );

  return (
    <UIPage width="narrow">
      <UIPageHeader
        title={t('admin.mcp.title', undefined, 'MCP servers')}
        description={t(
          'admin.mcp.description',
          undefined,
          'Manage outbound MCP connections and onboard external coding agents across platform and project scopes.',
        )}
        actions={
          activeTab === 'servers' ? (
            <div className={styles.headerActions}>
              <UIButton onClick={() => setImportOpen(true)}>
                {t('admin.mcp.importButton', undefined, 'Import mcp.json')}
              </UIButton>
              <UIButton variant="primary" onClick={openNewServer}>
                {t('admin.mcp.addServer', undefined, 'Add server')}
              </UIButton>
            </div>
          ) : undefined
        }
      />

      <UITabs
        activeKey={activeTab}
        onChange={handleTabChange}
        items={[
          { key: 'servers', label: t('admin.mcp.tabServers', undefined, 'MCP servers'), children: null },
          { key: 'connect', label: t('admin.mcp.tabConnect', undefined, 'Connect external agent'), children: null },
        ]}
      />

      {fallbackCopy && (
        <div className={styles.fallbackBox}>
          <UIAlert
            variant="info"
            message={t(
              'admin.mcp.clipboardFallback',
              { label: fallbackCopy.label },
              `Clipboard access is unavailable. Copy ${fallbackCopy.label} manually below:`,
            )}
            description={<UICodeBlock code={fallbackCopy.text} wrappable={false} copyable={false} />}
            closable
            onClose={() => setFallbackCopy(null)}
          />
        </div>
      )}

      {activeTab === 'servers' ? (
        <div className={styles.tabBody}>
          {canManagePlatform && projectId && (
            <div className={styles.toolbar}>
              <UISegmented
                aria-label={t('admin.mcp.scopeAriaLabel', undefined, 'MCP scope')}
                value={queryScope}
                onChange={(val) => handleScopeChange(val === 'project' ? 'project' : 'platform')}
                options={[
                  { value: 'platform', label: t('admin.mcp.scopePlatform', undefined, 'Platform') },
                  {
                    value: 'project',
                    label: t('admin.mcp.scopeProject', { project: currentProject?.name ?? projectId }, `Project: ${currentProject?.name ?? projectId}`),
                  },
                ]}
              />
            </div>
          )}

          <p className={styles.scopeNote}>{activeScopeLabel}</p>

          {pendingProposals.length > 0 && (
            <section className={styles.panel} aria-label={t('admin.mcp.proposalsTitle', undefined, 'Pending MCP proposals')}>
              <div className={styles.panelHeader}>
                <div className={styles.panelTitleBlock}>
                  <h2 className={styles.panelTitle}>
                    {t('admin.mcp.proposalsTitle', undefined, 'Pending MCP proposals')}
                  </h2>
                  <p className={styles.panelDesc}>
                    {t(
                      'admin.mcp.proposalsDesc',
                      undefined,
                      'Review server change requests from agents or external MCP clients before they take effect.',
                    )}
                  </p>
                </div>
                <UITag>{pendingProposals.length}</UITag>
              </div>
              <ul className={styles.list}>
                {pendingProposals.map((proposal) => {
                  const cfg = proposal.config;
                  const target = cfg
                    ? cfg.transport === 'stdio'
                      ? [cfg.command ?? '', ...(cfg.args ?? [])].filter(Boolean).join(' ')
                      : (cfg.url ?? '')
                    : '';
                  const tools = cfg?.allowedTools ?? [];
                  const isLarge = tools.length > 10;
                  const isExpanded = expandedProposalIds.has(proposal.proposalId);
                  const filter = (proposalToolFilters[proposal.proposalId] ?? '').trim().toLowerCase();
                  const filteredProposalTools = filter
                    ? tools.filter((name) => name.toLowerCase().includes(filter))
                    : tools;
                  const opLabel =
                    proposal.operation === 'add'
                      ? t('admin.mcp.proposalOpAdd', undefined, 'Add')
                      : proposal.operation === 'update'
                        ? t('admin.mcp.proposalOpUpdate', undefined, 'Update')
                        : t('admin.mcp.proposalOpRemove', undefined, 'Remove');
                  return (
                    <li key={proposal.proposalId} className={styles.proposalItem}>
                      <div className={styles.proposalTop}>
                        <div className={styles.rowMain}>
                          <div className={styles.rowTitleLine}>
                            <UITag>{opLabel}</UITag>
                            <span className={styles.rowName}>{cfg?.name ?? proposal.serverId}</span>
                            {cfg && <UITag>{cfg.transport.toUpperCase()}</UITag>}
                          </div>
                          <div className={styles.rowMeta}>
                            <span className={styles.rowId}>{proposal.serverId}</span>
                            <span>·</span>
                            <span>
                              {t(
                                'admin.mcp.proposalRequestedBy',
                                { actor: proposal.requestedByActorId },
                                `Requested by ${proposal.requestedByActorId}`,
                              )}
                            </span>
                            {cfg && (
                              <>
                                <span>·</span>
                                <span>
                                  {t(
                                    'admin.mcp.proposalToolsCount',
                                    { count: tools.length },
                                    `${tools.length} allowed tools`,
                                  )}
                                </span>
                              </>
                            )}
                          </div>
                          {target && (
                            <div className={styles.proposalMetaLine}>
                              {t('admin.mcp.proposalTarget', { target }, `Target: ${target}`)}
                            </div>
                          )}
                          {proposal.reason && (
                            <div className={styles.proposalReason}>{proposal.reason}</div>
                          )}
                        </div>
                        <div className={styles.rowActions}>
                          <UIButton
                            variant="default"
                            size="small"
                            loading={declineProposalMutation.isPending}
                            onClick={() => void handleProposalAction(proposal, 'decline')}
                          >
                            {t('admin.mcp.proposalDecline', undefined, 'Decline')}
                          </UIButton>
                          <UIButton
                            variant="primary"
                            size="small"
                            loading={approveProposalMutation.isPending}
                            onClick={() => void handleProposalAction(proposal, 'approve')}
                          >
                            {t('admin.mcp.proposalApprove', undefined, 'Approve')}
                          </UIButton>
                        </div>
                      </div>
                      {tools.length > 0 && (
                        <div className={styles.proposalTools}>
                          {isLarge ? (
                            <UIButton
                              variant="text"
                              size="small"
                              onClick={() => toggleProposalTools(proposal.proposalId)}
                            >
                              {isExpanded
                                ? t('admin.mcp.proposalHideTools', undefined, 'Hide allowed tools')
                                : t(
                                    'admin.mcp.proposalShowTools',
                                    { count: tools.length },
                                    `Show allowed tools (${tools.length})`,
                                  )}
                            </UIButton>
                          ) : null}
                          {(!isLarge || isExpanded) && (
                            <div className={styles.proposalToolsBody}>
                              {isLarge && (
                                <UIInput
                                  value={proposalToolFilters[proposal.proposalId] ?? ''}
                                  onChange={(value: string) =>
                                    setProposalToolFilters((prev) => ({
                                      ...prev,
                                      [proposal.proposalId]: value,
                                    }))
                                  }
                                  placeholder={t('admin.mcp.proposalFilterTools', undefined, 'Filter proposed tools…')}
                                />
                              )}
                              <div className={styles.proposalToolTags}>
                                {filteredProposalTools.slice(0, 60).map((toolName) => (
                                  <UITag key={toolName}>{toolName}</UITag>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            </section>
          )}

          {queryScope === 'project' && snapshot && builtin && mcpAuthRequired && !securedMode && builtinEnabled && canMintTokens && (
            <section className={styles.panel}>
              <div className={styles.panelBody}>
                <div className={styles.panelTitleBlock}>
                  <h2 className={styles.panelTitle}>{t('admin.mcp.builtinTitle', undefined, 'Built-in KB Labs MCP')}</h2>
                  <p className={styles.panelDesc}>
                    {builtinAuthorized
                      ? t('admin.mcp.builtinAuthorized', undefined, 'Authorized for 30 days. Test the connection, then select allowed tools. Revoke the token in API Tokens.')
                      : t('admin.mcp.builtinAuthorizationDescription', undefined, 'Authorize this project with a scoped token valid for 30 days. Revoke it in API Tokens.')}
                  </p>
                </div>
                <div className={styles.builtinActions}>
                  <UIButton variant="default" onClick={() => {
                    setBuiltinPermissions([]);
                    setBuiltinAuthorizationError(null);
                    setBuiltinAuthorizationOpen(true);
                  }}>
                    {t('admin.mcp.authorizeBuiltin', undefined, 'Authorize built-in MCP')}
                  </UIButton>
                </div>
              </div>
            </section>
          )}

          {queryScope === 'project' && builtin && !builtinEnabled && (
            <section className={styles.panel}>
              <div className={styles.panelBody}>
                <div className={styles.panelTitleBlock}>
                  <h2 className={styles.panelTitle}>
                    {t('admin.mcp.builtinTitle', undefined, 'Built-in KB Labs MCP')}
                  </h2>
                  <p className={styles.panelDesc}>
                    {t(
                      'admin.mcp.builtinDescription',
                      undefined,
                      'Streamable HTTP endpoint for this project without stored secrets. Enabling requires explicit confirmation.',
                    )}
                  </p>
                </div>
                <div className={styles.endpointRow}>
                  <code className={styles.endpointUrl}>{builtin.url}</code>
                  <UICopyButton
                    value={builtin.url}
                    size="small"
                    aria-label={t('admin.mcp.copyEndpointAria', undefined, 'Copy MCP endpoint URL')}
                    onCopyError={() =>
                      setFallbackCopy({
                        label: t('admin.mcp.endpointLabel', undefined, 'MCP endpoint'),
                        text: builtin.url,
                      })
                    }
                  />
                </div>
                <div className={styles.builtinActions}>
                  <UIButton variant="default" onClick={() => setBuiltinModalOpen(true)}>
                    {t('admin.mcp.connectBuiltin', undefined, 'Connect built-in KB Labs MCP')}
                  </UIButton>
                  <UICopyButton
                    variant="default"
                    size="middle"
                    value={() => buildBuiltinMcpClipboardJson(builtin.url)}
                    label={t('admin.mcp.copyMcpConfig', undefined, 'Copy MCP config')}
                    onCopyError={() =>
                      setFallbackCopy({
                        label: t('admin.mcp.mcpConfigLabel', undefined, 'MCP config'),
                        text: buildBuiltinMcpClipboardJson(builtin.url),
                      })
                    }
                  />
                </div>
              </div>
            </section>
          )}

          <section className={styles.panel}>
            {mcpQuery.isLoading ? (
              <div className={styles.panelBody}>
                <UISkeletonList
                  rows={4}
                  avatar="square"
                  trailing="action"
                  bordered={false}
                  label={t('admin.mcp.loading', undefined, 'Loading MCP servers…')}
                />
              </div>
            ) : mcpQuery.isError ? (
              <div className={styles.panelBody}>
                <UIAlert
                  variant="error"
                  message={t('admin.mcp.loadError', undefined, 'Failed to load MCP servers')}
                  description={mcpQuery.error instanceof Error ? mcpQuery.error.message : undefined}
                />
              </div>
            ) : displayedServers.length === 0 ? (
              <div className={styles.emptyState}>
                <UIEmptyState
                  title={t('admin.mcp.emptyTitle', undefined, 'No MCP servers configured')}
                  description={t(
                    'admin.mcp.emptyDescription',
                    undefined,
                    'Add a remote HTTP/SSE or local stdio MCP server to connect external tools.',
                  )}
                />
              </div>
            ) : (
              <ul className={styles.list}>
                {displayedServers.map(({ server, provenance }) => {
                  const isRestore = queryScope === 'project' && provenance === 'override';
                  const isOAuth = server.auth?.type === 'oauth';
                  const oauthEntry = oauthStatusMap[server.id];
                  const hasPersonalGrant = Boolean(oauthEntry?.personal?.connected);
                  const hasSharedGrant = Boolean(oauthEntry?.shared?.connected);
                  const canSharedGrant =
                    isOAuth
                    && server.auth?.credentialMode === 'shared-optional'
                    && snapshot?.mcpPolicy?.allowSharedOAuthGrants !== false;
                  return (
                    <li key={server.id} className={styles.row}>
                      <div className={styles.rowMain}>
                        <div className={styles.rowTitleLine}>
                          <span className={styles.rowName}>{server.name}</span>
                          <UITag>{server.transport.toUpperCase()}</UITag>
                          {isOAuth && <UITag>OAuth 2.1</UITag>}
                          <UIStatusMark
                            tone={server.enabled ? 'success' : 'default'}
                            label={
                              server.enabled
                                ? t('admin.mcp.statusEnabled', undefined, 'Enabled')
                                : t('admin.mcp.statusDisabled', undefined, 'Disabled')
                            }
                          />
                          {isOAuth && (
                            <UIStatusMark
                              tone={hasPersonalGrant || hasSharedGrant ? 'success' : 'warning'}
                              label={
                                hasPersonalGrant
                                  ? t('admin.mcp.oauthConnectedPersonal', undefined, 'Connected (personal)')
                                  : hasSharedGrant
                                    ? t('admin.mcp.oauthConnectedShared', undefined, 'Connected (shared)')
                                    : t('admin.mcp.oauthRequired', undefined, 'Authorization required')
                              }
                            />
                          )}
                        </div>
                        <div className={styles.rowMeta}>
                          <span className={styles.rowId}>{server.id}</span>
                          <span>·</span>
                          <span>{provenanceLabel(provenance)}</span>
                          <span>·</span>
                          <span>{formatAllowedToolsCount(server.allowedTools.length, locale, t)}</span>
                        </div>
                      </div>
                      <div className={styles.rowActions}>
                        {isOAuth && (
                          hasPersonalGrant ? (
                            <UIButton
                              variant="text"
                              size="small"
                              loading={disconnectOAuthMutation.isPending}
                              onClick={() => void handleDisconnectOAuth(server, 'per-user')}
                            >
                              {t('admin.mcp.oauthDisconnect', undefined, 'Disconnect')}
                            </UIButton>
                          ) : (
                            <UIButton
                              variant="default"
                              size="small"
                              loading={startOAuthMutation.isPending}
                              onClick={() => void handleStartOAuth(server, 'per-user')}
                            >
                              {t('admin.mcp.oauthAuthorize', undefined, 'Authorize')}
                            </UIButton>
                          )
                        )}
                        {canSharedGrant && (
                          hasSharedGrant ? (
                            <UIButton
                              variant="text"
                              size="small"
                              loading={disconnectOAuthMutation.isPending}
                              onClick={() => void handleDisconnectOAuth(server, 'service-account')}
                            >
                              {t('admin.mcp.oauthDisconnectShared', undefined, 'Disconnect shared')}
                            </UIButton>
                          ) : (
                            <UIButton
                              variant="text"
                              size="small"
                              loading={startOAuthMutation.isPending}
                              onClick={() => void handleStartOAuth(server, 'service-account')}
                            >
                              {t('admin.mcp.oauthAuthorizeShared', undefined, 'Authorize shared')}
                            </UIButton>
                          )
                        )}
                        <UIButton
                          variant="text"
                          size="small"
                          aria-label={t('admin.mcp.editAria', { name: server.name }, `Edit ${server.name}`)}
                          onClick={() => openEditServer(server)}
                        >
                          {t('admin.mcp.edit', undefined, 'Edit')}
                        </UIButton>
                        <UIButton
                          variant="text"
                          size="small"
                          onClick={() => void handleToggleEnabled(server)}
                        >
                          {server.enabled
                            ? t('admin.mcp.disable', undefined, 'Disable')
                            : t('admin.mcp.enable', undefined, 'Enable')}
                        </UIButton>
                        {(queryScope === 'platform' || provenance !== 'inherited') && (
                          <UIButton
                            variant="text"
                            size="small"
                            className={!isRestore ? styles.quietDangerBtn : undefined}
                            onClick={() => setRemoveTarget({ server, isRestore })}
                          >
                            {isRestore
                              ? t('admin.mcp.restoreDefault', undefined, 'Restore default')
                              : t('admin.mcp.remove', undefined, 'Remove')}
                          </UIButton>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {queryScope === 'platform' && canManagePlatform && snapshot && (
            <section className={styles.panel}>
              <div className={styles.policyRow}>
                <div className={styles.panelTitleBlock}>
                  <h2 className={styles.panelTitle}>
                    {t('admin.mcp.policyTitle', undefined, 'Personal user MCP connections')}
                  </h2>
                  <p className={styles.panelDesc}>
                    {t(
                      'admin.mcp.policyDesc',
                      undefined,
                      'Allow individual developers to connect their own personal MCP servers additively in Settings → Personal MCP servers. Personal servers never override platform or project servers, and default to off in secured mode.',
                    )}
                  </p>
                </div>
                <UISwitch
                  aria-label={t('admin.mcp.policyToggleLabel', undefined, 'Allow personal user MCP servers')}
                  checked={snapshot.mcpPolicy?.allowUserMcpServers !== false}
                  loading={policyMutation.isPending}
                  onChange={(checked: boolean) => void handleToggleUserMcpPolicy(checked)}
                />
              </div>
              <div className={styles.policyRow}>
                <div className={styles.panelTitleBlock}>
                  <h2 className={styles.panelTitle}>
                    {t('admin.mcp.sharedOAuthPolicyTitle', undefined, 'Shared service-account OAuth grants')}
                  </h2>
                  <p className={styles.panelDesc}>
                    {t(
                      'admin.mcp.sharedOAuthPolicyDesc',
                      undefined,
                      'Allow administrators to explicitly authorize a shared OAuth grant for a platform or project server.',
                    )}
                  </p>
                </div>
                <UISwitch
                  aria-label={t('admin.mcp.sharedOAuthPolicyToggle', undefined, 'Allow shared service-account OAuth grants')}
                  checked={snapshot.mcpPolicy?.allowSharedOAuthGrants !== false}
                  loading={policyMutation.isPending}
                  onChange={(checked: boolean) => void handleToggleSharedOAuthPolicy(checked)}
                />
              </div>
              <div className={styles.policyRow}>
                <div className={styles.panelTitleBlock}>
                  <h2 className={styles.panelTitle}>
                    {t('admin.mcp.officialRegistryTitle', undefined, 'Official MCP Registry feed')}
                  </h2>
                  <p className={styles.panelDesc}>
                    {t(
                      'admin.mcp.officialRegistryDesc',
                      undefined,
                      'Include remote HTTPS servers from registry.modelcontextprotocol.io in Marketplace discovery.',
                    )}
                  </p>
                </div>
                <UISwitch
                  aria-label={t('admin.mcp.officialRegistryToggle', undefined, 'Enable official MCP Registry feed')}
                  checked={Boolean(
                    snapshot.mcpPolicy?.catalogFeeds?.some(
                      (f) => (f.id === 'official-registry' || f.url === OFFICIAL_MCP_REGISTRY_FEED_URL) && f.enabled,
                    ),
                  )}
                  loading={policyMutation.isPending}
                  onChange={(checked: boolean) => void handleToggleOfficialRegistryFeed(checked)}
                />
              </div>
              <div className={styles.panelBody}>
                <UIField
                  label={t('admin.mcp.allowedDomainsLabel', undefined, 'Allowed remote domains (optional)')}
                  htmlFor="mcp-allowed-domains"
                >
                  <div className={styles.domainsRow}>
                    <div className={styles.domainsInputWrap}>
                      <UIInput
                        id="mcp-allowed-domains"
                        value={domainsInput}
                        onChange={setDomainsInput}
                        placeholder="mcp.figma.com, *.linear.app"
                      />
                    </div>
                    <UIButton
                      loading={policyMutation.isPending}
                      onClick={() => void handleSaveAllowedDomains()}
                    >
                      {t('admin.mcp.saveDomains', undefined, 'Save')}
                    </UIButton>
                  </div>
                </UIField>
                <p className={styles.fieldHint}>
                  {t(
                    'admin.mcp.allowedDomainsHint',
                    undefined,
                    'Leave empty to permit any HTTPS domain passing SSRF checks. Supports exact domains and *.example.com wildcards.',
                  )}
                </p>
              </div>
            </section>
          )}
        </div>
      ) : (
        <div className={styles.tabBody}>
          {(projects.length > 1 || builtin) && (
            <div className={styles.connectTopBar}>
              {projects.length > 1 && (
                <div className={styles.connectProjectSelect}>
                  <UISelect
                    id="mcp-connect-project"
                    fullWidth
                    aria-label={t('admin.mcp.connectProjectLabel', undefined, 'Project')}
                    value={effectiveConnectProjectId ?? undefined}
                    onChange={(value) => setConnectProjectId(String(value))}
                    options={projects.map((p) => ({ value: p.id, label: p.name }))}
                  />
                </div>
              )}
              {builtin && (
                <div className={styles.endpointChip}>
                  <span className={styles.endpointChipLabel}>
                    {t('admin.mcp.endpointLabel', undefined, 'Endpoint')}
                  </span>
                  <code className={styles.endpointChipUrl}>{builtin.url}</code>
                  <UICopyButton
                    value={builtin.url}
                    size="small"
                    aria-label={t('admin.mcp.copyEndpointAria', undefined, 'Copy MCP endpoint URL')}
                    onCopyError={() =>
                      setFallbackCopy({
                        label: t('admin.mcp.endpointLabel', undefined, 'MCP endpoint'),
                        text: builtin.url,
                      })
                    }
                  />
                </div>
              )}
            </div>
          )}

          {!effectiveConnectProjectId ? (
            <section className={styles.panel}>
              {projectsQuery.isLoading ? (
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
          ) : !builtin ? (
            <section className={styles.panel}>
              <div className={styles.panelBody}>
                {projectBuiltinQuery.isLoading || mcpQuery.isLoading ? (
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
                      projectBuiltinQuery.error instanceof Error
                        ? projectBuiltinQuery.error.message
                        : t(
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
                        { project: connectProject?.name ?? effectiveConnectProjectId },
                        `Connect an external client to ${connectProject?.name ?? effectiveConnectProjectId} using environment variable references instead of plaintext secrets.`,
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

                  {generated && (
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
                  )}
                </div>
              </section>

              <section className={styles.panel}>
                <div className={styles.panelHeader}>
                  <div className={styles.panelTitleBlock}>
                    <h2 className={styles.panelTitle}>
                      {t('admin.mcp.mintTokenTitle', undefined, 'Project-scoped MCP token')}
                    </h2>
                    <p className={styles.panelDesc}>
                      {t(
                        'admin.mcp.mintTokenDesc',
                        undefined,
                        'Create a personal access token scoped to this project. Export it as KB_MCP_TOKEN in your shell — secrets are shown once and never stored.',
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
                            title="KB_MCP_TOKEN"
                            language="bash"
                            code={`export KB_MCP_TOKEN=${revealedToken}`}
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
                                setFallbackCopy({
                                  label: 'KB_MCP_TOKEN',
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
        </div>
      )}

      <UIDrawer
        open={drawerOpen}
        onClose={() => setDrawerOpen(false)}
        title={
          draft.id && displayedServers.some((item) => item.server.id === draft.id)
            ? t('admin.mcp.editServerTitle', { name: draft.name || draft.id }, `Edit ${draft.name || draft.id}`)
            : t('admin.mcp.addServerTitle', undefined, 'Add MCP server')
        }
        width={620}
        footer={
          <div className={styles.drawerFooter}>
            <UIButton variant="default" loading={testMutation.isPending} onClick={handleRequestTest}>
              {t('admin.mcp.testConnection', undefined, 'Test connection')}
            </UIButton>
            <div className={styles.drawerFooterGroup}>
              <UIButton variant="default" onClick={() => setDrawerOpen(false)}>
                {t('admin.platform.cancel', undefined, 'Cancel')}
              </UIButton>
              <UIButton variant="primary" loading={saveMutation.isPending} onClick={() => void handleSave()}>
                {t('admin.mcp.saveServer', undefined, 'Save server')}
              </UIButton>
            </div>
          </div>
        }
      >
        <div className={styles.editorModeRow}>
          <UISegmented
            aria-label={t('admin.mcp.editorModeLabel', undefined, 'Editor mode')}
            value={editorMode}
            onChange={(val) => handleSwitchEditorMode(val === 'json' ? 'json' : 'form')}
            options={[
              { value: 'form', label: t('admin.mcp.modeForm', undefined, 'Form') },
              { value: 'json', label: 'JSON' },
            ]}
          />
          <div className={styles.enabledControl}>
            <span className={styles.enabledLabel}>
              {t('admin.mcp.enabledLabel', undefined, 'Enabled')}
            </span>
            <UISwitch
              checked={draft.enabled}
              onChange={(checked) => {
                setDraft((prev) => ({ ...prev, enabled: checked }));
                if (editorMode === 'json') {
                  try {
                    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
                    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                      setJsonText(JSON.stringify({ ...parsed, enabled: checked }, null, 2));
                    }
                  } catch {
                    // Keep user's unparsed JSON text until fixed.
                  }
                }
              }}
              aria-label={t('admin.mcp.enabledLabel', undefined, 'Enabled')}
            />
          </div>
        </div>

        {formError && (
          <div className={styles.formErrorBox}>
            <UIAlert variant="error" message={formError} />
          </div>
        )}

        {editorMode === 'json' ? (
          <UIField label={t('admin.mcp.jsonLabel', undefined, 'Server configuration JSON')}>
            <UIInputTextArea
              rows={14}
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
              className={styles.monoTextarea}
            />
          </UIField>
        ) : (
          <div className={styles.formGrid}>
            <UIField label={t('admin.mcp.serverNameLabel', undefined, 'Server name')} htmlFor="mcp-server-name">
              <UIInput
                id="mcp-server-name"
                value={draft.name}
                onChange={(val) => setDraft((prev) => ({ ...prev, name: val }))}
                placeholder="Linear"
              />
            </UIField>
            <UIField label={t('admin.mcp.serverIdLabel', undefined, 'Server ID')} htmlFor="mcp-server-id">
              <UIInput
                id="mcp-server-id"
                value={draft.id}
                onChange={(val) => setDraft((prev) => ({ ...prev, id: val }))}
                placeholder="linear"
              />
            </UIField>
            <UIField label={t('admin.mcp.transportLabel', undefined, 'Transport')} htmlFor="mcp-server-transport">
              <UISelect
                id="mcp-server-transport"
                fullWidth
                value={draft.transport}
                onChange={(value) => {
                  const nextTransport = value as 'stdio' | 'sse' | 'http';
                  setDraft((prev) => ({
                    ...prev,
                    transport: nextTransport,
                    ...(nextTransport === 'stdio'
                      ? { url: undefined, command: prev.command ?? '' }
                      : { command: undefined, args: undefined, url: prev.url ?? '' }),
                  }));
                }}
                options={[
                  { value: 'http', label: 'Streamable HTTP' },
                  { value: 'sse', label: 'SSE' },
                  { value: 'stdio', label: t('admin.mcp.transportStdio', undefined, 'Stdio (local)'), disabled: securedMode },
                ]}
              />
            </UIField>

            {draft.transport === 'stdio' ? (
              <>
                <UIField label={t('admin.mcp.commandLabel', undefined, 'Command')} htmlFor="mcp-server-command">
                  <UIInput
                    id="mcp-server-command"
                    value={draft.command ?? ''}
                    onChange={(val) => setDraft((prev) => ({ ...prev, command: val }))}
                    placeholder="npx"
                  />
                </UIField>
                <div className={styles.formFull}>
                  <UIField label={t('admin.mcp.argsLabel', undefined, 'Arguments (one per line)')}>
                    <UIInputTextArea
                      rows={3}
                      value={argsText}
                      onChange={(e) => setArgsText(e.target.value)}
                      placeholder={'-y\n@modelcontextprotocol/server-filesystem'}
                    />
                  </UIField>
                </div>
              </>
            ) : (
              <>
                <UIField label={t('admin.mcp.authTypeLabel', undefined, 'Authentication')} htmlFor="mcp-auth-type">
                  <UISelect
                    id="mcp-auth-type"
                    fullWidth
                    value={draft.auth?.type ?? (refsText.trim() ? 'envRef' : 'none')}
                    onChange={(value) => {
                      const nextType = value as 'none' | 'envRef' | 'oauth';
                      setDraft((prev) => ({
                        ...prev,
                        auth:
                          nextType === 'oauth'
                            ? { type: 'oauth', credentialMode: prev.auth?.credentialMode ?? 'per-user', ...(prev.auth?.scopes ? { scopes: prev.auth.scopes } : {}) }
                            : { type: nextType },
                      }));
                    }}
                    options={[
                      { value: 'none', label: t('admin.mcp.authNone', undefined, 'None') },
                      { value: 'envRef', label: t('admin.mcp.authEnvRef', undefined, 'Env secret ref') },
                      { value: 'oauth', label: 'OAuth 2.1' },
                    ]}
                  />
                </UIField>
                <div className={styles.formFull}>
                  <UIField label={t('admin.mcp.urlLabel', undefined, 'Endpoint URL')} htmlFor="mcp-server-url">
                    <UIInput
                      id="mcp-server-url"
                      value={draft.url ?? ''}
                      onChange={(val) => setDraft((prev) => ({ ...prev, url: val }))}
                      placeholder="https://mcp.example.com/mcp"
                    />
                  </UIField>
                </div>
                {draft.auth?.type === 'oauth' && (
                  <>
                    <div className={styles.formFull}>
                      <UIField label={t('admin.mcp.oauthModeLabel', undefined, 'OAuth access')} htmlFor="mcp-oauth-mode">
                        <UISelect
                          id="mcp-oauth-mode"
                          fullWidth
                          value={
                            snapshot?.mcpPolicy?.allowSharedOAuthGrants === true
                              ? (draft.auth.credentialMode ?? 'per-user')
                              : 'per-user'
                          }
                          onChange={(value) =>
                            setDraft((prev) => ({
                              ...prev,
                              auth: {
                                type: 'oauth',
                                credentialMode:
                                  value === 'shared-optional' && snapshot?.mcpPolicy?.allowSharedOAuthGrants === true
                                    ? 'shared-optional'
                                    : 'per-user',
                                ...(prev.auth?.scopes ? { scopes: prev.auth.scopes } : {}),
                              },
                            }))
                          }
                          options={[
                            { value: 'per-user', label: t('plugins.mcpCatalog.oauthPerUser', undefined, 'Per-user (default)') },
                            ...(snapshot?.mcpPolicy?.allowSharedOAuthGrants === true
                              ? [{ value: 'shared-optional', label: t('plugins.mcpCatalog.oauthShared', undefined, 'Shared service account') }]
                              : []),
                          ]}
                        />
                      </UIField>
                    </div>
                    <div className={styles.formFull}>
                      <UIField label={t('admin.mcp.oauthScopesLabel', undefined, 'OAuth scopes (optional)')} htmlFor="mcp-oauth-scopes">
                        <UIInput
                          id="mcp-oauth-scopes"
                          value={oauthScopesText}
                          onChange={setOauthScopesText}
                          placeholder="files:read issues:write"
                        />
                      </UIField>
                      <p className={styles.fieldHint}>
                        {t(
                          'admin.mcp.oauthScopesHint',
                          undefined,
                          "Space-separated. Leave empty to use the server's default scopes.",
                        )}
                      </p>
                    </div>
                  </>
                )}
              </>
            )}

            {draft.auth?.type !== 'oauth' && (
              <div className={styles.formFull}>
                <UIField
                  label={
                    draft.transport === 'stdio'
                      ? t('admin.mcp.envRefsLabel', undefined, 'Environment variable references')
                      : t('admin.mcp.headerRefsLabel', undefined, 'Header secret references')
                  }
                >
                  <UIInputTextArea
                    rows={2}
                    value={refsText}
                    onChange={(e) => setRefsText(e.target.value)}
                    placeholder={
                      draft.transport === 'stdio'
                        ? 'API_TOKEN=${KB_MCP_API_TOKEN}'
                        : 'Authorization=${KB_MCP_TOKEN}'
                    }
                  />
                </UIField>
                <p className={styles.fieldHint}>
                  {t(
                    'admin.mcp.secretRefHint',
                    undefined,
                    'Use ${KB_MCP_NAME} references only. Plaintext secrets are rejected and never stored.',
                  )}
                </p>
              </div>
            )}
          </div>
        )}

        {discoveryError && (
          <div className={styles.discoveryErrorBox}>
            <UIAlert
              variant="error"
              message={t('admin.mcp.testFailed', undefined, 'Connection failed')}
              description={discoveryError}
            />
          </div>
        )}

        {discovery && (
          <div className={styles.discoverySection}>
            <div className={styles.discoveryHeader}>
              <UIStatusMark
                tone="success"
                label={t('admin.mcp.connected', undefined, 'Connected')}
              />
              <span className={styles.discoveryStats}>
                {t(
                  'admin.mcp.discoveryStats',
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
              onChange={(val) => {
                setToolFilter(val);
                setToolPage(1);
              }}
              placeholder={t('admin.mcp.filterToolsPlaceholder', undefined, 'Filter discovered tools…')}
            />

            <ul className={styles.toolList}>
              {visibleTools.map((tool) => (
                <li key={tool.name} className={styles.toolRow}>
                  <UICheckbox
                    aria-label={tool.name}
                    checked={draft.allowedTools.includes(tool.name)}
                    onChange={(checked) => toggleAllowedTool(tool.name, checked)}
                  />
                  <div className={styles.toolCopy}>
                    <div className={styles.toolName}>{tool.name}</div>
                    {tool.description && <div className={styles.toolDesc}>{tool.description}</div>}
                  </div>
                </li>
              ))}
            </ul>

            {totalToolPages > 1 && (
              <div className={styles.paginationRow}>
                <UIButton
                  variant="text"
                  size="small"
                  disabled={currentToolPage <= 1}
                  onClick={() => setToolPage((p) => Math.max(1, p - 1))}
                >
                  {t('admin.mcp.prevPage', undefined, 'Previous')}
                </UIButton>
                <span>{`${currentToolPage} / ${totalToolPages}`}</span>
                <UIButton
                  variant="text"
                  size="small"
                  disabled={currentToolPage >= totalToolPages}
                  onClick={() => setToolPage((p) => Math.min(totalToolPages, p + 1))}
                >
                  {t('admin.mcp.nextPage', undefined, 'Next')}
                </UIButton>
              </div>
            )}
          </div>
        )}
      </UIDrawer>

      <UIConfirmModal
        open={confirmTestOpen}
        title={t('admin.mcp.confirmTestTitle', undefined, 'Test this MCP connection?')}
        description={t(
          'admin.mcp.confirmTestDesc',
          undefined,
          'Testing will connect to the configured endpoint (or launch the local command) to list available tools. Draft settings are not saved.',
        )}
        confirmLabel={t('admin.mcp.confirmConnection', undefined, 'Confirm connection')}
        cancelLabel={t('admin.platform.cancel', undefined, 'Cancel')}
        onConfirm={() => void handleConfirmTest()}
        onCancel={() => setConfirmTestOpen(false)}
      />

      <UIDrawer
        open={builtinAuthorizationOpen}
        onClose={() => { if (!builtinAuthorizationPending) { setBuiltinAuthorizationOpen(false); } }}
        title={t('admin.mcp.authorizeBuiltin', undefined, 'Authorize built-in MCP')}
        width={620}
        footer={
          <div className={styles.drawerFooterGroup}>
            <UIButton variant="default" disabled={builtinAuthorizationPending} onClick={() => setBuiltinAuthorizationOpen(false)}>
              {t('admin.platform.cancel', undefined, 'Cancel')}
            </UIButton>
            <UIButton variant="primary" loading={builtinAuthorizationPending}
              disabled={!builtinPermissions.length || builtinPermissions.some(permission => permission.includes('*'))}
              onClick={() => void handleAuthorizeBuiltin()}>
              {t('admin.mcp.authorizeAction', undefined, 'Authorize')}
            </UIButton>
          </div>
        }
      >
        <p>{t('admin.mcp.builtinAuthorizationDescription', undefined, 'Authorize this project with a scoped token valid for 30 days. Revoke it in API Tokens.')}</p>
        <UIField label={t('admin.mcp.selectPermissionsLabel', undefined, 'Allowed permissions')}>
          {catalogUnavailable ? (
            <UIAlert variant="info" message={t('admin.mcp.builtinCatalogUnavailable', undefined, 'Permission catalog unavailable.')} />
          ) : (
            <McpPermissionPicker options={catalogPermissions.filter(option => !option.value.includes('*'))}
              selected={builtinPermissions} onChange={setBuiltinPermissions} />
          )}
        </UIField>
        {builtinAuthorizationError && <UIAlert variant="error" message={builtinAuthorizationError} />}
      </UIDrawer>

      <UIConfirmModal
        open={builtinModalOpen}
        title={t('admin.mcp.builtinConfirmTitle', undefined, 'Enable this server for agent use?')}
        description={t(
          'admin.mcp.builtinConfirmDesc',
          undefined,
          'This saves the built-in KB Labs MCP endpoint for this project without stored secrets or auto-selected tools.',
        )}
        confirmLabel={t('admin.mcp.builtinConfirmAction', undefined, 'Enable server')}
        cancelLabel={t('admin.platform.cancel', undefined, 'Cancel')}
        onConfirm={() => void handleConfirmBuiltin()}
        onCancel={() => setBuiltinModalOpen(false)}
      />

      <UIConfirmModal
        open={Boolean(removeTarget)}
        title={
          removeTarget?.isRestore
            ? t('admin.mcp.restoreConfirmTitle', { name: removeTarget.server.name }, `Restore default for "${removeTarget.server.name}"?`)
            : t('admin.mcp.removeConfirmTitle', { name: removeTarget?.server.name ?? '' }, `Remove "${removeTarget?.server.name ?? ''}"?`)
        }
        description={
          removeTarget?.isRestore
            ? t('admin.mcp.restoreConfirmDesc', undefined, 'Removes the project override so this project inherits the platform-level server definition again.')
            : t('admin.mcp.removeConfirmDesc', undefined, 'The server definition will be removed from this scope immediately.')
        }
        confirmLabel={
          removeTarget?.isRestore
            ? t('admin.mcp.restoreDefault', undefined, 'Restore default')
            : t('admin.mcp.remove', undefined, 'Remove')
        }
        cancelLabel={t('admin.platform.cancel', undefined, 'Cancel')}
        danger={!removeTarget?.isRestore}
        onConfirm={() => void handleConfirmRemove()}
        onCancel={() => setRemoveTarget(null)}
      />
      <McpJsonImportDrawer
        open={importOpen}
        scope={queryScope}
        projectId={queryScope === 'project' ? projectId : null}
        onClose={() => setImportOpen(false)}
      />
    </UIPage>
  );
}
