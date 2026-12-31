import { randomUUID } from 'node:crypto';
import type { BaseDocument, IDocumentDatabase } from './adapters/database.js';
import {
  DEFAULT_HIGH_RETENTION_MAX_AGE_MS,
  LOG_COLLECTION_INDEXES,
  LOG_COLLECTION_OBSOLETE_INDEXES,
  computeLogExpiresAt,
  resolveLogRetention,
  type LogRetentionPolicy,
} from './adapters/log-persistence.js';
import type { LogLevel } from './adapters/logger.js';
import type { PlatformErrorCode } from './error-envelope/types.js';

export const PLATFORM_AUDIT_COLLECTION = 'logs';

export interface PlatformAuditStoreOptions {
  readonly now?: () => number;
  readonly retention?: LogRetentionPolicy;
}

export interface AuthAuditInput {
  action: string;
  actorUserId: string;
  targetUserId: string;
  tenantId: string;
  metadata?: Record<string, string>;
}

export interface McpToolCallAuditInput {
  kind: 'mcp.tool.call';
  actorUserId: string | null;
  tokenId: string | null;
  tenantId: string;
  project: string;
  tool: string;
  outcome: 'success' | PlatformErrorCode;
  correlationId: string;
}

export interface PlatformAuditEvent {
  eventId: string;
  occurredAt: number;
}

type UnifiedLogAuditDoc = BaseDocument & {
  logId: string;
  timestamp: number;
  expiresAt?: number;
  level: LogLevel;
  message: string;
  fields: Record<string, unknown>;
  source: string;
  eventId: string;
  occurredAt: number;
  tenantId: string;
  tokenId?: string | null;
  correlationId?: string;
  targetUserId?: string;
};

export class PlatformAuditStore {
  private initialised: Promise<void> | null = null;
  private readonly now: () => number;
  private readonly retention?: LogRetentionPolicy;

  constructor(
    private readonly docs: IDocumentDatabase,
    nowOrOptions: (() => number) | PlatformAuditStoreOptions = Date.now,
  ) {
    if (typeof nowOrOptions === 'function') {
      this.now = nowOrOptions;
    } else {
      this.now = nowOrOptions.now ?? Date.now;
      this.retention = nowOrOptions.retention;
    }
  }

  async record(input: AuthAuditInput | McpToolCallAuditInput): Promise<void> {
    if (!this.initialised) {
      const pending = this.docs.ensureCollection(PLATFORM_AUDIT_COLLECTION, {
        indexes: [...LOG_COLLECTION_INDEXES],
        obsoleteIndexes: [...LOG_COLLECTION_OBSOLETE_INDEXES],
      });
      this.initialised = pending;
      void pending.catch(() => {
        if (this.initialised === pending) {
          this.initialised = null;
        }
      });
    }
    await this.initialised;

    const eventId = randomUUID();
    const occurredAt = this.now();
    const isMcp = 'kind' in input;
    const isSuccess = isMcp ? input.outcome === 'success' : true;
    const event = isMcp ? input.kind : input.action;
    const level: LogLevel = isSuccess ? 'info' : 'warn';
    const source = isMcp ? 'mcp' : 'gateway';

    const fields: Record<string, unknown> = {
      eventId,
      origin: 'platform',
      event,
      outcome: isSuccess ? 'success' : 'failure',
      tenantId: input.tenantId,
      actorType: input.actorUserId ? 'user' : 'anonymous',
      ...(input.actorUserId ? { actorId: input.actorUserId } : {}),
      ...(isMcp
        ? {
            projectId: input.project,
            targetType: 'mcp-tool',
            targetId: input.tool,
            targetLabel: input.tool,
            ...(input.tokenId ? { credentialId: input.tokenId } : {}),
            correlationId: input.correlationId,
            ...(input.outcome !== 'success' ? { errorCode: input.outcome } : {}),
          }
        : {
            targetId: input.targetUserId,
            ...(input.metadata ? { details: input.metadata } : {}),
          }),
    };

    const resolved = resolveLogRetention({ level, source, fields }, this.retention);
    const expiresAt = this.retention
      ? computeLogExpiresAt(occurredAt, resolved.maxAgeMs)
      : computeLogExpiresAt(occurredAt, Math.max(resolved.maxAgeMs, DEFAULT_HIGH_RETENTION_MAX_AGE_MS));
    if (expiresAt === undefined) {
      fields.retentionUnlimited = true;
    }

    await this.docs.insertOne<UnifiedLogAuditDoc>(PLATFORM_AUDIT_COLLECTION, {
      logId: eventId,
      timestamp: occurredAt,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      level,
      message: event,
      source,
      fields,
      eventId,
      occurredAt,
      tenantId: input.tenantId,
      ...(isMcp
        ? { tokenId: input.tokenId, correlationId: input.correlationId }
        : { targetUserId: input.targetUserId }),
    });
  }
}
