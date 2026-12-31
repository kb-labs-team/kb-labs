/**
 * @module @kb-labs/gateway-auth/security-audit-store
 *
 * Append-only security audit writer backed directly by the unified `logs`
 * collection (`origin: 'platform'`, ADR-0063 + S-479).
 * Supports transactional `append(input, { tx })` so IAM mutations and audit
 * events commit/roll back atomically, and redacts secret fields (`INV-08`).
 */

import { randomUUID } from 'node:crypto';
import {
  computeLogExpiresAt,
  resolveLogRetention,
  type BaseDocument,
  type DocumentFilter,
  type IDocumentDatabase,
  type IDocumentTransaction,
  type LogRetentionPolicy,
} from '@kb-labs/core-platform/adapters';
import { redactSensitiveRecord } from './rbac-errors.js';
import type { DocumentWriteTarget } from './tx-runner.js';

const COLLECTION = 'logs';

export interface SecurityAuditStoreOptions {
  readonly now?: () => number;
  readonly retention?: LogRetentionPolicy;
}

export type SecurityAuditOutcome = 'allow' | 'deny' | 'conflict' | 'info';

export interface SecurityAuditEvent {
  eventId: string;
  tenantId: string;
  action: string;
  actorId?: string;
  targetId?: string;
  outcome: SecurityAuditOutcome;
  code?: string;
  details?: Record<string, unknown>;
  createdAt: number;
}

interface UnifiedSecurityLogDoc extends BaseDocument {
  logId: string;
  timestamp: number;
  expiresAt?: number;
  level: 'info' | 'warn';
  message: string;
  source: string;
  fields: Record<string, unknown>;
}

export interface AppendSecurityAuditInput {
  eventId?: string;
  tenantId: string;
  projectId?: string;
  action: string;
  actorId?: string;
  actorType?: string;
  actorLabel?: string;
  targetId?: string;
  targetType?: string;
  targetLabel?: string;
  executorType?: string;
  executorId?: string;
  credentialId?: string;
  requestId?: string;
  traceId?: string;
  executionId?: string;
  runId?: string;
  pluginId?: string;
  source?: string;
  outcome: SecurityAuditOutcome;
  /** Optional explicit unified log outcome (`success` | `denied` | `failure` | `cancelled`). */
  terminalOutcome?: 'success' | 'denied' | 'failure' | 'cancelled';
  code?: string;
  details?: Readonly<Record<string, unknown>>;
}

export interface ListSecurityAuditOptions {
  readonly action?: string;
  readonly outcome?: SecurityAuditOutcome;
  readonly limit?: number;
  readonly tx?: IDocumentTransaction;
}

function mapUnifiedOutcome(outcome: SecurityAuditOutcome): 'success' | 'denied' {
  return outcome === 'allow' || outcome === 'info' ? 'success' : 'denied';
}

const docToEvent = (doc: UnifiedSecurityLogDoc): SecurityAuditEvent => {
  const f = doc.fields ?? {};
  const rawOutcome = f.securityOutcome;
  const outcome: SecurityAuditOutcome =
    rawOutcome === 'allow' || rawOutcome === 'deny' || rawOutcome === 'conflict' || rawOutcome === 'info'
      ? rawOutcome
      : f.outcome === 'denied'
        ? 'deny'
        : 'allow';
  return {
    eventId: typeof f.eventId === 'string' ? f.eventId : doc.logId,
    tenantId: typeof f.tenantId === 'string' ? f.tenantId : '',
    action: typeof f.event === 'string' ? f.event : doc.message,
    ...(typeof f.actorId === 'string' ? { actorId: f.actorId } : {}),
    ...(typeof f.targetId === 'string' ? { targetId: f.targetId } : {}),
    outcome,
    ...(typeof f.errorCode === 'string' ? { code: f.errorCode } : {}),
    ...(f.details && typeof f.details === 'object' && !Array.isArray(f.details)
      ? { details: f.details as Record<string, unknown> }
      : {}),
    createdAt: doc.timestamp,
  };
};

export class SecurityAuditStore {
  private initialised: Promise<void> | null = null;
  private readonly now: () => number;
  private readonly retention?: LogRetentionPolicy;

