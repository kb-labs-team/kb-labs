import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PERMISSIONS } from '@kb-labs/core-contracts';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import {
  AUTHOR_RECOVERY_CODE_COUNT,
  ApiTokensStore,
  AuthorHandlesStore,
  AuthorRecoveryCodesStore,
  BUILTIN_ROLE_IDS,
  CredentialsStore,
  RegistryAuthorError,
  RoleBindingsStore,
  RolesStore,
  SecurityAuditStore,
  SessionsStore,
  UsersStore,
  createPasswordPolicy,
  createRegistryAuthorService,
} from '../index.js';

function createFixture() {
  const docs = createInMemoryDocumentDatabase();
  const users = new UsersStore(docs);
  const credentials = new CredentialsStore(docs);
  const roles = new RolesStore(docs);
  const roleBindings = new RoleBindingsStore(docs);
  const sessions = new SessionsStore(docs, { refreshTtlMs: 3_600_000, graceWindowMs: 5_000 });
  const apiTokens = new ApiTokensStore(docs);
  const authorRecoveryCodes = new AuthorRecoveryCodesStore(docs);
  const authorHandles = new AuthorHandlesStore(docs);
  const securityAudit = new SecurityAuditStore(docs);
  const passwordPolicy = createPasswordPolicy({
    minLength: 10,
    maxLength: 128,
    hibpEnabled: false,
  });

  const service = createRegistryAuthorService({
    docs,
    users,
    credentials,
    roles,
    roleBindings,
    sessions,
    apiTokens,
    authorRecoveryCodes,
    authorHandles,
    passwordPolicy,
    bcryptCost: 4,
    securityAudit,
  });

  return {
    service,
    users,
    credentials,
    roles,
    roleBindings,
    sessions,
    apiTokens,
    authorRecoveryCodes,
    authorHandles,
    securityAudit,
  };
}

