/**
 * @module @kb-labs/gateway-app/triggers/dispatcher
 *
 * Durable Event Inbox dispatcher for ADR-0071 asynchronous triggers.
 *
 * - Subscribes best-effort to `events.ingested` (`EVENTS_INGESTED_TOPIC`) on
 *   `IEventBus` to wake up immediately when new events are persisted.
 * - Exposes `start(intervalMs)` / `stop()` for periodic sweep recovery so lost
 *   wake-up hints never lose events.
 * - Enforces pause/resume backlog suppression (`paused`, `admission_paused`,
 *   `missed_while_paused`), deleted-subscription expiration, loop/cooldown
 *   guards, declarative `match` evaluation, safe template rendering, and
 *   atomic automation admission semantics.
 */

import type { ILogger } from '@kb-labs/core-platform';
import type { IEventBus, Unsubscribe } from '@kb-labs/core-platform/adapters';
import {
  EVENTS_INGESTED_TOPIC,
  type DeliveryRecord,
  type DeliveryStatus,
  type EventInboxRecord,
  type PlatformEvent,
  type SubscriptionConcurrencyPolicy,
  type SubscriptionRecord,
} from '@kb-labs/gateway-contracts';

export type AdmissionPausedBy = 'finops' | 'operator' | null;

/**
 * Extended trigger subscription shape compatible with `SubscriptionRecord`.
 * Defined structurally so Track 3 compiles independently of Track 1 stores.
 */
export interface TriggerSubscription extends SubscriptionRecord {
  readonly revision?: number;
  readonly name?: string;
  readonly description?: string;
  readonly admissionPausedBy?: AdmissionPausedBy;
  readonly pausedAt?: number;
  readonly resumedAt?: number;
  readonly cooldownMs?: number;
  readonly maxRunsPerWindow?: number;
  readonly windowMs?: number;
  readonly maxCausationDepth?: number;
  readonly idempotencyKeyTemplate?: string;
  readonly concurrencyGroupTemplate?: string;
  readonly inputMap?: Record<string, unknown>;
  readonly trustedRef?: string;
  readonly sourceRef?: string;
  readonly createdAt?: number;
  readonly updatedAt?: number;
  readonly createdBy?: string;
  readonly updatedBy?: string;
}

export interface ISubscriptionReader {
  getById(subscriptionId: string): Promise<TriggerSubscription | null>;
  list(filter?: {
    tenantId?: string;
    projectId?: string;
    includeDeleted?: boolean;
  }): Promise<TriggerSubscription[]>;
}

export interface LoopGuardCheckInput {
  readonly subscription: TriggerSubscription;
  readonly event: PlatformEvent;
  readonly deliveryId: string;
  readonly now: number;
}

export type LoopGuardResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: string };

export interface ITriggerLoopGuard {
  checkAndRecord(input: LoopGuardCheckInput): Promise<LoopGuardResult>;
}

export interface IEventInboxForTriggers {
  getEvent(eventId: string): Promise<EventInboxRecord | null>;
  sweep(input: {
    workerId: string;
    leaseMs: number;
    resolveSubscriptions: (
      event: PlatformEvent,
    ) => Promise<readonly SubscriptionRecord[]> | readonly SubscriptionRecord[];
    beforeMarkReconciled?: (
      event: PlatformEvent,
      eventId: string,
      receivedAtMs: number,
    ) => Promise<void> | void;
    limit?: number;
    now?: number;
  }): Promise<{
    reconciledEventIds: string[];
    expiredDeliveryIds: string[];
    claimedDeliveries: DeliveryRecord[];
  }>;
  markAdmitted(
    deliveryId: string,
    runId: string,
    now?: number,
    leaseOwner?: string,
  ): Promise<DeliveryRecord>;
  markSuppressed(
    deliveryId: string,
    reason: string,
    now?: number,
    leaseOwner?: string,
  ): Promise<DeliveryRecord>;
  markRejected?(
    deliveryId: string,
    reason: string,
    now?: number,
    leaseOwner?: string,
  ): Promise<DeliveryRecord>;
  markExpired?(
    deliveryId: string,
    reason: string,
    now?: number,
    leaseOwner?: string,
  ): Promise<DeliveryRecord>;
  markFailed(
    deliveryId: string,
    input: { error: string; retryable?: boolean; reason?: string; now?: number; leaseOwner?: string },
  ): Promise<DeliveryRecord>;
  listDeliveries?(filter?: {
    eventId?: string;
    tenantId?: string;
    projectId?: string;
    subscriptionId?: string;
    status?: DeliveryStatus | readonly DeliveryStatus[];
    limit?: number;
  }): Promise<DeliveryRecord[]>;
  replayDelivery?(deliveryId: string, actorId: string, now?: number): Promise<DeliveryRecord>;
  expirePendingDeliveriesForSubscription?(
    projectId: string,
    subscriptionId: string,
    reason: string,
    now?: number,
  ): Promise<number | DeliveryRecord[]>;
}

