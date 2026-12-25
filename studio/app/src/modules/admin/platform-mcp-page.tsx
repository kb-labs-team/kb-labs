/**
 * @module @kb-labs/studio-app/modules/admin/platform-mcp-page
 *
 * Studio Shell-owned Platform & Project MCP management page (ADR-0067):
 *   - Tab `servers`: Platform / Project scope switcher, built-in KB Labs MCP
 *     activation with explicit confirmation (`S-374.9`), server list with
 *     clear inheritance provenance, scrollable form/JSON drawer (`S-374.7`),
 *     confirmed connection testing (`S-374.3`), and searchable/paginated
 *     allowlist for large catalogs (`>32` tools).
 *   - Tab `connect`: External coding agent onboarding snippets (`S-413.1`,
 *     `S-413.2`) + project-scoped PAT minting via Studio's own `authClient`
 *     and `useAuth()` (zero `document.cookie` / `kb_csrf` access in plugins).
 */

import * as React from 'react';
import { useSearchParams } from 'react-router-dom';
import {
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
  UIPage,
  UIPageHeader,
  UISelect,
  UISkeleton,
  UIStatusMark,
  UISwitch,
  UITabs,
  UITag,
} from '@kb-labs/studio-ui-kit';
import {
  usePlatformMcpServers,
  useProjects,
  useRemovePlatformMcpServer,
  useSavePlatformMcpServer,
  useTestPlatformMcpServer,
  type PlatformMcpDiscovery,
  type PlatformMcpScope,
  type PlatformMcpServerConfig,
} from '@kb-labs/studio-data-client';
import { useLocale } from '@kb-labs/studio-hooks';
import { useAuth } from '@/auth/auth-provider';
import { authClient } from '@/auth/shared-client';
import { getStudioAccess } from '@/auth/studio-access';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import {
  EXTERNAL_MCP_CLIENTS,
  buildBuiltinMcpClipboardJson,
  generateExternalMcpConfig,
  type ExternalMcpClient,
} from './external-mcp-config';
import styles from './platform-mcp-page.module.css';

const TOOLS_PAGE_SIZE = 20;

type McpTabKey = 'servers' | 'connect';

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
}

interface CatalogPermissionItem {
  id?: string;
  permissionId?: string;
  title?: string;
}

interface RawRbacCatalog {
  platformPermissions?: CatalogPermissionItem[];
  plugins?: Array<{
    pluginId: string;
    accessPermission?: CatalogPermissionItem;
    accessPermissionId?: string;
    capabilities?: CatalogPermissionItem[];
  }>;
}

