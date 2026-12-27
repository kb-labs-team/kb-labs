import * as React from 'react';
import { render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { UIFullscreenContainer } from './UIFullscreenContainer';

describe('UIFullscreenContainer', () => {
  afterEach(() => {
    document.body.style.overflow = '';
  });

  it('toggles data-fullscreen and locks/restores document body overflow', () => {
    const { rerender, unmount } = render(
      <UIFullscreenContainer fullscreen={false} testId="fs-box">
        <div>Canvas</div>
      </UIFullscreenContainer>,
    );

    const box = screen.getByTestId('fs-box');
    expect(box).toHaveAttribute('data-fullscreen', 'false');
    expect(document.body.style.overflow).toBe('');

    rerender(
      <UIFullscreenContainer fullscreen testId="fs-box">
        <div>Canvas</div>
      </UIFullscreenContainer>,
    );
    expect(box).toHaveAttribute('data-fullscreen', 'true');
    expect(document.body.style.overflow).toBe('hidden');

    unmount();
    expect(document.body.style.overflow).toBe('');
  });

  it('restores prior body overflow value when exiting fullscreen', () => {
    document.body.style.overflow = 'clip';
    const { rerender } = render(
      <UIFullscreenContainer fullscreen testId="fs-box">
        <div>Canvas</div>
      </UIFullscreenContainer>,
    );
    expect(document.body.style.overflow).toBe('hidden');

    rerender(
      <UIFullscreenContainer fullscreen={false} testId="fs-box">
        <div>Canvas</div>
      </UIFullscreenContainer>,
    );
    expect(document.body.style.overflow).toBe('clip');
  });
});
