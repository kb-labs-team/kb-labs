import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { UIButton, UIEmptyState, UIInputSearch, UIPage, UIPageHeader, UISkeleton, UITabs, UIAlert } from '@kb-labs/studio-ui-kit';
import { KBError, useInstallProjectPlugin, useProjectPlugins, useProjects } from '@kb-labs/studio-data-client';
import { useDataSources } from '@/providers/data-sources-provider';
import { useProjectContext } from '@/providers/project-context-provider';
import { ProjectContextSelector } from '@/components/project-context-selector';
import { InstalledPlugins } from '../components/installed-plugins';

export function PluginsPage() {
  const { marketplace, projectPlugins, projects } = useDataSources();
  const { projectId } = useProjectContext();
  const [query, setQuery] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  useEffect(() => {
    const timer = window.setTimeout(() => setSearchQuery(query), 300);
    return () => window.clearTimeout(timer);
  }, [query]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState('discover');
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const catalog = useQuery({ queryKey: ['marketplace', 'catalog', searchQuery], queryFn: () => marketplace.search(searchQuery), enabled: activeTab === 'discover', retry: false });
  const adapters = useQuery({ queryKey: ['marketplace', 'adapters'], queryFn: () => marketplace.listAdapters(), enabled: activeTab === 'adapters', retry: false });
  const installed = useProjectPlugins(projectPlugins, projectId);
  const registeredProjects = useProjects(projects);
  const install = useInstallProjectPlugin(projectPlugins, projectId);
  const selected = catalog.data?.find(entry => entry.id === selectedId);

  async function installSelected() {
    if (!selected || !projectId) return;
    setError(null);
    setStatus(null);
    try {
      await install.mutateAsync(`${selected.id}@${selected.version}`);
      const name = selected.id.split('/').at(-1)?.replace(/^./, c => c.toUpperCase()) ?? selected.id;
      const projectName = registeredProjects.data?.find(project => project.id === projectId)?.name ?? projectId;
      setStatus(`Installed ${name} for ${projectName}`);
    } catch (failure) {
      setError(failure instanceof KBError ? [failure.message, failure.hint].filter(Boolean).join(' ') : 'Could not install this plugin. Please try again.');
    }
  }

  const discover = <>
    <UIInputSearch placeholder="Search marketplace" aria-label="Search marketplace" value={query} onChange={event => { setQuery(event.target.value); setSelectedId(null); }} allowClear style={{ maxWidth: 420, marginBottom: 20 }} />
    {catalog.isLoading ? <UISkeleton active lines={4} /> : catalog.isError ? <UIAlert variant="error" message="Marketplace unavailable" description="Check the Marketplace Registry address and connection, then retry." action={<UIButton onClick={() => void catalog.refetch()}>Retry</UIButton>} /> : selected ? <section>
      <UIButton onClick={() => setSelectedId(null)}>Back to results</UIButton>
      <UIPageHeader title={selected.id} description={selected.description} actions={<><ProjectContextSelector ariaLabel="Project" /><UIButton variant="primary" disabled={selected.installable === false || !projectId || installed.isLoading || installed.data?.some(item => item.id === selected.id)} loading={install.isPending} onClick={() => void installSelected()}>Install {selected.id.split('/').at(-1)?.replace(/^./, c => c.toUpperCase())}</UIButton></>} />
      {selected.installable === false && <p>Registry did not publish an install identity for this package.</p>}
      {status && <div role="status">{status}</div>}{error && <UIAlert variant="error" message={error} />}
      <UITabs items={[
        { key: 'overview', label: 'Overview', children: <div><h3>Package details</h3><p>Available version: {selected.version}</p><p>{selected.description}</p>{selected.installable !== false && <p>Package signature is verified during installation from the Registry.</p>}</div> },
        { key: 'permissions', label: 'Permissions', children: <div><h3>Declared permissions</h3>{selected.permissions?.length ? <ul>{selected.permissions.map(permission => <li key={permission}>{permission}</li>)}</ul> : <p>{selected.permissions ? 'No permissions declared.' : 'Permission details are not available from this source before installation.'}</p>}</div> },
      ]} />
    </section> : !catalog.data?.length ? <UIEmptyState description={query ? 'No packages match your search' : 'No packages found'} /> : <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(240px, 1fr))', gap: 16 }}>
      {catalog.data.map(entry => <article key={entry.id} style={{ border: '1px solid #d9dfea', borderRadius: 12, padding: 18 }}><UIButton variant="text" onClick={() => { setSelectedId(entry.id); setError(null); setStatus(null); }}>{entry.id}</UIButton><p>Available version: {entry.version}</p>{entry.description && <p>{entry.description}</p>}</article>)}
    </div>}
  </>;

  const adapterView = adapters.isLoading ? <UISkeleton active lines={4} /> : adapters.isError ? <UIAlert variant="error" message="Adapters unavailable" description="Could not load platform adapters." action={<UIButton onClick={() => void adapters.refetch()}>Retry</UIButton>} /> : <section><h3>Installed adapters</h3><p>Adapters and their bindings belong to the platform.</p>{!adapters.data?.length ? <UIEmptyState description="No platform adapters installed" /> : <ul>{adapters.data.map(adapter => <li key={adapter.id}><strong>{adapter.id}</strong> · {adapter.version} · {adapter.enabled ? 'Enabled' : 'Disabled'}<div>{adapter.boundSlots.length ? adapter.boundSlots.join(', ') : 'Not bound'}</div></li>)}</ul>}</section>;

  return <UIPage width="full"><UIPageHeader title="Marketplace" description="Discover extensions and manage plugins for your project." /><UITabs activeKey={activeTab} onChange={setActiveTab} items={[
    { key: 'discover', label: 'Discover', children: discover },
    { key: 'installed', label: 'Installed', children: <InstalledPlugins /> },
    { key: 'adapters', label: 'Adapters', children: adapterView },
  ]} /></UIPage>;
}
