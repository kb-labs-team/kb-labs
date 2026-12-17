import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path'
import type {
  ActivityRecord, ActivityEvent, ActivityInteraction, ActivityAction, ActivityReference, ActivityNotification, ActivityFilters,
  ActivitySnapshot, ActivityReadResult, ActivityChangesResult,
} from '@kb-labs/core-platform'
import type { HttpClient } from '../client/http-client'

export type ActivityView = 'inbox' | 'live' | 'history'
export type ActivityItem = ActivityRecord | ActivityEvent | ActivityInteraction
export type { ActivityFilters, ActivityReference, ActivityNotification } from '@kb-labs/core-platform'
export interface ActivitySource {
  snapshot(input: { view: ActivityView; filters?: ActivityFilters; pageSize?: number; pageToken?: string }): Promise<ActivitySnapshot>
  read(id: string): Promise<ActivityReadResult>
  children(parentId: string, pageToken?: string): Promise<{ records: ActivityRecord[]; nextPageToken?: string; count: number }>
  changes(cursor: string): Promise<ActivityChangesResult>
  answer(input: { id: string; expectedVersion: number; answer: unknown; requestKey: string }): Promise<unknown>
  control(input: { id: string; action: ActivityAction; expectedVersion: number; requestKey: string }): Promise<unknown>
  subscribe(id: string, requestKey: string): Promise<unknown>
  unsubscribe(id: string, requestKey: string): Promise<unknown>
  subscriptions(): Promise<{ records: { id: string; subscribed: boolean }[]; nextPageToken?: string }>
  notifications(): Promise<{ records: ActivityNotification[]; nextPageToken?: string }>
  markRead(id: string, requestKey: string): Promise<ActivityNotification>
  resolve(reference: ActivityReference): Promise<{ available: boolean; reference: ActivityReference; reason?: string; href?: string }>
}

export class HttpActivitySource implements ActivitySource {
  constructor(private readonly client: HttpClient, private readonly projectId?: string) {}

  private call<T>(operation: string, input: unknown): Promise<T> {
    if (!this.projectId) { return Promise.reject(new Error('Select a project to view activity.')) }
    const path = projectServicePath(this.projectId, 'rest', 'activity/' + operation)
    // Activity uses POST even to check permission to answer. Axios reads the
    // current cookie on every request and only sends it to the same origin.
    return this.client.fetch<T>(path, {
      baseURL: '', method: 'POST', data: input,
      xsrfCookieName: 'kb_csrf', xsrfHeaderName: 'X-CSRF-Token',
    })
  }

  snapshot(input: Parameters<ActivitySource['snapshot']>[0]) { return this.call<ActivitySnapshot>('activity.snapshot', input) }
  read(id: string) { return this.call<ActivityReadResult>('activity.read', { id }) }
  children(parentId: string, pageToken?: string) {
    return this.call<{ records: ActivityRecord[]; nextPageToken?: string; count: number }>('activity.children', { parentId, pageToken })
  }
  changes(cursor: string) { return this.call<ActivityChangesResult>('activity.changes', { cursor }) }
  answer(input: Parameters<ActivitySource['answer']>[0]) { return this.call<unknown>('activity.interaction.answer', input) }
  control(input: Parameters<ActivitySource['control']>[0]) { return this.call<unknown>('activity.control', input) }
  subscribe(id: string, requestKey: string) { return this.call<unknown>('activity.subscribe', { id, requestKey }) }
  unsubscribe(id: string, requestKey: string) { return this.call<unknown>('activity.unsubscribe', { id, requestKey }) }
  subscriptions() { return this.call<{ records: { id: string; subscribed: boolean }[]; nextPageToken?: string }>('activity.subscriptions', {}) }
  notifications() { return this.call<{ records: ActivityNotification[]; nextPageToken?: string }>('activity.notifications', {}) }
  markRead(id: string, requestKey: string) { return this.call<ActivityNotification>('activity.notification.read', { id, requestKey }) }
  resolve(reference: ActivityReference) {
    return this.call<{ available: boolean; reference: ActivityReference; reason?: string; href?: string }>('activity.reference.resolve', { reference })
  }
}