export interface SubmitAutomationInput {
  readonly tenantId: string;
  readonly projectId: string;
  readonly subscriptionId: string;
  readonly workflowRef: string;
  readonly grantId: string;
  readonly deliveryId: string;
  readonly eventId: string;
  readonly event: PlatformEvent;
  readonly inputs: Record<string, unknown>;
  readonly idempotencyKey: string;
  readonly concurrencyGroup?: string;
  readonly concurrencyPolicy: SubscriptionConcurrencyPolicy;
  readonly trustedRef?: string;
  readonly sourceRef?: string;
  readonly correlationId?: string;
  readonly causationId?: string;
  readonly causationDepth?: number;
  readonly now: number;
}

export type SubmitAutomationResult =
  | { readonly status: 'admitted'; readonly runId: string; readonly cancelledRunIds?: string[] }
  | { readonly status: 'reused'; readonly runId: string }
  | { readonly status: 'queued'; readonly runId: string }
  | { readonly status: 'suppressed'; readonly reason?: string };

export interface IAutomationSubmitter {
  submitAutomation(input: SubmitAutomationInput): Promise<SubmitAutomationResult>;
}

export type AutomationSubmitFn = (input: SubmitAutomationInput) => Promise<SubmitAutomationResult>;

export interface RunAdmittedInfo {
  readonly correlationId: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly runId: string;
  readonly workflowId: string;
  readonly startedAt: string;
  readonly triggerId: string;
}

export interface TriggerDispatcherOptions {
  readonly eventInbox: IEventInboxForTriggers;
  readonly subscriptions: ISubscriptionReader;
  readonly loopGuard?: ITriggerLoopGuard;
  readonly submitAutomation: IAutomationSubmitter | AutomationSubmitFn;
  readonly onRunAdmitted?: (info: RunAdmittedInfo) => Promise<void> | void;
  readonly onPersistWaitObligations?: (
    event: PlatformEvent,
    eventId: string,
    receivedAtMs: number,
  ) => Promise<void> | void;
  readonly onEventReconciled?: (event: PlatformEvent, eventId: string) => Promise<void> | void;
  readonly onDrainWaitObligations?: (now: number) => Promise<void> | void;
  readonly eventBus?: IEventBus;
  readonly workerId: string;
  readonly leaseMs?: number;
  readonly sweepLimit?: number;
  readonly logger?: ILogger;
  readonly now?: () => number;
}

export interface TriggerDispatcherTickResult {
  readonly reconciledEventIds: string[];
  readonly expiredDeliveryIds: string[];
  readonly admitted: string[];
  readonly suppressed: Array<{ deliveryId: string; reason: string }>;
  readonly failed: Array<{ deliveryId: string; error: string }>;
}

