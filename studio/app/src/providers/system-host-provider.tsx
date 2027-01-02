import * as React from 'react';
import { useNavigate } from 'react-router-dom';
import { usePlatformMcpServers, useProjects } from '@kb-labs/studio-data-client';
import {
  StudioSystemHostProvider as HooksSystemHostProvider,
  isValidStudioSystemTarget,
  useLocale,
  type StudioSystemBridge,
  type StudioSystemExternalMcpClient,
  type StudioSystemOpenOptions,
  type StudioSystemOpenResult,
  type StudioSystemTarget,
} from '@kb-labs/studio-hooks';
import { UIButton, UIDrawer, UIIcon, UIModal } from '@kb-labs/studio-ui-kit';
import { useAuth } from '../auth/auth-provider';
import { getStudioAccess } from '../auth/studio-access';
import { ExternalMcpConnectPanel } from '../modules/admin/external-mcp-connect-panel';
import { PLATFORM_ADMIN_PATHS } from '../modules/admin/platform-paths';
import { packageDetailPath } from '../modules/plugins/model/marketplace-catalog';
import { useDataSources } from './data-sources-provider';
import { useProjectContext } from './project-context-provider';

export function resolveStudioSystemPath(target: StudioSystemTarget): string {
  switch (target.kind) {
    case 'account.connections': {
      const params = new URLSearchParams();
      if (target.tab) {
        params.set('tab', target.tab);
      }
      if (target.client) {
        params.set('client', target.client);
      }
      const query = params.toString();
      return query ? `/account/connections?${query}` : '/account/connections';
    }
    case 'account.tokens':
      return '/account/tokens';
    case 'account.quotas':
      return '/account/quotas';
    case 'admin.mcp':
      return PLATFORM_ADMIN_PATHS.MCP;
    case 'admin.quotas':
      return PLATFORM_ADMIN_PATHS.QUOTAS;
    case 'marketplace.package':
      return packageDetailPath(target.packageId);
    case 'settings.general':
      return '/settings';
  }
}

interface ConnectDrawerState {
  open: boolean;
  client: StudioSystemExternalMcpClient;
}

function ConnectExternalMcpDrawer({
  open,
  client,
  onClose,
  onOpenFullPage,
}: {
  open: boolean;
  client: StudioSystemExternalMcpClient;
  onClose: () => void;
  onOpenFullPage: () => void;
}) {
  const { t } = useLocale();
  const auth = useAuth();
  const sources = useDataSources();
  const { projectId } = useProjectContext();
  const projectsQuery = useProjects(sources.projects);
  const projects = React.useMemo(() => projectsQuery.data ?? [], [projectsQuery.data]);
  const [connectProjectId, setConnectProjectId] = React.useState<string | null>(null);
  const effectiveProjectId = connectProjectId ?? projectId ?? projects[0]?.id ?? null;
  const [fallbackCopy, setFallbackCopy] = React.useState<{ label: string; text: string } | null>(null);

  const userScopeKey = auth.user ? `${auth.user.tenantId ?? ''}:${auth.user.userId ?? ''}` : 'anon';
  const mcpQuery = usePlatformMcpServers(
    sources.platform,
    'user',
    open ? effectiveProjectId : null,
    userScopeKey,
  );
  const snapshot = mcpQuery.data;
  const securedMode = auth.status === 'authenticated' && auth.user?.accessMode !== 'local';
  const builtinUrl = effectiveProjectId
    ? (snapshot?.builtin?.url
        ?? `${typeof window !== 'undefined' ? window.location.origin : ''}/api/v1/projects/${encodeURIComponent(effectiveProjectId)}/mcp`)
    : null;
  const access = React.useMemo(() => getStudioAccess(auth), [auth]);
  const canMintTokens =
    snapshot?.canMintTokens
    ?? Boolean(access.canManageApiTokens);

  return (
    <>
      <UIDrawer
        open={open}
        placement="right"
        width={680}
        closable={false}
        mobileBottomSheet
        snapPoints={[0.72, 0.94]}
        onClose={onClose}
        title={t('settings.connections.tabConnect', undefined, 'Connect external agent')}
        extra={(
          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <UIButton size="small" variant="text" onClick={onOpenFullPage}>
              {t('shell.system.openFullPage', undefined, 'Open full page →')}
            </UIButton>
            <UIButton
              size="small"
              variant="text"
              aria-label={t('common.close', undefined, 'Close')}
              icon={<UIIcon name="CloseOutlined" />}
              onClick={onClose}
            />
          </div>
        )}
      >
        {open && (
          <ExternalMcpConnectPanel
            projects={projects.map((p) => ({ id: p.id, name: p.name }))}
            projectsLoading={projectsQuery.isLoading}
            projectId={effectiveProjectId}
            onProjectChange={(nextId) => setConnectProjectId(nextId)}
            builtinUrl={builtinUrl}
            builtinLoading={mcpQuery.isLoading}
            mcpAuthRequired={snapshot?.mcpAuthRequired ?? true}
            canMintTokens={canMintTokens}
            securedMode={securedMode}
            initialClient={client}
            onFallbackCopy={setFallbackCopy}
          />
        )}
      </UIDrawer>

      <UIModal
        open={Boolean(fallbackCopy)}
        title={fallbackCopy?.label ?? ''}
        onCancel={() => setFallbackCopy(null)}
        footer={null}
      >
        {fallbackCopy && (
          <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: 0 }}>
            {fallbackCopy.text}
          </pre>
        )}
      </UIModal>
    </>
  );
}

