import type {
  ActivityAction, ActivityChangesResult, ActivityEvent, ActivityFilters, ActivityInteraction,
  ActivityInteractionKind, ActivityProgress, ActivityReadResult, ActivityRecord, ActivityReference,
  ActivitySnapshot, ActivityStatus, ActivityReceipt,
} from './activity.js';

export interface ActivityPageInput { pageSize?: number; pageToken?: string }
export interface PluginActivityCreateInput {
  title: string;
  parentId?: string;
  requestKey: string;
  actions?: ActivityAction[];
  references?: ActivityReference[];
  freshnessInterval?: number;
}
export interface PluginActivityUpdateInput {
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
export interface PluginActivityInteractionInput {
  activityId: string;
  kind: ActivityInteractionKind;
  prompt: string;
  inputSchema: Record<string, unknown>;
  choices?: unknown[];
  expiresAt?: string;
  humanOnly?: boolean;
  /** Requires a verified human session or the local Studio operator. */
  operatorOnly?: boolean;
  /** Optional bounded Studio surface descriptor owned by this plugin. */
  surface?: Record<string, unknown>;
  requestKey: string;
}
export interface IPluginActivity {
  create(input: PluginActivityCreateInput): Promise<ActivityRecord>;
  update(input: PluginActivityUpdateInput): Promise<ActivityRecord>;
  publishEvent(input: { type: string; summary: string; references?: ActivityReference[]; activityId?: string; requestKey: string }): Promise<ActivityEvent>;
  openInteraction(input: PluginActivityInteractionInput): Promise<ActivityInteraction>;
  read(id: string): Promise<ActivityReadResult>;
  snapshot(input: ActivityPageInput & { view: 'live' | 'inbox' | 'history'; filters?: ActivityFilters }): Promise<ActivitySnapshot>;
  children(parentId: string, page?: ActivityPageInput): Promise<{ records: ActivityRecord[]; count: number; nextPageToken?: string }>;
  changes(cursor: string, pageSize?: number): Promise<ActivityChangesResult>;
  pullAnswers(input?: ActivityPageInput & { id?: string }): Promise<{ records: Array<ActivityReceipt & { answer: unknown; actorId?: string }>; nextPageToken?: string }>;
  acknowledgeInteraction(id: string, outcome: 'delivered' | 'uncertain' | 'rejected' | 'acknowledged', requestKey: string): Promise<ActivityReceipt>;
}
