/**
 * Integration test for S-272.1: secured-mode restart persistence across disk-backed
 * SQLite (documentDatabase + kvStore), filesystem storage (IStorage), auth stores,
 * scoped personal API tokens (including revocation durability), and completed
 * workflow run records.
 *
 * Uses real createServer() in secured mode, real ensureBootstrapAdmin(), real
 * SqliteDocumentDatabase, real SqliteKVStore, real FilesystemStorageAdapter, real
 * workflow StateStore, real InMemoryCache (recreated cold on restart), real
 * NoOpLogger, and real ResourceBroker(InMemoryRateLimitBackend) — zero vi.mock()
 * stubs, zero hand-rolled logger/cache mocks, and zero in-memory persistence
 * cheating for the state under test.
 */

import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  PlatformAuditStore,
  type IServiceTransport,
} from '@kb-labs/core-platform';
import type {
  BaseDocument,
  ICache,
  IDocumentDatabase,
  IKVStore,
  ILogger,
  IStorage,
} from '@kb-labs/core-platform/adapters';
import { InMemoryCache } from '@kb-labs/core-platform/inmemory';
import { NoOpLogger } from '@kb-labs/core-platform/noop';
import { InMemoryRateLimitBackend, ResourceBroker } from '@kb-labs/core-resource-broker';
import { platform } from '@kb-labs/core-runtime';
import { GatewayConfigSchema } from '@kb-labs/gateway-contracts';
import {
  ApiTokensStore,
  CredentialsStore,
  InvitesStore,
  MembershipsStore,
  OAuthStateStore,
  PasswordResetStore,
  PlatformAppsStore,
  ProviderRegistry,
  SessionsStore,
  UsersStore,
  createEmailPasswordProvider,
  createPasswordPolicy,
  createRateLimiter,
  createPolicyPDP,
  RolesStore,
  RoleBindingsStore,
  ProjectMembershipsStore,
  PolicyRevisionsStore,
  createTenantResolver,
  createUserAuthService,
  ensureBootstrapAdmin,
  type JwtConfig,
} from '@kb-labs/gateway-auth';
import { COOKIE_ACCESS, COOKIE_CSRF, COOKIE_REFRESH } from '../auth/user-cookies.js';
import { createServer, type UserAuthServerDeps } from '../server.js';

const TENANT_ID = 's272-tenant';
const PROJECT_ID = 's272-project';
const HOST = `${TENANT_ID}.kblabs.test`;
const ADMIN_EMAIL = 'admin@s272.test';
const ADMIN_PASSWORD = 'S272AdminPassword!99';
const JWT_CONFIG: JwtConfig = { secret: 's272-secured-restart-jwt-secret-min-32-chars!' };

const DOC_COLLECTION = 's272_notes';
const KV_KEY = 's272:state:entry';
const KV_VALUE = { marker: 'persisted-across-restart', seq: 42, tags: ['secured', 'sqlite'] };
const DOC_PAYLOAD = { title: 'S-272 Persistence Note', body: 'Survives host restart', revision: 1 };

const NOOP_TRANSPORT: IServiceTransport = {
  connectionInfo: () => undefined,
  resolveProjectService: async () => undefined,
  call: async () => ({ ok: true, statusCode: 200, payload: null }),
  stream: async () => {
    throw new Error('stream transport is not used in S-272 integration tests');
  },
};

interface PersistedNoteDoc extends BaseDocument {
  title: string;
  body: string;
  revision: number;
}

