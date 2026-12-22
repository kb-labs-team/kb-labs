import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { UIPageHeader } from './UIPageHeader';

describe('UIPageHeader', () => {
  it('renders a semantic h1 title and description', () => {
    render(<UIPageHeader title="Projects" description="Registered workspaces" />);
    expect(screen.getByRole('heading', { level: 1, name: 'Projects' })).toBeInTheDocument();
    expect(screen.getByText('Registered workspaces')).toBeInTheDocument();
  });

  it('ignores deprecated icon prop to keep page headers strictly typographic', () => {
    render(<UIPageHeader title="Activity" icon={<span data-testid="rogue-icon">!</span>} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Activity' })).toBeInTheDocument();
    expect(screen.queryByTestId('rogue-icon')).not.toBeInTheDocument();
  });

  it('renders tabs without an extra divider above them', () => {
    const { container } = render(
      <UIPageHeader
        title="Release Manager"
        tabs={<div data-testid="page-tabs">Tabs</div>}
      />,
    );
    expect(screen.getByTestId('page-tabs')).toBeInTheDocument();
    expect(container.querySelector('.ant-divider')).toBeNull();
    expect(container.querySelector('hr')).toBeNull();
  });
});
