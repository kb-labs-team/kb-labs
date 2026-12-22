import { afterEach, describe, expect, it, vi } from 'vitest';
import { getStudioHostBridge, type StudioHostBridge } from '../use-host-bridge.js';

describe('getStudioHostBridge', () => {
  afterEach(() => {
    delete window.__KB_HOST__;
    vi.restoreAllMocks();
  });

  it('returns the default web bridge when no native host is injected', () => {
    const bridge = getStudioHostBridge();
    expect(bridge.platform).toBe('web');
    expect(bridge.isNative).toBe(false);
  });

  it('returns the injected native host bridge when present', () => {
    const nativeBridge: StudioHostBridge = {
      platform: 'macos',
      isNative: true,
      openExternal: vi.fn(),
      copyText: vi.fn(async () => true),
      serverUrl: 'http://localhost:3000',
    };
    window.__KB_HOST__ = nativeBridge;

    const bridge = getStudioHostBridge();
    expect(bridge).toBe(nativeBridge);
    expect(bridge.platform).toBe('macos');
    expect(bridge.isNative).toBe(true);
  });

  it('supports future windows and linux native platform identifiers', () => {
    for (const platform of ['windows', 'linux'] as const) {
      window.__KB_HOST__ = {
        platform,
        isNative: true,
        modKey: 'ctrl',
        openExternal: vi.fn(),
        copyText: vi.fn(async () => true),
      };
      expect(getStudioHostBridge().platform).toBe(platform);
      expect(getStudioHostBridge().modKey).toBe('ctrl');
    }
  });
});
