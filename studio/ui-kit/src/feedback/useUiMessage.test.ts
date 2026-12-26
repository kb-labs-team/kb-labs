import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerUIMessageInstance, UIMessage, type UIMessageAPI } from './useUiMessage';

describe('UIMessage bridge', () => {
  afterEach(() => {
    registerUIMessageInstance(null);
  });

  it('delegates calls to the registered App message instance', async () => {
    const instance: UIMessageAPI = {
      success: vi.fn().mockResolvedValue(true),
      error: vi.fn().mockResolvedValue(true),
      info: vi.fn().mockResolvedValue(true),
      warning: vi.fn().mockResolvedValue(true),
      loading: vi.fn().mockResolvedValue(true),
      open: vi.fn().mockResolvedValue(true),
      destroy: vi.fn(),
    };
    registerUIMessageInstance(instance);

    await UIMessage.success('Connected');
    await UIMessage.error('Failed');
    UIMessage.destroy('k1');

    expect(instance.success).toHaveBeenCalledWith('Connected', undefined, undefined);
    expect(instance.error).toHaveBeenCalledWith('Failed', undefined, undefined);
    expect(instance.destroy).toHaveBeenCalledWith('k1');
  });

  it('stops delegating after unregistering with null', async () => {
    const instance: UIMessageAPI = {
      success: vi.fn().mockResolvedValue(true),
      error: vi.fn().mockResolvedValue(true),
      info: vi.fn().mockResolvedValue(true),
      warning: vi.fn().mockResolvedValue(true),
      loading: vi.fn().mockResolvedValue(true),
      open: vi.fn().mockResolvedValue(true),
      destroy: vi.fn(),
    };
    registerUIMessageInstance(instance);
    registerUIMessageInstance(null);

    // Do not await static antd.message under React 19 (its unmount timer never settles in jsdom).
    void UIMessage.success('Fallback');
    expect(instance.success).not.toHaveBeenCalled();
    UIMessage.destroy();
  });
});