const DEFAULT_LEASE_MS = 30_000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const EVENT_ROOT_KEYS = new Set([
  'id',
  'type',
  'source',
  'subject',
  'occurredAt',
  'tenantId',
  'projectId',
  'correlationId',
  'causationId',
  'causationDepth',
  'data',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const CANONICAL_ARRAY_INDEX_RE = /^(0|[1-9]\d*)$/;

function getByPath(root: unknown, path: string): unknown {
  if (!path) {
    return undefined;
  }
  const segments = path.split('.');
  let current: unknown = root;
  for (const segment of segments) {
    if (!segment || FORBIDDEN_KEYS.has(segment)) {
      return undefined;
    }
    if (Array.isArray(current)) {
      if (!CANONICAL_ARRAY_INDEX_RE.test(segment)) {
        return undefined;
      }
      const idx = Number(segment);
      if (!Number.isSafeInteger(idx) || idx < 0 || idx >= current.length) {
        return undefined;
      }
      if (!Object.prototype.hasOwnProperty.call(current, idx)) {
        return undefined;
      }
      current = current[idx];
      continue;
    }
    if (!isPlainRecord(current)) {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(current, segment)) {
      return undefined;
    }
    current = current[segment];
  }
  return current;
}

function matchesPattern(pattern: string, value: string): boolean {
  if (pattern === '*' || pattern === value) {
    return true;
  }
  if (pattern.endsWith('*')) {
    const prefix = pattern.slice(0, -1);
    return value.startsWith(prefix);
  }
  return false;
}

function matchesExpectedValue(actual: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    if (Array.isArray(actual)) {
      return expected.some((item) => actual.includes(item));
    }
    return expected.includes(actual);
  }

  if (isPlainRecord(expected)) {
    const keys = Object.keys(expected);
    const hasOperator = keys.some((k) => k.startsWith('$'));
    if (hasOperator) {
      for (const [op, operand] of Object.entries(expected)) {
        if (op === '$eq' && actual !== operand) {
          return false;
        }
        if (op === '$ne' && actual === operand) {
          return false;
        }
        if (op === '$in' && (!Array.isArray(operand) || !operand.includes(actual))) {
          return false;
        }
        if (op === '$nin' && Array.isArray(operand) && operand.includes(actual)) {
          return false;
        }
        if (op === '$exists') {
          const exists = actual !== undefined;
          if (Boolean(operand) !== exists) {
            return false;
          }
        }
        if (op === '$prefix') {
          if (typeof actual !== 'string' || typeof operand !== 'string' || !actual.startsWith(operand)) {
            return false;
          }
        }
      }
      return true;
    }

    if (!isPlainRecord(actual)) {
      return false;
    }
    return keys.every((k) => matchesExpectedValue(actual[k], expected[k]));
  }

  return actual === expected;
}

/**
 * Evaluate declarative subscription matching against a `PlatformEvent`.
 * No `eval` or Turing-complete expressions: supports exact/prefix wildcards on
 * `source` and `event`, plus flat/nested dot-path equality and operator checks.
 */
export function evaluateEventMatch(
  subscription: Pick<TriggerSubscription, 'tenantId' | 'projectId' | 'source' | 'event' | 'match'>,
  event: PlatformEvent,
): boolean {
  if (event.tenantId !== subscription.tenantId) {
    return false;
  }
  if (event.projectId !== undefined && event.projectId !== subscription.projectId) {
    return false;
  }
  if (!matchesPattern(subscription.source, event.source)) {
    return false;
  }
  if (!matchesPattern(subscription.event, event.type)) {
    return false;
  }
  if (!subscription.match) {
    return true;
  }

  for (const [key, expected] of Object.entries(subscription.match)) {
    const firstSegment = key.split('.')[0] ?? '';
    let actual: unknown;
    if (EVENT_ROOT_KEYS.has(firstSegment)) {
      actual = getByPath(event, key);
    } else {
      actual = getByPath(event.data, key);
      if (actual === undefined) {
        actual = getByPath(event, key);
      }
    }
    if (!matchesExpectedValue(actual, expected)) {
      return false;
    }
  }
  return true;
}

function buildTemplateContext(
  event: PlatformEvent,
  subscription: TriggerSubscription,
): Record<string, unknown> {
  return {
    ...event.data,
    event,
    data: event.data,
    subscription: {
      subscriptionId: subscription.subscriptionId,
      tenantId: subscription.tenantId,
      projectId: subscription.projectId,
      workflowRef: subscription.workflowRef,
    },
    projectId: subscription.projectId,
  };
}

function resolveTemplatePath(
  path: string,
  event: PlatformEvent,
  subscription: TriggerSubscription,
): unknown {
  const trimmed = path.trim();
  const context = buildTemplateContext(event, subscription);
  return getByPath(context, trimmed);
}

/**
 * Safely interpolate `{{path}}` placeholders without code evaluation.
 */
export function renderTemplate(
  template: string,
  event: PlatformEvent,
  subscription: TriggerSubscription,
): string {
  return template.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_match, rawPath: string) => {
    const value = resolveTemplatePath(rawPath, event, subscription);
    if (value === undefined || value === null) {
      return '';
    }
    if (typeof value === 'object') {
      return JSON.stringify(value);
    }
    return String(value);
  });
}

/**
 * Map event data into workflow inputs according to `subscription.inputMap`.
 * Preserves the original JSON value type when an entry is a single `{{path}}` expression.
 */
