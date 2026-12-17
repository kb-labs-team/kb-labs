// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useTheme } from '@kb-labs/studio-hooks';
import { KBConfigProvider } from './kb-config-provider';

function PluginReadout() {
  const { mode, semantic, antdToken } = useTheme();
  return <output>{[mode, semantic.bgPrimary, semantic.textPrimary, antdToken.controlHeight].join(' ')}</output>;
}

// case: S-352.3
it('exposes the host palette to plugin hooks on the very first dark render', async () => {
  render(<KBConfigProvider defaultTheme="dark" storageKey="visual-test"><PluginReadout /></KBConfigProvider>);
  expect((await screen.findByText('dark #09090B #E6EAF4 32')).tagName).toBe('OUTPUT');
});