/**
 * Connects `useStudioSystem()` inside any federated plugin to Studio's canonical
 * route map, live RBAC profile, and host-owned in-place drawers (`ADR-0077`).
 */
export function StudioSystemHostProvider({ children }: { children: React.ReactNode }) {
  const auth = useAuth();
  const navigate = useNavigate();
  const access = React.useMemo(() => getStudioAccess(auth), [auth]);
  const [drawerState, setDrawerState] = React.useState<ConnectDrawerState>({
    open: false,
    client: 'claude',
  });

  const canOpen = React.useCallback(
    (target: StudioSystemTarget): boolean => {
      if (!isValidStudioSystemTarget(target)) {
        return false;
      }
      switch (target.kind) {
        case 'account.connections':
          return Boolean(access.canManagePersonalConnections);
        case 'account.tokens':
          return Boolean(access.canManageApiTokens);
        case 'account.quotas':
          return auth.status === 'authenticated' && !access.isMachine;
        case 'admin.mcp':
          return access.canViewMcp;
        case 'admin.quotas':
          return Boolean(access.canViewQuotas);
        case 'marketplace.package':
          return access.canViewMarketplace;
        case 'settings.general':
          return auth.status === 'authenticated';
      }
    },
    [access, auth.status],
  );

  const open = React.useCallback(
    (target: StudioSystemTarget, options?: StudioSystemOpenOptions): StudioSystemOpenResult => {
      if (!isValidStudioSystemTarget(target)) {
        return { opened: false, mode: 'unavailable' };
      }
      if (!canOpen(target)) {
        return { opened: false, mode: 'denied' };
      }
      if (
        target.kind === 'account.connections' &&
        target.tab === 'connect' &&
        options?.presentation !== 'navigate'
      ) {
        setDrawerState({ open: true, client: target.client ?? 'claude' });
        return { opened: true, mode: 'drawer' };
      }
      navigate(resolveStudioSystemPath(target));
      return { opened: true, mode: 'navigate' };
    },
    [canOpen, navigate],
  );

  const authIdentityKey = auth.status === 'authenticated'
    ? `${auth.user.tenantId ?? ''}:${auth.user.userId ?? ''}`
    : auth.status;
  const prevIdentityRef = React.useRef<string>(authIdentityKey);

  React.useEffect(() => {
    if (prevIdentityRef.current !== authIdentityKey) {
      prevIdentityRef.current = authIdentityKey;
      setDrawerState((prev) => (prev.open ? { ...prev, open: false } : prev));
    }
  }, [authIdentityKey]);

  React.useEffect(() => {
    if (drawerState.open && !canOpen({ kind: 'account.connections', tab: 'connect', client: drawerState.client })) {
      setDrawerState((prev) => ({ ...prev, open: false }));
    }
  }, [canOpen, drawerState.client, drawerState.open]);

  const bridge = React.useMemo<StudioSystemBridge>(() => ({ canOpen, open }), [canOpen, open]);

  const handleOpenFullPage = React.useCallback(() => {
    const client = drawerState.client;
    setDrawerState((prev) => ({ ...prev, open: false }));
    navigate(resolveStudioSystemPath({ kind: 'account.connections', tab: 'connect', client }));
  }, [drawerState.client, navigate]);

  return (
    <HooksSystemHostProvider bridge={bridge}>
      {children}
      {drawerState.open && (
        <ConnectExternalMcpDrawer
          open={drawerState.open}
          client={drawerState.client}
          onClose={() => setDrawerState((prev) => ({ ...prev, open: false }))}
          onOpenFullPage={handleOpenFullPage}
        />
      )}
    </HooksSystemHostProvider>
  );
}