export function renderTriggerInputs(
  inputMap: Record<string, unknown> | undefined,
  event: PlatformEvent,
  subscription: TriggerSubscription,
): Record<string, unknown> {
  if (!inputMap) {
    return {
      event: event.data,
      eventId: event.id,
      eventType: event.type,
      source: event.source,
    };
  }

  const out: Record<string, unknown> = {};
  for (const [key, expr] of Object.entries(inputMap)) {
    if (FORBIDDEN_KEYS.has(key)) {
      continue;
    }
    if (typeof expr !== 'string') {
      out[key] = expr;
      continue;
    }
    const singlePlaceholder = expr.match(/^\{\{\s*([^}]+?)\s*\}\}$/);
    if (singlePlaceholder && singlePlaceholder[1]) {
      out[key] = resolveTemplatePath(singlePlaceholder[1], event, subscription);
    } else {
      out[key] = renderTemplate(expr, event, subscription);
    }
  }
  return out;
}

export function computeTriggerIdempotencyKey(
  subscription: TriggerSubscription,
  event: PlatformEvent,
  delivery: Pick<DeliveryRecord, 'deliveryId' | 'replayedFromDeliveryId'>,
): string {
  if (delivery.replayedFromDeliveryId) {
    return `replay:${delivery.deliveryId}`;
  }
  if (subscription.idempotencyKeyTemplate) {
    const rendered = renderTemplate(subscription.idempotencyKeyTemplate, event, subscription).trim();
    if (rendered.length > 0) {
      return rendered;
    }
  }
  const requestKey = event.data.requestKey;
  if (typeof requestKey === 'string' && requestKey.trim().length > 0) {
    return `requestKey:${requestKey.trim()}`;
  }
  return event.id;
}

export function computeTriggerConcurrencyGroup(
  subscription: TriggerSubscription,
  event: PlatformEvent,
): string | undefined {
  if (subscription.concurrencyGroupTemplate) {
    const rendered = renderTemplate(subscription.concurrencyGroupTemplate, event, subscription).trim();
    if (rendered.length > 0) {
      return rendered;
    }
  }
  if (subscription.concurrencyPolicy) {
    return `${subscription.projectId}:${subscription.subscriptionId}`;
  }
  return undefined;
}

export class TriggerDispatcher {
  private readonly eventInbox: IEventInboxForTriggers;
  private readonly subscriptions: ISubscriptionReader;
  private readonly loopGuard?: ITriggerLoopGuard;
  private readonly submitFn: AutomationSubmitFn;
  private readonly onRunAdmitted?: (info: RunAdmittedInfo) => Promise<void> | void;
  private readonly onPersistWaitObligations?: (
    event: PlatformEvent,
    eventId: string,
    receivedAtMs: number,
  ) => Promise<void> | void;
  private readonly onEventReconciled?: (event: PlatformEvent, eventId: string) => Promise<void> | void;
  private readonly onDrainWaitObligations?: (now: number) => Promise<void> | void;
  private readonly eventBus?: IEventBus;
  private readonly workerId: string;
  private readonly leaseMs: number;
  private readonly sweepLimit?: number;
  private readonly logger?: ILogger;
  private readonly now: () => number;

  private unsubscribeBus: Unsubscribe | null = null;
  private intervalHandle: ReturnType<typeof setInterval> | null = null;
  private running = false;
  private rerunRequested = false;

  constructor(options: TriggerDispatcherOptions) {
    this.eventInbox = options.eventInbox;
    this.subscriptions = options.subscriptions;
    this.loopGuard = options.loopGuard;
    this.submitFn =
      typeof options.submitAutomation === 'function'
        ? options.submitAutomation
        : (input) => (options.submitAutomation as IAutomationSubmitter).submitAutomation(input);
    this.onRunAdmitted = options.onRunAdmitted;
    this.onPersistWaitObligations = options.onPersistWaitObligations;
    this.onEventReconciled = options.onEventReconciled;
    this.onDrainWaitObligations = options.onDrainWaitObligations;
    this.eventBus = options.eventBus;
    this.workerId = options.workerId;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.sweepLimit = options.sweepLimit;
    this.logger = options.logger;
    this.now = options.now ?? Date.now;

    this.subscribeWakeup();
  }

