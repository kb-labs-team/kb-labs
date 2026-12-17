import type { IAnalyticsReadHost } from '@kb-labs/core-platform';
import type { StatsQuery, DailyStats, EventsQuery, EventsResponse, EventsStats } from '@kb-labs/core-platform/adapters';
import type { ITransport } from '../transport/transport.js';
import { RemoteAdapter } from './remote-adapter.js';

export class AnalyticsReadHostProxy extends RemoteAdapter<IAnalyticsReadHost, 'getDailyStats' | 'getEvents' | 'getStats' | 'getEventTypeStats'> implements IAnalyticsReadHost {
  constructor(transport: ITransport) { super('analyticsReadHost', transport); }
  getEvents(scope: string, query: EventsQuery): Promise<EventsResponse> {
    return this.callRemote('getEvents', [scope, query]) as Promise<EventsResponse>;
  }
  getStats(scope: string): Promise<EventsStats> {
    return this.callRemote('getStats', [scope]) as Promise<EventsStats>;
  }
  getEventTypeStats(scope: string, query: { from: string; to: string }): Promise<DailyStats[]> {
    return this.callRemote('getEventTypeStats', [scope, query]) as Promise<DailyStats[]>;
  }
  getDailyStats(scope: string, query: StatsQuery): Promise<DailyStats[]> {
    return this.callRemote('getDailyStats', [scope, query]) as Promise<DailyStats[]>;
  }
}
