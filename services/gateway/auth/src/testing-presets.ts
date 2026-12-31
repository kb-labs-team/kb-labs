/**
 * @module @kb-labs/gateway-auth/testing
 *
 * Reusable in-process RBAC role and user persona presets for integration tests.
 * Seeds real `UsersStore`, `CredentialsStore`, `RolesStore`, `RoleBindingsStore`,
 * and optional `ProjectMembershipsStore` entries without mocking auth logic.
 */

import bcrypt from 'bcryptjs';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import type { CredentialsStore } from './credentials-store.js';
import type { ProjectMembershipsStore } from './project-memberships-store.js';
import type { RoleBindingsStore } from './role-bindings-store.js';
import { BUILTIN_ROLE_IDS, type RolesStore } from './roles-store.js';
import type { UsersStore } from './users-store.js';

export interface GatewayTestRolePreset {
  readonly slug: string;
  readonly title: string;
  readonly scope: 'organization' | 'project';
  readonly permissions: readonly string[];
  readonly description?: string;
}

export interface GatewayTestPersonaPreset {
  readonly key: string;
  readonly defaultUserId: string;
  readonly localEmail: string;
  readonly displayName: string;
  readonly defaultPassword: string;
  readonly orgRoleIds: readonly string[];
  readonly projectRoleIds?: readonly string[];
  readonly rolePresets?: readonly GatewayTestRolePresetKey[];
}

export type GatewayTestRolePresetKey = keyof typeof GATEWAY_TEST_ROLE_PRESETS;
export type GatewayTestPersonaPresetKey = keyof typeof GATEWAY_TEST_PERSONA_PRESETS;

export const GATEWAY_TEST_ROLE_PRESETS = {
  usersOnly: {
    slug: 'preset-users-only',
    title: 'Users Only Reader',
    scope: 'organization',
    permissions: [PERMISSIONS.USERS_READ],
  },
  auditOnly: {
    slug: 'preset-audit-only',
    title: 'Audit Only Reader',
    scope: 'organization',
    permissions: [PERMISSIONS.AUDIT_READ],
  },
  auditAndLogs: {
    slug: 'preset-audit-logs',
    title: 'Audit & Logs Reader',
    scope: 'organization',
    permissions: [PERMISSIONS.AUDIT_READ, PERMISSIONS.LOGS_READ],
  },
  projectViewer: {
    slug: 'preset-project-viewer',
    title: 'Project Viewer',
    scope: 'project',
    permissions: [PERMISSIONS.PROJECTS_READ],
  },
} as const satisfies Record<string, GatewayTestRolePreset>;

export const GATEWAY_TEST_PERSONA_PRESETS = {
  orgAdmin: {
    key: 'orgAdmin',
    defaultUserId: 'usr-org-admin',
    localEmail: 'org-admin',
    displayName: 'Org Admin',
    defaultPassword: 'OrgAdminPassword!2026',
    orgRoleIds: [BUILTIN_ROLE_IDS.ORG_ADMIN],
  },
  developer: {
    key: 'developer',
    defaultUserId: 'usr-vasya',
    localEmail: 'vasya',
    displayName: 'Vasya Dev',
    defaultPassword: 'VasyaPassword!2026',
    orgRoleIds: [BUILTIN_ROLE_IDS.ORG_MEMBER],
  },
  viewer: {
    key: 'viewer',
    defaultUserId: 'usr-viewer',
    localEmail: 'viewer',
    displayName: 'Viewer',
    defaultPassword: 'ViewerPassword!2026',
    orgRoleIds: [BUILTIN_ROLE_IDS.GUEST],
  },
  projectAdmin: {
    key: 'projectAdmin',
    defaultUserId: 'usr-project-admin',
    localEmail: 'project-admin',
    displayName: 'Project Admin',
    defaultPassword: 'ProjectAdminPassword!2026',
    orgRoleIds: [BUILTIN_ROLE_IDS.ORG_MEMBER],
    projectRoleIds: [BUILTIN_ROLE_IDS.PROJECT_ADMIN],
  },
  usersOnly: {
    key: 'usersOnly',
    defaultUserId: 'usr-users-only',
    localEmail: 'users-only',
    displayName: 'Users Reader',
    defaultPassword: 'UsersOnlyPassword!2026',
    orgRoleIds: [GATEWAY_TEST_ROLE_PRESETS.usersOnly.slug],
    rolePresets: ['usersOnly'],
  },
  auditOnly: {
    key: 'auditOnly',
    defaultUserId: 'usr-audit-only',
    localEmail: 'audit-only',
    displayName: 'Audit Reader',
    defaultPassword: 'AuditOnlyPassword!2026',
    orgRoleIds: [GATEWAY_TEST_ROLE_PRESETS.auditOnly.slug],
    rolePresets: ['auditOnly'],
  },
  auditAndLogs: {
    key: 'auditAndLogs',
    defaultUserId: 'usr-audit-logs',
    localEmail: 'audit-logs',
    displayName: 'Audit & Logs Reader',
    defaultPassword: 'AuditLogsPassword!2026',
    orgRoleIds: [GATEWAY_TEST_ROLE_PRESETS.auditAndLogs.slug],
    rolePresets: ['auditAndLogs'],
  },
} as const satisfies Record<string, GatewayTestPersonaPreset>;