  private subscribeWakeup(): void {
    if (!this.eventBus || this.unsubscribeBus) {
      return;
    }
    try {
      this.unsubscribeBus = this.eventBus.subscribe(EVENTS_INGESTED_TOPIC, async () => {
        try {
          await this.tick();
        } catch (err) {
          this.logger?.warn('TriggerDispatcher wake-up tick failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    } catch (err) {
      // Best-effort hint only: periodic sweep remains authoritative.
      this.logger?.warn('TriggerDispatcher failed to subscribe to events.ingested', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  start(intervalMs: number): void {
    this.subscribeWakeup();
    if (this.intervalHandle) {
      return;
    }
    this.intervalHandle = setInterval(() => {
      void this.tick().catch((err) => {
        this.logger?.warn('TriggerDispatcher sweep tick failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }, intervalMs);
    if (typeof this.intervalHandle.unref === 'function') {
      this.intervalHandle.unref();
    }
  }

  stop(): void {
    if (this.intervalHandle) {
      clearInterval(this.intervalHandle);
      this.intervalHandle = null;
    }
    if (this.unsubscribeBus) {
      this.unsubscribeBus();
      this.unsubscribeBus = null;
    }
  }

  private async expireOrSuppressDeleted(
    deliveryId: string,
    ts: number,
    leaseOwner?: string,
  ): Promise<void> {
    if (this.eventInbox.markExpired) {
      await this.eventInbox.markExpired(deliveryId, 'subscription_deleted', ts, leaseOwner);
      return;
    }
    await this.eventInbox.markSuppressed(deliveryId, 'subscription_deleted', ts, leaseOwner);
  }

  private async runSingleTick(): Promise<TriggerDispatcherTickResult> {
    const ts = this.now();
    const admitted: string[] = [];
    const suppressed: Array<{ deliveryId: string; reason: string }> = [];
    const failed: Array<{ deliveryId: string; error: string }> = [];

    const swept = await this.eventInbox.sweep({
      workerId: this.workerId,
      leaseMs: this.leaseMs,
      limit: this.sweepLimit,
      now: ts,
      ...(this.onPersistWaitObligations
        ? { beforeMarkReconciled: this.onPersistWaitObligations }
        : {}),
      resolveSubscriptions: async (event: PlatformEvent) => {
        const candidates = await this.subscriptions.list({
          tenantId: event.tenantId,
          ...(event.projectId !== undefined ? { projectId: event.projectId } : {}),
          includeDeleted: false,
        });
        return candidates.filter(
          (sub) => sub.deletedAt === undefined && evaluateEventMatch(sub, event),
        );
      },
    });

    if (this.onEventReconciled && swept.reconciledEventIds.length > 0) {
      for (const eventId of swept.reconciledEventIds) {
        try {
          const eventRecord = await this.eventInbox.getEvent(eventId);
          if (eventRecord) {
            await this.onEventReconciled(eventRecord.event, eventRecord.eventId);
          }
        } catch (reconcileErr) {
          this.logger?.warn('TriggerDispatcher onEventReconciled callback failed', {
            eventId,
            error: reconcileErr instanceof Error ? reconcileErr.message : String(reconcileErr),
          });
        }
      }
    }

    if (this.onDrainWaitObligations) {
      try {
        await this.onDrainWaitObligations(ts);
      } catch (drainErr) {
        this.logger?.warn('TriggerDispatcher onDrainWaitObligations callback failed', {
          error: drainErr instanceof Error ? drainErr.message : String(drainErr),
        });
      }
    }

    for (const delivery of swept.claimedDeliveries) {
      const leaseOwner = delivery.leaseOwner;
      const subscription = await this.subscriptions.getById(delivery.subscriptionId);
      if (!subscription || subscription.deletedAt !== undefined) {
        try {
          await this.expireOrSuppressDeleted(delivery.deliveryId, ts, leaseOwner);
          suppressed.push({ deliveryId: delivery.deliveryId, reason: 'subscription_deleted' });
        } catch (settleErr) {
          this.logger?.warn('TriggerDispatcher failed to settle deleted-subscription delivery (possible lease loss)', {
            deliveryId: delivery.deliveryId,
            leaseOwner,
            error: settleErr instanceof Error ? settleErr.message : String(settleErr),
          });
        }
        continue;
      }

      if (!subscription.enabled) {
        try {
          await this.eventInbox.markSuppressed(delivery.deliveryId, 'paused', ts, leaseOwner);
          suppressed.push({ deliveryId: delivery.deliveryId, reason: 'paused' });
        } catch (settleErr) {
          this.logger?.warn('TriggerDispatcher failed to mark delivery paused (possible lease loss)', {
            deliveryId: delivery.deliveryId,
            leaseOwner,
            error: settleErr instanceof Error ? settleErr.message : String(settleErr),
          });
        }
        continue;
      }

      if (subscription.admissionPausedBy) {
        try {
          await this.eventInbox.markSuppressed(delivery.deliveryId, 'admission_paused', ts, leaseOwner);
          suppressed.push({ deliveryId: delivery.deliveryId, reason: 'admission_paused' });
        } catch (settleErr) {
          this.logger?.warn('TriggerDispatcher failed to mark delivery admission_paused (possible lease loss)', {
            deliveryId: delivery.deliveryId,
            leaseOwner,
            error: settleErr instanceof Error ? settleErr.message : String(settleErr),
          });
        }
        continue;
      }

      const eventRecord = await this.eventInbox.getEvent(delivery.eventId);
      if (!eventRecord) {
        const error = `Event "${delivery.eventId}" not found in inbox`;
        try {
          await this.eventInbox.markFailed(delivery.deliveryId, {
            error,
            retryable: false,
            reason: 'event_missing',
            now: ts,
            ...(leaseOwner !== undefined ? { leaseOwner } : {}),
          });
        } catch (settleErr) {
          this.logger?.warn('TriggerDispatcher failed to mark missing-event delivery failed (possible lease loss)', {
            deliveryId: delivery.deliveryId,
            leaseOwner,
            error: settleErr instanceof Error ? settleErr.message : String(settleErr),
          });
        }
        failed.push({ deliveryId: delivery.deliveryId, error });
        continue;
      }

      const event = eventRecord.event;
      const parsedOccurredMs = Date.parse(event.occurredAt);
      const eventTime = Number.isFinite(parsedOccurredMs) ? parsedOccurredMs : eventRecord.receivedAt;

      // Never replay a stale backlog that occurred while the subscription was paused (S-446.1).
      if (
        !delivery.replayedFromDeliveryId &&
        subscription.pausedAt !== undefined &&
        subscription.pausedAt !== null &&
        subscription.resumedAt !== undefined &&
        subscription.resumedAt !== null &&
        eventTime < subscription.resumedAt
      ) {
        try {
          await this.eventInbox.markSuppressed(delivery.deliveryId, 'missed_while_paused', ts, leaseOwner);
          suppressed.push({ deliveryId: delivery.deliveryId, reason: 'missed_while_paused' });
        } catch (settleErr) {
          this.logger?.warn('TriggerDispatcher failed to mark delivery missed_while_paused (possible lease loss)', {
            deliveryId: delivery.deliveryId,
            leaseOwner,
            error: settleErr instanceof Error ? settleErr.message : String(settleErr),
          });
        }
        continue;
      }

      if (this.loopGuard) {
        const guardResult = await this.loopGuard.checkAndRecord({
          subscription,
          event,
          deliveryId: delivery.deliveryId,
          now: ts,
        });
        if (!guardResult.allowed) {
          try {
            await this.eventInbox.markSuppressed(delivery.deliveryId, guardResult.reason, ts, leaseOwner);
            suppressed.push({ deliveryId: delivery.deliveryId, reason: guardResult.reason });
          } catch (settleErr) {
            this.logger?.warn('TriggerDispatcher failed to mark loop-guarded delivery suppressed (possible lease loss)', {
              deliveryId: delivery.deliveryId,
              leaseOwner,
              error: settleErr instanceof Error ? settleErr.message : String(settleErr),
            });
          }
          continue;
        }
      }

      const inputs = renderTriggerInputs(subscription.inputMap ?? subscription.inputs, event, subscription);
      const idempotencyKey = computeTriggerIdempotencyKey(subscription, event, delivery);
      const concurrencyGroup = computeTriggerConcurrencyGroup(subscription, event);
      const concurrencyPolicy: SubscriptionConcurrencyPolicy =
        subscription.concurrencyPolicy ?? 'skip';

      let result: SubmitAutomationResult;
      try {
        result = await this.submitFn({
          tenantId: subscription.tenantId,
          projectId: subscription.projectId,
          subscriptionId: subscription.subscriptionId,
          workflowRef: subscription.workflowRef,
          grantId: subscription.grantId,
          deliveryId: delivery.deliveryId,
          eventId: delivery.eventId,
          event,
          inputs,
          idempotencyKey,
          ...(concurrencyGroup !== undefined ? { concurrencyGroup } : {}),
          concurrencyPolicy,
          ...(subscription.trustedRef !== undefined ? { trustedRef: subscription.trustedRef } : {}),
          ...(subscription.sourceRef !== undefined ? { sourceRef: subscription.sourceRef } : {}),
          ...(event.correlationId !== undefined ? { correlationId: event.correlationId } : {}),
          ...(event.causationId !== undefined ? { causationId: event.causationId } : {}),
          ...(event.causationDepth !== undefined ? { causationDepth: event.causationDepth } : {}),
          now: ts,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        try {
          await this.eventInbox.markFailed(delivery.deliveryId, {
            error: message,
            retryable: true,
            now: ts,
            ...(leaseOwner !== undefined ? { leaseOwner } : {}),
          });
        } catch (settleErr) {
          this.logger?.warn('TriggerDispatcher failed to mark delivery failed (possible lease loss)', {
            deliveryId: delivery.deliveryId,
            leaseOwner,
            error: settleErr instanceof Error ? settleErr.message : String(settleErr),
          });
        }
        failed.push({ deliveryId: delivery.deliveryId, error: message });
        continue;
      }

      if (result.status === 'admitted' || result.status === 'reused' || result.status === 'queued') {
        try {
          await this.eventInbox.markAdmitted(delivery.deliveryId, result.runId, ts, leaseOwner);
        } catch (settleErr) {
          this.logger?.warn('TriggerDispatcher failed to mark delivery admitted (possible lease loss)', {
            deliveryId: delivery.deliveryId,
            leaseOwner,
            runId: result.runId,
            error: settleErr instanceof Error ? settleErr.message : String(settleErr),
          });
          continue;
        }
        admitted.push(delivery.deliveryId);
        if (this.onRunAdmitted) {
          try {
            await this.onRunAdmitted({
              correlationId: event.correlationId ?? event.id,
              tenantId: subscription.tenantId,
              projectId: subscription.projectId,
              runId: result.runId,
              workflowId: subscription.workflowRef,
              startedAt: new Date(ts).toISOString(),
              triggerId: subscription.subscriptionId,
            });
          } catch (rollupErr) {
            this.logger?.warn('TriggerDispatcher onRunAdmitted callback failed', {
              deliveryId: delivery.deliveryId,
              runId: result.runId,
              error: rollupErr instanceof Error ? rollupErr.message : String(rollupErr),
            });
          }
        }
      } else {
        const reason = result.reason ?? 'concurrency_skip';
        try {
          await this.eventInbox.markSuppressed(delivery.deliveryId, reason, ts, leaseOwner);
          suppressed.push({ deliveryId: delivery.deliveryId, reason });
        } catch (settleErr) {
          this.logger?.warn('TriggerDispatcher failed to mark delivery suppressed (possible lease loss)', {
            deliveryId: delivery.deliveryId,
            leaseOwner,
            error: settleErr instanceof Error ? settleErr.message : String(settleErr),
          });
        }
      }
    }

    return {
      reconciledEventIds: swept.reconciledEventIds,
      expiredDeliveryIds: swept.expiredDeliveryIds,
      admitted,
      suppressed,
      failed,
    };
  }

  async tick(): Promise<TriggerDispatcherTickResult> {
    if (this.running) {
      this.rerunRequested = true;
      return {
        reconciledEventIds: [],
        expiredDeliveryIds: [],
        admitted: [],
        suppressed: [],
        failed: [],
      };
    }

    this.running = true;
    try {
      let result = await this.runSingleTick();
      while (this.rerunRequested) {
        this.rerunRequested = false;
        const next = await this.runSingleTick();
        result = {
          reconciledEventIds: [...result.reconciledEventIds, ...next.reconciledEventIds],
          expiredDeliveryIds: [...result.expiredDeliveryIds, ...next.expiredDeliveryIds],
          admitted: [...result.admitted, ...next.admitted],
          suppressed: [...result.suppressed, ...next.suppressed],
          failed: [...result.failed, ...next.failed],
        };
      }
      return result;
    } finally {
      this.running = false;
    }
  }
}
