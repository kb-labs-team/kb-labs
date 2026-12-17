import type { ActivityRecord, ActivityInteraction, ActivityNotification, ActivityReference } from '@kb-labs/core-platform'
import type { ActivitySource, ActivityItem } from '../sources/activity-source'

/** In-memory Activity data for Studio's explicit mock mode. */
export class MockActivitySource implements ActivitySource {
  private readonly now = new Date().toISOString()
  private readonly activity: ActivityRecord = {
    recordType: 'activity', id: 'mock-activity', schemaVersion: 1, source: 'studio-demo',
    owner: 'demo', rootId: 'mock-activity', title: 'Review project changes', status: 'waiting',
    startedAt: this.now, updatedAt: this.now, version: 1, references: [], supportedActions: [],
  }
  private request: ActivityInteraction = {
    recordType: 'interaction', id: 'mock-request', schemaVersion: 1, activityId: this.activity.id,
    owner: 'demo', kind: 'choice', prompt: 'Approve changes?', inputSchema: {},
    choices: ['Approve', 'Reject'], status: 'open', version: 1,
  }
  private subscribed = false
  private readonly event: ActivityItem = {
    recordType: 'event', id: 'mock-event', schemaVersion: 1, source: 'studio-demo', owner: 'demo',
    type: 'schedule.changed', summary: 'Cron schedule changed', occurredAt: this.now, references: [],
  }
  private readonly notices: ActivityNotification[] = []
  async snapshot(input: Parameters<ActivitySource['snapshot']>[0]) {
    const records: ActivityItem[] = input.view === 'live' ? [this.activity]
      : input.view === 'inbox' ? this.request.status === 'open' ? [this.request] : [] : [this.event]
    const filters = input.filters
    return { records: records.filter(record =>
      (!filters?.source || ('source' in record && record.source === filters.source)) &&
      (!filters?.outcome || (record.recordType === 'activity' && record.outcome === filters.outcome)) &&
      (!filters?.status || (record.recordType === 'activity' && record.status === filters.status)) &&
      (!filters?.from || ('occurredAt' in record ? record.occurredAt : 'startedAt' in record ? record.startedAt : '') >= filters.from) &&
      (!filters?.to || ('occurredAt' in record ? record.occurredAt : 'startedAt' in record ? record.startedAt : '') <= filters.to)
    ), cursor: 'mock-' + this.request.version }
  }
  async read(id: string) {
    const record = [this.activity, this.request, this.event].find(item => item.id === id)
    if (!record) { throw new Error('Activity is unavailable.') }
    return { record, actions: [], ...(record.recordType === 'interaction' ? { interactionAction: { enabled: record.status === 'open' } } : {}) }
  }
  async children(_id: string) { return { records: [], count: 0 } }
  async changes(cursor: string) {
    const next = 'mock-' + this.request.version
    return { cursor: next, more: false, transitions: cursor === next ? [] : [{
      sequence: this.request.version, recordType: 'interaction' as const, recordId: this.request.id,
      version: this.request.version, type: 'interaction.accepted', timestamp: new Date().toISOString(), data: this.request,
    }] }
  }
  async answer(input: Parameters<ActivitySource['answer']>[0]) {
    if (input.id !== this.request.id || input.expectedVersion !== this.request.version || this.request.status !== 'open' ||
      !this.request.choices?.includes(input.answer)) { throw new Error('The request or answer is unavailable.') }
    this.request = { ...this.request, status: 'accepted', version: this.request.version + 1 }
    return { id: 'mock-receipt', activityId: this.activity.id, interactionId: this.request.id, status: 'pending', version: 1, createdAt: new Date().toISOString() }
  }
  async control(_input: Parameters<ActivitySource['control']>[0]): Promise<never> { throw new Error('No control actions are available.') }
  async subscribe(id: string, _key: string) {
    if (id !== this.activity.id) { throw new Error('Activity is unavailable.') }
    this.subscribed = true
    if (!this.notices.length) { this.notices.push({ id: 'mock-notice', activityId: id, interactionId: this.request.id, type: 'interaction.opened', createdAt: this.now }) }
    return { id, subscribed: true }
  }
  async unsubscribe(id: string, _key: string) { this.subscribed = false; return { id, subscribed: false } }
  async subscriptions() { return { records: this.subscribed ? [{ id: this.activity.id, subscribed: true }] : [] } }
  async notifications() { return { records: [...this.notices] } }
  async markRead(id: string, _key: string) {
    const notice = this.notices.find(item => item.id === id)
    if (!notice) { throw new Error('Notification is unavailable.') }
    notice.readAt ??= new Date().toISOString()
    return { ...notice }
  }
  async resolve(reference: ActivityReference) { return { available: false, reference, reason: 'No authorized reference handler is available.' } }
}
