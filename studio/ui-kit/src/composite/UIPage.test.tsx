import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { UIPage } from './UIPage';

describe('UIPage', () => {
  it('uses the 24 px desktop inset with a compact breakpoint token and bottom safe-area inset', () => {
    render(<UIPage>Workspace</UIPage>);
    const main = screen.getByRole('main');
    expect(main.className).toContain('page');

    const css = readFileSync(resolve(__dirname, 'UIPage.module.css'), 'utf8');
    expect(css).toContain('--ui-page-padding: 24px;');
    expect(css).toContain('--ui-page-padding: 16px;');
    expect(css).toContain('container-name: ui-page;');
    expect(css).toContain('--studio-bottom-inset');
  });

  it('keeps document surfaces flat', () => {
    render(<UIPage variant="document">Document</UIPage>);
    expect(screen.getByRole('main')).toHaveStyle({ boxShadow: 'none' });
  });

  it('supports narrow width and stays left-aligned with the workspace rail', () => {
    render(<UIPage width="narrow">Settings</UIPage>);
    expect(screen.getByRole('main')).toHaveStyle({ maxWidth: '840px', margin: '0px' });
  });
});
