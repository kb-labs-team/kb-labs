/**
 * @module @kb-labs/gateway-auth/automation-grants-store
 *
 * Durable project-bound cron and webhook service delegation (`automation_grants`,
 * ADR-0063 §4.5, `S-400.11`, `S-402.7`, `S-403.7`).
 */

import { randomUUID } from 'node:crypto';
import { WILDCARD_PERMISSION } from '@kb-labs/core-contracts';
import type {
  BaseDocument,
  DocumentFilter,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import type { PolicyRevisionsStore } from './policy-revisions-store.js';
import { GatewayAuthError } from './rbac-errors.js';
import { isValidCustomRolePermissionId } from './roles-store.js';
import type { DocumentWriteTarget } from './tx-runner.js';

const COLLECTION = 'automation_grants';

export class AutomationGrantConflictError extends Error {
  readonly code = 'AUTOMATION_GRANT_CONFLICT' as const;
  readonly statusCode = 409 as const;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AutomationGrantConflictError';
  }
}

export type AutomationTriggerKind = 'cron' | 'webhook' | 'event';

export interface AutomationShellGrant {
  allow: string[];
  runtime?: 'sandbox';
}

export interface AutomationGrantRecord {
  grantId: string;
  tenantId: string;
  projectId: string;
  automationId: string;
  trigger: AutomationTriggerKind;
  allowedPluginIds: string[];
  allowedPermissions: string[];
  shell?: AutomationShellGrant;
  configuredByUserId: string;
  revision: number;
  updatedAt: number;
}

interface AutomationGrantDoc extends BaseDocument {
  grantId: string;
  tenantId: string;
  projectId: string;
  automationId: string;
  trigger: AutomationTriggerKind;
  allowedPluginIds: string[];
  allowedPermissions: string[];
  shell?: AutomationShellGrant;
  configuredByUserId: string;
  revision: number;
  recordedUpdatedAt: number;
}

export interface UpsertAutomationGrantInput {
  readonly grantId?: string;
  readonly tenantId: string;
  readonly projectId: string;
  readonly automationId: string;
  readonly trigger: AutomationTriggerKind;
  readonly allowedPluginIds: readonly string[];
  readonly allowedPermissions: readonly string[];
  readonly shell?: {
    readonly allow: readonly string[];
    readonly runtime?: 'sandbox';
  };
  readonly configuredByUserId: string;
}

export interface RestoreAutomationGrantSnapshot {
  readonly projectId: string;
  readonly automationId: string;
  readonly trigger: AutomationTriggerKind;
  readonly allowedPluginIds: readonly string[];
  readonly allowedPermissions: readonly string[];
  readonly shell?: {
    readonly allow: readonly string[];
    readonly runtime?: 'sandbox';
  };
  readonly configuredByUserId: string;
}

export interface AutomationGrantMutationOptions {
  readonly tx?: IDocumentTransaction;
  readonly bumpRevision?: boolean;
}

export interface AutomationGrantsStoreOptions {
  readonly policyRevisions?: PolicyRevisionsStore;
  readonly now?: () => number;
}

function validateGrantPermissions(permissions: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const perm of permissions) {
    if (perm === WILDCARD_PERMISSION || !isValidCustomRolePermissionId(perm)) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Invalid permission "${String(perm)}" in trigger permissions.`,
        { details: { field: 'allowedPermissions' } },
      );
    }
    if (!seen.has(perm)) {
      seen.add(perm);
      out.push(perm);
    }
  }
  return out;
}

function validatePluginIds(pluginIds: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const id of pluginIds) {
    const trimmed = id.trim();
    if (!trimmed || trimmed !== id || trimmed.includes(':')) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Invalid pluginId "${String(id)}" in AutomationGrant.`,
        { details: { field: 'allowedPluginIds' } },
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function validateShellGrant(
  shell: UpsertAutomationGrantInput['shell'],
): AutomationShellGrant | undefined {
  if (shell === undefined) {
    return undefined;
  }
  if (!shell || typeof shell !== 'object' || !Array.isArray(shell.allow)) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      'Invalid shell grant in AutomationGrant: "shell.allow" must be an array of strings.',
      { details: { field: 'shell' } },
    );
  }
  if (shell.runtime !== undefined && shell.runtime !== 'sandbox') {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Invalid shell runtime "${String(shell.runtime)}" in AutomationGrant.`,
      { details: { field: 'shell.runtime' } },
    );
  }
  const allow: string[] = [];
  const seen = new Set<string>();
  for (const entry of shell.allow) {
    if (typeof entry !== 'string') {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'Invalid command entry in AutomationGrant shell.allow.',
        { details: { field: 'shell.allow' } },
      );
    }
    const trimmed = entry.trim();
    if (!trimmed || trimmed === '*') {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Invalid command "${String(entry)}" in AutomationGrant shell.allow.`,
        { details: { field: 'shell.allow' } },
      );
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      allow.push(trimmed);
    }
  }
  return {
    allow,
    ...(shell.runtime !== undefined ? { runtime: shell.runtime } : {}),
  };
}

