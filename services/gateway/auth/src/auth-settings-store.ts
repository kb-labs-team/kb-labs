/**
 * @module @kb-labs/gateway-auth/auth-settings-store
 *
 * Tenant-level authentication provisioning & login UX policy store
 * (`auth_tenant_settings`, S-507.10).
 */

import type {
  BaseDocument,
  IDocumentDatabase,
  IDocumentTransaction,
} from '@kb-labs/core-platform/adapters';
import { GatewayAuthError } from './rbac-errors.js';
import { BUILTIN_ROLE_IDS } from './roles-store.js';
import type { DocumentWriteTarget } from './tx-runner.js';

const COLLECTION = 'auth_tenant_settings';

export type ProvisioningMode = 'invite-only' | 'jit';

export interface AuthProvisioningSettings {
  mode: ProvisioningMode;
  allowedDomains: string[];
  requiredGroups: string[];
  defaultOrgRoleId: string;
}

export interface AuthTenantSettingsRecord {
  tenantId: string;
  provisioning: AuthProvisioningSettings;
  autoRedirectSso: boolean;
  updatedBy: string;
  updatedAt: number;
}

interface AuthTenantSettingsDoc extends BaseDocument {
  tenantId: string;
  provisioning: AuthProvisioningSettings;
  autoRedirectSso: boolean;
  updatedBy: string;
  recordedUpdatedAt: number;
}

export interface UpsertAuthTenantSettingsInput {
  readonly tenantId: string;
  readonly provisioning: {
    readonly mode: ProvisioningMode;
    readonly allowedDomains?: readonly string[];
    readonly requiredGroups?: readonly string[];
    readonly defaultOrgRoleId?: string;
  };
  readonly autoRedirectSso?: boolean;
  readonly updatedBy: string;
}

const DOMAIN_PATTERN = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export function createDefaultAuthTenantSettings(tenantId: string): AuthTenantSettingsRecord {
  return {
    tenantId,
    provisioning: {
      mode: 'invite-only',
      allowedDomains: [],
      requiredGroups: [],
      defaultOrgRoleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
    },
    autoRedirectSso: false,
    updatedBy: 'system:default',
    updatedAt: 0,
  };
}

function normalizeDomains(raw: readonly string[] | undefined): string[] {
  if (!raw || raw.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const domain = entry.trim().toLowerCase().replace(/^@/, '');
    if (!domain || !DOMAIN_PATTERN.test(domain)) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Invalid allowed domain "${entry}".`,
        { details: { field: 'allowedDomains' } },
      );
    }
    if (!seen.has(domain)) {
      seen.add(domain);
      out.push(domain);
    }
  }
  return out;
}

function normalizeGroups(raw: readonly string[] | undefined): string[] {
  if (!raw || raw.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of raw) {
    const group = entry.trim();
    if (!group) {
      continue;
    }
    if (!seen.has(group)) {
      seen.add(group);
      out.push(group);
    }
  }
  return out;
}

const docToRecord = (doc: AuthTenantSettingsDoc): AuthTenantSettingsRecord => ({
  tenantId: doc.tenantId,
  provisioning: {
    mode: doc.provisioning.mode,
    allowedDomains: [...(doc.provisioning.allowedDomains ?? [])],
    requiredGroups: [...(doc.provisioning.requiredGroups ?? [])],
    defaultOrgRoleId: doc.provisioning.defaultOrgRoleId || BUILTIN_ROLE_IDS.ORG_MEMBER,
  },
  autoRedirectSso: Boolean(doc.autoRedirectSso),
  updatedBy: doc.updatedBy,
  updatedAt: doc.recordedUpdatedAt ?? doc.updatedAt,
});

export class AuthSettingsStore {
  private initialised: Promise<void> | null = null;

  constructor(
    private readonly docs: IDocumentDatabase,
    private readonly now: () => number = Date.now,
  ) {}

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

  async get(
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<AuthTenantSettingsRecord | null> {
    if (!tx) {
      await this.ensureSchema();
    }
    const store = this.target(tx);
    const [doc] = await store.find<AuthTenantSettingsDoc>(
      COLLECTION,
      { tenantId: { $eq: tenantId } },
      { limit: 1 },
    );
    return doc ? docToRecord(doc) : null;
  }

  async getEffective(
    tenantId: string,
    tx?: IDocumentTransaction,
  ): Promise<AuthTenantSettingsRecord> {
    return (await this.get(tenantId, tx)) ?? createDefaultAuthTenantSettings(tenantId);
  }

  async upsert(
    input: UpsertAuthTenantSettingsInput,
    options: { tx?: IDocumentTransaction } = {},
  ): Promise<AuthTenantSettingsRecord> {
    if (!options.tx) {
      await this.ensureSchema();
    }
    const mode = input.provisioning.mode;
    if (mode !== 'invite-only' && mode !== 'jit') {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Invalid provisioning mode "${String(mode)}".`,
        { details: { field: 'mode' } },
      );
    }

    const defaultOrgRoleId =
      input.provisioning.defaultOrgRoleId?.trim() || BUILTIN_ROLE_IDS.ORG_MEMBER;
    if (
      defaultOrgRoleId === BUILTIN_ROLE_IDS.SYSTEM_OWNER ||
      defaultOrgRoleId === BUILTIN_ROLE_IDS.ORG_ADMIN
    ) {
      throw new GatewayAuthError(
        'KB_AUTH_PRIVILEGE_ESCALATION',
        `Provisioning defaultOrgRoleId may never be "${defaultOrgRoleId}".`,
      );
    }

    const normalized: AuthProvisioningSettings = {
      mode,
      allowedDomains: normalizeDomains(input.provisioning.allowedDomains),
      requiredGroups: normalizeGroups(input.provisioning.requiredGroups),
      defaultOrgRoleId,
    };

    const store = this.target(options.tx);
    const ts = this.now();
    const existing = await this.get(input.tenantId, options.tx);
    const autoRedirectSso = input.autoRedirectSso ?? existing?.autoRedirectSso ?? false;

    if (!existing) {
      const inserted = await store.insertOne<AuthTenantSettingsDoc>(COLLECTION, {
        tenantId: input.tenantId,
        provisioning: normalized,
        autoRedirectSso,
        updatedBy: input.updatedBy,
        recordedUpdatedAt: ts,
      });
      return docToRecord(inserted);
    }

    const updated = await store.updateOne<AuthTenantSettingsDoc>(
      COLLECTION,
      { tenantId: { $eq: input.tenantId } },
      {
        $set: {
          provisioning: normalized,
          autoRedirectSso,
          updatedBy: input.updatedBy,
          recordedUpdatedAt: ts,
        },
      },
    );
    if (!updated) {
      throw new Error(`auth-settings-store: failed to update settings for tenant "${input.tenantId}"`);
    }
    return docToRecord(updated);
  }
}
