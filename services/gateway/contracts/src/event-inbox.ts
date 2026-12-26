import { z } from 'zod';

/**
 * Wake-up hint topic published on `IEventBus` after an event is durably
 * persisted to the Control-Plane Event Inbox (ADR-0069 §3.2).
 *
 * Treat this strictly as a best-effort hint: the Event Inbox database and
 * periodic sweep remain the authoritative source of truth.
 */
export const EVENTS_INGESTED_TOPIC = 'events.ingested' as const;

export const PlatformEventSchema = z.object({
  id: z.string().min(1),
  type: z.string().min(1),
  source: z.string().min(1),
  subject: z.string().min(1).optional(),
  occurredAt: z.string().min(1),
  tenantId: z.string().min(1),
  projectId: z.string().min(1).optional(),
  correlationId: z.string().min(1).optional(),
  causationId: z.string().min(1).optional(),
  causationDepth: z.number().int().nonnegative().optional(),
  data: z.record(z.string(), z.unknown()),
});
export type PlatformEvent = z.infer<typeof PlatformEventSchema>;

export const ConnectionAuthConfigSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('hmac'),
    header: z.string().min(1),
    prefix: z.string().optional(),
  }),
  z.object({
    type: z.literal('secret'),
    header: z.string().min(1),
  }),
  z.object({
    type: z.literal('custom'),
    validator: z.string().min(1),
  }),
]);
export type ConnectionAuthConfig = z.infer<typeof ConnectionAuthConfigSchema>;

export const ConnectionIdempotencySourceSchema = z.object({
  kind: z.enum(['header', 'body']),
  path: z.string().min(1),
});
export type ConnectionIdempotencySource = z.infer<typeof ConnectionIdempotencySourceSchema>;

export const ConnectionSourceBindingsSchema = z.object({
  installationId: z.string().min(1).optional(),
  repositoryIds: z.array(z.string().min(1)).optional(),
});
export type ConnectionSourceBindings = z.infer<typeof ConnectionSourceBindingsSchema>;

export const ConnectionRateLimitSchema = z.object({
  maxRequests: z.number().int().positive(),
  windowMs: z.number().int().positive(),
});
export type ConnectionRateLimit = z.infer<typeof ConnectionRateLimitSchema>;

export const ConnectionRecordSchema = z.object({
  connectionId: z.string().min(1),
  tenantId: z.string().min(1),
  provider: z.string().min(1),
  enabled: z.boolean(),
  auth: ConnectionAuthConfigSchema,
  currentSecret: z.string().min(1),
  previousSecret: z.string().min(1).optional(),
  previousExpiresAt: z.number().finite().nonnegative().optional(),
  idempotencySource: ConnectionIdempotencySourceSchema.optional(),
  replayWindowSec: z.number().int().positive().optional(),
  requireBodyHashCheck: z.boolean().optional(),
  sourceBindings: ConnectionSourceBindingsSchema.optional(),
  maxBodyBytes: z.number().int().positive().optional(),
  rateLimit: ConnectionRateLimitSchema.optional(),
  createdAt: z.number().finite(),
  updatedAt: z.number().finite(),
  deletedAt: z.number().finite().optional(),
});
export type ConnectionRecord = z.infer<typeof ConnectionRecordSchema>;

export const SubscriptionConcurrencyPolicySchema = z.enum([
  'skip',
  'queue',
  'cancel-in-progress',
]);
export type SubscriptionConcurrencyPolicy = z.infer<typeof SubscriptionConcurrencyPolicySchema>;

/**
 * Authoritative system event namespaces that external Platform Apps may never
 * publish regardless of their allowlist (ADR-0069 §2).
 */
export const RESERVED_SYSTEM_EVENT_PREFIXES = [
  'marketplace.',
  'workflow.',
  'metering.',
  'system.',
] as const;

/**
 * Returns `true` when `eventType` belongs to a reserved system namespace
 * (case-insensitive prefix check).
 */
