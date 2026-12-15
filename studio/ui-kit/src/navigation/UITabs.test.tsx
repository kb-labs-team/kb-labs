import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { describe, expect, it } from 'vitest';
import { UITabs } from './UITabs';

function CurrentLocation() {
  const location = useLocation();
  return <output data-testid="location">{location.pathname}{location.search}</output>;
}

describe('UITabs URL search synchronization', () => {
  it('updates only tab and removes it on the first tab while preserving other parameters', () => {
    render(
      <MemoryRouter initialEntries={['/p/commit?source=studio&keep=yes&tab=files']}>
        <UITabs
          syncUrl="search"
          items={[
            { key: 'plan', label: 'Commit Plan', children: 'Plan content' },
            { key: 'files', label: 'Files', children: 'Files content' },
          ]}
        />
        <CurrentLocation />
      </MemoryRouter>,
    );

    expect(screen.getByRole('tab', { name: /Files/ }).getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByRole('tab', { name: /Commit Plan/ }));
    let location = new URL(`http://localhost${screen.getByTestId('location').textContent}`);
    expect(location.pathname).toBe('/p/commit');
    expect(location.searchParams.get('source')).toBe('studio');
    expect(location.searchParams.get('keep')).toBe('yes');
    expect(location.searchParams.has('tab')).toBe(false);

    fireEvent.click(screen.getByRole('tab', { name: /Files/ }));
    location = new URL(`http://localhost${screen.getByTestId('location').textContent}`);
    expect(location.searchParams.get('source')).toBe('studio');
    expect(location.searchParams.get('keep')).toBe('yes');
    expect(location.searchParams.get('tab')).toBe('files');
  });
});
