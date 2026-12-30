import { randomUUID } from 'node:crypto';
import type { BaseDocument, IDocumentDatabase } from './adapters/database.js';
import type { LogLevel } from './adapters/logger.js';
import type { PlatformErrorCode } from './error-envelope/types.js';

export const PLATFORM_AUDIT_COLLECTION = 'logs';
const DEFAULT_AUDIT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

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

  constructor(private readonly docs: IDocumentDatabase, private readonly now: () => number = Date.now) {}

  async record(input: AuthAuditInput | McpToolCallAuditInput): Promise<void> {
    if (!this.initialised) {
      const pending = this.docs.ensureCollection(PLATFORM_AUDIT_COLLECTION, {
        indexes: [
          { path: 'logId', unique: true },
          { path: 'timestamp' },
          { path: ['timestamp', 'logId'] },
          { path: 'expiresAt' },
          { path: 'fields.tenantId' },
          { path: 'fields.event' },
          { path: 'fields.origin' },
          { path: 'fields.correlationId' },
        ],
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

    await this.docs.insertOne<UnifiedLogAuditDoc>(PLATFORM_AUDIT_COLLECTION, {
      logId: eventId,
      timestamp: occurredAt,
      expiresAt: occurredAt + DEFAULT_AUDIT_RETENTION_MS,
      level: isSuccess ? 'info' : 'warn',
      message: event,
      source: isMcp ? 'mcp' : 'gateway',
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
