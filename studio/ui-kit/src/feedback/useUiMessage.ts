/**
 * UIMessage - Imperative message API
 *
 * Wraps antd's message API to decouple app from antd internals.
 *
 * @example
 * ```tsx
 * import { UIMessage } from '@kb-labs/studio-ui-kit';
 *
 * UIMessage.success('Operation completed');
 * UIMessage.error('Something went wrong');
 * UIMessage.loading('Processing...');
 * ```
 *
 * For hook-based usage (with context holder):
 * ```tsx
 * import { useUIMessage } from '@kb-labs/studio-ui-kit';
 *
 * function MyComponent() {
 *   const [messageApi, contextHolder] = useUIMessage();
 *   return (
 *     <>
 *       {contextHolder}
 *       <button onClick={() => messageApi.success('Done!')}>Click</button>
 *     </>
 *   );
 * }
 * ```
 */

import { message, type MessageArgsProps } from 'antd';

type MessageFunc = (content: React.ReactNode | MessageArgsProps, duration?: number, onClose?: () => void) => Promise<boolean>;

export interface UIMessageAPI {
  success: MessageFunc;
  error: MessageFunc;
  info: MessageFunc;
  warning: MessageFunc;
  loading: MessageFunc;
  open: (args: MessageArgsProps) => Promise<boolean>;
  destroy: (key?: React.Key) => void;
}

let registeredInstance: UIMessageAPI | null = null;

/**
 * Register the context-aware message API from Ant Design `<App>` (`App.useApp().message`)
 * so imperative `UIMessage.*` calls render under React 19 with the active theme/locale.
 */
export function registerUIMessageInstance(api: UIMessageAPI | null): void {
  registeredInstance = api;
}

function activeMessage(): UIMessageAPI {
  return registeredInstance ?? (message as unknown as UIMessageAPI);
}

export const UIMessage: UIMessageAPI = {
  success: (content, duration, onClose) => activeMessage().success(content, duration, onClose),
  error: (content, duration, onClose) => activeMessage().error(content, duration, onClose),
  info: (content, duration, onClose) => activeMessage().info(content, duration, onClose),
  warning: (content, duration, onClose) => activeMessage().warning(content, duration, onClose),
  loading: (content, duration, onClose) => activeMessage().loading(content, duration, onClose),
  open: (args) => activeMessage().open(args),
  destroy: (key) => activeMessage().destroy(key),
};

export function useUIMessage() {
  return message.useMessage();
}