function flattenCatalogPermissions(catalog: RawRbacCatalog): Array<{ value: string; label: string }> {
  const out: Array<{ value: string; label: string }> = [];
  const seen = new Set<string>();
  const push = (id: string | undefined, label?: string) => {
    if (!id || id === '*' || seen.has(id)) {
      return;
    }
    seen.add(id);
    out.push({ value: id, label: label ? `${label} (${id})` : id });
  };
  for (const p of catalog.platformPermissions ?? []) {
    push(p.id ?? p.permissionId, p.title);
  }
  for (const plugin of catalog.plugins ?? []) {
    push(
      plugin.accessPermissionId ?? plugin.accessPermission?.id ?? plugin.accessPermission?.permissionId,
      `${plugin.pluginId} access`,
    );
    for (const cap of plugin.capabilities ?? []) {
      push(cap.id ?? cap.permissionId, `${plugin.pluginId}: ${cap.title ?? cap.id ?? cap.permissionId}`);
    }
  }
  return out;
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

async function copyTextSafe(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
    return false;
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export function PlatformMcpPage() {
  const { t } = useLocale();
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
  const mcpQuery = usePlatformMcpServers(sources.platform, queryScope, projectId);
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

  const snapshot = mcpQuery.data;
  const securedMode = snapshot?.securedMode ?? false;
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

  // Clipboard fallback state
  const [fallbackCopy, setFallbackCopy] = React.useState<{ label: string; text: string } | null>(null);

  // Built-in activation confirmation modal (S-374.9)
  const [builtinModalOpen, setBuiltinModalOpen] = React.useState(false);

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
  const [selectedClient, setSelectedClient] = React.useState<ExternalMcpClient>('claude');
  const [tokenName, setTokenName] = React.useState('MCP External Agent');
  const [tokenScopeMode, setTokenScopeMode] = React.useState<'role' | 'permissions' | 'all'>('role');
  const [selectedRoleId, setSelectedRoleId] = React.useState('');
  const [selectedPermissions, setSelectedPermissions] = React.useState<string[]>([]);
  const [tokenRoles, setTokenRoles] = React.useState<TokenRoleOption[]>([]);
  const [catalogPermissions, setCatalogPermissions] = React.useState<Array<{ value: string; label: string }>>([]);
  const [mintingToken, setMintingToken] = React.useState(false);
  const [mintError, setMintError] = React.useState<string | null>(null);
  const [revealedToken, setRevealedToken] = React.useState<string | null>(null);
  const mintGenerationRef = React.useRef(0);

  // Clear revealed secrets & clipboard fallbacks whenever project or tab changes.
  React.useEffect(() => {
    mintGenerationRef.current += 1;
    setRevealedToken(null);
    setFallbackCopy(null);
    setMintError(null);
  }, [effectiveConnectProjectId, activeTab]);

  // Load role profiles and RBAC catalog through Studio's own authClient when on Connect tab.
  React.useEffect(() => {
    if (activeTab !== 'connect' || !canMintTokens) {
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const profiles = await authClient.fetch<TokenProfilesPayload>('/auth/token-profiles');
        if (!cancelled && Array.isArray(profiles.roles)) {
          setTokenRoles(profiles.roles);
          if (!selectedRoleId && profiles.roles.length > 0) {
            setSelectedRoleId(profiles.roles[0]!.roleId || profiles.roles[0]!.id);
          }
        }
      } catch {
        // Optional in local setups lacking profiles endpoint.
      }
      try {
        const res = await fetch('/api/v1/admin/rbac/catalog', { credentials: 'include' });
        if (res.ok) {
          const payload = (await res.json()) as { data?: RawRbacCatalog } & RawRbacCatalog;
          const catalog = payload.data ?? payload;
          if (!cancelled) {
            setCatalogPermissions(flattenCatalogPermissions(catalog));
          }
        }
      } catch {
        // Keep empty list if unavailable.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [activeTab, canMintTokens, selectedRoleId]);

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
    return {
      id,
      name,
      transport: draft.transport,
      url,
      ...(parsedRefs ? { headerRefs: parsedRefs } : {}),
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

  const handleCopy = async (label: string, text: string) => {
    const ok = await copyTextSafe(text);
    if (ok) {
      setFallbackCopy(null);
      UIMessage.success(t('admin.mcp.copiedToast', { label }, `${label} copied.`));
    } else {
      setFallbackCopy({ label, text });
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
        name: tokenName.trim() || 'MCP External Agent',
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
            <UIButton variant="primary" onClick={openNewServer}>
              {t('admin.mcp.addServer', undefined, 'Add server')}
            </UIButton>
          ) : undefined
        }
      />

      <UITabs
        activeKey={activeTab}
        onChange={handleTabChange}
        items={[
          { key: 'servers', label: t('admin.mcp.tabServers', undefined, 'MCP servers') },
          { key: 'connect', label: t('admin.mcp.tabConnect', undefined, 'Connect external agent') },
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
            description={<pre className={styles.snippetPre}>{fallbackCopy.text}</pre>}
            closable
            onClose={() => setFallbackCopy(null)}
          />
        </div>
      )}

      {activeTab === 'servers' ? (
        <div style={{ marginTop: 16 }}>
          {canManagePlatform && projectId && (
            <div className={styles.toolbar}>
              <div className={styles.scopeGroup} role="group" aria-label={t('admin.mcp.scopeAriaLabel', undefined, 'MCP scope')}>
                <button
                  type="button"
                  className={styles.scopeButton}
                  aria-pressed={queryScope === 'platform'}
                  onClick={() => handleScopeChange('platform')}
                >
                  {t('admin.mcp.scopePlatform', undefined, 'Platform')}
                </button>
                <button
                  type="button"
                  className={styles.scopeButton}
                  aria-pressed={queryScope === 'project'}
                  onClick={() => handleScopeChange('project')}
                >
                  {t('admin.mcp.scopeProject', { project: currentProject?.name ?? projectId }, `Project: ${currentProject?.name ?? projectId}`)}
                </button>
              </div>
            </div>
          )}

          <p className={styles.scopeNote}>{activeScopeLabel}</p>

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
                <div className={styles.builtinUrl}>{builtin.url}</div>
                <div className={styles.builtinActions} style={{ marginTop: 12 }}>
                  <UIButton variant="default" onClick={() => setBuiltinModalOpen(true)}>
                    {t('admin.mcp.connectBuiltin', undefined, 'Connect built-in KB Labs MCP')}
                  </UIButton>
                  <UIButton
                    variant="text"
                    onClick={() =>
                      void handleCopy(
                        t('admin.mcp.mcpConfigLabel', undefined, 'MCP config'),
                        buildBuiltinMcpClipboardJson(builtin.url),
                      )
                    }
                  >
                    {t('admin.mcp.copyMcpConfig', undefined, 'Copy MCP config')}
                  </UIButton>
                </div>
              </div>
            </section>
          )}

          <section className={styles.panel}>
            {mcpQuery.isLoading ? (
              <div className={styles.panelBody}>
                <UISkeleton active paragraph={{ rows: 3 }} />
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
                  return (
                    <li key={server.id} className={styles.row}>
                      <div className={styles.rowMain}>
                        <div className={styles.rowTitleLine}>
                          <span className={styles.rowName}>{server.name}</span>
                          <UITag>{server.transport.toUpperCase()}</UITag>
                          <UIStatusMark
                            tone={server.enabled ? 'success' : 'neutral'}
                            label={
                              server.enabled
                                ? t('admin.mcp.statusEnabled', undefined, 'Enabled')
                                : t('admin.mcp.statusDisabled', undefined, 'Disabled')
                            }
                          />
                        </div>
                        <div className={styles.rowMeta}>
                          <span className={styles.rowId}>{server.id}</span>
                          <span>·</span>
                          <span>{provenanceLabel(provenance)}</span>
                          <span>·</span>
                          <span>
                            {server.allowedTools.length > 0
                              ? t('admin.mcp.allowedToolCount', { count: server.allowedTools.length }, `${server.allowedTools.length} allowed tools`)
                              : t('admin.mcp.noToolsSelected', undefined, 'No tools allowed')}
                          </span>
                        </div>
                      </div>
                      <div className={styles.rowActions}>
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
                            danger={!isRestore}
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
        </div>
      ) : (
        <div style={{ marginTop: 16 }}>
          {projects.length > 1 && (
            <div className={styles.toolbar}>
              <UIField label={t('admin.mcp.connectProjectLabel', undefined, 'Project')} htmlFor="mcp-connect-project">
                <UISelect
                  id="mcp-connect-project"
                  value={effectiveConnectProjectId ?? undefined}
                  onChange={(value) => setConnectProjectId(String(value))}
                  options={projects.map((p) => ({ value: p.id, label: p.name }))}
                />
              </UIField>
            </div>
          )}
          {!effectiveConnectProjectId ? (
            <section className={styles.panel}>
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
            </section>
          ) : !builtin ? (
            <section className={styles.panel}>
              <div className={styles.panelBody}>
                {projectBuiltinQuery.isLoading || mcpQuery.isLoading ? (
                  <UISkeleton active paragraph={{ rows: 3 }} />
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
                <div className={styles.panelBody}>
                  <div className={styles.clientTabs} role="group" aria-label={t('admin.mcp.clientAriaLabel', undefined, 'External MCP client')}>
                    {EXTERNAL_MCP_CLIENTS.map((client) => (
                      <button
                        key={client.id}
                        type="button"
                        className={styles.clientTab}
                        aria-pressed={selectedClient === client.id}
                        onClick={() => setSelectedClient(client.id)}
                      >
                        {client.label}
                      </button>
                    ))}
                  </div>

                  {generated && (
                    <>
                      <p className={styles.fieldHint}>
                        {t('admin.mcp.configPathHint', { path: generated.configPathHint }, `Config file: ${generated.configPathHint}`)}
                      </p>

                      {generated.command && (
                        <div className={styles.snippetBlock}>
                          <div className={styles.snippetHeader}>
                            <span className={styles.snippetLabel}>
                              {t('admin.mcp.cliCommandLabel', undefined, 'One-line CLI command')}
                            </span>
                            <UIButton
                              variant="text"
                              size="small"
                              onClick={() =>
                                void handleCopy(
                                  t('admin.mcp.cliCommandLabel', undefined, 'CLI command'),
                                  generated.command!,
                                )
                              }
                            >
                              {t('admin.mcp.copy', undefined, 'Copy')}
                            </UIButton>
                          </div>
                          <pre className={styles.snippetCommand}>{generated.command}</pre>
                        </div>
                      )}

                      <div className={styles.snippetBlock}>
                        <div className={styles.snippetHeader}>
                          <span className={styles.snippetLabel}>
                            {t('admin.mcp.configSnippetLabel', undefined, 'Configuration snippet')}
                          </span>
                          <UIButton
                            variant="text"
                            size="small"
                            onClick={() =>
                              void handleCopy(
                                t('admin.mcp.configSnippetLabel', undefined, 'Configuration snippet'),
                                generated.config,
                              )
                            }
                          >
                            {t('admin.mcp.copy', undefined, 'Copy')}
                          </UIButton>
                        </div>
                        <pre className={styles.snippetPre}>{generated.config}</pre>
                      </div>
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
                      )}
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
                    <form onSubmit={(e) => void handleMintToken(e)}>
                      <div className={styles.tokenGrid}>
                        <UIField label={t('admin.mcp.tokenNameLabel', undefined, 'Token name')}>
                          <UIInput
                            value={tokenName}
                            onChange={setTokenName}
                            placeholder="MCP External Agent"
                          />
                        </UIField>
                        <UIField label={t('admin.mcp.tokenScopeLabel', undefined, 'Permissions scope')}>
                          <UISelect
                            value={tokenScopeMode}
                            onChange={(value) => setTokenScopeMode(value as 'role' | 'permissions' | 'all')}
                            options={[
                              { value: 'role', label: t('admin.mcp.scopeRole', undefined, 'Role snapshot') },
                              { value: 'permissions', label: t('admin.mcp.scopePermissions', undefined, 'Explicit permissions') },
                              { value: 'all', label: t('admin.mcp.scopeAll', undefined, 'All my project permissions') },
                            ]}
                          />
                        </UIField>
                      </div>

                      {tokenScopeMode === 'role' && tokenRoles.length > 0 && (
                        <div style={{ marginTop: 12 }}>
                          <UIField label={t('admin.mcp.selectRoleLabel', undefined, 'Role')}>
                            <UISelect
                              value={selectedRoleId}
                              onChange={(value) => setSelectedRoleId(String(value))}
                              options={tokenRoles.map((role) => ({
                                value: role.roleId || role.id,
                                label: role.title || role.slug,
                              }))}
                            />
                          </UIField>
                        </div>
                      )}

                      {tokenScopeMode === 'permissions' && catalogPermissions.length > 0 && (
                        <div style={{ marginTop: 12 }}>
                          <UIField label={t('admin.mcp.selectPermissionsLabel', undefined, 'Allowed permissions')}>
                            <div className={styles.permList}>
                              {catalogPermissions.map((perm) => (
                                <UICheckbox
                                  key={perm.value}
                                  checked={selectedPermissions.includes(perm.value)}
                                  onChange={(checked) => {
                                    setSelectedPermissions((prev) =>
                                      checked
                                        ? [...new Set([...prev, perm.value])]
                                        : prev.filter((item) => item !== perm.value),
                                    );
                                  }}
                                >
                                  {perm.label}
                                </UICheckbox>
                              ))}
                            </div>
                          </UIField>
                        </div>
                      )}

                      {mintError && (
                        <div style={{ marginTop: 12 }}>
                          <UIAlert variant="error" message={mintError} />
                        </div>
                      )}

                      <div style={{ marginTop: 14 }}>
                        <UIButton variant="primary" htmlType="submit" loading={mintingToken} disabled={!canSubmitMint}>
                          {t('admin.mcp.createToken', undefined, 'Create MCP token')}
                        </UIButton>
                      </div>

                      {revealedToken && (
                        <div className={styles.tokenRevealed}>
                          <UIAlert
                            variant="warning"
                            message={t('admin.mcp.tokenRevealedTitle', undefined, 'Copy this token now — it is shown only once')}
                            description={
                              <>
                                <pre className={styles.snippetPre} style={{ marginTop: 8 }}>
                                  {`export KB_MCP_TOKEN=${revealedToken}`}
                                </pre>
                                <div style={{ marginTop: 8 }}>
                                  <UIButton
                                    variant="default"
                                    size="small"
                                    onClick={() => void handleCopy('KB_MCP_TOKEN', revealedToken)}
                                  >
                                    {t('admin.mcp.copyToken', undefined, 'Copy token')}
                                  </UIButton>
                                </div>
                              </>
                            }
                          />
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
      >
        <div className={styles.editorModeRow}>
          <div className={styles.scopeGroup} role="group" aria-label={t('admin.mcp.editorModeLabel', undefined, 'Editor mode')}>
            <button
              type="button"
              className={styles.scopeButton}
              aria-pressed={editorMode === 'form'}
              onClick={() => handleSwitchEditorMode('form')}
            >
              {t('admin.mcp.modeForm', undefined, 'Form')}
            </button>
            <button
              type="button"
              className={styles.scopeButton}
              aria-pressed={editorMode === 'json'}
              onClick={() => handleSwitchEditorMode('json')}
            >
              JSON
            </button>
          </div>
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

        {formError && (
          <div style={{ marginBottom: 12 }}>
            <UIAlert variant="error" message={formError} />
          </div>
        )}

        {editorMode === 'json' ? (
          <UIField label={t('admin.mcp.jsonLabel', undefined, 'Server configuration JSON')}>
            <UIInputTextArea
              rows={14}
              value={jsonText}
              onChange={(e) => setJsonText(e.target.value)}
              style={{ fontFamily: 'var(--font-mono, monospace)', fontSize: 12 }}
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
            <UIField label={t('admin.mcp.transportLabel', undefined, 'Transport')}>
              <UISelect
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
                  { value: 'stdio', label: 'Stdio (local)', disabled: securedMode },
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
            )}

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
          </div>
        )}

        <div className={styles.formActions}>
          <UIButton variant="default" loading={testMutation.isPending} onClick={handleRequestTest}>
            {t('admin.mcp.testConnection', undefined, 'Test connection')}
          </UIButton>
          <div className={styles.formActionGroup}>
            <UIButton variant="text" onClick={() => setDrawerOpen(false)}>
              {t('admin.platform.cancel', undefined, 'Cancel')}
            </UIButton>
            <UIButton variant="primary" loading={saveMutation.isPending} onClick={() => void handleSave()}>
              {t('admin.mcp.saveServer', undefined, 'Save server')}
            </UIButton>
          </div>
        </div>

        {discoveryError && (
          <div style={{ marginTop: 14 }}>
            <UIAlert
              variant="error"
              message={t('admin.mcp.testFailed', undefined, 'Connection failed')}
              description={discoveryError}
            />
          </div>
        )}

        {discovery && (
          <div style={{ marginTop: 16 }}>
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
    </UIPage>
  );
}
