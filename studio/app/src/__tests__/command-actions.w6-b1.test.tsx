/** @vitest-environment jsdom */
import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { CommandPaletteProvider, useCommandPalette } from '@/providers/command-palette-provider';

vi.mock('@/auth/auth-provider', () => ({
  useAuth: () => ({ status: 'authenticated', user: {}, permissions: new Set(['*']) }),
}));
vi.mock('@/hooks/use-studio-theme', () => ({ useStudioTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@/providers/data-sources-provider', () => ({
  useDataSources: () => ({ cache: { invalidateCache: async () => ({ previousRev: 4, newRev: 5 }) } }),
}));
vi.mock('@/providers/registry-v2-provider', () => ({
  useRegistryV2: () => ({
    registry: { plugins: [] },
    registryUrl: '/api/v1/projects/local/rest/studio/registry',
    refreshRegistry: async () => { throw new Error('Registry unavailable'); },
  }),
}));

function OpenPalette() {
  const { open } = useCommandPalette();
  return <button onClick={open}>Open palette</button>;
}

async function run(label: string) {
  fireEvent.click(screen.getByText('Open palette'));
  fireEvent.change(await screen.findByRole('combobox'), { target: { value: label } });
  fireEvent.click(await screen.findByRole('option', { name: new RegExp(label, 'i') }));
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

// case: S-120.16
it('reports clipboard denial independently of refresh failure', async () => {
  vi.stubGlobal('navigator', Object.create(navigator, {
    clipboard: { value: { writeText: async () => { throw new Error('Clipboard denied'); } } },
  }));
  render(<MemoryRouter><CommandPaletteProvider><OpenPalette /></CommandPaletteProvider></MemoryRouter>);
  await run('Copy Registry URL');
  expect(await screen.findByText(/Failed to copy registry URL: Clipboard denied/)).toBeDefined();
  await run('Refresh Registry');
  expect(await screen.findByText(/Failed to refresh registry: Registry unavailable/)).toBeDefined();
});

// case: S-120.16
it('retains the successful cache revision when its follow-up refresh fails', async () => {
  render(<MemoryRouter><CommandPaletteProvider><OpenPalette /></CommandPaletteProvider></MemoryRouter>);
  await run('Invalidate Cache');
  expect(await screen.findByText(/Cache invalidated! Rev: 4 → 5/)).toBeDefined();
  expect(await screen.findByText(/Failed to refresh registry: Registry unavailable/)).toBeDefined();
  expect(screen.queryByText(/Failed to invalidate cache/)).toBeNull();
});
