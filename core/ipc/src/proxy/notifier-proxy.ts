/**
 * @module @kb-labs/core-ipc/proxy
 * IPC proxy for INotifier adapter.
 *
 * Forwards `notify(...)` calls to the host process where permission checks
 * (`permissions.platform.notifier`) and `notifier.deliveries` quota enforcement
 * run authoritatively. Subscriptions are host-only and are not proxied over IPC.
 */

import type {
  INotifier,
  NotificationEvent,
  NotificationFilter,
} from '@kb-labs/core-platform';
import type { ITransport } from '../transport/transport.js';
import { RemoteAdapter } from './remote-adapter.js';

/**
 * IPC proxy for host-governed notification delivery.
 */
export class NotifierProxy extends RemoteAdapter<INotifier, 'notify'> implements INotifier {
  constructor(transport: ITransport) {
    super('notifier', transport);
  }

  /**
   * Forward a notification event to the host process for governed delivery.
   */
  async notify(
    event: Omit<NotificationEvent, 'id' | 'emittedAt'> & { source?: string },
  ): Promise<void> {
    await this.callRemote('notify', [event]);
  }

  /**
   * Notification subscriptions are host-only and cannot be established over IPC.
   */
  subscribe(
    _filter: NotificationFilter,
    _handler: (event: NotificationEvent) => Promise<void>,
  ): () => void {
    throw new Error('NotifierProxy.subscribe() is not supported over IPC; subscriptions are host-only.');
  }
}

/**
 * Create a Notifier proxy with IPC transport.
 */
export function createNotifierProxy(transport: ITransport): NotifierProxy {
  return new NotifierProxy(transport);
}
