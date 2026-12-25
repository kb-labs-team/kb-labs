import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { UIPage } from './UIPage';

describe('UIPage', () => {
  it('uses the 24 px desktop inset with a compact breakpoint token and bottom safe-area inset', () => {
    const { container } = render(<UIPage>Workspace</UIPage>);
    const page = container.firstElementChild as HTMLElement;
    expect(page.tagName).toBe('DIV');
    expect(screen.queryByRole('main')).toBeNull();
    expect(page.className).toContain('page');

    const css = readFileSync(resolve(__dirname, 'UIPage.module.css'), 'utf8');
    expect(css).toContain('--ui-page-padding: 24px;');
    expect(css).toContain('--ui-page-padding: 16px;');
    expect(css).toContain('container-name: ui-page;');
    expect(css).toContain('--studio-bottom-inset');
  });

  it('keeps document surfaces flat', () => {
    const { container } = render(<UIPage variant="document">Document</UIPage>);
    expect(container.firstElementChild).toHaveStyle({ boxShadow: 'none' });
  });

  it('supports narrow width and stays left-aligned with the workspace rail', () => {
    const { container } = render(<UIPage width="narrow">Settings</UIPage>);
    expect(container.firstElementChild).toHaveStyle({ maxWidth: '840px', margin: '0px' });
  });
});
