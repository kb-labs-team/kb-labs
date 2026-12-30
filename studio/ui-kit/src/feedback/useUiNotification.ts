/**
 * UINotification - Imperative notification API
 *
 * Wraps antd's notification API to decouple app from antd internals.
 *
 * @example
 * ```tsx
 * import { UINotification } from '@kb-labs/studio-ui-kit';
 *
 * UINotification.success({ message: 'Done', description: 'Task completed.' });
 * ```
 */

import { notification } from 'antd';

export interface UINotificationArgs {
  message: React.ReactNode;
  description?: React.ReactNode;
  key?: React.Key;
  duration?: number | null;
  placement?: 'top' | 'topLeft' | 'topRight' | 'bottom' | 'bottomLeft' | 'bottomRight';
  icon?: React.ReactNode;
  btn?: React.ReactNode;
  className?: string;
  style?: React.CSSProperties;
  onClick?: () => void;
  onClose?: () => void;
}

type NotifyFunc = (args: UINotificationArgs) => void;

export interface UINotificationAPI {
  success: NotifyFunc;
  error: NotifyFunc;
  info: NotifyFunc;
  warning: NotifyFunc;
  open: NotifyFunc;
  destroy: (key?: React.Key) => void;
}

let registeredInstance: UINotificationAPI | null = null;

/**
 * Register the context-aware notification API from Ant Design `<App>` (`App.useApp().notification`)
 * so imperative `UINotification.*` calls render under React 19 with the active theme/locale.
 */
export function registerUINotificationInstance(api: UINotificationAPI | null): void {
  registeredInstance = api;
}

function activeNotification(): UINotificationAPI {
  return registeredInstance ?? (notification as unknown as UINotificationAPI);
}

export const UINotification: UINotificationAPI = {
  success: (args) => activeNotification().success(args),
  error: (args) => activeNotification().error(args),
  info: (args) => activeNotification().info(args),
  warning: (args) => activeNotification().warning(args),
  open: (args) => activeNotification().open(args),
  destroy: (key) => activeNotification().destroy(key),
};

export function useUINotification() {
  return notification.useNotification();
}
