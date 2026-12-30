/** @vitest-environment jsdom */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import { useNativeAppUpdate } from '../use-native-app-update.js';

describe('useNativeAppUpdate (ADR-0073 §5 / S-474.11)', () => {
  beforeEach(() => {
    localStorage.clear();
    delete window.__KB_HOST__;
  });

  // case: S-474.11
  it('returns an inert unsupported state on web without inspecting storage', async () => {
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem');
    const { result } = renderHook(() => useNativeAppUpdate());
    expect(result.current.supported).toBe(false);
    expect(result.current.appVersion).toBeNull();
    expect(result.current.updateAvailable).toBe(false);
    expect(getItemSpy).not.toHaveBeenCalled();
    await act(async () => {
      await result.current.requestUpdate();
      await result.current.openDownload();
    });
    getItemSpy.mockRestore();
  });

  // case: S-474.11
  it('loads status, persists device-scoped dismissal, and delegates requestUpdate / openDownload', async () => {
    const requestAppUpdate = vi.fn(async () => 'native-confirmation-required');
    const openExternal = vi.fn(async () => {});
    window.__KB_HOST__ = {
      platform: 'macos',
      isNative: true,
      appVersion: '2.124.0',
      openExternal,
      copyText: async () => true,
      getAppUpdateStatus: async () => ({
        available: true,
        currentVersion: '2.124.0',
        latestVersion: '3.0.0',
        notes: 'Native shell fixes',
        canInstall: true,
        downloadUrl: 'https://releases.kblabs.ru/studio-native',
      }),
      requestAppUpdate,
    };

    const { result } = renderHook(() => useNativeAppUpdate());
    expect(result.current.supported).toBe(true);
    expect(result.current.appVersion).toBe('2.124.0');

    await waitFor(() => {
      expect(result.current.updateAvailable).toBe(true);
    });

    await act(async () => {
      await result.current.requestUpdate();
      await result.current.openDownload();
    });
    expect(requestAppUpdate).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith('https://releases.kblabs.ru/studio-native');

    act(() => {
      result.current.dismiss();
    });
    expect(result.current.updateAvailable).toBe(false);
    expect(localStorage.getItem('kb-studio-native-update-dismissed')).toBe('3.0.0');
  });
});
