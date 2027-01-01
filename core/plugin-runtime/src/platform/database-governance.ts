/**
 * @module @kb-labs/plugin-runtime/platform/database-governance
 *
 * Per-plugin governance for the document database and KV store adapters.
 *
 * The platform — not the adapter — owns access control. An adapter receives
 * the raw `IDocumentDatabase` / `IKVStore` and we wrap it once per plugin
 * with:
 *
 *  - **Collection / key namespacing.** Plugin `auth` writing `"users"`
 *    transparently lands on `auth__users`; plugin `billing` writing
 *    `"users"` lands on `billing__users`. Two plugins never collide on
 *    a naive name. For KV the prefix is `<pluginId>:`.
 *  - **Permission enforcement.** Reads are allowed on a collection only
 *    if it's in `owns` or covered by a `read` `access` grant. Writes
 *    require `write`. `ensureCollection` is a separate `ddl` privilege.
 *    Without the corresponding sub-permission the adapter is replaced
 *    with a deny stub.
 *  - **Cross-plugin grants.** An `access` entry references `{collection,
 *    owner, ops}`. The runtime trusts the install-time validator to have
 *    rejected grants without a matching `exports.collections` entry on
 *    the owner manifest; the wrapper itself only enforces the local view.
 *
 * Names cannot contain `__` (the namespace separator). `validateName`
 * rejects them at construction time so a typo can't smuggle a write into
 * another plugin's namespace.
 */

import { createHash } from 'node:crypto';
import type { BillingContext, QuotaGovernanceEngine } from '@kb-labs/core-platform';
import { PermissionError } from '@kb-labs/plugin-contracts';
import type {
  IDocumentDatabase,
  IDocumentTransaction,
  IKVStore,
  BaseDocument,
  DocumentFilter,
  DocumentUpdate,
  FindOptions,
  ProjectOpts,
  SignalOpts,
  EnsureCollectionOpts,
  BulkOp,
  BulkResult,
  SetOpts,
} from '@kb-labs/core-platform/adapters';
import type { PermissionSpec } from '@kb-labs/plugin-contracts';
import { encodeScopeSegment, encodeSqlIdentifierToken, type ExecutionScope } from './execution-scope.js';
import {
  DEFAULT_DOCUMENT_MAX_DOC_BYTES,
  DEFAULT_KV_MAX_VALUE_BYTES,
  assertHardCapabilitySupported,
  enforceByteLimit,
  isSameEngineDocs,
  measureCanonicalJsonBytes,
  runWithQuotaReservation,
  type AccountingCapabilityLike,
} from './quota-binding.js';

export interface DatabaseQuotaOptions {
  readonly billing?: BillingContext;
  readonly quotaEngine?: QuotaGovernanceEngine;
  readonly maxDocBytes?: bigint;
  readonly maxValueBytes?: bigint;
  readonly writeOpsPerMin?: number;
}

const EXEMPT_DOCUMENT_COLLECTIONS = new Set([
  'logs',
  'execution_metering_events',
]);

function isExemptDocumentCollection(name: string): boolean {
  return (
    EXEMPT_DOCUMENT_COLLECTIONS.has(name) ||
    name.startsWith('sys__') ||
    name.startsWith('quota_')
  );
}

function isExemptKVKey(key: string): boolean {
  return key.startsWith('auth:') || key.startsWith('sys:');
}

type AccountingCapableAdapter = {
  getAccountingCapabilities?: () => readonly AccountingCapabilityLike[];
};

async function checkKvHardCapabilities(
  raw: IKVStore,
  engine: QuotaGovernanceEngine,
  billing: BillingContext,
): Promise<void> {
  const capable = raw as IKVStore & AccountingCapableAdapter;
  if (typeof capable.getAccountingCapabilities !== 'function') {
    return;
  }
  const status = await engine.getCallerStatus({ billing, resource: 'kvStore' });
  for (const item of status.items) {
    if (item.mode === 'hard' && item.metric === 'kvStore.stored_bytes') {
      assertHardCapabilitySupported(capable, 'kvStore', 'kvStore.stored_bytes');
    }
  }
}

async function checkDocHardCapabilities(
  raw: IDocumentDatabase,
  engine: QuotaGovernanceEngine,
  billing: BillingContext,
): Promise<void> {
  const capable = raw as IDocumentDatabase & AccountingCapableAdapter;
  if (typeof capable.getAccountingCapabilities !== 'function') {
    return;
  }
  const status = await engine.getCallerStatus({ billing, resource: 'documentDatabase' });
  for (const item of status.items) {
    if (item.mode === 'hard' && item.metric === 'documentDatabase.stored_bytes') {
      assertHardCapabilitySupported(capable, 'documentDatabase', 'documentDatabase.stored_bytes');
    }
  }
}

const NAMESPACE_SEPARATOR = '__';
const KV_NAMESPACE_SEPARATOR = ':';

function permissionDenied(pluginId: string, permission: string, message: string): PermissionError {
  return new PermissionError(message, { plugin: pluginId, permission });
}

/**
 * Reject namespace-reserved characters. Throws on construction rather than
 * on first use so misconfigured plugins fail at adapter assembly time.
 */
const validateName = (pluginId: string, kind: 'collection' | 'export', name: string): void => {
  if (!name || typeof name !== 'string') {
    throw permissionDenied(pluginId, 'platform.database.document', `${kind} name must be a non-empty string, got ${JSON.stringify(name)}`);
  }
  if (name.includes(NAMESPACE_SEPARATOR)) {
    throw permissionDenied(pluginId, 'platform.database.document', `${kind} '${name}' contains reserved separator '${NAMESPACE_SEPARATOR}'`);
  }
  if (name === 'sys' || name.startsWith('sys_')) {
    throw permissionDenied(pluginId, 'platform.database.document', `${kind} '${name}' uses reserved system prefix`);
  }
};

interface CollectionAcl {
  /** Plugin owns this collection — full CRUD. */
  ownedBy: 'self';
  /** Resolved storage name (namespaced). */
  storageName: string;
}
interface AccessAcl {
  /** Collection lives in another plugin's namespace. */
  ownedBy: 'other';
  /** Operations granted by the owner export + this plugin's access entry. */
  ops: Set<'read' | 'write'>;
  /** Resolved storage name (namespaced under the owner). */
  storageName: string;
}
type Acl = CollectionAcl | AccessAcl;

/**
 * Compile the plugin's database permissions into a lookup table once at
 * wrap time — every per-call check is then an O(1) map lookup instead of
 * a linear scan over the permission spec.
 */
function formatStorageName(
  owner: string,
  collection: string,
  scope?: ExecutionScope,
): string {
  if (scope) {
    const digest = createHash('sha256')
      .update(`${scope.tenantId}\0${scope.projectId}\0${owner}\0${collection}`)
      .digest('hex')
      .slice(0, 32);
    return `s_${digest}`;
  }
  const ownerToken = /^[a-zA-Z0-9]+$/.test(owner) ? owner : encodeSqlIdentifierToken(owner);
  const safeOwner = /^\d/.test(ownerToken) ? `p_${ownerToken}` : ownerToken;
  return `${safeOwner}${NAMESPACE_SEPARATOR}${collection}`;
}

