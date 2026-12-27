/** @vitest-environment jsdom */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { MarketplacePanel } from '../components/marketplace-panel';
import { useMarketplaceVisit } from '../model/marketplace-recent';

const scope = vi.hoisted(() => ({ projectId: 'project-a', userId: 'user-a' }));
vi.mock('@/providers/project-context-provider', () => ({ useProjectContext: () => ({ projectId: scope.projectId }) }));
vi.mock('@/auth/auth-provider', () => ({ useAuth: () => ({ status: 'authenticated', user: { userId: scope.userId, tenantId: 'tenant' } }) }));

describe('Marketplace sidebar, migrated from fixture UI', () => {
  // case: S-362.7
  it('keeps catalog filters in the list route and scopes recent package links by project and user', async () => {
    function Detail({ name }: { name: string }) {
      useMarketplaceVisit(name);
      return <p>{name}</p>;
    }
    const visit = render(<MemoryRouter initialEntries={['/marketplace/VibeProxy?returnTo=%2Fmarketplace%3Ftab%3Ddiscover']}>
      <MarketplacePanel />
      <Detail name="VibeProxy" />
    </MemoryRouter>);
    await waitFor(() => expect(screen.getByRole('link', { name: 'VibeProxy' })).toBeTruthy());
    expect(screen.getByRole('link', { name: 'Discover' }).getAttribute('href')).toBe('/marketplace?tab=discover');
    visit.unmount();
    scope.projectId = 'project-b';
    const otherProject = render(<MemoryRouter><MarketplacePanel /></MemoryRouter>);
    expect(screen.queryByRole('link', { name: 'VibeProxy' })).toBeNull();
    otherProject.unmount();
    scope.projectId = 'project-a';
    scope.userId = 'user-b';
    render(<MemoryRouter><MarketplacePanel /></MemoryRouter>);
    expect(screen.queryByRole('link', { name: 'VibeProxy' })).toBeNull();
    scope.userId = 'user-a';
  });
});
