/**
 * @module @kb-labs/gateway-auth/policy-revisions-store
 *
 * Authoritative monotonic `policyRevision` store per tenant (ADR-0063 §4.6).
 *
 * `IDocumentDatabase` is always the authoritative source of truth so dropped
 * `eventBus` messages or unavailable KV mirrors never serve stale post-commit
 * authorization decisions (`S-399.15`).
 */

import type {
  BaseDocument,
  IDocumentDatabase,
  IDocumentTransaction,
  IEventBus,
  IKVStore,
} from '@kb-labs/core-platform/adapters';
import { GatewayAuthError } from './rbac-errors.js';
import { isUniqueIndexConflict } from './store-errors.js';
import type { DocumentWriteTarget } from './tx-runner.js';

const COLLECTION = 'policy_revisions';
const KV_PREFIX = 'rbac:policy_revision:';
export const RBAC_UPDATED_TOPIC = 'rbac.updated' as const;

export interface PolicyRevisionEvent {
  readonly tenantId: string;
  readonly policyRevision: number;
}

export interface PolicyRevisionRecord {
  tenantId: string;
  policyRevision: number;
  updatedAt: number;
}

interface PolicyRevisionDoc extends BaseDocument {
  tenantId: string;
  policyRevision: number;
}

export interface PolicyRevisionsStoreOptions {
  readonly kv?: IKVStore;
  readonly eventBus?: IEventBus;
}

export interface BumpPolicyRevisionOptions {
  readonly tx?: IDocumentTransaction;
  /** Optional optimistic-lock expected revision (`S-400.12`). */
  readonly expectedRevision?: number;
  /** Defer `eventBus` / KV mirror notification until outer DB transaction commits. */
  readonly deferPublish?: boolean;
}

export class PolicyRevisionsStore {
  private initialised: Promise<void> | null = null;
  private readonly kv?: IKVStore;
  private readonly eventBus?: IEventBus;

  constructor(
    private readonly docs: IDocumentDatabase,
    options: PolicyRevisionsStoreOptions = {},
  ) {
    this.kv = options.kv;
    this.eventBus = options.eventBus;
  }

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      this.initialised = this.docs.ensureCollection(COLLECTION, {
        indexes: [{ path: 'tenantId', unique: true }],
      });
    }
    await this.initialised;
  }

  private target(tx?: IDocumentTransaction): DocumentWriteTarget {
    return tx ?? this.docs;
  }

  /**
   * Ensure a tenant has at least `policyRevision = 1` recorded.
   */
  async ensureRevision(tenantId: string, tx?: IDocumentTransaction): Promise<number> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [existing] = await store.find<PolicyRevisionDoc>(
      COLLECTION,
      { tenantId: { $eq: tenantId } },
      { limit: 1 },
    );
    if (existing) {
      return existing.policyRevision;
    }
    try {
      const inserted = await store.insertOne<PolicyRevisionDoc>(COLLECTION, {
        tenantId,
        policyRevision: 1,
      });
      return inserted.policyRevision;
    } catch (error) {
      if (!isUniqueIndexConflict(error)) {
        throw error;
      }
      const [raced] = await store.find<PolicyRevisionDoc>(
        COLLECTION,
        { tenantId: { $eq: tenantId } },
        { limit: 1 },
      );
      if (raced) {
        return raced.policyRevision;
      }
      throw error;
    }
  }

  /**
   * Read the authoritative `policyRevision` directly from `IDocumentDatabase`.
   * Never trusts `IKVStore` over the document store (`S-399.15`).
   */
  async getRevision(tenantId: string, tx?: IDocumentTransaction): Promise<number> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [existing] = await store.find<PolicyRevisionDoc>(
      COLLECTION,
      { tenantId: { $eq: tenantId } },
      { limit: 1 },
    );
    if (!existing) {
      return 1;
    }
    return existing.policyRevision;
  }

  /**
   * Atomically advance `policyRevision` for `tenantId`.
   * When `expectedRevision` is supplied, enforces compare-and-set optimistic locking (`S-400.12`).
   */
  async bumpRevision(
    tenantId: string,
    options: BumpPolicyRevisionOptions = {},
  ): Promise<number> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    await this.ensureRevision(tenantId, options.tx);

    let updated: PolicyRevisionDoc | null;
    if (options.expectedRevision !== undefined) {
      updated = await store.updateOne<PolicyRevisionDoc>(
        COLLECTION,
        {
          $and: [
            { tenantId: { $eq: tenantId } },
            { policyRevision: { $eq: options.expectedRevision } },
          ],
        },
        { $inc: { policyRevision: 1 } },
      );
      if (!updated) {
        throw new GatewayAuthError(
          'KB_AUTH_PRIVILEGE_ESCALATION',
          `Concurrent policy modification detected for tenant "${tenantId}" (expected revision ${options.expectedRevision}).`,
          { details: { tenantId, expectedRevision: options.expectedRevision } },
        );
      }
    } else {
      updated = await store.updateOne<PolicyRevisionDoc>(
        COLLECTION,
        { tenantId: { $eq: tenantId } },
        { $inc: { policyRevision: 1 } },
      );
      if (!updated) {
        throw new Error(`policy-revisions-store: failed to increment revision for tenant "${tenantId}"`);
      }
    }

    const nextRevision = updated.policyRevision;
    if (!options.deferPublish && !options.tx) {
      await this.publishRevisionUpdate(tenantId, nextRevision);
    }
    return nextRevision;
  }

  /**
   * Best-effort mirror to `IKVStore` and publish `rbac.updated` on `IEventBus`.
   * Failures in optional mirrors/buses are swallowed because `IDocumentDatabase`
   * remains the single authoritative freshness check (`S-399.15`).
   */
  async publishRevisionUpdate(tenantId: string, policyRevision: number): Promise<void> {
    if (this.kv) {
      try {
        await this.kv.set(`${KV_PREFIX}${tenantId}`, policyRevision);
      } catch {
        // Authoritative revision lives in IDocumentDatabase; KV mirror is advisory only.
      }
    }
    if (this.eventBus) {
      try {
        await this.eventBus.publish<PolicyRevisionEvent>(RBAC_UPDATED_TOPIC, {
          tenantId,
          policyRevision,
        });
      } catch {
        // Authoritative revision lives in IDocumentDatabase; eventBus accelerates invalidation only.
      }
    }
  }
}
