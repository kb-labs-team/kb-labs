import { decodeUxSuccessResult, isUxResult } from '@kb-labs/core-platform/ux-result';
import type {
  ActivityAction, ActivityChangesResult, ActivityEvent, ActivityFilters, ActivityInteraction,
  ActivityInteractionKind, ActivityNotification, ActivityProgress, ActivityReceipt, ActivityRecord,
  ActivityReference, ActivitySnapshot, ActivityReadResult, ActivityStatus,
} from '@kb-labs/core-platform';

export interface ActivityCreateInput {
  source: string;
  title: string;
  parentId?: string;
  requestKey: string;
  actions?: ActivityAction[];
  references?: ActivityReference[];
  freshnessInterval?: number;
}
export interface ActivityUpdateInput {
  id: string;
  expectedVersion: number;
  requestKey: string;
  patch: {
    title?: string;
    status?: ActivityStatus;
    progress?: ActivityProgress;
    summary?: string;
    outcome?: string;
    references?: ActivityReference[];
    actions?: ActivityAction[];
    freshnessInterval?: number;
  };
}
export interface ActivityOpenInput {
  activityId: string;
  kind: ActivityInteractionKind;
  prompt: string;
  inputSchema: Record<string, unknown>;
  choices?: unknown[];
  expiresAt?: string;
  humanOnly?: boolean;
  /** Requires a verified human session or the local Studio operator. */
  operatorOnly?: boolean;
  requestKey: string;
}
export interface ActivityPageInput { pageSize?: number; pageToken?: string }
export interface ActivityAnswerInput { id: string; expectedVersion: number; answer: unknown; requestKey: string }
export interface ActivityControlInput { id: string; action: ActivityAction; expectedVersion: number; requestKey: string }

export class ActivityRequestError extends Error {
  constructor(public readonly code: string, message: string, public readonly hint: string, public readonly status: number) {
    super(message);
    this.name = 'ActivityRequestError';
  }
}

/** Project-scoped client for the shared Activity REST operations. */
export class ActivityClient {
  private readonly base: string;

  constructor(endpoint: string, private readonly apiKey: string, projectId: string) {
    if (!projectId.trim()) { throw new Error('A project ID is required for Activity.'); }
    this.base = endpoint.replace(/\/+$/, '') + '/api/v1/projects/' + encodeURIComponent(projectId) + '/rest/activity/';
  }

  private async request<T>(operation: string, input: unknown): Promise<T> {
    const response = await fetch(this.base + operation, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + this.apiKey },
      body: JSON.stringify(input),
    });
    let body: unknown;
    try { body = JSON.parse(await response.text()); }
    catch { throw new Error('Activity returned an invalid response.'); }
    if (isUxResult(body) && !body.ok) {
      throw new ActivityRequestError(body.error.code, body.error.message, body.error.hint, response.status);
    }
    if (!response.ok) { throw new Error('Activity request failed with HTTP ' + response.status + '.'); }
    return decodeUxSuccessResult<T>(body);
  }

  create(input: ActivityCreateInput) { return this.request<ActivityRecord>('activity.create', input); }
  update(input: ActivityUpdateInput) { return this.request<ActivityRecord>('activity.update', input); }
  publishEvent(input: { source: string; type: string; summary: string; references?: ActivityReference[]; activityId?: string; requestKey: string }) {
    return this.request<ActivityEvent>('activity.event.publish', input);
  }
  openInteraction(input: ActivityOpenInput) { return this.request<ActivityInteraction>('activity.interaction.open', input); }
  read(id: string) { return this.request<ActivityReadResult>('activity.read', { id }); }
  snapshot(input: ActivityPageInput & { view: 'live' | 'inbox' | 'history'; filters?: ActivityFilters }) {
    return this.request<ActivitySnapshot>('activity.snapshot', input);
  }
  children(parentId: string, page: ActivityPageInput = {}) {
    return this.request<{ records: ActivityRecord[]; count: number; nextPageToken?: string }>('activity.children', { parentId, ...page });
  }
  changes(cursor: string, pageSize?: number) { return this.request<ActivityChangesResult>('activity.changes', { cursor, pageSize }); }
  answer(input: ActivityAnswerInput) { return this.request<ActivityReceipt>('activity.interaction.answer', input); }
  control(input: ActivityControlInput) { return this.request<ActivityReceipt>('activity.control', input); }
  pullAnswers(input: ActivityPageInput & { id?: string } = {}) {
    return this.request<{ records: Array<ActivityReceipt & { answer: unknown }>; nextPageToken?: string }>('activity.interaction.pull', input);
  }
  pullControls(input: ActivityPageInput & { id?: string } = {}) {
    return this.request<{ records: ActivityReceipt[]; nextPageToken?: string }>('activity.control.pull', input);
  }
  acknowledgeInteraction(id: string, outcome: 'delivered' | 'uncertain' | 'rejected' | 'acknowledged', requestKey: string) {
    return this.request<ActivityReceipt>('activity.interaction.acknowledge', { id, outcome, requestKey });
  }
  acknowledgeControl(id: string, outcome: 'delivered' | 'uncertain' | 'rejected' | 'acknowledged', requestKey: string, attemptId?: string) {
    return this.request<ActivityReceipt>('activity.control.acknowledge', { id, outcome, requestKey, ...(attemptId ? { attemptId } : {}) });
  }
  subscribe(id: string, requestKey: string) { return this.request<{ id: string; subscribed: boolean }>('activity.subscribe', { id, requestKey }); }
  unsubscribe(id: string, requestKey: string) { return this.request<{ id: string; subscribed: boolean }>('activity.unsubscribe', { id, requestKey }); }
  subscriptions(page: ActivityPageInput = {}) {
    return this.request<{ records: Array<{ id: string; subscribed: boolean }>; nextPageToken?: string }>('activity.subscriptions', page);
  }
  notifications(page: ActivityPageInput = {}) {
    return this.request<{ records: ActivityNotification[]; nextPageToken?: string }>('activity.notifications', page);
  }
  markNotificationRead(id: string, requestKey: string) { return this.request<ActivityNotification>('activity.notification.read', { id, requestKey }); }
  resolveReference(reference: ActivityReference) {
    return this.request<{ available: boolean; reference: ActivityReference; href?: string; reason?: string }>('activity.reference.resolve', { reference });
  }
}
