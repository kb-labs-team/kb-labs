import { useState } from 'react';
import styles from '../components/marketplace-detail.module.css';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { UIAlert, UIButton, UICard, UIEmptyState, UIIcon, UIPage, UIPageHeader, UISkeleton, UITabs } from '@kb-labs/studio-ui-kit';
import { useProjectPlugins } from '@kb-labs/studio-data-client';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { useMarketplaceVisit } from '../model/marketplace-recent';
import { useRegistryV2 } from '@/providers/registry-v2-provider';
import { useAuth } from '@/auth/auth-provider';
import { MarketplaceBackLink, MarketplacePackageOverview } from '../components/marketplace-detail-helpers';
import { MarketplaceInstallDialog, type MarketplaceInstallRequest } from '../components/marketplace-install-dialog';
import { PluginMarkdownContent } from '../components/plugin-detail/plugin-markdown-content';
import { canManagePackage } from '../model/marketplace-access';
import { getPackageKind } from '../model/marketplace-catalog';

export function RegistryPackageDetailPage() {
  const { handle = '', name = '' } = useParams();
  const navigate = useNavigate();
  const { marketplaceRegistry, marketplaceInventory, projectPlugins } = useDataSources();
  const { projectId } = useProjectContext();
  const { registry } = useRegistryV2();
  const auth = useAuth();
  const canInstallAdapter = canManagePackage(auth, 'adapter');
  const [request, setRequest] = useState<MarketplaceInstallRequest | null>(null);
  const pkg = useQuery({ queryKey: ['marketplace', 'registry', handle, name], queryFn: () => marketplaceRegistry.getPackage(handle, name) });
  const trust = useQuery({ queryKey: ['marketplace', 'registry', 'status'], queryFn: () => marketplaceRegistry.getStatus() });
  const plugins = useProjectPlugins(projectPlugins, pkg.data?.primaryKind === 'plugin' ? projectId : null);
  const adapters = useQuery({
    queryKey: ['marketplace', 'inventory', 'platform', 'adapters'],
    queryFn: () => marketplaceInventory.listPlatformAdapters(),
    enabled: pkg.data?.primaryKind === 'adapter',
  });

  useMarketplaceVisit(pkg.data?.meta.name, pkg.data ? pkg.data.primaryKind + ':' + pkg.data.meta.identity : undefined,
    registry.plugins.find(item => item.pluginId === pkg.data?.meta.identity)?.menus?.find(menu => !menu.parentId)?.icon);

  if (pkg.isLoading) return <UIPage className={styles.page} style={{ maxWidth: 1120 }}><UISkeleton active avatar lines={5} /></UIPage>;
  if (pkg.isError || !pkg.data) return <UIPage className={styles.page} style={{ maxWidth: 1120 }}><UIEmptyState title="Package unavailable" description={pkg.error?.message ?? 'Registry package not found.'} /><UIButton onClick={() => { void pkg.refetch(); }}>Retry</UIButton><MarketplaceBackLink /></UIPage>;

  const item = pkg.data;
  const kind = getPackageKind(item.primaryKind);
  const installed = kind === 'plugin' ? plugins.data?.find((entry) => entry.id === item.meta.identity)
    : adapters.data?.find((entry) => entry.id === item.meta.identity);
  const page = kind === 'plugin' && installed?.enabled
    ? registry.plugins.find((entry) => entry.pluginId === item.meta.identity)?.pages.find((entry) => !entry.route.includes(':'))
    : undefined;
  const inventoryReady = kind === 'plugin' ? !!projectId && !plugins.isLoading && !plugins.isError : !adapters.isLoading && !adapters.isError;

  return (
    <UIPage className={styles.page} style={{ maxWidth: 1120 }}>
      <MarketplaceBackLink />
      <UIPageHeader title={item.meta.name} description={item.meta.description} icon={<UIIcon name={kind === 'adapter' ? 'ApiOutlined' : 'AppstoreOutlined'} />}
        actions={page ? <UIButton variant="primary" onClick={() => navigate(page.route)}>Open</UIButton> : (
          <UIButton variant="primary" disabled={!kind || !!installed || !inventoryReady || !trust.data?.trustedInstallAvailable || !canManagePackage(auth, kind)}
            onClick={() => { if (kind) setRequest({ kind, identity: item.meta.identity, name: item.meta.name, version: item.meta.version,
              permissions: item.meta.permissions, source: 'registry', trusted: trust.data?.trustedInstallAvailable }); }}>
            {installed ? 'Installed' : `Install ${kind ?? 'package'}`}
          </UIButton>
        )} />
      {trust.data?.trustedInstallAvailable === false && <UIAlert variant="warning" message="Installation unavailable" description="A trusted Registry URL and signing key are required." showIcon />}
      {trust.isError && <UIAlert variant="warning" message="Installation unavailable" description="The host could not verify its trusted Registry configuration." showIcon />}
      {kind === 'adapter' && !canInstallAdapter && <UIAlert variant="warning" message="Platform write permission is required to install adapters." showIcon />}
      {kind === 'plugin' && !canManagePackage(auth, kind) && <UIAlert variant="warning" message="Plugin write permission is required to install plugins." showIcon />}
      {(plugins.isError || adapters.isError) && <UIAlert variant="error" message="Installed inventory unavailable" description="Retry before installing." showIcon />}
      {(plugins.isError || adapters.isError) && <UIButton onClick={() => { void (kind === 'plugin' ? plugins.refetch() : adapters.refetch()); }}>Retry</UIButton>}
      <UITabs items={[
        { key: 'overview', label: 'Overview', children: <MarketplacePackageOverview facts={[
          { label: 'Package identity', value: <code>{item.meta.identity}</code> },
          { label: 'Publisher', value: item.authorHandle },
          { label: 'Version', value: item.meta.version },
          { label: 'Kind', value: kind ?? item.primaryKind },
        ]}>
          <PluginMarkdownContent plain content={item.meta.readme ?? null} loading={false} error={null} emptyText="No README supplied." />
        </MarketplacePackageOverview> },
        { key: 'permissions', label: 'Permissions', children: <UICard title="Declared permissions">
          {item.meta.permissions?.length ? <ul>{item.meta.permissions.map((permission) => <li key={permission}>{permission}</li>)}</ul> : 'No permissions declared.'}
        </UICard> },
        { key: 'versions', label: 'Versions', children: <UICard title="Published versions">
          {item.versions.length ? <ul>{item.versions.map((version) => <li key={version.version}>{version.version} · {version.publishedAt}</li>)}</ul> : 'No version history supplied.'}
        </UICard> },
      ]} />
      {request && <MarketplaceInstallDialog request={request} onClose={() => setRequest(null)} />}
    </UIPage>
  );
}
