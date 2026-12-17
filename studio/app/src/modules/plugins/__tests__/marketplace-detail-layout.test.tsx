/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MarketplacePackageOverview } from '../components/marketplace-detail-helpers';

describe('Marketplace package overview', () => {
  // case: S-182.10
  it('exposes README and aligned package facts as separate regions', () => {
    render(<MarketplacePackageOverview facts={[{ label: 'Package identity', value: <code>example</code> }]}>
      <p>Package documentation</p>
    </MarketplacePackageOverview>);
    expect(within(screen.getByRole('region', { name: 'README' })).getByText('Package documentation')).toBeDefined();
    const details = screen.getByRole('complementary', { name: 'Package details' });
    expect(within(details).getByText('Package identity')).toBeDefined();
    expect(within(details).getByText('example').closest('dd')).not.toBeNull();
  });
});