const docToGrant = (doc: AutomationGrantDoc): AutomationGrantRecord => ({
  grantId: doc.grantId,
  tenantId: doc.tenantId,
  projectId: doc.projectId,
  automationId: doc.automationId,
  trigger: doc.trigger,
  allowedPluginIds: [...doc.allowedPluginIds],
  allowedPermissions: [...doc.allowedPermissions],
  ...(doc.shell
    ? {
        shell: {
          allow: [...doc.shell.allow],
          ...(doc.shell.runtime !== undefined ? { runtime: doc.shell.runtime } : {}),
        },
      }
    : {}),
  configuredByUserId: doc.configuredByUserId,
  revision: doc.revision,
  updatedAt: doc.recordedUpdatedAt,
});

export class AutomationGrantsStore {
  private initialised: Promise<void> | null = null;
  private readonly policyRevisions?: PolicyRevisionsStore;
  private readonly now: () => number;

  constructor(
    private readonly docs: IDocumentDatabase,
    options: AutomationGrantsStoreOptions = {},
  ) {
    this.policyRevisions = options.policyRevisions;
    this.now = options.now ?? Date.now;
  }

  async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = this.docs.ensureCollection(COLLECTION, {
        indexes: [
          { path: ['tenantId', 'grantId'], unique: true },
          { path: ['tenantId', 'projectId', 'automationId', 'trigger'], unique: true },
          { path: ['tenantId', 'projectId'] },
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

  async upsertGrant(
    input: UpsertAutomationGrantInput,
    options: AutomationGrantMutationOptions = {},
  ): Promise<AutomationGrantRecord> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    if (!input.projectId.trim() || !input.automationId.trim()) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'projectId and automationId are required for AutomationGrant.',
      );
    }

    const allowedPluginIds = validatePluginIds(input.allowedPluginIds);
    const allowedPermissions = validateGrantPermissions(input.allowedPermissions);
    const shell = validateShellGrant(input.shell);
    const ts = this.now();
    const store = this.target(options.tx);

    const existing = await this.findByAutomation(
      input.tenantId,
      input.projectId,
      input.automationId,
      input.trigger,
      options.tx,
    );

    let saved: AutomationGrantDoc | null;
    if (existing) {
      saved = await store.updateOne<AutomationGrantDoc>(
        COLLECTION,
        { $and: [{ tenantId: { $eq: input.tenantId } }, { grantId: { $eq: existing.grantId } }] },
        {
          $set: {
            allowedPluginIds,
            allowedPermissions,
            configuredByUserId: input.configuredByUserId,
            recordedUpdatedAt: ts,
            ...(shell !== undefined ? { shell } : {}),
          },
          ...(shell === undefined ? { $unset: { shell: 1 } } : {}),
          $inc: { revision: 1 },
        },
      );
    } else {
      saved = await store.insertOne<AutomationGrantDoc>(COLLECTION, {
        grantId: input.grantId ?? randomUUID(),
        tenantId: input.tenantId,
        projectId: input.projectId.trim(),
        automationId: input.automationId.trim(),
        trigger: input.trigger,
        allowedPluginIds,
        allowedPermissions,
        ...(shell !== undefined ? { shell } : {}),
        configuredByUserId: input.configuredByUserId,
        revision: 1,
        recordedUpdatedAt: ts,
      });
    }

    if (!saved) {
      throw new Error('automation-grants-store: failed to persist AutomationGrant');
    }
    if (options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(input.tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return docToGrant(saved);
  }

  async createGrantOnly(
    input: UpsertAutomationGrantInput,
    options: AutomationGrantMutationOptions = {},
  ): Promise<AutomationGrantRecord> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const projectId = input.projectId.trim();
    const automationId = input.automationId.trim();
    if (!projectId || !automationId) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'projectId and automationId are required for AutomationGrant.',
      );
    }

