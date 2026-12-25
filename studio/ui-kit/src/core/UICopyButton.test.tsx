import * as React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UIKitLocaleProvider } from '../i18n/locale-context';
import { UICopyButton } from './UICopyButton';

describe('UICopyButton', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn().mockResolvedValue(undefined),
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('copies text on labeled button, shows localized Copied state, and reverts after resetDelayMs', async () => {
    const onCopied = vi.fn();
    render(
      <UIKitLocaleProvider locale="ru">
        <UICopyButton
          variant="primary"
          size="middle"
          value="export KB_ENROLL_TOKEN=1"
          label="Копировать экспорт токена"
          onCopied={onCopied}
        />
      </UIKitLocaleProvider>,
    );

    const button = screen.getByRole('button', { name: 'Копировать экспорт токена' });
    expect(button).toHaveAttribute('data-copy-state', 'idle');

    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('export KB_ENROLL_TOKEN=1');
    expect(onCopied).toHaveBeenCalledWith('export KB_ENROLL_TOKEN=1');
    expect(screen.getByRole('button', { name: 'Скопировано' })).toHaveAttribute('data-copy-state', 'copied');

    act(() => {
      vi.advanceTimersByTime(1799);
    });
    expect(screen.getByRole('button', { name: 'Скопировано' })).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(1);
    });
    expect(screen.getByRole('button', { name: 'Копировать экспорт токена' })).toHaveAttribute('data-copy-state', 'idle');
  });

  it('updates aria-label on icon-only button and resets timer on rapid re-click', async () => {
    render(
      <UIKitLocaleProvider locale="en">
        <UICopyButton variant="default" value={() => 'host_1234'} />
      </UIKitLocaleProvider>,
    );

    const button = screen.getByRole('button', { name: 'Copy' });
    await act(async () => {
      fireEvent.click(button);
      await Promise.resolve();
    });

    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('host_1234');
    expect(screen.getByRole('button', { name: 'Copied' })).toHaveAttribute('data-copy-state', 'copied');

    act(() => {
      vi.advanceTimersByTime(1000);
    });

    // Rapid second click extends the reset window
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copied' }));
      await Promise.resolve();
    });

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(screen.getByRole('button', { name: 'Copied' })).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(800);
    });
    expect(screen.getByRole('button', { name: 'Copy' })).toHaveAttribute('data-copy-state', 'idle');
  });

  it('surfaces failed state when clipboard write and fallback both fail', async () => {
    const onCopyError = vi.fn();
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn().mockRejectedValue(new Error('Permission denied')),
      },
    });
    render(
      <UIKitLocaleProvider locale="en">
        <UICopyButton
          variant="default"
          value="secret"
          label="Copy token"
          onCopyError={onCopyError}
        />
      </UIKitLocaleProvider>,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy token' }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(onCopyError).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Copy failed' })).toHaveAttribute('data-copy-state', 'failed');

    act(() => {
      vi.advanceTimersByTime(1800);
    });
    expect(screen.getByRole('button', { name: 'Copy token' })).toHaveAttribute('data-copy-state', 'idle');
  });
});
