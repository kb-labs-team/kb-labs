/// <reference types="node" />
import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { UIShimmerText } from './UIShimmerText';

const shimmerCss = readFileSync(resolve(process.cwd(), 'src/core/UIShimmerText.module.css'), 'utf8');

describe('UIShimmerText', () => {
  it('marks its continuous shimmer for reduced-motion styling and keeps text present', () => {
    render(<UIShimmerText>Loading workspace</UIShimmerText>);

    const text = screen.getByText('Loading workspace');
    expect(text).toBeVisible();
    expect(shimmerCss).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.shimmer\s*\{[^}]*animation:\s*none/);
    expect(shimmerCss).toContain('-webkit-text-fill-color: var(--shimmer-color-1, currentColor)');
  });
});