export interface GatewayTestPersonaStores {
  readonly users: UsersStore;
  readonly credentials: CredentialsStore;
  readonly roles: RolesStore;
  readonly roleBindings: RoleBindingsStore;
  readonly projectMemberships?: ProjectMembershipsStore;
}

export interface SeedGatewayTestPersonasOptions {
  readonly tenantId: string;
  readonly emailDomain?: string;
  readonly grantedBy?: string;
  readonly projectId?: string;
  readonly bcryptCost?: number;
  readonly passwords?: Partial<Record<GatewayTestPersonaPresetKey, string>>;
}

export interface SeededGatewayTestPersona {
  readonly key: GatewayTestPersonaPresetKey;
  readonly userId: string;
  readonly email: string;
  readonly password: string;
  readonly displayName: string;
  readonly orgRoleIds: readonly string[];
}

/**
 * Seed a reusable set of real Gateway RBAC roles, active users, password
 * credentials, and role bindings into live stores.
 */
export async function seedGatewayTestPersonas<K extends GatewayTestPersonaPresetKey>(
  stores: GatewayTestPersonaStores,
  keys: readonly K[],
  options: SeedGatewayTestPersonasOptions,
): Promise<Record<K, SeededGatewayTestPersona>> {
  const emailDomain = options.emailDomain ?? `${options.tenantId}.test`;
  const grantedBy = options.grantedBy ?? 'system';
  const bcryptCost = options.bcryptCost ?? 4;
  const createdRoles = new Set<string>();
  const result = {} as Record<K, SeededGatewayTestPersona>;

  for (const key of keys) {
    const preset: GatewayTestPersonaPreset = GATEWAY_TEST_PERSONA_PRESETS[key];
    if (preset.rolePresets) {
      for (const roleKey of preset.rolePresets) {
        const roleDef = GATEWAY_TEST_ROLE_PRESETS[roleKey];
        if (!createdRoles.has(roleDef.slug)) {
          const existing = await stores.roles.getRole(options.tenantId, roleDef.slug);
          if (!existing) {
            await stores.roles.createRole({
              tenantId: options.tenantId,
              slug: roleDef.slug,
              title: roleDef.title,
              scope: roleDef.scope,
              permissions: [...roleDef.permissions],
            });
          }
          createdRoles.add(roleDef.slug);
        }
      }
    }

    const email = `${preset.localEmail}@${emailDomain}`;
    const pwd = options.passwords?.[key] ?? preset.defaultPassword;
    let user = await stores.users.findByEmailTenant(email, options.tenantId);
    if (!user) {
      user = await stores.users.create({
        userId: preset.defaultUserId,
        tenantId: options.tenantId,
        email,
        displayName: preset.displayName,
        status: 'active',
      });
    }
    await stores.credentials.setCredential({
      userId: user.userId,
      providerId: 'email-password',
      hash: await bcrypt.hash(pwd, bcryptCost),
    });

    for (const roleId of preset.orgRoleIds) {
      await stores.roleBindings.addBinding({
        tenantId: options.tenantId,
        scopeType: 'organization',
        userId: user.userId,
        roleId,
        originType: 'manual',
        grantedBy,
      });
    }

    if (options.projectId && preset.projectRoleIds && preset.projectRoleIds.length > 0) {
      if (stores.projectMemberships) {
        await stores.projectMemberships.setMembership({
          tenantId: options.tenantId,
          projectId: options.projectId,
          userId: user.userId,
          mode: 'explicit',
          updatedBy: grantedBy,
        });
      }
      for (const roleId of preset.projectRoleIds) {
        await stores.roleBindings.addBinding({
          tenantId: options.tenantId,
          scopeType: 'project',
          projectId: options.projectId,
          userId: user.userId,
          roleId,
          originType: 'manual',
          grantedBy,
        });
      }
    }

    result[key] = {
      key,
      userId: user.userId,
      email,
      password: pwd,
      displayName: preset.displayName,
      orgRoleIds: [...preset.orgRoleIds],
    };
  }

  return result;
}
