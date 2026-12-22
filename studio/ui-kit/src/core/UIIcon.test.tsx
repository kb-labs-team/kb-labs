/// <reference types="node" />
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { UIIcon, registerIconRenderer } from './UIIcon';

const iconCss = readFileSync(resolve(process.cwd(), 'src/core/UIIcon.module.css'), 'utf8');

describe('UIIcon interactions', () => {
  it('keeps clickable icons keyboard operable and marks their visible focus treatment', () => {
    const onClick = vi.fn();
    render(<UIIcon icon={<svg aria-hidden="true" />} onClick={onClick} aria-label="Open panel" />);

    const button = screen.getByRole('button', { name: 'Open panel' });
    button.focus();
    expect(button).toHaveFocus();
    fireEvent.keyDown(button, { key: 'Enter' });
    expect(onClick).toHaveBeenCalledOnce();
  });

  it('marks continuous icon animation for reduced-motion styling', () => {
    render(<UIIcon icon={<svg aria-hidden="true" />} spin />);
    expect(iconCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.uiIcon\.spin\s*\{[^}]*animation:\s*none/);
  });

  it('supports monochrome semantic color tokens and icon registry resolution', () => {
    registerIconRenderer((name) => <svg data-testid={`resolved-${name}`} aria-hidden="true" />);
    const { container } = render(<UIIcon name="refresh" color="tertiary" />);
    expect(screen.getByTestId('resolved-refresh')).toBeInTheDocument();
    expect(container.firstChild).toHaveClass('anticon');
    expect((container.firstChild as HTMLElement).className).toContain('color-tertiary');
    expect(iconCss).toContain('.uiIcon.color-primary');
    expect(iconCss).toContain('color: var(--text-primary);');
    expect(iconCss).toContain('.uiIcon.color-accent');
    expect(iconCss).toContain('.uiIcon.color-inverse');
  });
});
