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
  /** Optional optimistic-lock expected revision (`S-400.12`, `S-507.9`). */
  readonly expectedRevision?: number;
  /** Error code emitted when `expectedRevision` conflicts with the stored revision. */
  readonly conflictCode?: 'KB_AUTH_PRIVILEGE_ESCALATION' | 'KB_AUTH_CONFIG_CONFLICT';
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
      const pending = this.docs.ensureCollection(COLLECTION, {
        indexes: [{ path: 'tenantId', unique: true }],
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
   * Explicitly seed `policyRevision = 1` for a fresh or demonstrably pre-ADR-0063
   * tenant (`S-507.9`, `S-400.16`). Never call silently on an initialized tenant.
   */
  async initializeForNewTenant(tenantId: string, tx?: IDocumentTransaction): Promise<number> {
    return this.ensureRevision(tenantId, tx);
  }

  /**
   * Strict authoritative revision read returning `null` when no revision document
   * exists (unlike legacy `getRevision`, which falls back to `1`).
   */
  async getAuthoritativeRevision(
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<number | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [existing] = await store.find<PolicyRevisionDoc>(
      COLLECTION,
      { tenantId: { $eq: tenantId } },
      { limit: 1 },
    );
    return existing ? existing.policyRevision : null;
  }

  /**
   * Read the authoritative `policyRevision` directly from `IDocumentDatabase`.
   * Never trusts `IKVStore` over the document store (`S-399.15`).
   */
  async getRevision(tenantId: string, tx?: IDocumentTransaction): Promise<number> {
    const rev = await this.getAuthoritativeRevision(tenantId, tx);
    return rev ?? 1;
  }

  /**
   * Atomically advance `policyRevision` for `tenantId`.
   * Fails closed (`KB_AUTH_CONFIG_SYNC_FAILED`) if no revision document exists
   * (never silently reseeds an initialized tenant to `1`, `S-507.9`).
   * When `expectedRevision` is supplied, enforces compare-and-set optimistic locking.
   */
  async bumpRevision(
    tenantId: string,
    options: BumpPolicyRevisionOptions = {},
  ): Promise<number> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const currentRevision = await this.getAuthoritativeRevision(tenantId, options.tx);
    if (currentRevision === null) {
      throw new GatewayAuthError(
        'KB_AUTH_CONFIG_SYNC_FAILED',
        `Missing authoritative policy revision for initialized tenant "${tenantId}".`,
      );
    }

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
        const conflictCode = options.conflictCode ?? 'KB_AUTH_PRIVILEGE_ESCALATION';
        throw new GatewayAuthError(
          conflictCode,
          `Concurrent policy modification detected for tenant "${tenantId}" (expected revision ${options.expectedRevision}, current ${currentRevision}).`,
          {
            details: {
              tenantId,
              expectedRevision: options.expectedRevision,
              currentRevision,
            },
          },
        );
      }
    } else {
      updated = await store.updateOne<PolicyRevisionDoc>(
        COLLECTION,
        { tenantId: { $eq: tenantId } },
        { $inc: { policyRevision: 1 } },
      );
      if (!updated) {
        throw new GatewayAuthError(
          'KB_AUTH_CONFIG_SYNC_FAILED',
          `policy-revisions-store: failed to increment revision for tenant "${tenantId}"`,
        );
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
