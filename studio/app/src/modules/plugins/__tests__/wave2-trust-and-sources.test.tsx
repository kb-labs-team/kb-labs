/** @vitest-environment jsdom */
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { MarketplaceTrustGate, TrustTierBadge } from '../components/marketplace-trust-gate';
import {
  getActiveEntityKinds,
  registerEntityKind,
  unregisterEntityKind,
} from '../model/entity-kinds';

describe('Wave 2 trust gate, badges, and extensible entity kinds', () => {
  // case: S-433.3, S-433.4
  it('shows calm Trust required gate with wildcard permissions and Trust buttons for admins', () => {
    render(
      <MarketplaceTrustGate
        id="@local/dev-tool"
        kind="plugin"
        scope="project"
        projectId="proj-a"
        version="0.1.0"
        source="local"
        tier="untrusted"
        artifactSha256={'a'.repeat(64)}
        resolvedPath="/tmp/dev-tool"
        permissions={['fs.read:**/*']}
        containerIsolationAvailable={false}
        isLinked
        isLocalTopology
        canManageTrust
      />,
    );

    expect(screen.getByRole('heading', { name: 'Trust required' })).toBeDefined();
    expect(screen.getByText('fs.read:**/*')).toBeDefined();
    expect(screen.getByText(/Wildcards \(1\)/i)).toBeDefined();
    expect(screen.getByRole('button', { name: 'Trust this version' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Trust live dev path' })).toBeDefined();
  });

  // case: S-433.4
  it('hides Trust this version when no 64-hex artifactSha256 is recorded on a linked local package', () => {
    render(
      <MarketplaceTrustGate
        id="@local/linked-dev"
        kind="plugin"
        scope="platform"
        version="0.1.0"
        source="local"
        tier="untrusted"
        resolvedPath="./plugins/linked-dev"
        permissions={['fs.read:.kb/**', 'env.read:HOME']}
        containerIsolationAvailable={false}
        isLinked
        isLocalTopology
        canManageTrust
      />,
    );

    expect(screen.queryByRole('button', { name: 'Trust this version' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Trust live dev path' })).toBeDefined();
    expect(screen.getByRole('button', { name: /Review all 2/i })).toBeDefined();
    expect(screen.queryByText('env.read:HOME')).toBeNull();
  });

  // case: S-433.4
  it('shows read-only admin guidance and copyable kb marketplace info for non-trust callers', () => {
    render(
      <MarketplaceTrustGate
        id="community-plugin"
        kind="plugin"
        scope="project"
        version="1.0.0"
        source="npm"
        tier="untrusted"
        canManageTrust={false}
      />,
    );

    expect(screen.queryByRole('button', { name: 'Trust this version' })).toBeNull();
    expect(screen.getByText('kb marketplace info community-plugin')).toBeDefined();
  });

  // case: S-434.2
  it('renders honest key-bound trust tier badges', () => {
    render(
      <>
        <TrustTierBadge tier="official" />
        <TrustTierBadge tier="verified-org" />
        <TrustTierBadge tier="community" />
        <TrustTierBadge tier="trusted-local" />
        <TrustTierBadge tier="untrusted" />
      </>,
    );
    expect(screen.getByText('Official')).toBeDefined();
    expect(screen.getByText('Verified Org')).toBeDefined();
    expect(screen.getByText('Community')).toBeDefined();
    expect(screen.getByText('Trusted (local)')).toBeDefined();
    expect(screen.getByText('Untrusted')).toBeDefined();
  });

  // case: S-434.3
  it('registers extension entity kinds without cluttering default active kinds', () => {
    expect(getActiveEntityKinds().map((k) => k.id)).toEqual(['plugin', 'adapter']);
    registerEntityKind({
      id: 'workflow',
      labelKey: 'plugins.kind.workflow',
      defaultLabel: 'Workflow',
      pluralLabelKey: 'plugins.kind.workflows',
      defaultPluralLabel: 'Workflows',
      active: true,
    });
    expect(getActiveEntityKinds().map((k) => k.id)).toContain('workflow');
    unregisterEntityKind('workflow');
    expect(getActiveEntityKinds().map((k) => k.id)).toEqual(['plugin', 'adapter']);
  });
});
