import { beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IdentityProviderDeps } from '@kb-labs/core-contracts';
import type { BaseDocument, IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import { createInMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import {
  AuthConfigurationService,
  RuntimeAuthConfigManager,
} from '../auth-configuration-service.js';
import { AuthProviderConfigsStore } from '../auth-provider-configs-store.js';
import { AuthProviderInstancesStore } from '../auth-provider-instances-store.js';
import { createAuthSecretCipher } from '../auth-secret-cipher.js';
import { AuthSettingsStore } from '../auth-settings-store.js';
import { CredentialsStore } from '../credentials-store.js';
import { IdpGroupMappingsStore } from '../idp-group-mappings-store.js';
import { PolicyRevisionsStore } from '../policy-revisions-store.js';
import type { ProvidersConfig } from '../provider-loader.js';
import { BUILTIN_ROLE_IDS, RolesStore } from '../roles-store.js';
import { SecurityAuditStore } from '../security-audit-store.js';
import { UserIdentitiesStore } from '../user-identities-store.js';
import { UsersStore } from '../users-store.js';

const TENANT = 'tenant-auth-cfg';
const OWNER_ID = 'u-owner';
const MEMBER_ID = 'u-member';

function makeDiscoveryFetch(issuer: string, healthyRef: { ok: boolean; staleCheckedAt?: boolean }) {
  void healthyRef;
  return (async (input: Parameters<typeof globalThis.fetch>[0]) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (!healthyRef.ok) {
      return new Response('down', { status: 503 });
    }
    if (url.endsWith('/.well-known/openid-configuration')) {
      return new Response(
        JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          jwks_uri: `${issuer}/jwks`,
          userinfo_endpoint: `${issuer}/userinfo`,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url.endsWith('/jwks')) {
      return new Response(JSON.stringify({ keys: [{ kty: 'RSA', kid: 'k1' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    return new Response('not found', { status: 404 });
  }) as unknown as typeof globalThis.fetch;
}

describe('AuthConfigurationService & RuntimeAuthConfigManager (S-507)', () => {
  let docs: IDocumentDatabase;
  let policyRevisions: PolicyRevisionsStore;
  let providerConfigs: AuthProviderConfigsStore;
  let providerInstances: AuthProviderInstancesStore;
  let settings: AuthSettingsStore;
  let idpGroupMappings: IdpGroupMappingsStore;
  let roles: RolesStore;
  let users: UsersStore;
  let credentials: CredentialsStore;
  let userIdentities: UserIdentitiesStore;
  let audit: SecurityAuditStore;
  let secretCipher: ReturnType<typeof createAuthSecretCipher>;
  let healthyRef: { ok: boolean; staleCheckedAt?: boolean };
  let primaryKey: string;

  function buildStack(
    declarativeProviders?: ProvidersConfig,
    cipherOverride?: ReturnType<typeof createAuthSecretCipher>,
  ) {
    const activeCipher = cipherOverride ?? secretCipher;
    const buildProviderDeps = (tenantId: string): IdentityProviderDeps => ({
      users,
      credentials,
      tenantId,
      bcryptCost: 4,
      logger: new NoOpLogger(),
      fetch: makeDiscoveryFetch('https://idp.corp.test', healthyRef),
    });

    const runtimeManager = new RuntimeAuthConfigManager({
      docs,
      providerConfigs,
      providerInstances,
      settings,
      policyRevisions,
      secretCipher: activeCipher,
      declarativeProviders,
      buildProviderDeps,
      audit,
    });

    const service = new AuthConfigurationService({
      docs,
      providerConfigs,
      providerInstances,
      settings,
      idpGroupMappings,
      users,
      credentials,
      userIdentities,
      policyRevisions,
      secretCipher: activeCipher,
      runtimeManager,
      declarativeProviders,
      buildProviderDeps,
      roles,
      audit,
      testFetch: makeDiscoveryFetch('https://idp.corp.test', healthyRef),
    });

    return { runtimeManager, service };
  }

  beforeEach(async () => {
    docs = createInMemoryDocumentDatabase();
    primaryKey = randomBytes(32).toString('hex');
    secretCipher = createAuthSecretCipher({ primaryKey });
    healthyRef = { ok: true };
    policyRevisions = new PolicyRevisionsStore(docs);
    await policyRevisions.initializeForNewTenant(TENANT);
    providerConfigs = new AuthProviderConfigsStore(docs);
    audit = new SecurityAuditStore(docs);
    providerInstances = new AuthProviderInstancesStore(docs, { audit, policyRevisions });
    settings = new AuthSettingsStore(docs);
    idpGroupMappings = new IdpGroupMappingsStore(docs, { policyRevisions });
    roles = new RolesStore(docs, { policyRevisions });
    await roles.ensureBuiltInRoles(TENANT);
    users = new UsersStore(docs);
    credentials = new CredentialsStore(docs);
    userIdentities = new UserIdentitiesStore(docs);

    await users.create({
      userId: OWNER_ID,
      tenantId: TENANT,
      email: 'owner@corp.test',
      status: 'active',
      isOwner: true,
    });
    await credentials.setCredential({
      userId: OWNER_ID,
      providerId: 'email-password',
      hash: 'bcrypt-placeholder',
    });
    await users.create({
      userId: MEMBER_ID,
      tenantId: TENANT,
      email: 'member@corp.test',
      status: 'active',
      isOwner: false,
    });
  });

  it('creates, persists, lists without leaking secrets, enforces optimistic locking, and updates assurance policy verbatim', async () => {
    const stack1 = buildStack();
    const initList = await stack1.service.listAdminProviders(TENANT);
    const rev0 = initList.configRevision;

    // Stale expectedRevision rejected with 409 KB_AUTH_CONFIG_CONFLICT
    await expect(
      stack1.service.createOidcProvider({
        tenantId: TENANT,
        providerId: 'corp-oidc',
        displayName: 'Corporate SSO',
        preset: 'keycloak',
        expectedRevision: 99,
        config: {
          issuer: 'https://idp.corp.test',
          clientId: 'kb-client',
          tokenAuthMethod: 'client_secret_basic',
          pkce: true,
        },
        secret: { action: 'set_encrypted', value: 'top-secret-plain' },
        assurance: { allowVerifiedEmailLinking: true },
        actorId: OWNER_ID,
      }),
    ).rejects.toMatchObject({
      code: 'KB_AUTH_CONFIG_CONFLICT',
      httpStatus: 409,
    });

    const created = await stack1.service.createOidcProvider({
      tenantId: TENANT,
      providerId: 'corp-oidc',
      displayName: 'Corporate SSO',
      preset: 'keycloak',
      expectedRevision: rev0,
      config: {
        issuer: 'https://idp.corp.test',
        clientId: 'kb-client',
        tokenAuthMethod: 'client_secret_basic',
        pkce: true,
      },
      secret: { action: 'set_encrypted', value: 'top-secret-plain' },
      assurance: { allowVerifiedEmailLinking: true },
      actorId: OWNER_ID,
    });
    expect(created.revision).toBe(rev0 + 1);
    expect(created.registry.has('corp-oidc')).toBe(true);

    // Fresh service instance simulates Gateway restart
    const stack2 = buildStack();
    await stack2.runtimeManager.initializeForStartup(TENANT);
    const afterRestart = await stack2.service.listAdminProviders(TENANT);
    const rawJson = JSON.stringify(afterRestart);
    expect(rawJson).not.toContain('top-secret-plain');
    expect(rawJson).not.toContain('encryptedSecret');
    expect(rawJson).not.toContain('ciphertext');

    const oidcView = afterRestart.providers.find((p) => p.id === 'corp-oidc');
    expect(oidcView).toMatchObject({
      id: 'corp-oidc',
      source: 'ui',
      enabled: true,
      secretConfigured: true,
      secretSource: 'encrypted',
      operationalState: 'operational',
      assurance: { allowVerifiedEmailLinking: true },
    });

    // Clearing allowVerifiedEmailLinking via replaceAssurancePolicy: true persists
    const updatedSnap = await stack2.service.updateProvider({
      tenantId: TENANT,
      providerId: 'corp-oidc',
      expectedRevision: afterRestart.configRevision,
      assurance: { allowVerifiedEmailLinking: false },
      actorId: OWNER_ID,
    });
    const instAfter = await providerInstances.getByProviderId(TENANT, 'corp-oidc');
    expect(instAfter?.assurancePolicy).toEqual({ allowVerifiedEmailLinking: false });

    // Immutable issuer change rejected with 403 KB_AUTH_IDENTITY_CONFLICT & audited
    await expect(
      stack2.service.updateProvider({
        tenantId: TENANT,
        providerId: 'corp-oidc',
        expectedRevision: updatedSnap.revision,
        config: {
          issuer: 'https://evil.other.test',
          clientId: 'kb-client',
        },
        actorId: OWNER_ID,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_IDENTITY_CONFLICT', httpStatus: 403 });
    const audits = await audit.listByTenant(TENANT, { action: 'auth.provider.issuer_mismatch_blocked' });
    expect(audits.length).toBeGreaterThanOrEqual(1);
  });

  it('rejects declarative config-managed mutations and quarantines namespace mismatches', async () => {
    const stack = buildStack({
      'cfg-oidc': {
        type: 'oidc',
        issuer: 'https://idp.corp.test',
        clientId: 'cid',
        clientSecret: 'sec',
      },
    });
    await expect(
      stack.service.updateProvider({
        tenantId: TENANT,
        providerId: 'cfg-oidc',
        expectedRevision: (await stack.service.listAdminProviders(TENANT)).configRevision,
        enabled: false,
        actorId: OWNER_ID,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_CONFIG_MANAGED', httpStatus: 409 });

    // Pre-register conflicting instance under same providerId with different issuer
    await providerInstances.registerOrVerifyInstance({
      providerNamespaceId: 'ns-old-cfg',
      tenantId: TENANT,
      providerId: 'cfg-oidc',
      adapterPackageId: 'builtin:oidc',
      issuerOrDirectoryId: 'https://legacy-idp.corp.test',
    });

    const list = await stack.service.listAdminProviders(TENANT);
    const quarantined = list.providers.find((p) => p.id === 'cfg-oidc');
    expect(quarantined?.enabled).toBe(false);
    expect(quarantined?.conflict?.code).toBe('issuer_or_adapter_mismatch');
    const snap = await stack.runtimeManager.initializeForStartup(TENANT);
    expect(snap.registry.has('cfg-oidc')).toBe(false);
  });

  it('disables instance and dependent mappings on delete, reusing namespace only on matching issuer', async () => {
    const { service } = buildStack();
    const r0 = (await service.listAdminProviders(TENANT)).configRevision;
    await service.createOidcProvider({
      tenantId: TENANT,
      providerId: 'corp-oidc',
      displayName: 'Corp SSO',
      expectedRevision: r0,
      config: { issuer: 'https://idp.corp.test', clientId: 'kb-client' },
      secret: { action: 'set_encrypted', value: 'secret-1' },
      actorId: OWNER_ID,
    });
    const inst = await providerInstances.getByProviderId(TENANT, 'corp-oidc');
    expect(inst?.status).toBe('active');
    await idpGroupMappings.createMapping({
      mappingId: 'm-1',
      tenantId: TENANT,
      providerNamespaceId: inst!.providerNamespaceId,
      externalGroupId: 'eng',
      scopeType: 'organization',
      roleId: 'org-member',
      updatedBy: OWNER_ID,
    });

    const rBeforeDelete = (await service.listAdminProviders(TENANT)).configRevision;
    const afterDelete = await service.deleteProvider({
      tenantId: TENANT,
      providerId: 'corp-oidc',
      expectedRevision: rBeforeDelete,
      actorId: OWNER_ID,
    });

    expect((await providerInstances.getByProviderId(TENANT, 'corp-oidc'))?.status).toBe('disabled');
    expect((await idpGroupMappings.getMapping(TENANT, 'm-1'))?.enabled).toBe(false);

    // Mismatched issuer on recreate fails 403
    await expect(
      service.createOidcProvider({
        tenantId: TENANT,
        providerId: 'corp-oidc',
        displayName: 'Corp SSO 2',
        expectedRevision: afterDelete.revision,
        config: { issuer: 'https://other.corp.test', clientId: 'kb-client' },
        secret: { action: 'set_encrypted', value: 'secret-2' },
        actorId: OWNER_ID,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_IDENTITY_CONFLICT', httpStatus: 403 });

    // Matching issuer reuses exact same providerNamespaceId
    await service.createOidcProvider({
      tenantId: TENANT,
      providerId: 'corp-oidc',
      displayName: 'Corp SSO Restored',
      expectedRevision: afterDelete.revision,
      config: { issuer: 'https://idp.corp.test', clientId: 'kb-client' },
      secret: { action: 'set_encrypted', value: 'secret-2' },
      actorId: OWNER_ID,
    });
    expect((await providerInstances.getByProviderId(TENANT, 'corp-oidc'))?.providerNamespaceId).toBe(
      inst!.providerNamespaceId,
    );
  });

  it('enforces Owner anti-lockout, last-method guard, and concurrent CAS serialization', async () => {
    const { service } = buildStack();
    const r0 = (await service.listAdminProviders(TENANT)).configRevision;
    const created = await service.createOidcProvider({
      tenantId: TENANT,
      providerId: 'corp-oidc',
      displayName: 'Corp SSO',
      expectedRevision: r0,
      config: { issuer: 'https://idp.corp.test', clientId: 'kb-client' },
      secret: { action: 'set_encrypted', value: 'secret-1' },
      actorId: OWNER_ID,
    });
    const rCreated = created.revision;
    const inst = await providerInstances.getByProviderId(TENANT, 'corp-oidc');

    // Without linked identity, disabling email-password is blocked
    await expect(
      service.updateProvider({
        tenantId: TENANT,
        providerId: 'email-password',
        expectedRevision: rCreated,
        enabled: false,
        actorId: OWNER_ID,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_OWNER_LOCKOUT_PREVENTED', httpStatus: 409 });

    // Link Owner identity
    const ownerIdentity = await userIdentities.create({
      tenantId: TENANT,
      userId: OWNER_ID,
      providerNamespaceId: inst!.providerNamespaceId,
      providerId: 'corp-oidc',
      externalId: 'owner-sub-1',
    });

    // When external provider is unavailable, disabling email-password is blocked
    healthyRef.ok = false;
    await expect(
      service.updateProvider({
        tenantId: TENANT,
        providerId: 'email-password',
        expectedRevision: rCreated,
        enabled: false,
        actorId: OWNER_ID,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_OWNER_LOCKOUT_PREVENTED', httpStatus: 409 });

    // Concurrent race: disable email-password vs unlink Owner's SSO identity while healthy
    healthyRef.ok = true;
    const settled = await Promise.allSettled([
      service.updateProvider({
        tenantId: TENANT,
        providerId: 'email-password',
        expectedRevision: rCreated,
        enabled: false,
        actorId: OWNER_ID,
      }),
      service.unlinkUserIdentity({
        tenantId: TENANT,
        targetUserId: OWNER_ID,
        identityId: ownerIdentity.identityId,
        actorId: OWNER_ID,
        expectedRevision: rCreated,
      }),
    ]);
    expect(settled.filter((s) => s.status === 'fulfilled')).toHaveLength(1);
    const rejected = settled.find((s) => s.status === 'rejected') as PromiseRejectedResult;
    expect(['KB_AUTH_CONFIG_CONFLICT', 'KB_AUTH_OWNER_LOCKOUT_PREVENTED']).toContain(
      (rejected.reason as { code?: string }).code,
    );

    // Non-owner unlinking their only sign-in method returns KB_AUTH_LAST_METHOD_LOCKOUT
    const memberIdentity = await userIdentities.create({
      tenantId: TENANT,
      userId: MEMBER_ID,
      providerNamespaceId: inst!.providerNamespaceId,
      providerId: 'corp-oidc',
      externalId: 'member-sub-1',
    });
    await expect(
      service.unlinkUserIdentity({
        tenantId: TENANT,
        targetUserId: MEMBER_ID,
        identityId: memberIdentity.identityId,
        actorId: MEMBER_ID,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_LAST_METHOD_LOCKOUT', httpStatus: 409 });
  });

  it('reconciles replica drift monotonically and fails closed with 503 on missing revision', async () => {
    const stackA = buildStack();
    const stackB = buildStack();

    const snapA0 = await stackA.runtimeManager.initializeForStartup(TENANT);
    await stackB.runtimeManager.initializeForStartup(TENANT);
    expect(stackB.runtimeManager.getRegistry(TENANT)?.has('corp-oidc')).toBe(false);

    const created = await stackA.service.createOidcProvider({
      tenantId: TENANT,
      providerId: 'corp-oidc',
      displayName: 'Corp SSO',
      expectedRevision: snapA0.revision,
      config: { issuer: 'https://idp.corp.test', clientId: 'kb-client' },
      secret: { action: 'set_encrypted', value: 'secret-1' },
      actorId: OWNER_ID,
    });

    const refreshedB = await stackB.runtimeManager.ensureFresh(TENANT);
    expect(refreshedB.revision).toBe(created.revision);
    expect(refreshedB.registry.has('corp-oidc')).toBe(true);

    // M2: non-provider RBAC revision bump reuses existing ProviderRegistry instance
    const regBeforeBump = refreshedB.registry;
    await policyRevisions.bumpRevision(TENANT);
    const refreshedAfterRbacBump = await stackB.runtimeManager.ensureFresh(TENANT);
    expect(refreshedAfterRbacBump.revision).toBe(created.revision + 1);
    expect(refreshedAfterRbacBump.registry).toBe(regBeforeBump);

    // Deleting authoritative revision doc fails closed with 503 KB_AUTH_CONFIG_SYNC_FAILED
    await docs.deleteMany<BaseDocument & { tenantId: string }>('policy_revisions', {
      tenantId: { $eq: TENANT },
    });
    await expect(stackB.runtimeManager.ensureFresh(TENANT)).rejects.toMatchObject({
      code: 'KB_AUTH_CONFIG_SYNC_FAILED',
      httpStatus: 503,
    });
  });

  it('prevents silent email-password fallback on SSO-only quarantine (H1), quarantines single undecryptable provider without 503 (H2), reconciles lagging replica on updateProvisioning (H3), blocks breaking Owner sole SSO config edit (M1), and validates defaultOrgRoleId (L9)', async () => {
    const stackA = buildStack();
    const stackLagging = buildStack();

    const snap0 = await stackA.runtimeManager.initializeForStartup(TENANT);
    await stackLagging.runtimeManager.initializeForStartup(TENANT);

    const created = await stackA.service.createOidcProvider({
      tenantId: TENANT,
      providerId: 'corp-oidc',
      displayName: 'Corp SSO',
      expectedRevision: snap0.revision,
      config: { issuer: 'https://idp.corp.test', clientId: 'kb-client' },
      secret: { action: 'set_encrypted', value: 'secret-1' },
      actorId: OWNER_ID,
    });

    // H3: stackLagging has NOT reconciled `corp-oidc` yet, then handles `updateProvisioning`
    expect(stackLagging.runtimeManager.getRegistry(TENANT)?.has('corp-oidc')).toBe(false);
    const provUpdated = await stackLagging.service.updateProvisioning({
      tenantId: TENANT,
      expectedRevision: created.revision,
      provisioning: {
        mode: 'jit',
        allowedDomains: ['corp.test'],
        defaultOrgRoleId: BUILTIN_ROLE_IDS.ORG_MEMBER,
      },
      actorId: OWNER_ID,
    });
    expect(provUpdated.configRevision).toBe(created.revision + 1);
    expect(stackLagging.runtimeManager.getRegistry(TENANT)?.has('corp-oidc')).toBe(true);

    // L9: elevated or nonexistent defaultOrgRoleId rejected with KB_RUNTIME_INPUT_INVALID
    for (const invalidRole of [
      BUILTIN_ROLE_IDS.SYSTEM_OWNER,
      BUILTIN_ROLE_IDS.ORG_ADMIN,
      'role-does-not-exist',
    ]) {
      await expect(
        stackA.service.updateProvisioning({
          tenantId: TENANT,
          expectedRevision: provUpdated.configRevision,
          provisioning: {
            mode: 'jit',
            defaultOrgRoleId: invalidRole,
          },
          actorId: OWNER_ID,
        }),
      ).rejects.toMatchObject({ code: 'KB_RUNTIME_INPUT_INVALID' });
    }

    // Link Owner to corp-oidc and disable email-password -> SSO-only tenant
    const inst = await providerInstances.getByProviderId(TENANT, 'corp-oidc');
    await userIdentities.create({
      tenantId: TENANT,
      userId: OWNER_ID,
      providerNamespaceId: inst!.providerNamespaceId,
      providerId: 'corp-oidc',
      externalId: 'owner-sub-sso',
    });
    const afterDisablePwd = await stackA.service.updateProvider({
      tenantId: TENANT,
      providerId: 'email-password',
      expectedRevision: provUpdated.configRevision,
      enabled: false,
      actorId: OWNER_ID,
    });
    expect(afterDisablePwd.registry.has('email-password')).toBe(false);

    // M1: editing Owner's sole active OIDC provider when IdP discovery fails is blocked by anti-lockout
    healthyRef.ok = false;
    await expect(
      stackA.service.updateProvider({
        tenantId: TENANT,
        providerId: 'corp-oidc',
        expectedRevision: afterDisablePwd.revision,
        config: { issuer: 'https://idp.corp.test', clientId: 'broken-client-edit' },
        actorId: OWNER_ID,
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_OWNER_LOCKOUT_PREVENTED', httpStatus: 409 });
    healthyRef.ok = true;

    // H1 + H2: restart with a different vault key so corp-oidc fails decryption on startup
    // 1) Runtime does NOT crash with 503 — corp-oidc is quarantined (`activation_failed`)
    // 2) SSO-only tenant does NOT silently re-enable `email-password`!
    const rotatedKeyWithoutPrevious = createAuthSecretCipher({
      primaryKey: randomBytes(32).toString('hex'),
    });
    const stackRotated = buildStack(undefined, rotatedKeyWithoutPrevious);
    const snapQuarantined = await stackRotated.runtimeManager.initializeForStartup(TENANT);
    expect(snapQuarantined.registry.has('corp-oidc')).toBe(false);
    expect(snapQuarantined.registry.has('email-password')).toBe(false);
    expect(snapQuarantined.conflicts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          providerId: 'corp-oidc',
          code: 'activation_failed',
        }),
      ]),
    );
    const adminListAfterKeyLoss = await stackRotated.service.listAdminProviders(TENANT);
    const quarantinedProvider = adminListAfterKeyLoss.providers.find((p) => p.id === 'corp-oidc');
    expect(quarantinedProvider?.conflict?.code).toBe('activation_failed');
    expect(
      adminListAfterKeyLoss.providers.find((p) => p.id === 'email-password')?.enabled,
    ).toBe(false);
  });

  it('preserves stored caCertPem across updateProvider & testDraftOidcProvider when omitted, reports caCertConfigured without leaking raw PEM, and clears only when explicitly empty', async () => {
    const caDir = mkdtempSync(join(tmpdir(), 'kb-ca-test-'));
    let validCaPem: string;
    try {
      const caKeyPath = join(caDir, 'ca.key');
      const caCertPath = join(caDir, 'ca.pem');
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'rsa:2048',
          '-nodes',
          '-keyout',
          caKeyPath,
          '-out',
          caCertPath,
          '-days',
          '3650',
          '-subj',
          '/CN=Test-Internal-Root-CA',
        ],
        { stdio: ['ignore', 'ignore', 'ignore'] },
      );
      const rawCert = readFileSync(caCertPath, 'utf8');
      const certMatch = rawCert.match(
        /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/,
      );
      expect(certMatch).not.toBeNull();
      validCaPem = certMatch![0]!;
    } finally {
      rmSync(caDir, { recursive: true, force: true });
    }

    const { runtimeManager, service } = buildStack();
    const snap0 = await runtimeManager.initializeForStartup(TENANT);

    const created = await service.createOidcProvider({
      tenantId: TENANT,
      providerId: 'internal-oidc',
      displayName: 'Internal Keycloak',
      expectedRevision: snap0.revision,
      config: {
        issuer: 'https://idp.corp.test',
        clientId: 'kb-client',
        caCertPem: validCaPem,
      },
      secret: { action: 'set_encrypted', value: 'secret-ca-1' },
      actorId: OWNER_ID,
    });

    // 1. Admin view reports caCertConfigured: true while never exposing raw caCertPem bytes
    const list1 = await service.listAdminProviders(TENANT);
    const view1 = list1.providers.find((p) => p.id === 'internal-oidc');
    expect(view1?.caCertConfigured).toBe(true);
    expect(view1?.config?.caCertPem).toBeUndefined();

    // 2. Draft test on existing provider inherits stored caCertPem when config.caCertPem is omitted
    const probeKeep = await service.testDraftOidcProvider({
      tenantId: TENANT,
      providerId: 'internal-oidc',
      existingProviderId: 'internal-oidc',
      config: {
        issuer: 'https://idp.corp.test',
        clientId: 'kb-client-edited',
      },
      secret: { action: 'keep' },
    });
    expect(probeKeep.ok).toBe(true);
    expect(probeKeep.checks.find((c) => c.id === 'tls_ca')?.ok).toBe(true);

    // 3. Updating displayName / claims without resending caCertPem preserves stored Root CA verbatim
    const updated = await service.updateProvider({
      tenantId: TENANT,
      providerId: 'internal-oidc',
      expectedRevision: created.revision,
      displayName: 'Internal Corporate SSO',
      config: {
        issuer: 'https://idp.corp.test',
        clientId: 'kb-client-edited',
      },
      secret: { action: 'keep' },
      actorId: OWNER_ID,
    });

    const storedAfterKeep = await providerConfigs.get(TENANT, 'internal-oidc');
    expect(storedAfterKeep?.config.caCertPem).toBe(validCaPem);

    const list2 = await service.listAdminProviders(TENANT);
    expect(list2.providers.find((p) => p.id === 'internal-oidc')?.caCertConfigured).toBe(true);

    // 4. Explicitly passing caCertPem: '' clears the stored Root CA (switching back to system trust store)
    await service.updateProvider({
      tenantId: TENANT,
      providerId: 'internal-oidc',
      expectedRevision: updated.revision,
      config: {
        issuer: 'https://idp.corp.test',
        clientId: 'kb-client-edited',
        caCertPem: '',
      },
      secret: { action: 'keep' },
      actorId: OWNER_ID,
    });

    const storedAfterClear = await providerConfigs.get(TENANT, 'internal-oidc');
    expect(storedAfterClear?.config.caCertPem).toBeUndefined();
    const list3 = await service.listAdminProviders(TENANT);
    expect(list3.providers.find((p) => p.id === 'internal-oidc')?.caCertConfigured).toBe(false);
  });
});
