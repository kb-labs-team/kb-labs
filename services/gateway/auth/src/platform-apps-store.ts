import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { BaseDocument, IDocumentDatabase } from '@kb-labs/core-platform/adapters';

const COLLECTION = 'platform_apps';
const TOKEN_PREFIX = 'kbl_app_';
const DEFAULT_PROJECT_ID = '_platform';
const PROJECT_ID_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Structural subset of plugin `PermissionSpec` stored with a Platform App.
 * Kept free of a runtime dependency on `@kb-labs/plugin-contracts`; Gateway
 * validates and passes it into `applyPluginGovernance` as `PermissionSpec`.
 */
export type PlatformAppPermissions = {
  platform?: Record<string, unknown>;
  [key: string]: unknown;
};

export interface PlatformAppRecord {
  appId: string;
  name: string;
  tenantId: string;
  projectId: string;
  manifestPermissions: PlatformAppPermissions;
  createdBy: string;
  issuedAt: number;
  expiresAt?: number;
  revokedAt?: number;
}

export interface CreatePlatformAppInput {
  name: string;
  tenantId: string;
  projectId?: string;
  manifestPermissions: PlatformAppPermissions;
  createdBy: string;
  ttlMs?: number;
}

interface PlatformAppDoc extends BaseDocument, PlatformAppRecord {
  tokenHash: string;
}

const hash = (token: string): string => createHash('sha256').update(token).digest('hex');

export function isValidProjectId(projectId: string): boolean {
  return PROJECT_ID_RE.test(projectId) && projectId !== '.' && projectId !== '..';
}

export class PlatformAppsStore {
  private initialised: Promise<void> | null = null;

  constructor(private readonly docs: IDocumentDatabase, private readonly now: () => number = Date.now) {}

  private async ensureSchema(): Promise<void> {
    if (!this.initialised) {
      const pending = this.docs.ensureCollection(COLLECTION, {
        indexes: [
          { path: 'appId', unique: true },
          { path: 'tokenHash', unique: true },
          { path: 'tenantId' },
          { path: 'expiresAt', ttl: 0 },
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

  async create(input: CreatePlatformAppInput): Promise<{ record: PlatformAppRecord; token: string }> {
    const projectId = input.projectId ?? DEFAULT_PROJECT_ID;
    if (!isValidProjectId(projectId)) {
      throw new Error(`Invalid projectId: "${projectId}". Must match ${PROJECT_ID_RE.source}`);
    }
    await this.ensureSchema();
    const now = this.now();
    const token = `${TOKEN_PREFIX}${randomBytes(32).toString('base64url')}`;
    const record: PlatformAppRecord = {
      appId: `app_${randomUUID().replace(/-/g, '').slice(0, 24)}`,
      name: input.name,
      tenantId: input.tenantId,
      projectId,
      manifestPermissions: input.manifestPermissions,
      createdBy: input.createdBy,
      issuedAt: now,
      ...(input.ttlMs === undefined ? {} : { expiresAt: now + input.ttlMs }),
    };
    await this.docs.insertOne<PlatformAppDoc>(COLLECTION, { ...record, tokenHash: hash(token) });
    return { record, token };
  }

  async findActive(token: string): Promise<PlatformAppRecord | null> {
    if (!token.startsWith(TOKEN_PREFIX)) {return null;}
    await this.ensureSchema();
    const [record] = await this.docs.find<PlatformAppDoc>(COLLECTION, { tokenHash: { $eq: hash(token) } }, { limit: 1 });
    if (!record || record.revokedAt !== undefined || (record.expiresAt !== undefined && record.expiresAt <= this.now())) {
      return null;
    }
    const { tokenHash: _hash, ...publicRecord } = record;
    return publicRecord;
  }

  async listByTenant(tenantId: string): Promise<PlatformAppRecord[]> {
    await this.ensureSchema();
    const records = await this.docs.find<PlatformAppDoc>(
      COLLECTION,
      { tenantId: { $eq: tenantId } },
      { sort: { issuedAt: -1 } },
    );
    return records.map(({ tokenHash: _hash, ...record }) => record);
  }

  async getById(appId: string, tenantId: string): Promise<PlatformAppRecord | null> {
    await this.ensureSchema();
    const [record] = await this.docs.find<PlatformAppDoc>(
      COLLECTION,
      { $and: [{ appId: { $eq: appId } }, { tenantId: { $eq: tenantId } }] },
      { limit: 1 },
    );
    if (!record) {return null;}
    const { tokenHash: _hash, ...publicRecord } = record;
    return publicRecord;
  }

  async findActiveById(appId: string, tenantId: string): Promise<PlatformAppRecord | null> {
    const record = await this.getById(appId, tenantId);
    if (!record || record.revokedAt !== undefined || (record.expiresAt !== undefined && record.expiresAt <= this.now())) {
      return null;
    }
    return record;
  }

  async revoke(appId: string, tenantId: string): Promise<boolean> {
    await this.ensureSchema();
    const result = await this.docs.updateMany<PlatformAppDoc>(
      COLLECTION,
      { $and: [{ appId: { $eq: appId } }, { tenantId: { $eq: tenantId } }, { revokedAt: { $exists: false } }] },
      { $set: { revokedAt: this.now() } },
    );
    return result > 0;
  }
}
