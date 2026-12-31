import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  registerUINotificationInstance,
  UINotification,
  type UINotificationAPI,
} from './useUiNotification';

describe('UINotification bridge', () => {
  afterEach(() => {
    registerUINotificationInstance(null);
  });

  it('delegates calls to the registered App notification instance', () => {
    const instance: UINotificationAPI = {
      success: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warning: vi.fn(),
      open: vi.fn(),
      destroy: vi.fn(),
    };
    registerUINotificationInstance(instance);

    UINotification.success({ message: 'Connected', description: 'Ready.' });
    UINotification.error({ message: 'Failed' });
    UINotification.info({ message: 'Heads up' });
    UINotification.warning({ message: 'Warning' });
    UINotification.open({ message: 'Custom', key: 'custom-1' });
    UINotification.destroy('k1');

    expect(instance.success).toHaveBeenCalledWith({ message: 'Connected', description: 'Ready.' });
    expect(instance.error).toHaveBeenCalledWith({ message: 'Failed' });
    expect(instance.info).toHaveBeenCalledWith({ message: 'Heads up' });
    expect(instance.warning).toHaveBeenCalledWith({ message: 'Warning' });
    expect(instance.open).toHaveBeenCalledWith({ message: 'Custom', key: 'custom-1' });
    expect(instance.destroy).toHaveBeenCalledWith('k1');
  });

  it('stops delegating after unregistering with null', () => {
    const instance: UINotificationAPI = {
      success: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      warning: vi.fn(),
      open: vi.fn(),
      destroy: vi.fn(),
    };
    registerUINotificationInstance(instance);
    registerUINotificationInstance(null);

    UINotification.success({ message: 'Fallback' });
    expect(instance.success).not.toHaveBeenCalled();
    UINotification.destroy();
  });
});