export function isReservedSystemEventType(eventType: string): boolean {
  const normalized = eventType.trim().toLowerCase();
  return RESERVED_SYSTEM_EVENT_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/**
 * Matches an event type against an exact topic, a prefix wildcard (`prefix.*`),
 * or the global wildcard (`*`).
 */
export function matchesTopicPattern(pattern: string, eventType: string): boolean {
  const normalizedPattern = pattern.trim();
  const normalizedEvent = eventType.trim();
  if (!normalizedPattern || !normalizedEvent) {
    return false;
  }
  if (normalizedPattern === '*') {
    return true;
  }
  if (normalizedPattern.endsWith('.*')) {
    const prefix = normalizedPattern.slice(0, -1);
    return normalizedEvent.startsWith(prefix) && normalizedEvent.length > prefix.length;
  }
  return normalizedPattern === normalizedEvent;
}

export const SubscriptionAdmissionPausedBySchema = z.enum(['finops', 'operator']);
export type SubscriptionAdmissionPausedBy = z.infer<typeof SubscriptionAdmissionPausedBySchema>;

/**
 * Subscription schema used by the Durable Event Inbox fan-out, lifecycle
 * management, dry-run evaluation, and YAML import (ADR-0069 §3.3, §6).
 * Phase 1 fields are optional to remain backward-compatible with Phase 0 callers.
 */
export const SubscriptionRecordSchema = z.object({
  subscriptionId: z.string().min(1),
  tenantId: z.string().min(1),
  projectId: z.string().min(1),
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  enabled: z.boolean(),
  source: z.string().min(1),
  event: z.string().min(1),
  match: z.record(z.string(), z.unknown()).optional(),
  workflowRef: z.string().min(1),
  grantId: z.string().min(1),
  inputs: z.record(z.string(), z.string()).optional(),
  idempotencyKeyTemplate: z.string().min(1).optional(),
  concurrencyGroupTemplate: z.string().min(1).optional(),
  concurrencyPolicy: SubscriptionConcurrencyPolicySchema.optional(),
  cooldownMs: z.number().int().nonnegative().optional(),
  maxRunsPerWindow: z.number().int().positive().optional(),
  windowMs: z.number().int().positive().optional(),
  maxCausationDepth: z.number().int().nonnegative().optional(),
  maxAttempts: z.number().int().positive().optional(),
  ttlMs: z.number().int().positive().optional(),
  trustedBranch: z.string().min(1).optional(),
  admissionPausedBy: SubscriptionAdmissionPausedBySchema.nullable().optional(),
  revision: z.number().int().positive().optional(),
  createdAt: z.number().finite().optional(),
  updatedAt: z.number().finite().optional(),
  pausedAt: z.number().finite().optional(),
  resumedAt: z.number().finite().optional(),
  deletedAt: z.number().finite().optional(),
});
export type SubscriptionRecord = z.infer<typeof SubscriptionRecordSchema>;

/**
 * Declarative trigger specification parsed from `.kb/triggers/*.yaml` for
 * operator-confirmed import into the Control-Plane DB (ADR-0069 §3.3).
 */
export const YamlTriggerSpecSchema = z.object({
  subscriptionId: z.string().min(1),
  name: z.string().min(1).optional(),
  description: z.string().optional(),
  enabled: z.boolean().optional(),
  source: z.string().min(1),
  event: z.string().min(1),
  match: z.record(z.string(), z.unknown()).optional(),
  workflowRef: z.string().min(1),
  grantId: z.string().min(1),
  grantCapabilities: z.array(z.string().min(1)).optional(),
  inputs: z.record(z.string(), z.string()).optional(),
  idempotencyKeyTemplate: z.string().min(1).optional(),
  concurrencyGroupTemplate: z.string().min(1).optional(),
  concurrencyPolicy: SubscriptionConcurrencyPolicySchema.optional(),
  cooldownMs: z.number().int().nonnegative().optional(),
  maxRunsPerWindow: z.number().int().positive().optional(),
  windowMs: z.number().int().positive().optional(),
  maxCausationDepth: z.number().int().nonnegative().optional(),
  maxAttempts: z.number().int().positive().optional(),
  ttlMs: z.number().int().positive().optional(),
  trustedBranch: z.string().min(1).optional(),
});
export type YamlTriggerSpec = z.infer<typeof YamlTriggerSpecSchema>;

export const DeliveryStatusSchema = z.enum([
  'pending',
  'admitted',
  'retry',
  'dead_letter',
  'suppressed',
  'rejected',
  'expired',
]);
export type DeliveryStatus = z.infer<typeof DeliveryStatusSchema>;

export const EventFanoutStateSchema = z.enum(['pending', 'complete']);
export type EventFanoutState = z.infer<typeof EventFanoutStateSchema>;

export const EventInboxRecordSchema = z.object({
  eventId: z.string().min(1),
  dedupKey: z.string().min(1),
  bodyHash: z.string().min(1).optional(),
  event: PlatformEventSchema,
  fanoutState: EventFanoutStateSchema,
  receivedAt: z.number().finite(),
  headers: z.record(z.string(), z.string()).optional(),
});
export type EventInboxRecord = z.infer<typeof EventInboxRecordSchema>;

export const DeliveryRecordSchema = z.object({
  deliveryId: z.string().min(1),
  eventId: z.string().min(1),
  tenantId: z.string().min(1),
  projectId: z.string().min(1),
  subscriptionId: z.string().min(1),
  status: DeliveryStatusSchema,
  attempts: z.number().int().nonnegative(),
  maxAttempts: z.number().int().positive(),
  nextAttemptAt: z.number().finite(),
  expiresAt: z.number().finite(),
  retentionUntil: z.number().finite().optional(),
  leaseOwner: z.string().min(1).optional(),
  leaseExpiresAt: z.number().finite().optional(),
  runId: z.string().min(1).optional(),
  reason: z.string().min(1).optional(),
  lastError: z.string().optional(),
  replayedFromDeliveryId: z.string().min(1).optional(),
  replayedBy: z.string().min(1).optional(),
  updatedAt: z.number().finite(),
  createdAt: z.number().finite(),
});
export type DeliveryRecord = z.infer<typeof DeliveryRecordSchema>;