function compileDocumentAcl(
  pluginId: string,
  perm: NonNullable<NonNullable<PermissionSpec['platform']>['database']>['document'],
  scope?: ExecutionScope,
): { acl: Map<string, Acl>; allowDDL: boolean } {
  const acl = new Map<string, Acl>();
  for (const own of perm?.owns ?? []) {
    validateName(pluginId, 'collection', own);
    if (acl.has(own)) {
      throw permissionDenied(pluginId, 'platform.database.document', `Collection '${own}' declared twice in owns for plugin '${pluginId}'`);
    }
    acl.set(own, { ownedBy: 'self', storageName: formatStorageName(pluginId, own, scope) });
  }
  for (const grant of perm?.access ?? []) {
    validateName(pluginId, 'collection', grant.collection);
    validateName(pluginId, 'collection', grant.owner);
    if (acl.has(grant.collection)) {
      // The plugin already owns this name — own > access. A grant on an owned
      // name is a misconfiguration and we'd rather make the operator fix it.
      throw permissionDenied(pluginId, 'platform.database.document', `Collection '${grant.collection}' appears in both owns and access for plugin '${pluginId}'`);
    }
    if (!Array.isArray(grant.ops) || grant.ops.length === 0) {
      throw permissionDenied(pluginId, 'platform.database.document', `access grant for '${grant.collection}' must declare at least one op (read/write)`);
    }
    acl.set(grant.collection, {
      ownedBy: 'other',
      ops: new Set(grant.ops),
      storageName: formatStorageName(grant.owner, grant.collection, scope),
    });
  }
  return { acl, allowDDL: perm?.ddl?.ownCollections === true };
}

type DocOp = 'read' | 'write' | 'ddl';

/**
 * Resolve a plugin-visible collection name to the storage name + verify the
 * requested operation is allowed.
 */
function resolveCollection(
  pluginId: string,
  acl: Map<string, Acl>,
  allowDDL: boolean,
  visibleName: string,
  op: DocOp,
): string {
  const entry = acl.get(visibleName);
  if (!entry) {
    throw permissionDenied(pluginId, `platform.database.document.${op}`, `Plugin '${pluginId}' has no permission for collection '${visibleName}' (not in owns/access)`);
  }
  if (entry.ownedBy === 'self') {
    if (op === 'ddl' && !allowDDL) {
      throw permissionDenied(pluginId, 'platform.database.document.ddl', `Plugin '${pluginId}' lacks ddl.ownCollections — cannot ensureCollection('${visibleName}')`);
    }
    return entry.storageName;
  }
  // Cross-plugin access
  if (op === 'ddl') {
    throw permissionDenied(pluginId, 'platform.database.document.ddl', `Plugin '${pluginId}' cannot run DDL on '${visibleName}': collection is owned by another plugin`);
  }
  if (!entry.ops.has(op)) {
    throw permissionDenied(pluginId, `platform.database.document.${op}`, `Plugin '${pluginId}' lacks '${op}' on '${visibleName}' (granted: ${[...entry.ops].join(',')})`);
  }
  return entry.storageName;
}

/**
 * Wrap `IDocumentDatabase` for one plugin. Every method maps the
 * user-visible collection name to the storage name and enforces the
 * read/write/ddl distinction.
 *
 * Returns a deny-stub when the plugin did not declare
 * `permissions.platform.database.document`.
 */
