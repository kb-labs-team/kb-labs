import { z } from 'zod';

export const HostLogLevelSchema = z.enum(['trace', 'debug', 'info', 'warn', 'error', 'fatal']);
export type HostLogLevel = z.infer<typeof HostLogLevelSchema>;

export const LogExportPolicySchema = z.enum(['local-only', 'remote-allowed']);
export type LogExportPolicy = z.infer<typeof LogExportPolicySchema>;

/**
 * Closed set of `kb-host-agent` lifecycle event codes.
 * Human-readable messages are synthesized strictly server-side from `eventCode`
 * and validated scalar `params` so a compromised node cannot smuggle project
 * payloads through lifecycle messages.
 */
export const HostLifecycleEventCodeSchema = z.enum([
  'host-agent.starting',
  'host-agent.token_ready',
  'host-agent.connected',
  'host-agent.hardware_passport',
  'host-agent.disconnected',
  'host-agent.draining',
  'host-agent.lease_claimed',
  'host-agent.lease_renew_failed',
  'host-agent.lease_fenced',
  'host-agent.lease_complete_failed',
  'host-agent.runtime_health',
  'host-agent.stopping',
  'host-agent.stopped',
]);
export type HostLifecycleEventCode = z.infer<typeof HostLifecycleEventCodeSchema>;

/**
 * Strict scalar-only parameter bag for closed-schema lifecycle events.
 * Free-form `message`, `stack`, `pluginMeta`, `projectId`, and `executionId` are forbidden.
 */
export const HostLifecycleParamsSchema = z
  .object({
    httpStatus: z.number().int().min(100).max(599).optional(),
    reasonCode: z.string().regex(/^[a-z0-9._:-]{1,64}$/i).optional(),
    droppedCount: z.number().int().nonnegative().max(1_000_000_000).optional(),
    queueSize: z.number().int().nonnegative().max(100_000).optional(),
    queueBytes: z.number().int().nonnegative().max(100_000_000).optional(),
    cpuCores: z.number().int().nonnegative().max(10_000).optional(),
    ramMb: z.number().int().nonnegative().max(100_000_000).optional(),
    diskGb: z.number().nonnegative().max(1_000_000).optional(),
    hasGpu: z.boolean().optional(),
    runtimeEngine: z.enum(['docker', 'podman', 'containerd', 'none', 'unknown']).optional(),
    epoch: z.number().int().nonnegative().optional(),
    attemptCount: z.number().int().nonnegative().max(1000).optional(),
    connected: z.boolean().optional(),
    reconnecting: z.boolean().optional(),
    uptimeMs: z.number().int().nonnegative().optional(),
  })
  .strict();
export type HostLifecycleParams = z.infer<typeof HostLifecycleParamsSchema>;

/** Canonical server-side renderer for closed-schema lifecycle events. */
export function formatHostLifecycleMessage(
  eventCode: HostLifecycleEventCode,
  params?: HostLifecycleParams,
): string {
  switch (eventCode) {
    case 'host-agent.starting':
      return 'Host agent starting';
    case 'host-agent.token_ready':
      return 'Host agent credentials initialized';
    case 'host-agent.connected':
      return 'Host agent connected to Gateway';
    case 'host-agent.hardware_passport':
      return `Hardware passport reported (${params?.cpuCores ?? 0} CPU, ${params?.ramMb ?? 0} MB RAM, engine=${params?.runtimeEngine ?? 'unknown'})`;
    case 'host-agent.disconnected':
      return 'Host agent disconnected from Gateway';
    case 'host-agent.draining':
      return 'Host agent entered draining state';
    case 'host-agent.lease_claimed':
      return `Execution lease claimed (epoch=${params?.epoch ?? 0})`;
    case 'host-agent.lease_renew_failed':
      return `Execution lease renewal failed${params?.httpStatus ? ` (HTTP ${params.httpStatus})` : ''}`;
    case 'host-agent.lease_fenced':
      return `Execution lease fenced${params?.epoch !== undefined ? ` (epoch=${params.epoch})` : ''}`;
    case 'host-agent.lease_complete_failed':
      return `Execution lease completion failed${params?.httpStatus ? ` (HTTP ${params.httpStatus})` : ''}`;
    case 'host-agent.runtime_health':
      return `Host agent runtime health (queue=${params?.queueSize ?? 0}, dropped=${params?.droppedCount ?? 0})`;
    case 'host-agent.stopping':
      return 'Host agent shutting down';
    case 'host-agent.stopped':
      return 'Host agent stopped';
  }
}

export const ExecutionLogAttemptProofSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('lease'),
      executionId: z.string().min(1).max(128),
      leaseId: z.string().min(1).max(128),
      epoch: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      mode: z.literal('ws-dispatch'),
      executionId: z.string().min(1).max(128),
      dispatchAttemptId: z.string().min(1).max(128),
    })
    .strict(),
]);
export type ExecutionLogAttemptProof = z.infer<typeof ExecutionLogAttemptProofSchema>;

export const HostLifecycleLogEntrySchema = z
  .object({
    kind: z.literal('lifecycle'),
    clientEventId: z.string().min(1).max(128),
    timestamp: z.number().int().nonnegative(),
    level: HostLogLevelSchema,
    eventCode: HostLifecycleEventCodeSchema,
    params: HostLifecycleParamsSchema.optional(),
  })
  .strict();
export type HostLifecycleLogEntry = z.infer<typeof HostLifecycleLogEntrySchema>;

export const HostExecutionLogEntrySchema = z
  .object({
    kind: z.literal('execution'),
    clientEventId: z.string().min(1).max(128),
    timestamp: z.number().int().nonnegative(),
    level: HostLogLevelSchema,
    message: z.string().max(16_384),
    attempt: ExecutionLogAttemptProofSchema,
    component: z.string().min(1).max(64).optional(),
    operation: z.string().min(1).max(128).optional(),
    stream: z.enum(['stdout', 'stderr']).optional(),
    reasonCode: z.string().min(1).max(64).optional(),
    workspaceMode: z.enum(['sticky', 'clean-ref', 'none']).optional(),
    workspaceRevision: z.string().min(1).max(128).optional(),
    executionIsolation: z.enum(['container', 'subprocess', 'in-process']).optional(),
    pluginMeta: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type HostExecutionLogEntry = z.infer<typeof HostExecutionLogEntrySchema>;

export const HostLogIngestEntrySchema = z.discriminatedUnion('kind', [
  HostLifecycleLogEntrySchema,
  HostExecutionLogEntrySchema,
]);
export type HostLogIngestEntry = z.infer<typeof HostLogIngestEntrySchema>;

export const HOST_LOG_INGEST_MAX_ENTRIES = 100;
export const HOST_LOG_INGEST_MAX_BODY_BYTES = 256 * 1024;
export const HOST_LOG_INGEST_MAX_RECORD_BYTES = 16 * 1024;

export const HostLogIngestBatchSchema = z
  .object({
    entries: z.array(HostLogIngestEntrySchema).min(1).max(HOST_LOG_INGEST_MAX_ENTRIES),
  })
  .strict();
export type HostLogIngestBatch = z.infer<typeof HostLogIngestBatchSchema>;

export const HostLogIngestResponseSchema = z.object({
  accepted: z.number().int().nonnegative(),
  duplicates: z.number().int().nonnegative(),
  conflicts: z.array(z.string()),
  rejected: z.array(
    z.object({
      clientEventId: z.string(),
      status: z.number().int(),
      code: z.string(),
      message: z.string(),
    }),
  ),
  durable: z.boolean(),
});
export type HostLogIngestResponse = z.infer<typeof HostLogIngestResponseSchema>;

export const HOST_LOG_ORIGIN_VALUES = ['host-agent', 'execution', 'gateway'] as const;
export type HostLogOrigin = (typeof HOST_LOG_ORIGIN_VALUES)[number];