interface WorkflowRunRecord {
  id: string;
  tenantId: string;
  name: string;
  version: string;
  status: 'completed';
  eventSequence: number;
  createdAt: string;
  queuedAt: string;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  trigger: {
    type: 'manual';
    user: string;
  };
  jobs: Array<{
    id: string;
    runId: string;
    jobName: string;
    status: 'success';
    attempt: number;
    maxRetries: number;
    queuedAt: string;
    startedAt: string;
    finishedAt: string;
    durationMs: number;
    steps: Array<{
      id: string;
      jobId: string;
      runId: string;
      index: number;
      name: string;
      uses: string;
      status: 'success';
      queuedAt: string;
      startedAt: string;
      finishedAt: string;
      durationMs: number;
      outputs: Record<string, unknown>;
    }>;
  }>;
  artifacts: string[];
  metadata: Record<string, string>;
  result: {
    status: 'success';
    outputs: Record<string, unknown>;
  };
}

interface WorkflowStateStoreLike {
  saveRun(run: WorkflowRunRecord): Promise<void>;
  getRun(runId: string): Promise<WorkflowRunRecord | null>;
  getAllRunIds(): Promise<string[]>;
}

interface SqliteDocumentCtor {
  new (config: { filename: string; wal?: boolean; ttlSweepIntervalMs?: number }): IDocumentDatabase;
}

interface SqliteKVCtor {
  new (config: { filename: string; wal?: boolean; ttlSweepIntervalMs?: number }): IKVStore;
}

interface FilesystemStorageCtor {
  new (config: { baseDir: string }): IStorage;
}

interface StateStoreCtor {
  new (
    cache: ICache,
    storage: IStorage,
    logger: ILogger,
    projectId: string,
    documentDatabase?: IDocumentDatabase,
  ): WorkflowStateStoreLike;
}

interface SecuredInstance {
  app: FastifyInstance;
  docs: IDocumentDatabase;
  kv: IKVStore;
  storage: IStorage;
  users: UsersStore;
  credentials: CredentialsStore;
  memberships: MembershipsStore;
  providers: ProviderRegistry;
  workflowStateStoreDocs: WorkflowStateStoreLike;
  workflowStateStoreFs: WorkflowStateStoreLike;
  close: () => Promise<void>;
}

async function loadPersistentConstructors(): Promise<{
  SqliteDocumentDatabase: SqliteDocumentCtor;
  SqliteKVStore: SqliteKVCtor;
  FilesystemStorageAdapter: FilesystemStorageCtor;
  StateStore: StateStoreCtor;
}> {
  const sqliteDocUrl = new URL('../../../../../adapters/sqlite/src/document-database.ts', import.meta.url).href;
  const sqliteKvUrl = new URL('../../../../../adapters/sqlite/src/kv-store.ts', import.meta.url).href;
  const fsStorageUrl = new URL('../../../../../adapters/fs/src/index.ts', import.meta.url).href;
  const stateStoreUrl = new URL('../../../../../services/workflow/engine/src/state-store.ts', import.meta.url).href;

  const [sqliteDocMod, sqliteKvMod, fsStorageMod, stateStoreMod] = await Promise.all([
    import(sqliteDocUrl) as Promise<{ SqliteDocumentDatabase: SqliteDocumentCtor }>,
    import(sqliteKvUrl) as Promise<{ SqliteKVStore: SqliteKVCtor }>,
    import(fsStorageUrl) as Promise<{ FilesystemStorageAdapter: FilesystemStorageCtor }>,
    import(stateStoreUrl) as Promise<{ StateStore: StateStoreCtor }>,
  ]);

  return {
    SqliteDocumentDatabase: sqliteDocMod.SqliteDocumentDatabase,
    SqliteKVStore: sqliteKvMod.SqliteKVStore,
    FilesystemStorageAdapter: fsStorageMod.FilesystemStorageAdapter,
    StateStore: stateStoreMod.StateStore,
  };
}

