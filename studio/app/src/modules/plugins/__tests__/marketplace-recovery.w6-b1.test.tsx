/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import { MarketplaceDiscover } from '../components/marketplace-discover';
import { MarketplaceInstalled } from '../components/marketplace-installed';
import { MarketplaceInstallDialog } from '../components/marketplace-install-dialog';

const state = vi.hoisted(() => ({
  projectId: 'project-a',
  sources: {
    projects: { listProjects: async () => [] },
    plugins: { getPlugins: vi.fn() },
    projectPlugins: { listPlugins: vi.fn(), installPlugin: vi.fn() },
    marketplaceInventory: { listPlatformAdapters: vi.fn(), listPlatformPlugins: vi.fn() },
    marketplaceRegistry: {
      getStatus: async () => ({ configured: true, trustedInstallAvailable: false }),
      listPackages: vi.fn(),
    },
  },
}));
vi.mock('@/providers/data-sources-provider', () => ({ useDataSources: () => state.sources }));
vi.mock('@/providers/project-context-provider', () => ({ useProjectContext: () => ({ projectId: state.projectId }) }));
vi.mock('@/providers/registry-v2-provider', () => ({ useRegistryV2: () => ({ registry: { plugins: [] } }) }));
vi.mock('@/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'authenticated', user: {}, permissions: new Set(['*']) }),
}));
vi.mock('@/i18n/use-manifest-i18n', () => ({ useManifestI18nBundle: () => ({}) }));

const { plugins, projectPlugins, marketplaceInventory, marketplaceRegistry } = state.sources;
const pkg = {
  handle: 'kb-labs', name: 'commit', identity: '@kb-labs/commit', fullName: 'kb-labs/commit',
  primaryKind: 'plugin', version: '1.0.0', badges: [], trust: 'trusted', installs: 0,
};

beforeEach(() => {
  vi.resetAllMocks();
  state.projectId = 'project-a';
  plugins.getPlugins.mockResolvedValue({ manifests: [] });
  projectPlugins.listPlugins.mockResolvedValue([]);
  marketplaceInventory.listPlatformPlugins.mockResolvedValue([]);
  marketplaceInventory.listPlatformAdapters.mockResolvedValue([]);
  marketplaceRegistry.listPackages.mockResolvedValue([]);
});

function show(content: React.ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(content, { wrapper: ({ children }) => (
    <QueryClientProvider client={client}><MemoryRouter>{children}</MemoryRouter></QueryClientProvider>
  ) });
}

// case: S-182.7
// case: S-182.8
it.each([
  ['plugin', 'Plugins unavailable', 'No plugins installed'],
  ['adapter', 'Adapters unavailable', 'No adapters installed'],
] as const)('retries failed %s inventories before showing an empty list', async (kind, error, empty) => {
  if (kind === 'plugin') {
    projectPlugins.listPlugins.mockRejectedValueOnce(new Error('project offline'));
    marketplaceInventory.listPlatformPlugins.mockRejectedValueOnce(new Error('platform offline'));
  } else {
    marketplaceInventory.listPlatformAdapters.mockRejectedValueOnce(new Error('platform offline'));
  }
  show(<MarketplaceInstalled query="" kind={kind} returnTo="/marketplace" />);
  expect(await screen.findByText(error)).toBeDefined();
  expect(screen.queryByText(empty)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText(empty)).toBeDefined();
  expect(screen.queryByText(error)).toBeNull();
});

// case: S-120.9
// case: S-182.11
// case: S-342.5
it('keeps untrusted Registry packages browseable while the local catalog recovers', async () => {
  plugins.getPlugins.mockRejectedValueOnce(new Error('offline'));
  marketplaceRegistry.listPackages.mockResolvedValue([pkg]);
  show(<MarketplaceDiscover query="" kind="plugin" source="all" returnTo="/marketplace" />);
  expect(await screen.findByText(/Available on this installation unavailable/)).toBeDefined();
  expect(await screen.findByRole('link', { name: 'commit' })).toBeDefined();
  expect(screen.getByText(/trusted Registry URL and signing key/)).toBeDefined();
  expect((await screen.findByRole('button', { name: 'Install commit' })).hasAttribute('disabled')).toBe(true);
  expect(screen.queryByText('No packages found')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.queryByText(/Available on this installation unavailable/)).toBeNull());
  expect(plugins.getPlugins).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('link', { name: 'commit' })).toBeDefined();
});

// case: S-182.9
// case: S-182.12
it('keeps one pending background install bound to the project that submitted it', async () => {
  let finish!: () => void;
  projectPlugins.installPlugin.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
  const request = { name: 'Commit', identity: pkg.identity, kind: 'plugin', source: 'gateway' } as const;
  const view = show(<MarketplaceInstallDialog request={request} onClose={vi.fn()} />);
  const submit = await screen.findByRole('button', { name: 'Confirm install' });
  fireEvent.click(submit);
  fireEvent.click(submit);
  fireEvent.click(await screen.findByRole('button', { name: 'Continue in background' }));
  state.projectId = 'project-b';
  view.rerender(<MarketplaceInstallDialog request={null} onClose={vi.fn()} />);
  finish();
  expect(await screen.findByText('Installed Commit for project-a')).toBeDefined();
  expect(projectPlugins.installPlugin).toHaveBeenCalledTimes(1);
  expect(projectPlugins.installPlugin).toHaveBeenCalledWith('project-a', pkg.identity);
});