  constructor(
    private readonly docs: IDocumentDatabase,
    nowOrOptions: (() => number) | SecurityAuditStoreOptions = Date.now,
  ) {
    if (typeof nowOrOptions === 'function') {
      this.now = nowOrOptions;
    } else {
      this.now = nowOrOptions.now ?? Date.now;
      this.retention = nowOrOptions.retention;
    }
  }

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = this.docs.ensureCollection(COLLECTION, {
        indexes: [
          { path: 'logId', unique: true },
          { path: 'timestamp' },
          { path: ['timestamp', 'logId'] },
          { path: 'expiresAt' },
          { path: 'level' },
          { path: ['level', 'timestamp'] },
          { path: 'source' },
          { path: ['fields.tenantId', 'timestamp', 'logId'] },
          { path: ['fields.tenantId', 'fields.projectId', 'timestamp', 'logId'] },
          { path: ['fields.tenantId', 'fields.actorId', 'timestamp'] },
          { path: ['fields.tenantId', 'fields.event', 'timestamp'] },
          { path: ['fields.origin', 'timestamp'] },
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
  }

  private target(tx?: IDocumentTransaction): DocumentWriteTarget {
    return tx ?? this.docs;
  }

  async append(
    input: AppendSecurityAuditInput,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<SecurityAuditEvent> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const recordedAt = this.now();
    const eventId = input.eventId ?? randomUUID();
    const redactedDetails = input.details ? redactSensitiveRecord(input.details) : undefined;
    const isDenied = input.outcome === 'deny' || input.outcome === 'conflict';

    const unifiedOutcome = input.terminalOutcome ?? mapUnifiedOutcome(input.outcome);
    const fields: Record<string, unknown> = {
      eventId,
      origin: 'platform',
      tenantId: input.tenantId,
      event: input.action,
      outcome: unifiedOutcome,
      securityOutcome: input.outcome,
      ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
      actorType: input.actorType ?? (input.actorId ? 'user' : 'system'),
      ...(input.actorLabel !== undefined ? { actorLabel: input.actorLabel } : {}),
      ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
      ...(input.targetType !== undefined ? { targetType: input.targetType } : {}),
      ...(input.targetLabel !== undefined ? { targetLabel: input.targetLabel } : {}),
      ...(input.executorType !== undefined ? { executorType: input.executorType } : {}),
      ...(input.executorId !== undefined ? { executorId: input.executorId } : {}),
      ...(input.credentialId !== undefined ? { credentialId: input.credentialId } : {}),
      ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
      ...(input.traceId !== undefined ? { traceId: input.traceId } : {}),
      ...(input.executionId !== undefined ? { executionId: input.executionId } : {}),
      ...(input.runId !== undefined ? { runId: input.runId } : {}),
      ...(input.pluginId !== undefined ? { pluginId: input.pluginId } : {}),
      ...(input.code !== undefined ? { errorCode: input.code } : {}),
      ...(redactedDetails !== undefined ? { details: redactedDetails } : {}),
    };

    const level: 'info' | 'warn' = isDenied ? 'warn' : 'info';
    const source = input.source ?? 'gateway';
    const resolvedRetention = resolveLogRetention({ level, source, fields }, this.retention);
    const expiresAt = computeLogExpiresAt(recordedAt, resolvedRetention.maxAgeMs);

    const inserted = await store.insertOne<UnifiedSecurityLogDoc>(COLLECTION, {
      logId: eventId,
      timestamp: recordedAt,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      level,
      message: input.action,
      source,
      fields: expiresAt === undefined ? { ...fields, retentionUnlimited: true } : fields,
    });
    return docToEvent(inserted);
  }

  async listByTenant(
    tenantId: string,
    options: ListSecurityAuditOptions = {},
  ): Promise<SecurityAuditEvent[]> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const clauses: DocumentFilter<UnifiedSecurityLogDoc>[] = [
      { 'fields.origin': { $eq: 'platform' } } as DocumentFilter<UnifiedSecurityLogDoc>,
      { 'fields.tenantId': { $eq: tenantId } } as DocumentFilter<UnifiedSecurityLogDoc>,
    ];
    if (options.action !== undefined) {
      clauses.push({ 'fields.event': { $eq: options.action } } as DocumentFilter<UnifiedSecurityLogDoc>);
    }
    if (options.outcome !== undefined) {
      clauses.push({ 'fields.securityOutcome': { $eq: options.outcome } } as DocumentFilter<UnifiedSecurityLogDoc>);
    }
    const filter: DocumentFilter<UnifiedSecurityLogDoc> =
      clauses.length === 1 ? clauses[0]! : { $and: clauses };

    const docs = await store.find<UnifiedSecurityLogDoc>(COLLECTION, filter, {
      sort: { timestamp: -1 },
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
    return docs.map(docToEvent);
  }
}
