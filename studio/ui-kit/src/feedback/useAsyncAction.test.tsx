import * as React from 'react';
import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UIMessage } from './useUiMessage';
import { useAsyncAction } from './useAsyncAction';

vi.mock('./useUiMessage', () => ({
  UIMessage: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

describe('useAsyncAction', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('guards against concurrent double-submit and shows success toast', async () => {
    let resolveFn!: (value: string) => void;
    const action = vi.fn(() => new Promise<string>((resolve) => { resolveFn = resolve; }));

    const { result } = renderHook(() =>
      useAsyncAction(action, { successMessage: (val) => `Saved ${val}` }),
    );

    let first!: Promise<string | undefined>;
    let second!: Promise<string | undefined>;
    act(() => {
      first = result.current.run();
      second = result.current.run();
    });

    expect(action).toHaveBeenCalledTimes(1);
    expect(result.current.isPending).toBe(true);
    await expect(second).resolves.toBeUndefined();

    await act(async () => {
      resolveFn('ok');
      await expect(first).resolves.toBe('ok');
    });

    expect(result.current.isPending).toBe(false);
    expect(UIMessage.success).toHaveBeenCalledWith('Saved ok');
  });

  it('handles inline error mode without toast', async () => {
    const { result } = renderHook(() =>
      useAsyncAction(
        async () => { throw new Error('Bad input'); },
        { errorMode: 'inline' },
      ),
    );

    await act(async () => {
      await expect(result.current.run()).resolves.toBeUndefined();
    });

    expect(result.current.error).toBe('Bad input');
    expect(UIMessage.error).not.toHaveBeenCalled();

    act(() => result.current.clearError());
    expect(result.current.error).toBeNull();
  });

  it('shows error toast in default toast mode', async () => {
    const { result } = renderHook(() =>
      useAsyncAction(async () => { throw new Error('Network down'); }),
    );

    await act(async () => {
      await result.current.run();
    });

    expect(result.current.error).toBe('Network down');
    expect(UIMessage.error).toHaveBeenCalledWith('Network down');
  });
});
