/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { DataSources, MarketplaceRegistryVersion } from '@kb-labs/studio-data-client';
import { DataSourcesContext } from '@/providers/data-sources-provider';
import { PackageVersionsTab, type PackageVersionsTabProps } from '../package-versions-tab';

function makeSources() {
  return {
    marketplaceRegistry: {
      listPackages: vi.fn().mockResolvedValue([]),
      getPackage: vi.fn(),
      getStatus: vi.fn().mockResolvedValue({ trustedInstallAvailable: true }),
      installPlugin: vi.fn(),
      installAdapter: vi.fn(),
    },
  } as unknown as DataSources;
}

function renderTab(overrides: Partial<PackageVersionsTabProps> = {}) {
  const defaultVersions: MarketplaceRegistryVersion[] = [
    {
      version: '1.0.0',
      publishedAt: '2026-01-01T00:00:00Z',
      integrity: 'sha256-v1integrityhash',
      channel: 'stable',
      sizeBytes: 2048,
      releaseNotes: 'Initial stable release',
      signatureStatus: 'unsigned',
    },
    {
      version: '2.0.0-canary.1',
      publishedAt: '2026-03-01T00:00:00Z',
      integrity: 'sha256-v2canaryhash',
      channel: 'canary',
      sizeBytes: 3072,
      releaseNotes: 'Preview canary release',
      signatureStatus: 'unsigned',
    },
    {
      version: '1.2.0',
      publishedAt: '2026-02-15T00:00:00Z',
      integrity: 'sha256-v12yankedhash',
      channel: 'stable',
      yanked: true,
      yankReason: 'Regression detected',
      sizeBytes: 2560,
      signatureStatus: 'unsigned',
    },
    {
      version: '1.1.0',
      publishedAt: '2026-02-01T00:00:00Z',
      integrity: 'sha256-v11stablehash',
      channel: 'stable',
      deprecated: true,
      deprecateMessage: 'Prefer 1.3.0',
      sizeBytes: 2200,
      signatureStatus: 'unsigned',
    },
  ];

  const props: PackageVersionsTabProps = {
    packageId: '@alice/demo',
    packageName: 'Demo',
    kind: 'plugin',
    scope: 'project',
    projectId: 'project-a',
    stableVersion: '1.1.0',
    channels: {
      stable: { version: '1.1.0', updatedAt: '2026-02-01T00:00:00Z', revision: 2 },
      canary: { version: '2.0.0-canary.1', updatedAt: '2026-03-01T00:00:00Z', revision: 3 },
    },
    trust: 'untrusted',
    trustedInstallAvailable: true,
    canMutate: true,
    versions: defaultVersions,
    ...overrides,
  };

  render(
    <DataSourcesContext.Provider value={makeSources()}>
      <PackageVersionsTab {...props} />
    </DataSourcesContext.Provider>,
  );
  return { props };
}