    const allowedPluginIds = validatePluginIds(input.allowedPluginIds);
    const allowedPermissions = validateGrantPermissions(input.allowedPermissions);
    const shell = validateShellGrant(input.shell);
    const ts = this.now();
    const store = this.target(options.tx);
    const grantId = input.grantId ?? randomUUID();

    const existingByAutomation = await this.findByAutomation(
      input.tenantId,
      projectId,
      automationId,
      input.trigger,
      options.tx,
    );
    if (existingByAutomation) {
      throw new AutomationGrantConflictError(
        `AutomationGrant already exists for automation "${automationId}" (${input.trigger}) in project "${projectId}".`,
      );
    }

    const existingByGrantId = await this.getGrant(input.tenantId, grantId, options.tx);
    if (existingByGrantId) {
      throw new AutomationGrantConflictError(
        `AutomationGrant "${grantId}" already exists in tenant "${input.tenantId}".`,
      );
    }

    let saved: AutomationGrantDoc;
    try {
      saved = await store.insertOne<AutomationGrantDoc>(COLLECTION, {
        grantId,
        tenantId: input.tenantId,
        projectId,
        automationId,
        trigger: input.trigger,
        allowedPluginIds,
        allowedPermissions,
        ...(shell !== undefined ? { shell } : {}),
        configuredByUserId: input.configuredByUserId,
        revision: 1,
        recordedUpdatedAt: ts,
      });
    } catch (err) {
      const isUniqueViolation =
        err instanceof Error &&
        /unique index violation|UNIQUE constraint failed|duplicate key|E11000/i.test(err.message);
      if (isUniqueViolation) {
        throw new AutomationGrantConflictError(
          `AutomationGrant conflict for automation "${automationId}" (${input.trigger}) or grantId "${grantId}".`,
          { cause: err },
        );
      }
      const racedByAutomation = await this.findByAutomation(
        input.tenantId,
        projectId,
        automationId,
        input.trigger,
        options.tx,
      );
      const racedByGrantId = racedByAutomation
        ? null
        : await this.getGrant(input.tenantId, grantId, options.tx);
      if (racedByAutomation || racedByGrantId) {
        throw new AutomationGrantConflictError(
          racedByAutomation
            ? `AutomationGrant already exists for automation "${automationId}" (${input.trigger}) in project "${projectId}".`
            : `AutomationGrant "${grantId}" already exists in tenant "${input.tenantId}".`,
          { cause: err },
        );
      }
      throw err;
    }

