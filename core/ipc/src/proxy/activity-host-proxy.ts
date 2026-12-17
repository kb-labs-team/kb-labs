import type { ActivityOperation, IActivityHost } from '@kb-labs/core-platform';
import type { ITransport } from '../transport/transport';
import { RemoteAdapter } from './remote-adapter';

export class ActivityHostProxy extends RemoteAdapter<IActivityHost, 'call'> implements IActivityHost {
  constructor(transport: ITransport) { super('activityHost', transport); }
  call(scope: string, operation: ActivityOperation, input: unknown): Promise<unknown> {
    return this.callRemote('call', [scope, operation, input]);
  }
}