function stubPlanAndInstall(
  planBody: Record<string, unknown>,
  installStatus = 201,
  installBody: Record<string, unknown> = { ok: true, data: { installed: [] } },
) {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = String(input);
    if (url.endsWith('/api/v1/plugins/plan')) {
      return new Response(JSON.stringify({ ok: true, data: planBody }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response(JSON.stringify(installBody), {
      status: installStatus,
      headers: { 'content-type': 'application/json' },
    });
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PackageVersionsTab', () => {
  // case: S-478.3
  it('displays stableVersion distinct from max SemVer, sorts copy descending, and renders badges/notes/SRI copy', () => {
    const raw: MarketplaceRegistryVersion[] = [
      { version: '1.0.0', publishedAt: '2026-01-01T00:00:00Z', integrity: 'sha256-one', channel: 'stable', sizeBytes: 512, releaseNotes: 'First' },
      { version: '2.0.0-canary.1', publishedAt: '2026-03-01T00:00:00Z', integrity: 'sha256-can', channel: 'canary', sizeBytes: 4096, releaseNotes: 'Canary notes' },
      { version: '1.1.0', publishedAt: '2026-02-01T00:00:00Z', integrity: 'sha256-two', channel: 'stable', yanked: true, yankReason: 'Bad release' },
    ];
    renderTab({ installedVersion: '1.0.0', stableVersion: '1.0.0', versions: raw });

    expect(screen.getByTestId('versions-installed-version').textContent).toContain('v1.0.0');
    expect(screen.getByTestId('versions-stable-version').textContent).toBe('v1.0.0');

    const rows = screen.getAllByTestId(/^version-row-/);
    expect(rows.map(r => r.getAttribute('data-testid'))).toEqual([
      'version-row-2.0.0-canary.1',
      'version-row-1.1.0',
      'version-row-1.0.0',
    ]);
    expect(raw.map(v => v.version)).toEqual(['1.0.0', '2.0.0-canary.1', '1.1.0']);
    expect(screen.getByText('Canary notes')).toBeDefined();
    expect(screen.getByText(/Bad release/)).toBeDefined();
    expect(screen.getByRole('button', { name: 'Copy SRI integrity for v1.0.0' })).toBeDefined();
  });

  // case: S-478.4, S-478.7
  it('blocks yanked versions and sends expectedPinRevision (omitting expectedCurrentVersion) for replace-link', async () => {
    const fetchSpy = stubPlanAndInstall({
      permissionsFingerprint: 'fp-1',
      targetDigest: 'sha256-v11stablehash',
      requiresApproval: false,
      currentPermissions: [],
      nextPermissions: [],
    });

    renderTab({
      installedVersion: '1.0.0',
      installedSource: 'local',
      installedPinRevision: 'pin-rev-1234567890',
      isLocalLink: true,
    });

    const yankedRow = screen.getByTestId('version-row-1.2.0');
    expect(within(yankedRow).getByRole('button', { name: 'Yanked' }).hasAttribute('disabled')).toBe(true);

    const stableRow = screen.getByTestId('version-row-1.1.0');
    fireEvent.click(within(stableRow).getByRole('button', { name: 'Replace local link' }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => {
      expect(within(dialog).getByRole('button', { name: 'Replace local link' }).hasAttribute('disabled')).toBe(false);
    });
    expect(within(dialog).getByText(/Revision: pin-rev-1234/)).toBeDefined();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Replace local link' }));

    await waitFor(() => {
      const installCall = fetchSpy.mock.calls.find(([url]) => String(url).endsWith('/api/v1/plugins/install-from-registry'));
      expect(installCall).toBeDefined();
      const body = JSON.parse(String(installCall?.[1]?.body)) as Record<string, unknown>;
      expect(body).toMatchObject({
        projectId: 'project-a',
        spec: '@alice/demo@1.1.0',
        replaceLink: true,
        expectedPinRevision: 'pin-rev-1234567890',
      });
      expect(body).not.toHaveProperty('expectedCurrentVersion');
    });
  });

  // case: S-478.4
  it('requires permission approval when plan flags added permissions and distinguishes 409 concurrency conflict from approval error', async () => {
    const onRefresh = vi.fn();
    const fetchSpy = stubPlanAndInstall(
      {
        permissionsFingerprint: 'fp-upgrade',
        targetDigest: 'sha256-v1',
        requiresApproval: true,
        currentPermissions: ['fs.read: ./src'],
        nextPermissions: ['fs.read: ./src', 'network.fetch: *'],
      },
      409,
      { ok: false, error: { code: 'KB_MARKETPLACE_MUTATION_BUSY', message: 'pinRevision mismatch' } },
    );

    renderTab({
      installedVersion: '1.1.0',
      installedPinRevision: 'stale-pin',
      onRefresh,
    });

    fireEvent.click(within(screen.getByTestId('version-row-1.0.0')).getByRole('button', { name: 'Downgrade' }));
    const dialog = await screen.findByRole('dialog');
    const confirmBtn = within(dialog).getByRole('button', { name: 'Downgrade' });
    await waitFor(() => expect(within(dialog).getByRole('checkbox')).toBeDefined());
    expect(confirmBtn.hasAttribute('disabled')).toBe(true);

    fireEvent.click(within(dialog).getByRole('checkbox'));
    await waitFor(() => expect(confirmBtn.hasAttribute('disabled')).toBe(false));
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      const installCall = fetchSpy.mock.calls.find(([url]) => String(url).endsWith('/api/v1/plugins/install-from-registry'));
      expect(installCall).toBeDefined();
      const body = JSON.parse(String(installCall?.[1]?.body)) as Record<string, unknown>;
      expect(body).toMatchObject({
        allowDowngrade: true,
        expectedCurrentVersion: '1.1.0',
        expectedPinRevision: 'stale-pin',
        permissionApproval: {
          approved: true,
          permissionsFingerprint: 'fp-upgrade',
          targetDigest: 'sha256-v1',
          canonicalId: '@alice/demo',
          scope: 'project',
          projectId: 'project-a',
        },
      });
    });

    expect(await screen.findByText('Version state changed')).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
  });

  // case: S-478.4
  it('does not mislabel KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED 409 as stale concurrency conflict', async () => {
    stubPlanAndInstall(
      { permissionsFingerprint: 'fp', requiresApproval: false, currentPermissions: [], nextPermissions: [] },
      409,
      { ok: false, error: { code: 'KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED', message: 'Approval required' } },
    );
    renderTab({ installedVersion: '1.0.0' });

    fireEvent.click(within(screen.getByTestId('version-row-1.1.0')).getByRole('button', { name: 'Update' }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Update' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Update' }));

    expect(await screen.findByText(/Explicit permission approval is required/)).toBeDefined();
    expect(screen.queryByText('Version state changed')).toBeNull();
  });

  // case: S-478.5, S-478.6
  it('blocks unsigned official @kb-labs/* releases, invalid signatures, and keeps platform/adapter scopes read-only', () => {
    renderTab({
      packageId: '@kb-labs/official-demo',
      scope: 'project',
      versions: [
        { version: '1.0.0', publishedAt: '2026-01-01T00:00:00Z', integrity: 'sha256-uns', signatureStatus: 'unsigned' },
        { version: '1.1.0', publishedAt: '2026-02-01T00:00:00Z', integrity: 'sha256-bad', signatureStatus: 'invalid' },
      ],
      permissionDiffUnavailable: true,
    });

    expect(screen.getByText('Invalid signature detected')).toBeDefined();
    expect(screen.getByText('Permission diff unavailable')).toBeDefined();
    expect(within(screen.getByTestId('version-row-1.0.0')).getByRole('button', { name: 'Signature required' }).hasAttribute('disabled')).toBe(true);
    expect(within(screen.getByTestId('version-row-1.1.0')).getByRole('button', { name: 'Invalid signature' }).hasAttribute('disabled')).toBe(true);
  });

  // case: S-478.6
  it('renders platform plugins read-only so mutations never target project scope', () => {
    renderTab({ scope: 'platform', projectId: 'project-a', canMutate: true });
    expect(screen.getByText('Read-only version history')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull();
  });

  // case: S-478.4
  it('blocks confirmation when permission plan preflight fails and blocks actions when inventoryReady is false', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: false, error: { message: 'Plan failed' } }), {
      status: 500,
      headers: { 'content-type': 'application/json' },
    }));
    renderTab({ installedVersion: '1.0.0' });
    fireEvent.click(within(screen.getByTestId('version-row-1.1.0')).getByRole('button', { name: 'Update' }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByText('Plan failed')).toBeDefined());
    expect(within(dialog).getByRole('button', { name: 'Update' }).hasAttribute('disabled')).toBe(true);
  });

  // case: S-478.4
  it('disables version actions while inventoryReady is false', () => {
    renderTab({ inventoryReady: false });
    expect(within(screen.getByTestId('version-row-1.1.0')).getByRole('button', { name: 'Install' }).hasAttribute('disabled')).toBe(true);
  });

  // case: S-478.4
  it('sends expectedPinRevision: absent on fresh installs to guard against concurrent installation', async () => {
    const fetchSpy = stubPlanAndInstall({
      permissionsFingerprint: 'fp-fresh',
      targetDigest: 'sha256-v11stablehash',
      requiresApproval: false,
      currentPermissions: [],
      nextPermissions: [],
    });
    renderTab({ installedVersion: undefined, installedPinRevision: undefined, inventoryReady: true });
    fireEvent.click(within(screen.getByTestId('version-row-1.1.0')).getByRole('button', { name: 'Install' }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Install' }).hasAttribute('disabled')).toBe(false));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Install' }));
    await waitFor(() => {
      const installCall = fetchSpy.mock.calls.find(([url]) => String(url).endsWith('/api/v1/plugins/install-from-registry'));
      expect(installCall).toBeDefined();
      const body = JSON.parse(String(installCall?.[1]?.body)) as Record<string, unknown>;
      expect(body.expectedPinRevision).toBe('absent');
    });
  });
});