    if (options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(input.tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return docToGrant(saved);
  }

  async updateGrantIfRevision(
    tenantId: string,
    grantId: string,
    expectedRevision: number,
    input: UpsertAutomationGrantInput,
    options: AutomationGrantMutationOptions = {},
  ): Promise<AutomationGrantRecord | null> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const projectId = input.projectId.trim();
    const automationId = input.automationId.trim();
    if (!projectId || !automationId) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'projectId and automationId are required for AutomationGrant.',
      );
    }

    const allowedPluginIds = validatePluginIds(input.allowedPluginIds);
    const allowedPermissions = validateGrantPermissions(input.allowedPermissions);
    const shell = validateShellGrant(input.shell);
    const ts = this.now();
    const store = this.target(options.tx);

    const updated = await store.updateOne<AutomationGrantDoc>(
      COLLECTION,
      {
        $and: [
          { tenantId: { $eq: tenantId } },
          { grantId: { $eq: grantId } },
          { revision: { $eq: expectedRevision } },
        ],
      },
      {
        $set: {
          projectId,
          automationId,
          trigger: input.trigger,
          allowedPluginIds,
          allowedPermissions,
          configuredByUserId: input.configuredByUserId,
          recordedUpdatedAt: ts,
          ...(shell !== undefined ? { shell } : {}),
        },
        ...(shell === undefined ? { $unset: { shell: 1 } } : {}),
        $inc: { revision: 1 },
      },
    );
    if (!updated) {
      return null;
    }
    if (options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return docToGrant(updated);
  }

  async getGrant(
    tenantId: string,
    grantId: string,
    tx?: IDocumentTransaction,
  ): Promise<AutomationGrantRecord | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [doc] = await store.find<AutomationGrantDoc>(
      COLLECTION,
      { $and: [{ tenantId: { $eq: tenantId } }, { grantId: { $eq: grantId } }] },
      { limit: 1 },
    );
    return doc ? docToGrant(doc) : null;
  }

  async findByAutomation(
    tenantId: string,
    projectId: string,
    automationId: string,
    trigger?: AutomationTriggerKind,
    tx?: IDocumentTransaction,
  ): Promise<AutomationGrantRecord | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const clauses: DocumentFilter<AutomationGrantDoc>[] = [
      { tenantId: { $eq: tenantId } },
      { projectId: { $eq: projectId } },
      { automationId: { $eq: automationId } },
    ];
    if (trigger !== undefined) {
      clauses.push({ trigger: { $eq: trigger } });
    }
    const [doc] = await store.find<AutomationGrantDoc>(
      COLLECTION,
      { $and: clauses },
      { limit: 1 },
    );
    return doc ? docToGrant(doc) : null;
  }

  async listByProject(
    tenantId: string,
    projectId: string,
    tx?: IDocumentTransaction,
  ): Promise<AutomationGrantRecord[]> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const docs = await store.find<AutomationGrantDoc>(COLLECTION, {
      $and: [{ tenantId: { $eq: tenantId } }, { projectId: { $eq: projectId } }],
    });
    return docs.map(docToGrant);
  }

  async deleteGrant(
    tenantId: string,
    grantId: string,
    options: AutomationGrantMutationOptions = {},
  ): Promise<boolean> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const deleted = await store.deleteMany<AutomationGrantDoc>(COLLECTION, {
      $and: [{ tenantId: { $eq: tenantId } }, { grantId: { $eq: grantId } }],
    });
    if (deleted > 0 && options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return deleted > 0;
  }

  async deleteGrantIfRevision(
    tenantId: string,
    grantId: string,
    expectedRevision: number,
    options: AutomationGrantMutationOptions = {},
  ): Promise<boolean> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const store = this.target(options.tx);
    const deleted = await store.deleteMany<AutomationGrantDoc>(COLLECTION, {
      $and: [
        { tenantId: { $eq: tenantId } },
        { grantId: { $eq: grantId } },
        { revision: { $eq: expectedRevision } },
      ],
    });
    if (deleted > 0 && options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return deleted > 0;
  }

  async restoreGrantIfRevision(
    tenantId: string,
    grantId: string,
    expectedRevision: number,
    snapshot: RestoreAutomationGrantSnapshot,
    options: AutomationGrantMutationOptions = {},
  ): Promise<boolean> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const allowedPluginIds = validatePluginIds(snapshot.allowedPluginIds);
    const allowedPermissions = validateGrantPermissions(snapshot.allowedPermissions);
    const shell = validateShellGrant(snapshot.shell);
    const ts = this.now();
    const store = this.target(options.tx);

    const updated = await store.updateOne<AutomationGrantDoc>(
      COLLECTION,
      {
        $and: [
          { tenantId: { $eq: tenantId } },
          { grantId: { $eq: grantId } },
          { revision: { $eq: expectedRevision } },
        ],
      },
      {
        $set: {
          projectId: snapshot.projectId.trim(),
          automationId: snapshot.automationId.trim(),
          trigger: snapshot.trigger,
          allowedPluginIds,
          allowedPermissions,
          configuredByUserId: snapshot.configuredByUserId,
          recordedUpdatedAt: ts,
          ...(shell !== undefined ? { shell } : {}),
        },
        ...(shell === undefined ? { $unset: { shell: 1 } } : {}),
        $inc: { revision: 1 },
      },
    );
    if (!updated) {
      return false;
    }
    if (options.bumpRevision !== false && this.policyRevisions) {
      await this.policyRevisions.bumpRevision(tenantId, {
        tx: options.tx,
        deferPublish: Boolean(options.tx),
      });
    }
    return true;
  }
}