export function wrapDocumentDatabase(
  raw: IDocumentDatabase,
  pluginId: string,
  permissions: PermissionSpec,
  scope?: ExecutionScope,
  quotaOptions?: DatabaseQuotaOptions,
): IDocumentDatabase {
  const docPerm = permissions.platform?.database?.document;
  if (!docPerm) {
    return createDocumentDenyStub(pluginId);
  }
  const { acl, allowDDL } = compileDocumentAcl(pluginId, docPerm, scope);

  const resolveRead = (c: string): string => resolveCollection(pluginId, acl, allowDDL, c, 'read');
  const resolveWrite = (c: string): string => resolveCollection(pluginId, acl, allowDDL, c, 'write');
  const resolveDdl = (c: string): string => resolveCollection(pluginId, acl, allowDDL, c, 'ddl');

  const billing = quotaOptions?.billing;
  const engine = quotaOptions?.quotaEngine;
  const maxDocBytes = quotaOptions?.maxDocBytes ?? DEFAULT_DOCUMENT_MAX_DOC_BYTES;
  const writeOpsPerMin = quotaOptions?.writeOpsPerMin;
  const activeQuota = Boolean(engine && billing && billing.fundingClass !== 'platform_system');

  const isExempt = (visible: string, resolved: string): boolean =>
    isExemptDocumentCollection(visible) || isExemptDocumentCollection(resolved);

  const checkDocSize = async (visible: string, resolved: string, payload: unknown): Promise<bigint> => {
    const bytes = measureCanonicalJsonBytes(payload);
    if (!isExempt(visible, resolved)) {
      if (engine && billing) {
        await engine.enforceMatchingPerCallLimits({
          billing,
          resource: 'documentDatabase',
          metric: 'documentDatabase.max_doc_bytes',
          value: bytes,
          explicitLimit: maxDocBytes,
          recoveryActions: ['reduce_payload_size', 'request_limit_increase'],
        });
      } else {
        enforceByteLimit({
          resource: 'documentDatabase',
          metric: 'documentDatabase.max_doc_bytes',
          bytes,
          limit: maxDocBytes,
          billing,
        });
      }
    }
    return bytes;
  };

  const runDocWriteQuota = async <T>(
    visible: string,
    resolved: string,
    opsCount: bigint,
    storedDeltaBytes: bigint,
    execute: () => Promise<T>,
  ): Promise<{ result: T; storedReceipt: { receiptId: string; correctionEpoch: number } | null }> => {
    if (!activeQuota || !engine || !billing || isExempt(visible, resolved)) {
      return { result: await execute(), storedReceipt: null };
    }

    await checkDocHardCapabilities(raw, engine, billing);

    if (opsCount > 0n) {
      await engine.enforceMatchingBurstLimits({
        billing,
        resource: 'documentDatabase',
        metric: 'documentDatabase.write_ops_per_min',
        cost: Number(opsCount),
        explicitLimit: writeOpsPerMin,
      });
    }

    const runOps = async (): Promise<T> => {
      if (opsCount <= 0n) {
        return execute();
      }
      const opsRes = await runWithQuotaReservation({
        engine,
        billing,
        resource: 'documentDatabase',
        metric: 'documentDatabase.write_ops',
        requestedHoldFemto: opsCount,
        execute,
      });
      return opsRes.result;
    };

    if (storedDeltaBytes > 0n) {
      const { result, receipt } = await runWithQuotaReservation({
        engine,
        billing,
        resource: 'documentDatabase',
        metric: 'documentDatabase.stored_bytes',
        requestedHoldFemto: storedDeltaBytes,
        execute: runOps,
      });
      return { result, storedReceipt: receipt };
    }

    return { result: await runOps(), storedReceipt: null };
  };

  // Every async method is declared with the `async` keyword so a sync
  // `PermissionError` from resolve*() is converted into a rejected Promise,
  // matching the contract callers rely on (`await db.find(...)`).
  const wrap: IDocumentDatabase = {
    async find<T extends BaseDocument, P = T>(c: string, f: DocumentFilter<T>, o?: FindOptions & ProjectOpts<T, P> & SignalOpts): Promise<P[]> {
      return raw.find<T, P>(resolveRead(c), f, o);
    },
    // findStream stays a generator — the resolve check happens up-front but
    // any sync throw inside the generator body is delivered on the first
    // `.next()` call (i.e. when the consumer starts iterating), which is
    // what `for await` callers expect.
    findStream<T extends BaseDocument, P = T>(
      c: string,
      f: DocumentFilter<T>,
      o?: FindOptions & ProjectOpts<T, P> & SignalOpts & { batchSize?: number },
    ): AsyncIterable<P> {
      const resolved = resolveRead(c);
      return raw.findStream<T, P>(resolved, f, o);
    },
    async findById<T extends BaseDocument>(c: string, id: string, o?: SignalOpts): Promise<T | null> {
      return raw.findById<T>(resolveRead(c), id, o);
    },
    async count<T extends BaseDocument>(c: string, f: DocumentFilter<T>, o?: SignalOpts): Promise<number> {
      return raw.count<T>(resolveRead(c), f, o);
    },

    async insertOne<T extends BaseDocument>(c: string, doc: Omit<T, 'id' | 'createdAt' | 'updatedAt'>, o?: SignalOpts): Promise<T> {
      const resolved = resolveWrite(c);
      const bytes = await checkDocSize(c, resolved, doc);
      if (!activeQuota || !engine || !billing || isExempt(c, resolved)) {
        return raw.insertOne<T>(resolved, doc, o);
      }
      await checkDocHardCapabilities(raw, engine, billing);
      await engine.enforceMatchingBurstLimits({
        billing,
        resource: 'documentDatabase',
        metric: 'documentDatabase.write_ops_per_min',
        cost: 1,
        explicitLimit: writeOpsPerMin,
      });
      const sameDb = isSameEngineDocs(engine, raw);
      if (sameDb) {
        await engine.ensureCollections();
        return raw.transaction(async (innerTx) => {
          await engine.admitFlowInTx(innerTx, {
            billing,
            resource: 'documentDatabase',
            metric: 'documentDatabase.write_ops',
            amountCanonical: 1n,
          });
          const inserted = await innerTx.insertOne<T>(resolved, doc, o);
          if (inserted?.id) {
            await engine.applyGaugeObjectWrite({
              billing,
              resource: 'documentDatabase',
              metric: 'documentDatabase.stored_bytes',
              objectKey: `${resolved}\0${inserted.id}`,
              newSizeCanonical: bytes,
              tx: innerTx,
            });
          }
          return inserted;
        });
      }
      const { result } = await runWithQuotaReservation({
        engine,
        billing,
        resource: 'documentDatabase',
        metric: 'documentDatabase.write_ops',
        requestedHoldFemto: 1n,
        execute: () => raw.insertOne<T>(resolved, doc, o),
      });
      if (result?.id) {
        try {
          await engine.applyGaugeObjectWrite({
            billing,
            resource: 'documentDatabase',
            metric: 'documentDatabase.stored_bytes',
            objectKey: `${resolved}\0${result.id}`,
            newSizeCanonical: bytes,
          });
        } catch (err) {
          await raw.deleteById(resolved, result.id, o).catch(() => {});
          throw err;
        }
      }
      return result;
    },
    async insertMany<T extends BaseDocument>(c: string, docs: Array<Omit<T, 'id' | 'createdAt' | 'updatedAt'>>, o?: SignalOpts): Promise<T[]> {
      const resolved = resolveWrite(c);
      const docBytes: bigint[] = [];
      let totalBytes = 0n;
      for (const doc of docs) {
        const b = await checkDocSize(c, resolved, doc);
        docBytes.push(b);
        totalBytes += b;
      }
      if (docs.length === 0) {
        return raw.insertMany<T>(resolved, docs, o);
      }
      if (!activeQuota || !engine || !billing || isExempt(c, resolved)) {
        return raw.insertMany<T>(resolved, docs, o);
      }
      await checkDocHardCapabilities(raw, engine, billing);
      const sameDb = isSameEngineDocs(engine, raw);
      if (sameDb) {
        await engine.enforceMatchingBurstLimits({
          billing,
          resource: 'documentDatabase',
          metric: 'documentDatabase.write_ops_per_min',
          cost: docs.length,
          explicitLimit: writeOpsPerMin,
        });
        await engine.ensureCollections();
        return raw.transaction(async (innerTx) => {
          await engine.admitFlowInTx(innerTx, {
            billing,
            resource: 'documentDatabase',
            metric: 'documentDatabase.write_ops',
            amountCanonical: BigInt(docs.length),
          });
          const inserted = await innerTx.insertMany<T>(resolved, docs, o);
          for (let i = 0; i < inserted.length; i += 1) {
            const d = inserted[i]!;
            if (d?.id) {
              await engine.applyGaugeObjectWrite({
                billing,
                resource: 'documentDatabase',
                metric: 'documentDatabase.stored_bytes',
                objectKey: `${resolved}\0${d.id}`,
                newSizeCanonical: docBytes[i] ?? 0n,
                tx: innerTx,
              });
            }
          }
          return inserted;
        });
      }
      const { result } = await runDocWriteQuota(
        c,
        resolved,
        BigInt(docs.length),
        0n,
        () => raw.insertMany<T>(resolved, docs, o),
      );
      const recordedIds: string[] = [];
      try {
        for (let i = 0; i < result.length; i += 1) {
          const d = result[i]!;
          if (d?.id) {
            await engine.applyGaugeObjectWrite({
              billing,
              resource: 'documentDatabase',
              metric: 'documentDatabase.stored_bytes',
              objectKey: `${resolved}\0${d.id}`,
              newSizeCanonical: docBytes[i] ?? 0n,
            });
            recordedIds.push(d.id);
          }
        }
      } catch (err) {
        for (const id of result.map((d) => d.id).filter(Boolean)) {
          await raw.deleteById(resolved, id, o).catch(() => {});
        }
        for (const id of recordedIds) {
          await engine.creditGaugeObjectDelete({
            installationId: billing.installationId,
            tenantId: billing.tenantId,
            projectId: billing.projectId,
            resource: 'documentDatabase',
            metric: 'documentDatabase.stored_bytes',
            objectKey: `${resolved}\0${id}`,
            reason: 'doc_insert_many_rollback',
          }).catch(() => {});
        }
        throw err;
      }
      return result;
    },
    async updateOne<T extends BaseDocument>(c: string, f: DocumentFilter<T>, u: DocumentUpdate<T>, o?: SignalOpts & { upsert?: boolean }): Promise<T | null> {
      const resolved = resolveWrite(c);
      const updateBytes = await checkDocSize(c, resolved, u);
      if (!activeQuota || !engine || !billing || isExempt(c, resolved)) {
        return raw.updateOne<T>(resolved, f, u, o);
      }
      await checkDocHardCapabilities(raw, engine, billing);
      const existingRows = await raw.find<T>(resolved, f, { limit: 1, ...(o?.signal ? { signal: o.signal } : {}) });
      const existing = existingRows[0] ?? null;
      if (existing) {
        const mergedPreview = { ...existing, ...(u.$set ?? {}) };
        await checkDocSize(c, resolved, mergedPreview);
      }
      const prevBytes = existing ? measureCanonicalJsonBytes(existing) : 0n;
      const projectedBytes = existing
        ? measureCanonicalJsonBytes({ ...existing, ...(u.$set ?? {}) })
        : updateBytes;
      const sameDb = isSameEngineDocs(engine, raw);
      if (sameDb && existing?.id) {
        await engine.ensureCollections();
        await engine.enforceMatchingBurstLimits({
          billing,
          resource: 'documentDatabase',
          metric: 'documentDatabase.write_ops_per_min',
          cost: 1,
          explicitLimit: writeOpsPerMin,
        });
        return raw.transaction(async (innerTx) => {
          await engine.admitFlowInTx(innerTx, {
            billing,
            resource: 'documentDatabase',
            metric: 'documentDatabase.write_ops',
            amountCanonical: 1n,
          });
          await engine.applyGaugeObjectWrite({
            billing,
            resource: 'documentDatabase',
            metric: 'documentDatabase.stored_bytes',
            objectKey: `${resolved}\0${existing.id}`,
            newSizeCanonical: projectedBytes,
            tx: innerTx,
          });
          const updated = await innerTx.updateOne<T>(resolved, f, u, o);
          if (updated?.id) {
            const actualBytes = measureCanonicalJsonBytes(updated);
            if (actualBytes !== projectedBytes) {
              await engine.applyGaugeObjectWrite({
                billing,
                resource: 'documentDatabase',
                metric: 'documentDatabase.stored_bytes',
                objectKey: `${resolved}\0${updated.id}`,
                newSizeCanonical: actualBytes,
                tx: innerTx,
              });
            }
          }
          return updated;
        });
      }
      if (existing?.id) {
        const preGauge = await engine.applyGaugeObjectWrite({
          billing,
          resource: 'documentDatabase',
          metric: 'documentDatabase.stored_bytes',
          objectKey: `${resolved}\0${existing.id}`,
          newSizeCanonical: projectedBytes,
        });
        try {
          const { result } = await runDocWriteQuota(
            c,
            resolved,
            1n,
            0n,
            () => raw.updateOne<T>(resolved, f, u, o),
          );
          const writeCommitted = Boolean(result?.id);
          if (result?.id) {
            const actualBytes = measureCanonicalJsonBytes(result);
            if (actualBytes !== projectedBytes || result.id !== existing.id) {
              try {
                await engine.applyGaugeObjectWrite({
                  billing,
                  resource: 'documentDatabase',
                  metric: 'documentDatabase.stored_bytes',
                  objectKey: `${resolved}\0${result.id}`,
                  newSizeCanonical: actualBytes,
                });
              } catch (gaugeErr) {
                if (writeCommitted) {
                  if (result.id !== existing.id) {
                    await raw.deleteById(resolved, result.id, o).catch(() => {});
                  }
                  await raw
                    .updateById(resolved, existing.id, { $set: existing } as DocumentUpdate<T>, o)
                    .catch(() => {});
                }
                if (preGauge.deltaCanonical !== 0n) {
                  await engine.applyGaugeObjectWrite({
                    billing,
                    resource: 'documentDatabase',
                    metric: 'documentDatabase.stored_bytes',
                    objectKey: `${resolved}\0${existing.id}`,
                    newSizeCanonical: prevBytes,
                  }).catch(() => {});
                }
                throw gaugeErr;
              }
            }
          } else if (preGauge.deltaCanonical !== 0n) {
            await engine.applyGaugeObjectWrite({
              billing,
              resource: 'documentDatabase',
              metric: 'documentDatabase.stored_bytes',
              objectKey: `${resolved}\0${existing.id}`,
              newSizeCanonical: prevBytes,
            }).catch(() => {});
          }
          return result;
        } catch (err) {
          if (preGauge.deltaCanonical !== 0n) {
            await engine.applyGaugeObjectWrite({
              billing,
              resource: 'documentDatabase',
              metric: 'documentDatabase.stored_bytes',
              objectKey: `${resolved}\0${existing.id}`,
              newSizeCanonical: prevBytes,
            }).catch(() => {});
          }
          throw err;
        }
      }
      const { result } = await runDocWriteQuota(
        c,
        resolved,
        1n,
        0n,
        () => raw.updateOne<T>(resolved, f, u, o),
      );
      if (result?.id) {
        try {
          await engine.applyGaugeObjectWrite({
            billing,
            resource: 'documentDatabase',
            metric: 'documentDatabase.stored_bytes',
            objectKey: `${resolved}\0${result.id}`,
            newSizeCanonical: measureCanonicalJsonBytes(result),
          });
        } catch (err) {
          await raw.deleteById(resolved, result.id, o).catch(() => {});
          throw err;
        }
      }
      return result;
    },
    async updateMany<T extends BaseDocument>(c: string, f: DocumentFilter<T>, u: DocumentUpdate<T>, o?: SignalOpts): Promise<number> {
      const resolved = resolveWrite(c);
      const updateBytes = await checkDocSize(c, resolved, u);
      const { result } = await runDocWriteQuota(
        c,
        resolved,
        1n,
        updateBytes,
        () => raw.updateMany<T>(resolved, f, u, o),
      );
      return result;
    },
    async updateById<T extends BaseDocument>(c: string, id: string, u: DocumentUpdate<T>, o?: SignalOpts): Promise<T | null> {
      const resolved = resolveWrite(c);
      const updateBytes = await checkDocSize(c, resolved, u);
      if (!activeQuota || !engine || !billing || isExempt(c, resolved)) {
        return raw.updateById<T>(resolved, id, u, o);
      }
      await checkDocHardCapabilities(raw, engine, billing);
      const existing = await raw.findById<T>(resolved, id, o);
      const nextBytes = existing
        ? measureCanonicalJsonBytes({ ...existing, ...(u.$set ?? {}) })
        : updateBytes;
      const prevBytes = existing ? measureCanonicalJsonBytes(existing) : 0n;
      const sameDb = isSameEngineDocs(engine, raw);
      if (sameDb) {
        await engine.ensureCollections();
        return raw.transaction(async (innerTx) => {
          await engine.admitFlowInTx(innerTx, {
            billing,
            resource: 'documentDatabase',
            metric: 'documentDatabase.write_ops',
            amountCanonical: 1n,
          });
          await engine.applyGaugeObjectWrite({
            billing,
            resource: 'documentDatabase',
            metric: 'documentDatabase.stored_bytes',
            objectKey: `${resolved}\0${id}`,
            newSizeCanonical: nextBytes,
            tx: innerTx,
          });
          return innerTx.updateById<T>(resolved, id, u, o);
        });
      }
      const gaugeRes = await engine.applyGaugeObjectWrite({
        billing,
        resource: 'documentDatabase',
        metric: 'documentDatabase.stored_bytes',
        objectKey: `${resolved}\0${id}`,
        newSizeCanonical: nextBytes,
      });
      try {
        const { result } = await runDocWriteQuota(
          c,
          resolved,
          1n,
          0n,
          () => raw.updateById<T>(resolved, id, u, o),
        );
        return result;
      } catch (err) {
        if (gaugeRes.deltaCanonical !== 0n) {
          await engine.applyGaugeObjectWrite({
            billing,
            resource: 'documentDatabase',
            metric: 'documentDatabase.stored_bytes',
            objectKey: `${resolved}\0${id}`,
            newSizeCanonical: prevBytes,
          }).catch(() => {});
        }
        throw err;
      }
    },
    async deleteMany<T extends BaseDocument>(c: string, f: DocumentFilter<T>, o?: SignalOpts): Promise<number> {
      const resolved = resolveWrite(c);
      let idsToCredit: string[] = [];
      if (activeQuota && !isExempt(c, resolved)) {
        const matched = await raw.find<T>(resolved, f, o);
        idsToCredit = matched.map((d) => d.id);
      }
      // NEVER block deleteMany!
      const deleted = await raw.deleteMany<T>(resolved, f, o);
      if (activeQuota && engine && billing && idsToCredit.length > 0) {
        for (const id of idsToCredit) {
          await engine.creditGaugeObjectDelete({
            installationId: billing.installationId,
            tenantId: billing.tenantId,
            projectId: billing.projectId,
            resource: 'documentDatabase',
            metric: 'documentDatabase.stored_bytes',
            objectKey: `${resolved}\0${id}`,
            reason: 'doc_delete_many',
          });
        }
      }
      return deleted;
    },
    async deleteById(c: string, id: string, o?: SignalOpts): Promise<boolean> {
      const resolved = resolveWrite(c);
      // NEVER block deleteById!
      const deleted = await raw.deleteById(resolved, id, o);
      if (deleted && activeQuota && engine && billing && !isExempt(c, resolved)) {
        await engine.creditGaugeObjectDelete({
          installationId: billing.installationId,
          tenantId: billing.tenantId,
          projectId: billing.projectId,
          resource: 'documentDatabase',
          metric: 'documentDatabase.stored_bytes',
          objectKey: `${resolved}\0${id}`,
          reason: 'doc_delete_by_id',
        });
      }
      return deleted;
    },
    async bulkWrite<T extends BaseDocument>(c: string, ops: Array<BulkOp<T>>, o?: SignalOpts): Promise<BulkResult> {
      // Every op in the batch is implicitly write on the same collection.
      const resolved = resolveWrite(c);
      let totalBytes = 0n;
      for (const op of ops) {
        if (op.type === 'insert') {
          totalBytes += await checkDocSize(c, resolved, op.doc);
        } else if (op.type === 'update') {
          totalBytes += await checkDocSize(c, resolved, op.update);
        }
      }
      if (ops.length === 0) {
        return raw.bulkWrite<T>(resolved, ops, o);
      }
      const { result } = await runDocWriteQuota(
        c,
        resolved,
        BigInt(ops.length),
        totalBytes,
        () => raw.bulkWrite<T>(resolved, ops, o),
      );
      return result;
    },

    async transaction<R>(fn: (tx: IDocumentTransaction) => Promise<R>): Promise<R> {
      const sameDb = isSameEngineDocs(engine, raw);
      if (sameDb && activeQuota && engine) {
        // Ensure quota collections exist BEFORE entering raw.transaction so we never nest DDL/tx.
        await engine.ensureCollections();
      }
      return raw.transaction<R>(async (innerTx) =>
        fn(
          makeGovernedTx(innerTx, pluginId, acl, allowDDL, {
            activeQuota,
            billing,
            engine,
            maxDocBytes,
            writeOpsPerMin,
            sameDb,
            isExempt,
            checkDocSize,
            runDocWriteQuota,
          }),
        ),
      );
    },

    async ensureCollection(name: string, opts?: EnsureCollectionOpts) {
      return raw.ensureCollection(resolveDdl(name), opts);
    },

    ping: () => raw.ping(),
    close: async () => {},
  };

  return wrap;
}

