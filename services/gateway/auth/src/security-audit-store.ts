/**
 * @module @kb-labs/gateway-auth/security-audit-store
 *
 * Append-only security audit event store (`security_audit_events`, ADR-0063).
 * Automatically redacts secret fields before persisting (`INV-08`).
 */

import { randomUUID } from 'node:crypto';
import type {
  BaseDocument,
  DocumentFilter,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import { redactSensitiveRecord } from './rbac-errors.js';
import type { DocumentWriteTarget } from './tx-runner.js';

const COLLECTION = 'security_audit_events';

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

interface SecurityAuditDoc extends BaseDocument {
  eventId: string;
  tenantId: string;
  action: string;
  actorId?: string;
  targetId?: string;
  outcome: SecurityAuditOutcome;
  eventCode?: string;
  details?: Record<string, unknown>;
  recordedAt: number;
}

export interface AppendSecurityAuditInput {
  eventId?: string;
  tenantId: string;
  action: string;
  actorId?: string;
  targetId?: string;
  outcome: SecurityAuditOutcome;
  code?: string;
  details?: Readonly<Record<string, unknown>>;
}

export interface ListSecurityAuditOptions {
  readonly action?: string;
  readonly outcome?: SecurityAuditOutcome;
  readonly limit?: number;
  readonly tx?: IDocumentTransaction;
}

const docToEvent = (doc: SecurityAuditDoc): SecurityAuditEvent => ({
  eventId: doc.eventId,
  tenantId: doc.tenantId,
  action: doc.action,
  ...(doc.actorId !== undefined ? { actorId: doc.actorId } : {}),
  ...(doc.targetId !== undefined ? { targetId: doc.targetId } : {}),
  outcome: doc.outcome,
  ...(doc.eventCode !== undefined ? { code: doc.eventCode } : {}),
  ...(doc.details !== undefined ? { details: doc.details } : {}),
  createdAt: doc.recordedAt,
});

export class SecurityAuditStore {
  private initialised: Promise<void> | null = null;

  constructor(
    private readonly docs: IDocumentDatabase,
    private readonly now: () => number = Date.now,
  ) {}

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      this.initialised = this.docs.ensureCollection(COLLECTION, {
        indexes: [
          { path: 'eventId', unique: true },
          { path: 'tenantId' },
          { path: ['tenantId', 'action'] },
        ],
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

    const inserted = await store.insertOne<SecurityAuditDoc>(COLLECTION, {
      eventId,
      tenantId: input.tenantId,
      action: input.action,
      ...(input.actorId !== undefined ? { actorId: input.actorId } : {}),
      ...(input.targetId !== undefined ? { targetId: input.targetId } : {}),
      outcome: input.outcome,
      ...(input.code !== undefined ? { eventCode: input.code } : {}),
      ...(redactedDetails !== undefined ? { details: redactedDetails } : {}),
      recordedAt,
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
    const clauses: DocumentFilter<SecurityAuditDoc>[] = [{ tenantId: { $eq: tenantId } }];
    if (options.action !== undefined) {
      clauses.push({ action: { $eq: options.action } });
    }
    if (options.outcome !== undefined) {
      clauses.push({ outcome: { $eq: options.outcome } });
    }
    const filter: DocumentFilter<SecurityAuditDoc> =
      clauses.length === 1 ? clauses[0]! : { $and: clauses };

    const docs = await store.find<SecurityAuditDoc>(COLLECTION, filter, {
      sort: { recordedAt: -1 },
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
    return docs.map(docToEvent);
  }
}