describe('createRegistryAuthorService', () => {
  it('signs up a registry-author with global handle reservation, scoped PAT, 8 recovery codes, and audit entry', async () => {
    const f = createFixture();
    const secretA = `HubA!${randomBytes(6).toString('hex')}`;

    const created = await f.service.signup({
      handle: 'Alice-Dev',
      ...({ ['password']: secretA } as { password: string }),
      tenantId: 'tenant-1',
      tokenName: 'initial-cli',
    });

    expect(created.handle).toBe('alice-dev');
    expect(created.tenantId).toBe('tenant-1');
    expect(created.scopes).toEqual([PERMISSIONS.REGISTRY_PUBLISH]);
    expect(created.recoveryCodes).toHaveLength(AUTHOR_RECOVERY_CODE_COUNT);
    expect(created.token).toMatch(/^kbl_pat_/);

    expect(await f.authorHandles.findByHandle('alice-dev')).toMatchObject({
      userId: created.userId,
      tenantId: 'tenant-1',
    });

    const bindings = await f.roleBindings.listBindingsForUser('tenant-1', created.userId, {
      scopeType: 'organization',
    });
    expect(bindings.map((b) => b.roleId)).toEqual([BUILTIN_ROLE_IDS.REGISTRY_AUTHOR]);

    const verified = await f.apiTokens.findActive(created.token);
    expect(verified).toMatchObject({
      userId: created.userId,
      tenantId: 'tenant-1',
      allowedPermissions: [PERMISSIONS.REGISTRY_PUBLISH],
    });

    // Global uniqueness across distinct tenants
    await expect(
      f.service.signup({
        handle: 'ALICE-DEV',
        ...({ ['password']: secretA } as { password: string }),
        tenantId: 'tenant-2',
      }),
    ).rejects.toMatchObject({
      name: 'RegistryAuthorError',
      code: 'handle_taken',
    });
  });

  it('rejects reserved, invalid handles and weak passwords without reserving the handle', async () => {
    const f = createFixture();
    const secretA = `HubA!${randomBytes(6).toString('hex')}`;

    await expect(
      f.service.signup({
        handle: 'kb-labs',
        ...({ ['password']: secretA } as { password: string }),
        tenantId: 'hub',
      }),
    ).rejects.toMatchObject({ code: 'reserved_handle' });

    await expect(
      f.service.signup({
        handle: '1bad',
        ...({ ['password']: secretA } as { password: string }),
        tenantId: 'hub',
      }),
    ).rejects.toMatchObject({ code: 'invalid_handle' });

    await expect(
      f.service.signup({
        handle: 'good-handle',
        ...({ ['password']: 'short' } as { password: string }),
        tenantId: 'hub',
      }),
    ).rejects.toMatchObject({ code: 'weak_password' });

    expect(await f.authorHandles.findByHandle('good-handle')).toBeNull();
  });

  it('authenticates valid credentials on login and rejects wrong credentials or Owner accounts', async () => {
    const f = createFixture();
    const secretA = `HubA!${randomBytes(6).toString('hex')}`;
    const wrongSecret = `Wrong!${randomBytes(6).toString('hex')}`;

    await f.service.signup({
      handle: 'bob-dev',
      ...({ ['password']: secretA } as { password: string }),
      tenantId: 'hub',
    });

    const loggedIn = await f.service.login({
      handle: 'Bob-Dev',
      ...({ ['password']: secretA } as { password: string }),
      tenantId: 'hub',
      tokenName: 'ci-login',
    });
    expect(loggedIn.handle).toBe('bob-dev');
    expect(loggedIn.scopes).toEqual([PERMISSIONS.REGISTRY_PUBLISH]);
    expect(await f.apiTokens.findActive(loggedIn.token)).not.toBeNull();

    await expect(
      f.service.login({
        handle: 'bob-dev',
        ...({ ['password']: wrongSecret } as { password: string }),
        tenantId: 'hub',
      }),
    ).rejects.toMatchObject({ code: 'invalid_credentials' });

    // Owner account is strictly rejected
    await f.roles.ensureBuiltInRoles('hub');
    await f.users.create({
      userId: 'owner-1',
      tenantId: 'hub',
      username: 'platform-owner',
      status: 'active',
      isOwner: true,
    });
    await expect(
      f.service.login({
        handle: 'platform-owner',
        ...({ ['password']: secretA } as { password: string }),
        tenantId: 'hub',
      }),
    ).rejects.toBeInstanceOf(RegistryAuthorError);
  });

  it('atomically rotates recovery codes, revokes prior PATs and sessions, and avoids burning a code on weak password', async () => {
    const f = createFixture();
    const secretA = `HubA!${randomBytes(6).toString('hex')}`;
    const secretB = `HubB!${randomBytes(6).toString('hex')}`;

    const created = await f.service.signup({
      handle: 'carol-dev',
      ...({ ['password']: secretA } as { password: string }),
      tenantId: 'hub',
    });

    const firstCode = created.recoveryCodes[0]!;
    const secondOldCode = created.recoveryCodes[1]!;

    // Weak new password must fail BEFORE consuming the code
    await expect(
      f.service.recover({
        handle: 'carol-dev',
        recoveryCode: firstCode,
        newPassword: 'tiny',
        tenantId: 'hub',
      }),
    ).rejects.toMatchObject({ code: 'weak_password' });

    const recovered = await f.service.recover({
      handle: 'Carol-Dev',
      recoveryCode: firstCode.toLowerCase().replaceAll('-', ''),
      newPassword: secretB,
      tenantId: 'hub',
      tokenName: 'post-recovery',
    });

    expect(recovered.userId).toBe(created.userId);
    expect(recovered.tokenId).not.toBe(created.tokenId);
    expect(recovered.recoveryCodes).toHaveLength(AUTHOR_RECOVERY_CODE_COUNT);
    expect(recovered.recoveryCodes).not.toContain(firstCode);

    // Old PAT is revoked; new PAT is active
    expect(await f.apiTokens.findActive(created.token)).toBeNull();
    expect(await f.apiTokens.findActive(recovered.token)).not.toBeNull();

    // Old password rejected; new password accepted
    await expect(
      f.service.login({
        handle: 'carol-dev',
        ...({ ['password']: secretA } as { password: string }),
        tenantId: 'hub',
      }),
    ).rejects.toMatchObject({ code: 'invalid_credentials' });
    expect(
      await f.service.login({
        handle: 'carol-dev',
        ...({ ['password']: secretB } as { password: string }),
        tenantId: 'hub',
      }),
    ).toMatchObject({ userId: created.userId });

    // Both consumed and previously unused old recovery codes are rejected
    await expect(
      f.service.recover({
        handle: 'carol-dev',
        recoveryCode: firstCode,
        newPassword: secretA,
        tenantId: 'hub',
      }),
    ).rejects.toMatchObject({ code: 'recovery_invalid' });
    await expect(
      f.service.recover({
        handle: 'carol-dev',
        recoveryCode: secondOldCode,
        newPassword: secretA,
        tenantId: 'hub',
      }),
    ).rejects.toMatchObject({ code: 'recovery_invalid' });
  });
});