interface GovernedTxQuotaContext {
  readonly activeQuota: boolean;
  readonly billing?: BillingContext;
  readonly engine?: QuotaGovernanceEngine;
  readonly maxDocBytes: bigint;
  readonly writeOpsPerMin?: number;
  readonly sameDb: boolean;
  readonly isExempt: (visible: string, resolved: string) => boolean;
  readonly checkDocSize: (visible: string, resolved: string, payload: unknown) => Promise<bigint>;
  readonly runDocWriteQuota: <T>(
    visible: string,
    resolved: string,
    opsCount: bigint,
    storedDeltaBytes: bigint,
    execute: () => Promise<T>,
  ) => Promise<{ result: T; storedReceipt: { receiptId: string; correctionEpoch: number } | null }>;
}

/**
 * Same governance applied inside a transaction. Re-uses the parent's ACL
 * map so a plugin cannot escape its scope by opening a transaction.
 */
function makeGovernedTx(
  raw: IDocumentTransaction,
  pluginId: string,
  acl: Map<string, Acl>,
  allowDDL: boolean,
  q: GovernedTxQuotaContext,
): IDocumentTransaction {
  const resolveRead = (c: string): string => resolveCollection(pluginId, acl, allowDDL, c, 'read');
  const resolveWrite = (c: string): string => resolveCollection(pluginId, acl, allowDDL, c, 'write');

  const execTxWrite = async <T>(
    visible: string,
    resolved: string,
    opsCount: bigint,
    bytes: bigint,
    execute: () => Promise<T>,
    recordGauge?: (result: T) => Promise<void>,
  ): Promise<T> => {
    if (!q.activeQuota || !q.engine || !q.billing || q.isExempt(visible, resolved)) {
      return execute();
    }
    if (q.sameDb) {
      if (opsCount > 0n) {
        await q.engine.enforceMatchingBurstLimits({
          billing: q.billing,
          resource: 'documentDatabase',
          metric: 'documentDatabase.write_ops_per_min',
          cost: Number(opsCount),
          explicitLimit: q.writeOpsPerMin,
        });
      }
      // Enforce flow & gauge INSIDE the active transaction before commit (P1-2).
      // Any KB_QUOTA_EXCEEDED throws and rolls back the entire transaction atomically.
      if (opsCount > 0n) {
        await q.engine.admitFlowInTx(raw, {
          billing: q.billing,
          resource: 'documentDatabase',
          metric: 'documentDatabase.write_ops',
          amountCanonical: opsCount,
        });
      }
      const res = await execute();
      if (recordGauge) {
        await recordGauge(res);
      }
      return res;
    }
    const { result } = await q.runDocWriteQuota(visible, resolved, opsCount, bytes, execute);
    return result;
  };

  return {
    find<T extends BaseDocument, P = T>(c: string, f: DocumentFilter<T>, o?: FindOptions & ProjectOpts<T, P> & SignalOpts): Promise<P[]> {
      return raw.find<T, P>(resolveRead(c), f, o);
    },
    findById<T extends BaseDocument>(c: string, id: string, o?: SignalOpts): Promise<T | null> {
      return raw.findById<T>(resolveRead(c), id, o);
    },
    count<T extends BaseDocument>(c: string, f: DocumentFilter<T>, o?: SignalOpts): Promise<number> {
      return raw.count<T>(resolveRead(c), f, o);
    },
    async insertOne<T extends BaseDocument>(c: string, doc: Omit<T, 'id' | 'createdAt' | 'updatedAt'>, o?: SignalOpts): Promise<T> {
      const resolved = resolveWrite(c);
      const bytes = await q.checkDocSize(c, resolved, doc);
      return execTxWrite(
        c,
        resolved,
        1n,
        bytes,
        () => raw.insertOne<T>(resolved, doc, o),
        async (inserted) => {
          if (q.engine && q.billing && inserted?.id) {
            await q.engine.applyGaugeObjectWrite({
              billing: q.billing,
              resource: 'documentDatabase',
              metric: 'documentDatabase.stored_bytes',
              objectKey: `${resolved}\0${inserted.id}`,
              newSizeCanonical: bytes,
              tx: raw,
            });
          }
        },
      );
    },
    async insertMany<T extends BaseDocument>(c: string, docs: Array<Omit<T, 'id' | 'createdAt' | 'updatedAt'>>, o?: SignalOpts): Promise<T[]> {
      const resolved = resolveWrite(c);
      const docBytes: bigint[] = [];
      let bytes = 0n;
      for (const d of docs) {
        const b = await q.checkDocSize(c, resolved, d);
        docBytes.push(b);
        bytes += b;
      }
      if (docs.length === 0) {
        return raw.insertMany<T>(resolved, docs, o);
      }
      return execTxWrite(
        c,
        resolved,
        BigInt(docs.length),
        bytes,
        () => raw.insertMany<T>(resolved, docs, o),
        async (inserted) => {
          if (q.engine && q.billing) {
            for (let i = 0; i < inserted.length; i += 1) {
              const d = inserted[i]!;
              if (d?.id) {
                await q.engine.applyGaugeObjectWrite({
                  billing: q.billing,
                  resource: 'documentDatabase',
                  metric: 'documentDatabase.stored_bytes',
                  objectKey: `${resolved}\0${d.id}`,
                  newSizeCanonical: docBytes[i] ?? 0n,
                  tx: raw,
                });
              }
            }
          }
        },
      );
    },
    async updateOne<T extends BaseDocument>(c: string, f: DocumentFilter<T>, u: DocumentUpdate<T>, o?: SignalOpts & { upsert?: boolean }): Promise<T | null> {
      const resolved = resolveWrite(c);
      const bytes = await q.checkDocSize(c, resolved, u);
      return execTxWrite(
        c,
        resolved,
        1n,
        bytes,
        () => raw.updateOne<T>(resolved, f, u, o),
        async (updated) => {
          if (q.engine && q.billing && updated?.id) {
            await q.engine.applyGaugeObjectWrite({
              billing: q.billing,
              resource: 'documentDatabase',
              metric: 'documentDatabase.stored_bytes',
              objectKey: `${resolved}\0${updated.id}`,
              newSizeCanonical: measureCanonicalJsonBytes(updated),
              tx: raw,
            });
          }
        },
      );
    },
    async updateMany<T extends BaseDocument>(c: string, f: DocumentFilter<T>, u: DocumentUpdate<T>, o?: SignalOpts): Promise<number> {
      const resolved = resolveWrite(c);
      const bytes = await q.checkDocSize(c, resolved, u);
      return execTxWrite(c, resolved, 1n, bytes, () => raw.updateMany<T>(resolved, f, u, o));
    },
    async updateById<T extends BaseDocument>(c: string, id: string, u: DocumentUpdate<T>, o?: SignalOpts): Promise<T | null> {
      const resolved = resolveWrite(c);
      const bytes = await q.checkDocSize(c, resolved, u);
      return execTxWrite(
        c,
        resolved,
        1n,
        bytes,
        () => raw.updateById<T>(resolved, id, u, o),
        async (updated) => {
          if (q.engine && q.billing && updated?.id) {
            await q.engine.applyGaugeObjectWrite({
              billing: q.billing,
              resource: 'documentDatabase',
              metric: 'documentDatabase.stored_bytes',
              objectKey: `${resolved}\0${updated.id}`,
              newSizeCanonical: measureCanonicalJsonBytes(updated),
              tx: raw,
            });
          }
        },
      );
    },
    async deleteMany<T extends BaseDocument>(c: string, f: DocumentFilter<T>, o?: SignalOpts): Promise<number> {
      const resolved = resolveWrite(c);
      let idsToCredit: string[] = [];
      if (q.sameDb && q.activeQuota && !q.isExempt(c, resolved)) {
        const matched = await raw.find<T>(resolved, f, o);
        idsToCredit = matched.map((d) => d.id);
      }
      const deleted = await raw.deleteMany<T>(resolved, f, o);
      if (q.sameDb && q.activeQuota && q.engine && q.billing && idsToCredit.length > 0) {
        for (const id of idsToCredit) {
          await q.engine.creditGaugeObjectDelete({
            installationId: q.billing.installationId,
            tenantId: q.billing.tenantId,
            projectId: q.billing.projectId,
            resource: 'documentDatabase',
            metric: 'documentDatabase.stored_bytes',
            objectKey: `${resolved}\0${id}`,
            reason: 'doc_tx_delete_many',
            tx: raw,
          });
        }
      }
      return deleted;
    },
    async deleteById(c: string, id: string, o?: SignalOpts): Promise<boolean> {
      const resolved = resolveWrite(c);
      const deleted = await raw.deleteById(resolved, id, o);
      if (deleted && q.sameDb && q.activeQuota && q.engine && q.billing && !q.isExempt(c, resolved)) {
        await q.engine.creditGaugeObjectDelete({
          installationId: q.billing.installationId,
          tenantId: q.billing.tenantId,
          projectId: q.billing.projectId,
          resource: 'documentDatabase',
          metric: 'documentDatabase.stored_bytes',
          objectKey: `${resolved}\0${id}`,
          reason: 'doc_tx_delete_by_id',
          tx: raw,
        });
      }
      return deleted;
    },
  };
}

