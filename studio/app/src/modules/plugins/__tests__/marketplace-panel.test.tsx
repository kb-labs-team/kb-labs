/** @vitest-environment jsdom */
import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useNavigate, useParams } from 'react-router-dom';
import { MarketplacePanel } from '../components/marketplace-panel';
import { useMarketplaceVisit } from '../model/marketplace-recent';

const identity = vi.hoisted(() => ({ projectId: 'project-a', userId: 'user-a' }));
vi.mock('@/providers/project-context-provider', () => ({
  useProjectContext: () => ({ projectId: identity.projectId }),
}));
vi.mock('@/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'authenticated', user: { userId: identity.userId, tenantId: 'tenant' } }),
}));

function Detail() {
  const navigate = useNavigate();
  const { id } = useParams();
  useMarketplaceVisit(id === 'first' ? 'Agent System' : 'ClickUp');
  return <><button onClick={() => navigate('/marketplace/second')}>Second</button>
    <button onClick={() => navigate('/marketplace/first')}>First</button></>;
}

describe('Marketplace panel', () => {
  // case: S-362.7
  it('reflects the active catalog and preserves search and kind when navigating', () => {
    render(<MemoryRouter initialEntries={['/marketplace?tab=discover&kind=adapter&q=hello']}>
      <MarketplacePanel />
    </MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Discover' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getByRole('link', { name: 'Installed' }).getAttribute('href')).toBe('/marketplace?kind=adapter&q=hello');
    expect(screen.getByRole('link', { name: 'Discover' }).getAttribute('href')).toBe('/marketplace?tab=discover&kind=adapter&q=hello');
    expect(screen.queryByRole('link', { name: 'Adapters' })).toBeNull();
    expect(screen.queryByRole('link', { name: 'Plugins' })).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: 'Installed' }));
    expect(screen.getByRole('link', { name: 'Installed' }).getAttribute('aria-current')).toBe('page');
  });

  // case: S-362.7
  it('remembers visited details once per project and user, with the original return path', () => {
    const view = render(<MemoryRouter initialEntries={['/marketplace/first?returnTo=%2Fmarketplace%3Ftab%3Ddiscover']}>
      <MarketplacePanel />
      <Routes>
        <Route path="/marketplace/:id" element={<Detail />} />
      </Routes>
    </MemoryRouter>);
    expect(screen.getByRole('link', { name: 'Agent System' }).getAttribute('href'))
      .toBe('/marketplace/first?returnTo=%2Fmarketplace%3Ftab%3Ddiscover');
    fireEvent.click(screen.getByRole('button', { name: 'Second' }));
    const recent = screen.getByRole('button', { name: 'Recent' });
    expect(recent.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(recent);
    expect(screen.queryByRole('link', { name: 'Agent System' })).toBeNull();
    fireEvent.click(recent);
    expect(screen.getAllByRole('link', { name: 'Agent System' })).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'ClickUp' })).toBeDefined();
    fireEvent.click(screen.getByRole('button', { name: 'First' }));
    expect(screen.getAllByRole('link', { name: 'Agent System' })).toHaveLength(1);
    const links = screen.getAllByRole('link');
    expect(links.indexOf(screen.getByRole('link', { name: 'Agent System' })))
      .toBeLessThan(links.indexOf(screen.getByRole('link', { name: 'ClickUp' })));
    view.unmount();
    identity.projectId = 'project-b';
    const other = render(<MemoryRouter><MarketplacePanel /></MemoryRouter>);
    expect(screen.queryByRole('link', { name: 'Agent System' })).toBeNull();
    other.unmount();
    identity.projectId = 'project-a';
    identity.userId = 'user-b';
    const another = render(<MemoryRouter><MarketplacePanel /></MemoryRouter>);
    expect(screen.queryByRole('link', { name: 'Agent System' })).toBeNull();
    another.unmount();
    identity.userId = 'user-a';
  });
});