async function startSecuredInstance(
  sqliteFile: string,
  storageDir: string,
  ctors: Awaited<ReturnType<typeof loadPersistentConstructors>>,
): Promise<SecuredInstance> {
  platform.reset();

  const docs = new ctors.SqliteDocumentDatabase({ filename: sqliteFile, wal: true, ttlSweepIntervalMs: 0 });
  const kv = new ctors.SqliteKVStore({ filename: sqliteFile, wal: true, ttlSweepIntervalMs: 0 });
  const storage = new ctors.FilesystemStorageAdapter({ baseDir: storageDir });
  const cache = new InMemoryCache();
  const logger = new NoOpLogger();

  platform.setAdapter('documentDatabase', docs);
  platform.setAdapter('kvStore', kv);
  platform.setAdapter('storage', storage);
  platform.initResourceBroker(new ResourceBroker(new InMemoryRateLimitBackend()));

  const users = new UsersStore(docs);
  const credentials = new CredentialsStore(docs);
  const memberships = new MembershipsStore(docs);
  const sessions = new SessionsStore(docs, { refreshTtlMs: 3600_000, graceWindowMs: 5_000 });
  const apiTokens = new ApiTokensStore(docs);
  const platformApps = new PlatformAppsStore(docs);
  const invites = new InvitesStore(docs);
  const passwordResets = new PasswordResetStore(docs);
  const authAudit = new PlatformAuditStore(docs);
  const providers = new ProviderRegistry();
  const passwordPolicy = createPasswordPolicy({
    minLength: 8,
    maxLength: 256,
    hibpEnabled: false,
  });

  providers.register(
    createEmailPasswordProvider({
      users,
      credentials,
      tenantId: TENANT_ID,
      bcryptCost: 4,
    }),
  );

  const policyRevisions = new PolicyRevisionsStore(docs);
  await policyRevisions.initializeForNewTenant(TENANT_ID);
  const pdp = createPolicyPDP({
    users,
    roles: new RolesStore(docs),
    roleBindings: new RoleBindingsStore(docs),
    projectMemberships: new ProjectMembershipsStore(docs),
    policyRevisions,
    legacyMemberships: memberships,
    apiTokens,
  });
  const tenantResolver = createTenantResolver({ pattern: '{tenant}.kblabs.test' });
  const rateLimiter = createRateLimiter(kv);
  const oauthState = new OAuthStateStore(kv);

  const userAuthService = createUserAuthService({
    providers,
    users,
    credentials,
    memberships,
    sessions,
    invites,
    passwordResets,
    passwordPolicy,
    jwtConfig: JWT_CONFIG,
    accessTtlSec: 600,
    refreshTtlSec: 3600,
    bcryptCost: 4,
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
    bootstrapTenantId: TENANT_ID,
    cookieSecure: false,
    accessTtlSec: 600,
    refreshTtlSec: 3600,
    inviteTtlMs: 3600_000,
    rateLimiter,
    oauthState,
  };

  const config = GatewayConfigSchema.parse({
    port: 0,
    access: { mode: 'secured' },
    upstreams: {},
    staticTokens: {},
  });

  const app = await createServer(
    config,
    cache,
    logger,
    JWT_CONFIG,
    undefined,
    NOOP_TRANSPORT,
    userAuth,
  );
  await app.ready();

  // Separate cold caches ensure neither workflow StateStore reads warm in-memory state after restart.
  const workflowStateStoreDocs = new ctors.StateStore(new InMemoryCache(), storage, logger, PROJECT_ID, docs);
  const workflowStateStoreFs = new ctors.StateStore(new InMemoryCache(), storage, logger, PROJECT_ID);

  return {
    app,
    docs,
    kv,
    storage,
    users,
    credentials,
    memberships,
    providers,
    workflowStateStoreDocs,
    workflowStateStoreFs,
    close: async () => {
      await app.close();
      await docs.close();
      await kv.close();
      platform.reset();
    },
  };
}

function makeCompletedRun(runId: string, createdAt: string, marker: string): WorkflowRunRecord {
  const queuedAt = createdAt;
  const startedAt = createdAt;
  const finishedAt = createdAt;
  const jobId = `job-${runId}`;
  const stepId = `step-${runId}`;

  return {
    id: runId,
    tenantId: TENANT_ID,
    name: 's272-persistence-workflow',
    version: '1.0.0',
    status: 'completed',
    eventSequence: 3,
    createdAt,
    queuedAt,
    startedAt,
    finishedAt,
    durationMs: 120,
    trigger: {
      type: 'manual',
      user: ADMIN_EMAIL,
    },
    jobs: [
      {
        id: jobId,
        runId,
        jobName: 'verify-persistence',
        status: 'success',
        attempt: 1,
        maxRetries: 0,
        queuedAt,
        startedAt,
        finishedAt,
        durationMs: 120,
        steps: [
          {
            id: stepId,
            jobId,
            runId,
            index: 0,
            name: 'emit-marker',
            uses: 'shell:echo',
            status: 'success',
            queuedAt,
            startedAt,
            finishedAt,
            durationMs: 120,
            outputs: { marker, persisted: true },
          },
        ],
      },
    ],
    artifacts: [`artifacts/${runId}/report.json`],
    metadata: { scenario: 'S-272.1', marker },
    result: {
      status: 'success',
      outputs: { marker, runId },
    },
  };
}

async function signIn(
  app: FastifyInstance,
  email: string,
  password: string,
): Promise<{ cookieHeader: string; csrfToken: string }> {
  const res = await app.inject({
    method: 'POST',
    url: '/auth/login',
    headers: { host: HOST },
    payload: { email, password },
  });
  expect(res.statusCode, `login failed for ${email}: ${res.body}`).toBe(200);
  const cookies = new Map<string, string>();
  for (const cookie of res.cookies) {
    cookies.set(cookie.name, cookie.value);
  }
  const accessCookie = cookies.get(COOKIE_ACCESS);
  const refreshCookie = cookies.get(COOKIE_REFRESH);
  const csrfCookie = cookies.get(COOKIE_CSRF);
  expect(accessCookie).toBeTruthy();
  expect(refreshCookie).toBeTruthy();
  expect(csrfCookie).toBeTruthy();
  return {
    cookieHeader: `${COOKIE_ACCESS}=${accessCookie}; ${COOKIE_REFRESH}=${refreshCookie}; ${COOKIE_CSRF}=${csrfCookie}`,
    csrfToken: csrfCookie!,
  };
}

function unwrapData<T>(payload: { ok: boolean; data: T }): T {
  expect(payload.ok).toBe(true);
  return payload.data;
}

const tempRoots: string[] = [];
let activeInstance: SecuredInstance | undefined;

afterEach(async () => {
  if (activeInstance) {
    const current = activeInstance;
    activeInstance = undefined;
    await current.close();
  } else {
    platform.reset();
  }
  await Promise.all(tempRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('S-272.1 — secured-mode state and auth persistence across restart', () => {
  // case: S-272.1
  it('preserves admin login, active API token, token revocation, document, KV entry, and completed workflow runs across restart', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'kb-s272-restart-'));
    tempRoots.push(tempDir);
    const sqliteFile = join(tempDir, 'platform.sqlite');
    const storageDir = join(tempDir, 'storage');

    const ctors = await loadPersistentConstructors();

    // ── Instance 1: bootstrap, authenticate, mint/revoke tokens, persist state ──
    const instance1 = await startSecuredInstance(sqliteFile, storageDir, ctors);
    activeInstance = instance1;

    const bootstrapOutcome = await ensureBootstrapAdmin({
      bootstrap: {
        adminEmail: ADMIN_EMAIL,
        adminPassword: ADMIN_PASSWORD,
        tenantId: TENANT_ID,
      },
      users: instance1.users,
      credentials: instance1.credentials,
      memberships: instance1.memberships,
      providers: await instance1.providers.operationalList(),
      bcryptCost: 4,
      logger: new NoOpLogger(),
    });
    expect(bootstrapOutcome).toBe('provisioned');

    const admin1 = await signIn(instance1.app, ADMIN_EMAIL, ADMIN_PASSWORD);
    const adminHeaders1 = {
      host: HOST,
      cookie: admin1.cookieHeader,
      'x-csrf-token': admin1.csrfToken,
    };

    // Confirm admin identity before minting tokens.
    const me1 = await instance1.app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: { host: HOST, cookie: admin1.cookieHeader },
    });
    expect(me1.statusCode).toBe(200);
    const adminProfile = unwrapData<{ userId: string; email: string; tenantId: string }>(me1.json());
    expect(adminProfile.email).toBe(ADMIN_EMAIL);
    expect(adminProfile.tenantId).toBe(TENANT_ID);

    // Mint active and revoked personal API tokens.
    const activeTokenRes = await instance1.app.inject({
      method: 'POST',
      url: '/auth/tokens',
      headers: adminHeaders1,
      payload: { name: 's272-active-token', expiresInDays: 30 },
    });
    expect(activeTokenRes.statusCode).toBe(201);
    const activeTokenCreated = unwrapData<{
      token: string;
      tokenRecord: { tokenId: string; name: string };
    }>(activeTokenRes.json());
    expect(activeTokenCreated.token).toMatch(/^kbl_pat_/);

    const revokedTokenRes = await instance1.app.inject({
      method: 'POST',
      url: '/auth/tokens',
      headers: adminHeaders1,
      payload: { name: 's272-revoked-token', expiresInDays: 30 },
    });
    expect(revokedTokenRes.statusCode).toBe(201);
    const revokedTokenCreated = unwrapData<{
      token: string;
      tokenRecord: { tokenId: string; name: string };
    }>(revokedTokenRes.json());
    expect(revokedTokenCreated.token).toMatch(/^kbl_pat_/);

    // Revoke the second token and verify immediate rejection.
    const revokeRes = await instance1.app.inject({
      method: 'POST',
      url: `/auth/tokens/${revokedTokenCreated.tokenRecord.tokenId}/revoke`,
      headers: adminHeaders1,
    });
    expect(revokeRes.statusCode).toBe(200);

    const revokedCheckBeforeRestart = await instance1.app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: { host: HOST, authorization: `Bearer ${revokedTokenCreated.token}` },
    });
    expect(revokedCheckBeforeRestart.statusCode).toBe(401);

    // Write one document via secured Gateway Platform API.
    const ensureRes = await instance1.app.inject({
      method: 'POST',
      url: '/platform/v1/documentDatabase/ensureCollection',
      headers: adminHeaders1,
      payload: { args: [DOC_COLLECTION] },
    });
    expect(ensureRes.statusCode, ensureRes.body).toBe(200);

    const insertRes = await instance1.app.inject({
      method: 'POST',
      url: '/platform/v1/documentDatabase/insertOne',
      headers: adminHeaders1,
      payload: { args: [DOC_COLLECTION, DOC_PAYLOAD] },
    });
    expect(insertRes.statusCode, insertRes.body).toBe(200);
    const insertedDoc = unwrapData<PersistedNoteDoc>(insertRes.json());
    expect(insertedDoc.id).toBeTruthy();
    expect(insertedDoc.title).toBe(DOC_PAYLOAD.title);
    expect(insertedDoc.body).toBe(DOC_PAYLOAD.body);
    expect(insertedDoc.revision).toBe(DOC_PAYLOAD.revision);

    // Write one KV entry via secured Gateway Platform API.
    const kvSetRes = await instance1.app.inject({
      method: 'POST',
      url: '/platform/v1/kvStore/set',
      headers: adminHeaders1,
      payload: { args: [KV_KEY, KV_VALUE] },
    });
    expect(kvSetRes.statusCode, kvSetRes.body).toBe(200);
    expect(unwrapData<boolean>(kvSetRes.json())).toBe(true);

    // Persist completed workflow run records on both documentDatabase-backed and IStorage-backed paths.
    const docsRun = makeCompletedRun('wf-s272-docs-001', '2026-12-22T12:00:00.000Z', 'sqlite-docs-run');
    const fsRun = makeCompletedRun('wf-s272-fs-001', '2026-12-22T12:01:00.000Z', 'fs-storage-run');
    await instance1.workflowStateStoreDocs.saveRun(docsRun);
    await instance1.workflowStateStoreFs.saveRun(fsRun);

    // Cleanly shut down Instance 1 and release all DB handles.
    activeInstance = undefined;
    await instance1.close();

    // Confirm real disk files exist before starting Instance 2.
    await expect(access(sqliteFile)).resolves.toBeUndefined();
    const encodedProjectId = Buffer.from(PROJECT_ID, 'utf8').toString('hex');
    const fsRunFile = join(storageDir, 'workflow', 'projects', `project-${encodedProjectId}`, 'runs', `${fsRun.id}.json`);
    await expect(access(fsRunFile)).resolves.toBeUndefined();

    // ── Instance 2: cold restart against the same temp directory ──
    const instance2 = await startSecuredInstance(sqliteFile, storageDir, ctors);
    activeInstance = instance2;

    // 0. Re-running bootstrap on restart is idempotent and does not overwrite the existing admin credential.
    const restartBootstrapOutcome = await ensureBootstrapAdmin({
      bootstrap: {
        adminEmail: ADMIN_EMAIL,
        adminPassword: 'DifferentIgnoredPassword!123',
        tenantId: TENANT_ID,
      },
      users: instance2.users,
      credentials: instance2.credentials,
      memberships: instance2.memberships,
      providers: await instance2.providers.operationalList(),
      bcryptCost: 4,
      logger: new NoOpLogger(),
    });
    expect(restartBootstrapOutcome).toBe('exists-active');

    // 1. Admin login still succeeds with original credentials.
    const admin2 = await signIn(instance2.app, ADMIN_EMAIL, ADMIN_PASSWORD);
    const adminHeaders2 = {
      host: HOST,
      cookie: admin2.cookieHeader,
      'x-csrf-token': admin2.csrfToken,
    };

    const meAdmin2 = await instance2.app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: { host: HOST, cookie: admin2.cookieHeader },
    });
    expect(meAdmin2.statusCode).toBe(200);
    expect(unwrapData(meAdmin2.json())).toEqual(adminProfile);

    // 2. Active scoped personal API token still authenticates after restart.
    const activeMeAfterRestart = await instance2.app.inject({
      method: 'GET',
      url: '/auth/me',
      headers: { host: HOST, authorization: `Bearer ${activeTokenCreated.token}` },
    });
    expect(activeMeAfterRestart.statusCode).toBe(200);
    expect(unwrapData(activeMeAfterRestart.json())).toEqual({
      ...adminProfile,
      principalKind: 'pat',
      capabilities: {
        manageApiTokens: false,
        manageRoles: false,
        manageSessions: false,
        manageUsers: false,
      },
    });

    const activePermsAfterRestart = await instance2.app.inject({
      method: 'GET',
      url: '/auth/permissions',
      headers: { host: HOST, authorization: `Bearer ${activeTokenCreated.token}` },
    });
    expect(activePermsAfterRestart.statusCode).toBe(200);

    // Token list persists both records with revocation metadata and never leaks raw tokens.
    const tokenListAfterRestart = await instance2.app.inject({
      method: 'GET',
      url: '/auth/tokens',
      headers: { host: HOST, cookie: admin2.cookieHeader },
    });
    expect(tokenListAfterRestart.statusCode).toBe(200);
    expect(tokenListAfterRestart.body).not.toContain(activeTokenCreated.token);
    expect(tokenListAfterRestart.body).not.toContain(revokedTokenCreated.token);
    const listedTokens = unwrapData<{
      tokens: Array<{ tokenId: string; name: string; revokedAt?: number }>;
    }>(tokenListAfterRestart.json()).tokens;
    expect(listedTokens.find((t) => t.tokenId === activeTokenCreated.tokenRecord.tokenId)?.revokedAt).toBeUndefined();
    expect(listedTokens.find((t) => t.tokenId === revokedTokenCreated.tokenRecord.tokenId)?.revokedAt).toBeTypeOf('number');

    // 3. Revoked API token is STILL rejected with 401 after restart.
    for (const req of [
      { method: 'GET' as const, url: '/auth/me' },
      { method: 'GET' as const, url: '/auth/permissions' },
      { method: 'POST' as const, url: '/platform/v1/kvStore/get', payload: { args: [KV_KEY] } },
    ]) {
      const res = await instance2.app.inject({
        method: req.method,
        url: req.url,
        headers: { host: HOST, authorization: `Bearer ${revokedTokenCreated.token}` },
        ...(req.payload ? { payload: req.payload } : {}),
      });
      expect(res.statusCode, `revoked token should stay 401 on ${req.method} ${req.url}`).toBe(401);
    }

    // 4. Persisted document returns its exact original ID and contents.
    const docGetRes = await instance2.app.inject({
      method: 'POST',
      url: '/platform/v1/documentDatabase/findById',
      headers: adminHeaders2,
      payload: { args: [DOC_COLLECTION, insertedDoc.id] },
    });
    expect(docGetRes.statusCode, docGetRes.body).toBe(200);
    const reloadedDoc = unwrapData<PersistedNoteDoc | null>(docGetRes.json());
    expect(reloadedDoc).not.toBeNull();
    expect(reloadedDoc).toMatchObject({
      id: insertedDoc.id,
      title: DOC_PAYLOAD.title,
      body: DOC_PAYLOAD.body,
      revision: DOC_PAYLOAD.revision,
    });

    // 5. Persisted KV entry returns its exact original value via admin session, while the persisted active PAT remains blocked from generic /platform/v1/* adapter dispatch.
    const kvGetRes = await instance2.app.inject({
      method: 'POST',
      url: '/platform/v1/kvStore/get',
      headers: adminHeaders2,
      payload: { args: [KV_KEY] },
    });
    expect(kvGetRes.statusCode, kvGetRes.body).toBe(200);
    expect(unwrapData<typeof KV_VALUE | null>(kvGetRes.json())).toEqual(KV_VALUE);

    const docGetWithToken = await instance2.app.inject({
      method: 'POST',
      url: '/platform/v1/documentDatabase/findById',
      headers: { host: HOST, authorization: `Bearer ${activeTokenCreated.token}` },
      payload: { args: [DOC_COLLECTION, insertedDoc.id] },
    });
    expect(docGetWithToken.statusCode, docGetWithToken.body).toBe(403);
    expect(docGetWithToken.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    const kvGetWithToken = await instance2.app.inject({
      method: 'POST',
      url: '/platform/v1/kvStore/get',
      headers: { host: HOST, authorization: `Bearer ${activeTokenCreated.token}` },
      payload: { args: [KV_KEY] },
    });
    expect(kvGetWithToken.statusCode, kvGetWithToken.body).toBe(403);
    expect(kvGetWithToken.json().error.code).toBe('KB_AUTH_FORBIDDEN');

    // 6. Both completed workflow run records return their exact original IDs and contents.
    const reloadedDocsRun = await instance2.workflowStateStoreDocs.getRun(docsRun.id);
    expect(reloadedDocsRun).toEqual(docsRun);

    const reloadedFsRun = await instance2.workflowStateStoreDocs.getRun(fsRun.id);
    expect(reloadedFsRun).toEqual(fsRun);

    const allRunIds = await instance2.workflowStateStoreDocs.getAllRunIds();
    expect(allRunIds).toEqual([docsRun.id, fsRun.id]);

    const reloadedFsOnly = await instance2.workflowStateStoreFs.getRun(fsRun.id);
    expect(reloadedFsOnly).toEqual(fsRun);
  });
});
