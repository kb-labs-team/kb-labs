/** @vitest-environment jsdom */
import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { MarketplaceInstallReview } from '../components/marketplace-install-dialog';

describe('Marketplace install review', () => {
  // case: S-182.15
  it('groups operations while retaining every declared value and the target identity', () => {
    render(<MarketplaceInstallReview request={{ kind: 'plugin', identity: '@example/plugin', name: 'Example',
      source: 'registry', version: '1.2.3', permissions: [
        'fs.read: /workspace/**', 'fs.read: /tmp/*', 'fs.write: /output/**',
        'env.read: HOME', 'platform.activity.publish', 'custom permission',
      ] }} projectName="Project A" projectId="project-a" />);
    expect(screen.getByText('Project A')).toBeDefined();
    expect(screen.getByText('project-a')).toBeDefined();
    const permissions = screen.getByRole('region', { name: 'Declared permissions' });
    const read = within(permissions).getByText('File read (fs.read)').closest('div');
    expect(read).not.toBeNull();
    expect(within(read!).getByText('/workspace/**')).toBeDefined();
    expect(within(read!).getByText('/tmp/*')).toBeDefined();
    for (const value of ['/output/**', 'HOME', 'platform.activity.publish', 'custom permission']) {
      expect(within(permissions).getByText(value)).toBeDefined();
    }
  });
});
