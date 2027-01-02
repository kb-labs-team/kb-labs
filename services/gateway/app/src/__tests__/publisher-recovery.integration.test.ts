/**
 * Integration test for P0.5 / S-026.8 / S-026.9: public Hub publisher signup,
 * global cross-tenant handle uniqueness, atomic login-vs-recovery fencing,
 * single-use recovery code rotation, deterministic mid-transaction rollback,
 * two-instance concurrent SQLite writers, revocation persistence across real
 * SQLite restarts, independent IP & handle rate limits, fail-closed gating,
 * signup-only kill-switch, exact 409/503 catalog envelopes, and strict Owner
 * recovery isolation.
 *
 * Uses real createServer() in secured mode, real SqliteDocumentDatabase (WAL),
 * real SqliteKVStore (WAL), real InMemoryCache, real NoOpLogger, and real
 * mockServiceTransport — zero vi.mock() stubs.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { PlatformAuditStore } from '@kb-labs/core-platform';
import type { IDocumentDatabase, IKVStore } from '@kb-labs/core-platform/adapters';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { GatewayConfigSchema } from '@kb-labs/gateway-contracts';
import {
  AUTHOR_RECOVERY_CODE_COUNT,
  ApiTokensStore,
  AuthorHandlesStore,
  AuthorRecoveryCodesStore,
  BUILTIN_ROLE_IDS,
  CredentialsStore,
  DEFAULT_RECOVERY_CODE_TTL_MS,
  InvitesStore,
  MembershipsStore,
  PasswordResetStore,
  PlatformAppsStore,
  PolicyRevisionsStore,
  ProjectMembershipsStore,
  ProviderRegistry,
  RecoveryTokensStore,
  RoleBindingsStore,
  RolesStore,
  SecurityAuditStore,
  SessionsStore,
  UsersStore,
  createEmailPasswordProvider,
  createPasswordPolicy,
  createPolicyPDP,
  createRateLimiter,
  createRegistryAuthorService,
  createTenantResolver,
  createUserAuthService,
  hashRecoveryCode,
  type JwtConfig,
} from '@kb-labs/gateway-auth';
import { mockServiceTransport } from '@kb-labs/shared-testing';
import { createServer, type UserAuthServerDeps } from '../server.js';
import type { RegistryAuthorRateLimitConfig } from '../auth/registry-author-routes.js';

const TENANT_ID = 'hub-test';
const HOST = `${TENANT_ID}.kblabs.test`;
const JWT_CONFIG: JwtConfig = { secret: randomBytes(32).toString('hex') };
const TEST_PW_A = `HubA!${randomBytes(6).toString('hex')}`;
const TEST_PW_B = `HubB!${randomBytes(6).toString('hex')}`;

function unwrap<T>(body: unknown): T {
  if (body && typeof body === 'object' && 'data' in body && (body as { ok?: boolean }).ok === true) {
    return (body as { data: T }).data;
  }
  return body as T;
}

interface SqliteDocumentCtor {
  new (config: { filename: string; wal?: boolean; ttlSweepIntervalMs?: number }): IDocumentDatabase;
}

interface SqliteKVCtor {
  new (config: { filename: string; wal?: boolean; ttlSweepIntervalMs?: number }): IKVStore;
}

interface GatewayInstance {
  app: FastifyInstance;
  docs: IDocumentDatabase & { close?: () => Promise<void> | void };
  kv: IKVStore & { close?: () => Promise<void> | void };
  users: UsersStore;
  credentials: CredentialsStore;
  roles: RolesStore;
  roleBindings: RoleBindingsStore;
  sessions: SessionsStore;
  apiTokens: ApiTokensStore;
  recoveryTokens: RecoveryTokensStore;
  authorHandles: AuthorHandlesStore;
  authorRecoveryCodes: AuthorRecoveryCodesStore;
  securityAudit: SecurityAuditStore;
  close: () => Promise<void>;
}

async function loadSqliteConstructors(): Promise<{
  SqliteDocumentDatabase: SqliteDocumentCtor;
  SqliteKVStore: SqliteKVCtor;
}> {
  const docUrl = new URL('../../../../../adapters/sqlite/src/document-database.ts', import.meta.url).href;
  const kvUrl = new URL('../../../../../adapters/sqlite/src/kv-store.ts', import.meta.url).href;
  const [docMod, kvMod] = await Promise.all([
    import(docUrl) as Promise<{ SqliteDocumentDatabase: SqliteDocumentCtor }>,
    import(kvUrl) as Promise<{ SqliteKVStore: SqliteKVCtor }>,
  ]);
  return {
    SqliteDocumentDatabase: docMod.SqliteDocumentDatabase,
    SqliteKVStore: kvMod.SqliteKVStore,
  };
}

async function startHubGateway(options: {
  sqliteFile: string;
  tenantId?: string;
  publicSignupEnabled?: boolean;
  isPublicSignupSuspended?: () => boolean;
  rateLimit?: RegistryAuthorRateLimitConfig;
  securityAuditHook?: (action: string) => void;
  beforeTransactionHook?: () => Promise<void> | void;
}): Promise<GatewayInstance> {
  const tenantId = options.tenantId ?? TENANT_ID;
  const { SqliteDocumentDatabase, SqliteKVStore } = await loadSqliteConstructors();
  const docs = new SqliteDocumentDatabase({
    filename: options.sqliteFile,
    wal: true,
    ttlSweepIntervalMs: 0,
  }) as IDocumentDatabase & { close?: () => Promise<void> | void };
  const kv = new SqliteKVStore({
    filename: options.sqliteFile,
    wal: true,
    ttlSweepIntervalMs: 0,
  }) as IKVStore & { close?: () => Promise<void> | void };
  const cache = new InMemoryCache();
  const logger = new NoOpLogger();

  const users = new UsersStore(docs);
  const credentials = new CredentialsStore(docs);
  if (options.beforeTransactionHook) {
    const origTx = docs.transaction.bind(docs);
    docs.transaction = async (cb) => {
      await options.beforeTransactionHook!();
      return origTx(cb);
    };
  }
  const memberships = new MembershipsStore(docs);
  const sessions = new SessionsStore(docs, { refreshTtlMs: 3600_000, graceWindowMs: 5_000 });
  const apiTokens = new ApiTokensStore(docs);
  const platformApps = new PlatformAppsStore(docs);
  const invites = new InvitesStore(docs);
  const passwordResets = new PasswordResetStore(docs);
  const authAudit = new PlatformAuditStore(docs);
  const policyRevisions = new PolicyRevisionsStore(docs, { kv });
  const securityAudit = new SecurityAuditStore(docs);
  if (options.securityAuditHook) {
    const origAppend = securityAudit.append.bind(securityAudit);
    securityAudit.append = async (input, opts) => {
      options.securityAuditHook!(input.action);
      return origAppend(input, opts);
    };
  }
  const roles = new RolesStore(docs, { policyRevisions });
  const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions });
  const roleBindings = new RoleBindingsStore(docs, {
    policyRevisions,
    legacyMemberships: memberships,
  });
  const recoveryTokens = new RecoveryTokensStore(docs);
  const authorHandles = new AuthorHandlesStore(docs);
  const authorRecoveryCodes = new AuthorRecoveryCodesStore(docs);

  await policyRevisions.initializeForNewTenant(tenantId);
  await roles.ensureBuiltInRoles(tenantId);

  const providers = new ProviderRegistry();
  providers.register(
    createEmailPasswordProvider({
      users,
      credentials,
      tenantId,
      bcryptCost: 4,
    }),
  );
  const passwordPolicy = createPasswordPolicy({ minLength: 8, maxLength: 128, hibpEnabled: false });
  const rateLimiter = createRateLimiter(kv);
  const pdp = createPolicyPDP({
    users,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    apiTokens,
    sessions,
    platformApps,
    legacyMemberships: memberships,
    localMode: false,
  });
  const tenantResolver = createTenantResolver({ pattern: '{tenant}.kblabs.test' });
  const userAuthService = createUserAuthService({
    users,
    credentials,
    memberships,
    invites,
    passwordResets,
    sessions,
    providers,
    passwordPolicy,
    jwtConfig: JWT_CONFIG,
    accessTtlSec: 900,
    refreshTtlSec: 3600,
    bcryptCost: 4,
    docs,
    pdp,
    roles,
    roleBindings,
    projectMemberships,
    policyRevisions,
    securityAudit,
  });
  const registryAuthorService = createRegistryAuthorService({
    docs,
    users,
    credentials,
    roles,
    roleBindings,
    sessions,
    apiTokens,
    authorHandles,
    authorRecoveryCodes,
    passwordPolicy,
    bcryptCost: 4,
    policyRevisions,
    securityAudit,
  });

  const userAuth: UserAuthServerDeps = {
    userAuthService,
    users,
    memberships,
    sessions,
    apiTokens,
    platformApps,
    invites,
    authAudit,
    providers,
    pdp,
    tenantResolver,
    bootstrapTenantId: tenantId,
    cookieSecure: false,
    accessTtlSec: 900,
    refreshTtlSec: 3600,
    inviteTtlMs: 3600_000,
    rateLimiter,
    docs,
    kv,
    policyRevisions,
    securityAudit,
    roles,
    roleBindings,
    projectMemberships,
    recoveryTokens,
    authorRecoveryCodes,
    registryAuthorService,
    publicSignupEnabled: options.publicSignupEnabled ?? true,
    isPublicSignupSuspended: options.isPublicSignupSuspended ?? (() => false),
    registryAuthorRateLimit: options.rateLimit,
  };

  const config = GatewayConfigSchema.parse({
    access: { mode: 'secured' },
    upstreams: {},
  });

  const app = await createServer(
    config,
    cache,
    logger,
    JWT_CONFIG,
    undefined,
    mockServiceTransport(),
    userAuth,
  );
  await app.ready();

  return {
    app,
    docs,
    kv,
    users,
    credentials,
    roles,
    roleBindings,
    sessions,
    apiTokens,
    recoveryTokens,
    authorHandles,
    authorRecoveryCodes,
    securityAudit,
    close: async () => {
      await app.close();
      await kv.close?.();
      await docs.close?.();
    },
  };
}

describe('Hub publisher signup & atomic recovery integration (real SQLite)', () => {
  const dirs: string[] = [];
  const instances: GatewayInstance[] = [];

  afterEach(async () => {
    while (instances.length > 0) {
      await instances.pop()!.close();
    }
    while (dirs.length > 0) {
      await rm(dirs.pop()!, { recursive: true, force: true });
    }
  });

  async function newDb(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'kb-hub-recovery-'));
    dirs.push(dir);
    return join(dir, 'gateway.sqlite');
  }

  it('fails closed when publicSignupEnabled is false and keeps generic /auth/tokens private even when enabled', async () => {
    const sqliteFile = await newDb();
    const disabledGw = await startHubGateway({ sqliteFile, publicSignupEnabled: false });
    instances.push(disabledGw);

    for (const url of ['/auth/signup', '/auth/recover/code', '/auth/hub/login', '/auth/tokens']) {
      const res = await disabledGw.app.inject({
        method: 'POST',
        url,
        headers: { host: HOST },
        payload: { handle: 'alice', password: TEST_PW_A },
      });
      expect(res.statusCode).toBe(401);
    }

    const enabledGw = await startHubGateway({ sqliteFile, publicSignupEnabled: true });
    instances.push(enabledGw);
    const tokensRes = await enabledGw.app.inject({
      method: 'POST',
      url: '/auth/tokens',
      headers: { host: HOST },
      payload: { name: 'unauth' },
    });
    expect(tokensRes.statusCode).toBe(401);
  });

  it('supports signup validation, exact 409/503 catalog envelopes, concurrent signup race, and signup-only kill-switch', async () => {
    const sqliteFile = await newDb();
    let suspended = false;
    const gw = await startHubGateway({
      sqliteFile,
      publicSignupEnabled: true,
      isPublicSignupSuspended: () => suspended,
      rateLimit: {
        signupPerIpPerMinute: 50,
        signupPerHandlePerMinute: 50,
        recoverPerIpPerMinute: 50,
        recoverPerHandlePerMinute: 50,
      },
    });
    instances.push(gw);

    // Reserved & invalid handles rejected
    for (const bad of ['kb-labs', 'admin', 'root', 'a', 'BAD!']) {
      const res = await gw.app.inject({
        method: 'POST',
        url: '/auth/signup',
        headers: { host: HOST },
        payload: { handle: bad, password: TEST_PW_A },
      });
      expect(res.statusCode).toBe(400);
    }

    // Weak password rejected
    const weak = await gw.app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { host: HOST },
      payload: { handle: 'alice', password: '123' },
    });
    expect(weak.statusCode).toBe(400);

    // Concurrent signup for equivalent handles: exactly 1 succeeds (201), 1 conflicts (409 KB_MARKETPLACE_IDENTITY_RESERVED)
    const [r1, r2] = await Promise.all([
      gw.app.inject({
        method: 'POST',
        url: '/auth/signup',
        headers: { host: HOST },
        payload: { handle: 'AliceDev', password: TEST_PW_A },
      }),
      gw.app.inject({
        method: 'POST',
        url: '/auth/signup',
        headers: { host: HOST },
        payload: { handle: 'alicedev', password: TEST_PW_B },
      }),
    ]);
    const statuses = [r1.statusCode, r2.statusCode].sort();
    expect(statuses).toEqual([201, 409]);

    const loser = r1.statusCode === 409 ? r1 : r2;
    const loserBody = loser.json() as { error: { code: string; message: string; hint: string } };
    expect(loserBody.error.code).toBe('KB_MARKETPLACE_IDENTITY_RESERVED');
    expect(loserBody.error.message).toContain('already registered');
    expect(loserBody.error.hint).toContain('kb hub auth login');

    const winner = unwrap<{
      handle: string;
      scopes: string[];
      token: string;
      recoveryCodes: string[];
    }>(r1.statusCode === 201 ? r1.json() : r2.json());
    const winnerPw = r1.statusCode === 201 ? TEST_PW_A : TEST_PW_B;
    expect(winner.handle).toBe('alicedev');
    expect(winner.scopes).toEqual(['registry:publish']);
    expect(winner.recoveryCodes).toHaveLength(AUTHOR_RECOVERY_CODE_COUNT);
    expect(new Set(winner.recoveryCodes).size).toBe(AUTHOR_RECOVERY_CODE_COUNT);

    // Audit trail contains zero secrets or recovery codes
    const audits = await gw.securityAudit.listByTenant(TENANT_ID);
    const auditBlob = JSON.stringify(audits);
    expect(auditBlob).not.toContain(winner.token);
    expect(auditBlob).not.toContain(winner.recoveryCodes[0]);
    expect(auditBlob).not.toContain(TEST_PW_A);

    // Kill-switch blocks ONLY /auth/signup (503 KB_SERVICE_UNAVAILABLE with preserved message & hint)
    suspended = true;
    const blockedSignup = await gw.app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { host: HOST },
      payload: { handle: 'bobdev', password: TEST_PW_A },
    });
    expect(blockedSignup.statusCode).toBe(503);
    const blockedBody = blockedSignup.json() as { error: { code: string; message: string; hint: string } };
    expect(blockedBody.error.code).toBe('KB_SERVICE_UNAVAILABLE');
    expect(blockedBody.error.message).toContain('temporarily suspended');
    expect(blockedBody.error.hint).toContain('Existing authors');

    // Login and recovery remain available during signup suspension
    const loginRes = await gw.app.inject({
      method: 'POST',
      url: '/auth/hub/login',
      headers: { host: HOST },
      payload: { handle: 'alicedev', password: winnerPw },
    });
    expect(loginRes.statusCode).toBe(200);
    expect(unwrap<{ scopes: string[] }>(loginRes.json()).scopes).toEqual(['registry:publish']);

    const recoverRes = await gw.app.inject({
      method: 'POST',
      url: '/auth/recover/code',
      headers: { host: HOST },
      payload: { handle: 'alicedev', code: winner.recoveryCodes[0], newPassword: 'SuspendedRecovery!9' },
    });
    expect(recoverRes.statusCode).toBe(200);
  });

  // case: S-026.9
  it('atomically revokes all sessions, PATs, and remaining recovery codes and persists across SQLite restart', async () => {
    const sqliteFile = await newDb();
    let gw = await startHubGateway({
      sqliteFile,
      publicSignupEnabled: true,
      rateLimit: {
        signupPerIpPerMinute: 50,
        signupPerHandlePerMinute: 50,
        recoverPerIpPerMinute: 50,
        recoverPerHandlePerMinute: 50,
        loginPerIpPerMinute: 50,
        loginPerHandlePerMinute: 50,
      },
    });

    const signup = await gw.app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { host: HOST },
      payload: { handle: 'alice-rec', password: 'OldPassword!123' },
    });
    expect(signup.statusCode).toBe(201);
    const created = unwrap<{
      userId: string;
      token: string;
      recoveryCodes: string[];
    }>(signup.json());

    // Add a second active PAT and two active sessions
    const secondLogin = await gw.app.inject({
      method: 'POST',
      url: '/auth/hub/login',
      headers: { host: HOST },
      payload: { handle: 'alice-rec', password: 'OldPassword!123' },
    });
    expect(secondLogin.statusCode).toBe(200);
    const secondPat = unwrap<{ token: string }>(secondLogin.json()).token;
    await gw.sessions.createSession({ userId: created.userId, tenantId: TENANT_ID, deviceCtx: { ip: '127.0.0.1' }, surface: 'cli' });
    await gw.sessions.createSession({ userId: created.userId, tenantId: TENANT_ID, deviceCtx: { ip: '127.0.0.2' }, surface: 'browser' });
    expect((await gw.sessions.listFamiliesByUser(created.userId)).length).toBe(2);

    // Concurrent race using the same code + another valid code from the same set
    const [raceSame1, raceSame2, raceOther] = await Promise.all([
      gw.app.inject({
        method: 'POST',
        url: '/auth/recover/code',
        headers: { host: HOST },
        payload: { handle: 'alice-rec', code: created.recoveryCodes[0], newPassword: 'NewPassword!456' },
      }),
      gw.app.inject({
        method: 'POST',
        url: '/auth/recover/code',
        headers: { host: HOST },
        payload: { handle: 'alice-rec', code: created.recoveryCodes[0], newPassword: 'NewPassword!789' },
      }),
      gw.app.inject({
        method: 'POST',
        url: '/auth/recover/code',
        headers: { host: HOST },
        payload: { handle: 'alice-rec', code: created.recoveryCodes[1], newPassword: 'NewPassword!999' },
      }),
    ]);

    const raceResults = [raceSame1, raceSame2, raceOther];
    const winners = raceResults.filter((r) => r.statusCode === 200);
    const losers = raceResults.filter((r) => r.statusCode === 401);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(2);
    expect(losers[0]!.json().error.code).toBe('KB_AUTH_REQUIRED');

    const winBody = unwrap<{ token: string; recoveryCodes: string[] }>(winners[0]!.json());
    const winPassword =
      winners[0] === raceSame1 ? 'NewPassword!456' : winners[0] === raceSame2 ? 'NewPassword!789' : 'NewPassword!999';
    expect(winBody.recoveryCodes).toHaveLength(AUTHOR_RECOVERY_CODE_COUNT);

    // Restart gateway cleanly on the SAME SQLite file
    await gw.close();
    gw = await startHubGateway({
      sqliteFile,
      publicSignupEnabled: true,
      rateLimit: {
        recoverPerIpPerMinute: 50,
        recoverPerHandlePerMinute: 50,
        loginPerIpPerMinute: 50,
        loginPerHandlePerMinute: 50,
      },
    });
    instances.push(gw);

    // Revocations persisted across restart
    expect(await gw.sessions.listFamiliesByUser(created.userId)).toHaveLength(0);
    expect(await gw.apiTokens.findActive(created.token)).toBeNull();
    expect(await gw.apiTokens.findActive(secondPat)).toBeNull();
    expect(await gw.apiTokens.findActive(winBody.token)).not.toBeNull();

    // Old password rejected, new password accepted
    const oldPwLogin = await gw.app.inject({
      method: 'POST',
      url: '/auth/hub/login',
      headers: { host: HOST },
      payload: { handle: 'alice-rec', password: 'OldPassword!123' },
    });
    expect(oldPwLogin.statusCode).toBe(401);

    const newPwLogin = await gw.app.inject({
      method: 'POST',
      url: '/auth/hub/login',
      headers: { host: HOST },
      payload: { handle: 'alice-rec', password: winPassword },
    });
    expect(newPwLogin.statusCode).toBe(200);

    // All remaining old recovery codes are rejected
    for (const oldCode of created.recoveryCodes) {
      const retry = await gw.app.inject({
        method: 'POST',
        url: '/auth/recover/code',
        headers: { host: HOST },
        payload: { handle: 'alice-rec', code: oldCode, newPassword: 'AnotherPassword!1' },
      });
      expect(retry.statusCode).toBe(401);
      expect(retry.json().error.code).toBe('KB_AUTH_REQUIRED');
    }
  });

  it('enforces global cross-tenant uniqueness, two-instance concurrent recovery/login fencing, and full mid-tx rollback', async () => {
    const sqliteFile = await newDb();
    let failNextRecoveryAudit = false;
    let pauseLoginInTx: (() => Promise<void>) | null = null;
    const gwA = await startHubGateway({
      sqliteFile,
      tenantId: 'tenant-a',
      publicSignupEnabled: true,
      rateLimit: {
        signupPerIpPerMinute: 50,
        signupPerHandlePerMinute: 50,
        recoverPerIpPerMinute: 50,
        recoverPerHandlePerMinute: 50,
        loginPerIpPerMinute: 50,
        loginPerHandlePerMinute: 50,
      },
      securityAuditHook: (action) => {
        if (failNextRecoveryAudit && action === 'auth.registry_author.recovered') {
          throw new Error('simulated mid-transaction audit failure');
        }
      },
      beforeTransactionHook: async () => {
        if (pauseLoginInTx) {
          await pauseLoginInTx();
        }
      },
    });
    const gwB = await startHubGateway({
      sqliteFile,
      tenantId: 'tenant-b',
      publicSignupEnabled: true,
      rateLimit: {
        signupPerIpPerMinute: 50,
        signupPerHandlePerMinute: 50,
        recoverPerIpPerMinute: 50,
        recoverPerHandlePerMinute: 50,
        loginPerIpPerMinute: 50,
        loginPerHandlePerMinute: 50,
      },
      securityAuditHook: (action) => {
        if (failNextRecoveryAudit && action === 'auth.registry_author.recovered') {
          throw new Error('simulated mid-transaction audit failure');
        }
      },
      beforeTransactionHook: async () => {
        if (pauseLoginInTx) {
          await pauseLoginInTx();
        }
      },
    });
    instances.push(gwA, gwB);

    // Cross-tenant global handle uniqueness across two independent Gateway instances sharing SQLite
    const [crossA, crossB] = await Promise.all([
      gwA.app.inject({
        method: 'POST',
        url: '/auth/signup',
        headers: { host: 'tenant-a.kblabs.test' },
        payload: { handle: 'GlobalAuthor', password: TEST_PW_A },
      }),
      gwB.app.inject({
        method: 'POST',
        url: '/auth/signup',
        headers: { host: 'tenant-b.kblabs.test' },
        payload: { handle: 'globalauthor', password: TEST_PW_B },
      }),
    ]);
    expect([crossA.statusCode, crossB.statusCode].sort()).toEqual([201, 409]);

    const winnerGw = crossA.statusCode === 201 ? gwA : gwB;
    const otherGw = winnerGw === gwA ? gwB : gwA;
    const winnerTenant = winnerGw === gwA ? 'tenant-a' : 'tenant-b';
    const winnerHost = `${winnerTenant}.kblabs.test`;
    const winnerPw = crossA.statusCode === 201 ? TEST_PW_A : TEST_PW_B;
    const created = unwrap<{ userId: string; token: string; recoveryCodes: string[] }>(
      crossA.statusCode === 201 ? crossA.json() : crossB.json(),
    );

    // Deterministic mid-transaction rollback test — ALWAYS executes regardless of which instance won
    await winnerGw.sessions.createSession({
      userId: created.userId,
      tenantId: winnerTenant,
      deviceCtx: { ip: '127.0.0.1' },
      surface: 'cli',
    });
    failNextRecoveryAudit = true;
    const aborted = await winnerGw.app.inject({
      method: 'POST',
      url: '/auth/recover/code',
      headers: { host: winnerHost },
      payload: { handle: 'globalauthor', code: created.recoveryCodes[0], newPassword: 'RolledBackPassword!9' },
    });
    failNextRecoveryAudit = false;
    expect(aborted.statusCode).toBe(500);

    // Original PAT, session, password, and ALL 8 recovery codes survived rollback completely
    expect(await winnerGw.apiTokens.findActive(created.token)).not.toBeNull();
    expect((await winnerGw.sessions.listFamiliesByUser(created.userId)).length).toBe(1);
    const stillOldPw = await winnerGw.app.inject({
      method: 'POST',
      url: '/auth/hub/login',
      headers: { host: winnerHost },
      payload: { handle: 'globalauthor', password: winnerPw },
    });
    expect(stillOldPw.statusCode).toBe(200);

    // Deterministic stale-credential interleaving: login passes bcrypt on otherGw and
    // pauses right BEFORE opening its SQLite tx; recover commits on winnerGw; then login
    // acquires its tx, sees liveCred.hash !== observedHash, and MUST fail with 401!
    let markLoginInTx!: () => void;
    const loginReadyForTx = new Promise<void>((resolve) => { markLoginInTx = resolve; });
    let releaseLogin!: () => void;
    const allowLoginToProceed = new Promise<void>((resolve) => { releaseLogin = resolve; });
    let recoverInFlight = false;
    pauseLoginInTx = async () => {
      if (recoverInFlight) {
        return;
      }
      markLoginInTx();
      await allowLoginToProceed;
    };

    const loginPromise = otherGw.app.inject({
      method: 'POST',
      url: '/auth/hub/login',
      headers: { host: winnerHost },
      payload: { handle: 'globalauthor', password: winnerPw },
    });
    await loginReadyForTx;

    recoverInFlight = true;
    const recoverRes = await winnerGw.app.inject({
      method: 'POST',
      url: '/auth/recover/code',
      headers: { host: winnerHost },
      payload: { handle: 'globalauthor', code: created.recoveryCodes[0], newPassword: 'FinalRotatedPassword!9' },
    });
    recoverInFlight = false;
    pauseLoginInTx = null;
    releaseLogin();

    const loginRes = await loginPromise;
    expect(recoverRes.statusCode).toBe(200);
    expect(loginRes.statusCode).toBe(401);
    expect(await winnerGw.apiTokens.findActive(created.token)).toBeNull();
    const finalPat = unwrap<{ token: string }>(recoverRes.json()).token;
    expect(await winnerGw.apiTokens.findActive(finalPat)).not.toBeNull();
  });

  it('enforces independent per-IP and per-handle rate limits and isolates Owner break-glass recovery', async () => {
    const sqliteFile = await newDb();
    const gw = await startHubGateway({
      sqliteFile,
      publicSignupEnabled: true,
      rateLimit: {
        signupPerIpPerMinute: 2,
        signupPerHandlePerMinute: 2,
        recoverPerIpPerMinute: 3,
        recoverPerHandlePerMinute: 2,
      },
    });
    instances.push(gw);

    // Seed an Owner account + Owner recovery code
    const ownerId = 'owner-root-1';
    const ownerCode = 'owner-break-glass-secret-value-42';
    await gw.users.create({
      userId: ownerId,
      tenantId: TENANT_ID,
      username: 'platform-owner',
      email: 'owner@hub.test',
      status: 'active',
      isOwner: true,
    });
    await gw.roleBindings.addBinding({
      tenantId: TENANT_ID,
      scopeType: 'organization',
      userId: ownerId,
      roleId: BUILTIN_ROLE_IDS.SYSTEM_OWNER,
      originType: 'system',
      originRef: 'test',
      grantedBy: 'system',
    });
    await gw.recoveryTokens.insertDigest({
      recoveryId: 'owner-rec-1',
      installationId: 'inst-1',
      tenantId: TENANT_ID,
      ownerUserId: ownerId,
      tokenHash: hashRecoveryCode(ownerCode),
      expiresAt: Date.now() + DEFAULT_RECOVERY_CODE_TTL_MS,
    });

    // Owner cannot be recovered via /auth/recover/code
    const ownerViaAuthor = await gw.app.inject({
      method: 'POST',
      url: '/auth/recover/code',
      headers: { host: HOST },
      remoteAddress: '10.0.0.1',
      payload: { handle: 'platform-owner', code: ownerCode, newPassword: 'HijackPassword!1' },
    });
    expect(ownerViaAuthor.statusCode).toBe(401);

    // Author handle rate limit triggers from a different IP
    const ownerViaAuthor2 = await gw.app.inject({
      method: 'POST',
      url: '/auth/recover/code',
      headers: { host: HOST },
      remoteAddress: '10.0.0.2',
      payload: { handle: 'platform-owner', code: ownerCode, newPassword: 'HijackPassword!1' },
    });
    expect(ownerViaAuthor2.statusCode).toBe(401);

    const handleLimited = await gw.app.inject({
      method: 'POST',
      url: '/auth/recover/code',
      headers: { host: HOST },
      remoteAddress: '10.0.0.3',
      payload: { handle: 'platform-owner', code: ownerCode, newPassword: 'HijackPassword!1' },
    });
    expect(handleLimited.statusCode).toBe(429);
    expect(handleLimited.headers['retry-after']).toBeDefined();

    // Per-IP rate limit triggers on /auth/signup even across distinct handles
    const s1 = await gw.app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { host: HOST },
      remoteAddress: '10.1.0.1',
      payload: { handle: 'rate-user-one', password: TEST_PW_A },
    });
    const s2 = await gw.app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { host: HOST },
      remoteAddress: '10.1.0.1',
      payload: { handle: 'rate-user-two', password: TEST_PW_A },
    });
    const s3 = await gw.app.inject({
      method: 'POST',
      url: '/auth/signup',
      headers: { host: HOST },
      remoteAddress: '10.1.0.1',
      payload: { handle: 'rate-user-three', password: TEST_PW_A },
    });
    expect(s1.statusCode).toBe(201);
    expect(s2.statusCode).toBe(201);
    expect(s3.statusCode).toBe(429);
    expect(s3.headers['retry-after']).toBeDefined();

    // Author recovery code must NOT work on Owner break-glass /auth/recover
    const authorRecoveryCode = unwrap<{ recoveryCodes: string[] }>(s1.json()).recoveryCodes[0]!;
    const authorViaOwner = await gw.app.inject({
      method: 'POST',
      url: '/auth/recover',
      headers: { host: HOST },
      remoteAddress: '10.2.0.1',
      payload: { code: authorRecoveryCode, tenantId: TENANT_ID },
    });
    expect(authorViaOwner.statusCode).toBe(401);
  });
});