/**
 * Wrap `IKVStore` for one plugin. Keys are transparently prefixed with
 * `<pluginId>:`. `scan` strips the prefix back off so the plugin sees the
 * keys it actually wrote. Cross-plugin access is not supported.
 *
 * Returns a deny-stub if `permissions.platform.database.kvStore` is absent.
 */
export function wrapKVStore(
  raw: IKVStore,
  pluginId: string,
  permissions: PermissionSpec,
  scope?: ExecutionScope,
  quotaOptions?: DatabaseQuotaOptions,
): IKVStore {
  const kvPerm = permissions.platform?.database?.kvStore;
  if (!kvPerm) {
    return createKVDenyStub(pluginId);
  }
  const ns = scope
    ? `v1/t:${encodeScopeSegment(scope.tenantId)}/p:${encodeScopeSegment(scope.projectId)}/pl:${encodeScopeSegment(pluginId)}/`
    : `${pluginId}${KV_NAMESPACE_SEPARATOR}`;
  const validateKey = (k: string): void => {
    if (!k || typeof k !== 'string') {
      throw permissionDenied(pluginId, 'platform.database.kvStore', 'KV key must be a non-empty string');
    }
    if (isExemptKVKey(k)) {
      throw permissionDenied(pluginId, 'platform.database.kvStore', `KV key '${k}' uses a reserved prefix`);
    }
  };
  const prefix = (k: string): string => { validateKey(k); return ns + k; };
  const strip = (k: string): string => k.slice(ns.length);

  const billing = quotaOptions?.billing;
  const engine = quotaOptions?.quotaEngine;
  const maxValueBytes = quotaOptions?.maxValueBytes ?? DEFAULT_KV_MAX_VALUE_BYTES;
  const writeOpsPerMin = quotaOptions?.writeOpsPerMin;
  const activeQuota = Boolean(engine && billing && billing.fundingClass !== 'platform_system');

  const checkValueSize = async (rawKey: string, physical: string, value: unknown): Promise<bigint> => {
    const bytes = measureCanonicalJsonBytes(value);
    if (!isExemptKVKey(rawKey) && !isExemptKVKey(physical)) {
      if (engine && billing) {
        await engine.enforceMatchingPerCallLimits({
          billing,
          resource: 'kvStore',
          metric: 'kvStore.max_value_bytes',
          value: bytes,
          explicitLimit: maxValueBytes,
          recoveryActions: ['reduce_payload_size', 'request_limit_increase'],
        });
      } else {
        enforceByteLimit({
          resource: 'kvStore',
          metric: 'kvStore.max_value_bytes',
          bytes,
          limit: maxValueBytes,
          billing,
        });
      }
    }
    return bytes;
  };

  const runKvOps = async <T>(opsCount: bigint, execute: () => Promise<T>): Promise<T> => {
    if (!activeQuota || !engine || !billing || opsCount <= 0n) {
      return execute();
    }
    await engine.enforceMatchingBurstLimits({
      billing,
      resource: 'kvStore',
      metric: 'kvStore.write_ops_per_min',
      cost: Number(opsCount),
      explicitLimit: writeOpsPerMin,
    });
    const opsRes = await runWithQuotaReservation({
      engine,
      billing,
      resource: 'kvStore',
      metric: 'kvStore.write_ops',
      requestedHoldFemto: opsCount,
      execute,
    });
    return opsRes.result;
  };

  // Async wrappers convert sync `validateKey` throws into rejected promises,
  // matching the IKVStore contract (callers `await` every operation).
  return {
    get: async <T = unknown>(k: string, o?: SignalOpts) => raw.get<T>(prefix(k), o),
    getMany: async <T = unknown>(keys: string[], o?: SignalOpts) =>
      raw.getMany<T>(keys.map(prefix), o),
    set: async <T = unknown>(k: string, v: T, o?: SetOpts) => {
      const physical = prefix(k);
      const newBytes = await checkValueSize(k, physical, v);
      if (!activeQuota || !engine || !billing || isExemptKVKey(k) || isExemptKVKey(physical)) {
        return raw.set<T>(physical, v, o);
      }
      await checkKvHardCapabilities(raw, engine, billing);
      const prev = await raw.get(physical, o);
      const prevBytes = prev !== null && prev !== undefined ? measureCanonicalJsonBytes(prev) : 0n;
      const gaugeRes = await engine.applyGaugeObjectWrite({
        billing,
        resource: 'kvStore',
        metric: 'kvStore.stored_bytes',
        objectKey: physical,
        newSizeCanonical: newBytes,
      });
      try {
        const applied = await runKvOps(1n, () => raw.set<T>(physical, v, o));
        if (!applied && gaugeRes.deltaCanonical !== 0n) {
          await engine.applyGaugeObjectWrite({
            billing,
            resource: 'kvStore',
            metric: 'kvStore.stored_bytes',
            objectKey: physical,
            newSizeCanonical: prevBytes,
          }).catch(() => {});
        }
        return applied;
      } catch (err) {
        if (gaugeRes.deltaCanonical !== 0n) {
          await engine.applyGaugeObjectWrite({
            billing,
            resource: 'kvStore',
            metric: 'kvStore.stored_bytes',
            objectKey: physical,
            newSizeCanonical: prevBytes,
          }).catch(() => {});
        }
        throw err;
      }
    },
    setMany: async <T = unknown>(entries: Array<{ key: string; value: T; ttlMs?: number }>, o?: SignalOpts) => {
      const prefixedEntries = await Promise.all(
        entries.map(async (e) => {
          const physical = prefix(e.key);
          const bytes = await checkValueSize(e.key, physical, e.value);
          return { ...e, physical, bytes };
        }),
      );
      if (prefixedEntries.length === 0) {
        return raw.setMany<T>([], o);
      }
      if (!activeQuota || !engine || !billing) {
        return raw.setMany<T>(
          prefixedEntries.map(({ key: _k, physical, value, ttlMs }) => ({
            key: physical,
            value,
            ...(ttlMs !== undefined ? { ttlMs } : {}),
          })),
          o,
        );
      }
      await checkKvHardCapabilities(raw, engine, billing);
      const prevValues = await raw.getMany(prefixedEntries.map((e) => e.physical), o);
      const appliedRollback: Array<{ physical: string; prevBytes: bigint }> = [];
      try {
        for (let i = 0; i < prefixedEntries.length; i += 1) {
          const e = prefixedEntries[i]!;
          const prev = prevValues[i];
          const prevBytes = prev !== null && prev !== undefined ? measureCanonicalJsonBytes(prev) : 0n;
          const res = await engine.applyGaugeObjectWrite({
            billing,
            resource: 'kvStore',
            metric: 'kvStore.stored_bytes',
            objectKey: e.physical,
            newSizeCanonical: e.bytes,
          });
          if (res.deltaCanonical !== 0n) {
            appliedRollback.push({ physical: e.physical, prevBytes });
          }
        }
        await runKvOps(BigInt(prefixedEntries.length), () =>
          raw.setMany<T>(
            prefixedEntries.map(({ physical, value, ttlMs }) => ({
              key: physical,
              value,
              ...(ttlMs !== undefined ? { ttlMs } : {}),
            })),
            o,
          ),
        );
      } catch (err) {
        for (const item of appliedRollback) {
          await engine.applyGaugeObjectWrite({
            billing,
            resource: 'kvStore',
            metric: 'kvStore.stored_bytes',
            objectKey: item.physical,
            newSizeCanonical: item.prevBytes,
          }).catch(() => {});
        }
        throw err;
      }
    },
    setIfNotExists: async <T = unknown>(k: string, v: T, o?: { ttlMs?: number } & SignalOpts) => {
      const physical = prefix(k);
      const newBytes = await checkValueSize(k, physical, v);
      if (!activeQuota || !engine || !billing || isExemptKVKey(k) || isExemptKVKey(physical)) {
        return raw.setIfNotExists<T>(physical, v, o);
      }
      await checkKvHardCapabilities(raw, engine, billing);
      const existing = await raw.exists(physical, o);
      if (existing) {
        // Failed setIfNotExists still counts +1 write_op and 0 gauge!
        return runKvOps(1n, () => raw.setIfNotExists<T>(physical, v, o));
      }
      const gaugeRes = await engine.applyGaugeObjectWrite({
        billing,
        resource: 'kvStore',
        metric: 'kvStore.stored_bytes',
        objectKey: physical,
        newSizeCanonical: newBytes,
      });
      try {
        const created = await runKvOps(1n, () => raw.setIfNotExists<T>(physical, v, o));
        if (!created && gaugeRes.deltaCanonical > 0n) {
          await engine.creditGaugeObjectDelete({
            installationId: billing.installationId,
            tenantId: billing.tenantId,
            projectId: billing.projectId,
            resource: 'kvStore',
            metric: 'kvStore.stored_bytes',
            objectKey: physical,
            reason: 'kv_set_if_not_exists_raced',
          }).catch(() => {});
        }
        return created;
      } catch (err) {
        if (gaugeRes.deltaCanonical > 0n) {
          await engine.creditGaugeObjectDelete({
            installationId: billing.installationId,
            tenantId: billing.tenantId,
            projectId: billing.projectId,
            resource: 'kvStore',
            metric: 'kvStore.stored_bytes',
            objectKey: physical,
            reason: 'kv_set_if_not_exists_rollback',
          }).catch(() => {});
        }
        throw err;
      }
    },
    delete: async (k: string, o?: SignalOpts) => {
      const physical = prefix(k);
      // NEVER block delete on kvStore!
      const deleted = await raw.delete(physical, o);
      if (deleted && activeQuota && engine && billing && !isExemptKVKey(k) && !isExemptKVKey(physical)) {
        await engine.creditGaugeObjectDelete({
          installationId: billing.installationId,
          tenantId: billing.tenantId,
          projectId: billing.projectId,
          resource: 'kvStore',
          metric: 'kvStore.stored_bytes',
          objectKey: physical,
          reason: 'kv_delete',
        });
      }
      return deleted;
    },
    exists: async (k: string, o?: SignalOpts) => raw.exists(prefix(k), o),
    cas: async <T = unknown>(k: string, expected: T, next: T, o?: { ttlMs?: number } & SignalOpts) => {
      const physical = prefix(k);
      const nextBytes = await checkValueSize(k, physical, next);
      if (!activeQuota || !engine || !billing || isExemptKVKey(k) || isExemptKVKey(physical)) {
        return raw.cas<T>(physical, expected, next, o);
      }
      await checkKvHardCapabilities(raw, engine, billing);
      // write_ops ALWAYS counts +1 even when CAS fails!
      const swapped = await runKvOps(1n, () => raw.cas<T>(physical, expected, next, o));
      if (swapped) {
        await engine.applyGaugeObjectWrite({
          billing,
          resource: 'kvStore',
          metric: 'kvStore.stored_bytes',
          objectKey: physical,
          newSizeCanonical: nextBytes,
        });
      }
      return swapped;
    },
    incr: async (k: string, delta?: number, o?: { ttlMs?: number } & SignalOpts) => {
      const physical = prefix(k);
      if (!activeQuota || !engine || !billing || isExemptKVKey(k) || isExemptKVKey(physical)) {
        return raw.incr(physical, delta, o);
      }
      await checkKvHardCapabilities(raw, engine, billing);
      return runKvOps(1n, () => raw.incr(physical, delta, o));
    },
    ttl: async (k: string) => raw.ttl(prefix(k)),
    expire: async (k: string, ms: number) => {
      const physical = prefix(k);
      if (!activeQuota || !engine || !billing || isExemptKVKey(k) || isExemptKVKey(physical)) {
        return raw.expire(physical, ms);
      }
      return runKvOps(1n, () => raw.expire(physical, ms));
    },
    persist: async (k: string) => {
      const physical = prefix(k);
      if (!activeQuota || !engine || !billing || isExemptKVKey(k) || isExemptKVKey(physical)) {
        return raw.persist(physical);
      }
      return runKvOps(1n, () => raw.persist(physical));
    },
    scan: async function* (prefixArg?: string, o?: { batchSize?: number } & SignalOpts) {
      const scanPrefix = prefixArg === undefined ? ns : ns + prefixArg;
      for await (const { key, value } of raw.scan(scanPrefix, o)) {
        if (!key.startsWith(ns)) {continue;}
        yield { key: strip(key), value };
      }
    },
    ping: () => raw.ping(),
    close: async () => {},
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Deny stubs
// ────────────────────────────────────────────────────────────────────────────

/**
 * Build a deny stub whose methods reject (rather than synchronously throw).
 * Adapter callers consistently `await` results, so a sync throw bypasses
 * `.catch` / `expect(...).rejects` and surfaces as an uncaught exception
 * — predictable async rejection keeps error handling uniform.
 */
function createDocumentDenyStub(pluginId: string): IDocumentDatabase {
  const reason = "Document database access denied: plugin did not declare `permissions.platform.database.document`";
  const denyAsync = async (): Promise<never> => { throw permissionDenied(pluginId, 'platform.database.document', reason); };

  const denyIter = async function* (): AsyncIterable<never> { throw permissionDenied(pluginId, 'platform.database.document', reason); };
  return {
    find: denyAsync as never,
    findStream: denyIter as never,
    findById: denyAsync as never,
    count: denyAsync as never,
    insertOne: denyAsync as never,
    insertMany: denyAsync as never,
    updateOne: denyAsync as never,
    updateMany: denyAsync as never,
    updateById: denyAsync as never,
    deleteMany: denyAsync as never,
    deleteById: denyAsync as never,
    bulkWrite: denyAsync as never,
    transaction: denyAsync as never,
    ensureCollection: denyAsync as never,
    // ping/close are safe — health-check loops still need to succeed.
    ping: async () => ({ ok: true, latencyMs: 0 }),
    close: async () => {},
  };
}

function createKVDenyStub(pluginId: string): IKVStore {
  const reason = "KV store access denied: plugin did not declare `permissions.platform.database.kvStore`";
  const denyAsync = async (): Promise<never> => { throw permissionDenied(pluginId, 'platform.database.kvStore', reason); };

  const denyIter = async function* (): AsyncIterable<never> { throw permissionDenied(pluginId, 'platform.database.kvStore', reason); };
  return {
    get: denyAsync as never,
    getMany: denyAsync as never,
    set: denyAsync as never,
    setMany: denyAsync as never,
    setIfNotExists: denyAsync as never,
    delete: denyAsync as never,
    exists: denyAsync as never,
    cas: denyAsync as never,
    incr: denyAsync as never,
    ttl: denyAsync as never,
    expire: denyAsync as never,
    persist: denyAsync as never,
    scan: denyIter as never,
    ping: async () => ({ ok: true, latencyMs: 0 }),
    close: async () => {},
  };
}

// ────────────────────────────────────────────────────────────────────────────
// Install-time validator (cross-plugin grants)
// ────────────────────────────────────────────────────────────────────────────

/**
 * Result of validating a plugin's database grants against the set of
 * installed plugins.
 *
 * `valid: true` means every cross-plugin `access` entry has a matching
 * `exports.collections` declaration on the owner with the requested ops.
 * `valid: false` carries a human-readable list of mismatches.
 */
export interface DatabaseGrantValidation {
  valid: boolean;
  errors: string[];
}

/** Minimal manifest shape the validator needs — keeps it decoupled from full ManifestV3. */
export interface ManifestForGrantValidation {
  id: string;
  permissions?: PermissionSpec;
  exports?: {
    collections?: Array<{
      name: string;
      ops?: Array<'read' | 'write'>;
    }>;
  };
}

/**
 * Validate a candidate plugin's database access grants against the manifests
 * of every plugin currently in the installation set (including itself).
 *
 * Rules enforced:
 *  - Every `access` grant must reference a plugin in `installedPlugins`.
 *  - The referenced plugin must declare a matching `exports.collections`
 *    entry — same `name`, and the export's `ops` must be a superset of the
 *    consumer's requested `ops`.
 *  - The grant's `owner` field must match the manifest id (catches typos
 *    like `auth-svc` vs `auth`).
 *
 * Self-grants (owner = candidate.id) are rejected — use `owns` instead.
 *
 * The validator is pure: it doesn't touch the filesystem or the runtime.
 * Plug it into the install pipeline (kb-create install, marketplace
 * install) to fail-fast before the plugin ever reaches the platform.
 */
export function validateDatabaseGrants(
  candidate: ManifestForGrantValidation,
  installedPlugins: ReadonlyArray<ManifestForGrantValidation>,
): DatabaseGrantValidation {
  const errors: string[] = [];
  const accessGrants = candidate.permissions?.platform?.database?.document?.access ?? [];

  if (accessGrants.length === 0) {
    return { valid: true, errors };
  }

  const byId = new Map<string, ManifestForGrantValidation>();
  for (const m of installedPlugins) {
    byId.set(m.id, m);
  }
  // Ensure the candidate itself participates in the lookup so a self-grant
  // is reported with the right error rather than "owner not installed".
  byId.set(candidate.id, candidate);

  for (const grant of accessGrants) {
    if (grant.owner === candidate.id) {
      errors.push(
        `Plugin '${candidate.id}' grants access on its own collection '${grant.collection}'; use 'owns' instead.`,
      );
      continue;
    }
    const owner = byId.get(grant.owner);
    if (!owner) {
      errors.push(
        `Plugin '${candidate.id}' requests access to '${grant.collection}' from '${grant.owner}', but that plugin is not installed.`,
      );
      continue;
    }
    const exported = (owner.exports?.collections ?? []).find((e) => e.name === grant.collection);
    if (!exported) {
      errors.push(
        `Plugin '${candidate.id}' requests access to '${grant.collection}' from '${grant.owner}', but the owner does not export this collection.`,
      );
      continue;
    }
    // Owner-declared ops default to ['read']. Consumer-requested ops must be a subset.
    const exportedOps = new Set(exported.ops ?? ['read']);
    for (const op of grant.ops) {
      if (!exportedOps.has(op)) {
        errors.push(
          `Plugin '${candidate.id}' requests '${op}' on '${grant.collection}' from '${grant.owner}', but the owner only exports [${[...exportedOps].join(', ')}].`,
        );
      }
    }
  }

  return { valid: errors.length === 0, errors };
}
