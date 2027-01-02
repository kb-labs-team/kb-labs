/**
 * Tests for the user-auth orchestration service (ADR-0020, Phase 1.15).
 *
 * Pulls together every store + provider + jwt + policy + password-policy
 * into the five operations the HTTP layer calls:
 *
 * - `login(providerInput, tenantId, deviceCtx)`
 * - `refresh(refreshToken)`
 * - `logout(refreshToken)`
 * - `changePassword(userId, currentFamilyId, current, next)`
 * - `activate(plainToken, password, deviceCtx)`
 *
 * Coverage focuses on the contract boundary: every not-ok user-facing
 * response collapses to a single opaque error code (CD-8); refresh
 * inherits reuse-detection + grace from the sessions-store; CD-1
 * (disabled user mid-session) is enforced here on the refresh path;
 * changePassword keeps the caller's family alive.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import bcrypt from 'bcryptjs';
import { createInMemoryDocumentDatabase } from '@kb-labs/sdk/testing';
import type { BaseDocument, IDocumentDatabase } from '@kb-labs/core-platform/adapters';
import { UsersStore } from '../users-store.js';
import { CredentialsStore } from '../credentials-store.js';
import { MembershipsStore } from '../memberships-store.js';
import { InvitesStore } from '../invites-store.js';
import { PasswordResetStore } from '../password-reset-store.js';
import { SessionsStore } from '../sessions-store.js';
import { ProviderRegistry } from '../provider-registry.js';
import { createEmailPasswordProvider } from '../providers/email-password.js';
import { createPasswordPolicy } from '../password-policy.js';
import { createUserAuthService, AuthError } from '../user-auth-service.js';
import { verifyUserRefreshToken } from '../jwt.js';
import { ensureBootstrapAdmin } from '../bootstrap-admin.js';
import { evaluateAuthReadiness } from '../auth-readiness.js';

const HOUR = 60 * 60 * 1000;
const tenant = 'kblabs-cloud';
const jwtConfig = { secret: 'test-secret-at-least-32-chars-long!!' };

let docs: IDocumentDatabase;
let users: UsersStore;
let credentials: CredentialsStore;
let memberships: MembershipsStore;
let invites: InvitesStore;
let passwordResets: PasswordResetStore;
let sessions: SessionsStore;
let svc: ReturnType<typeof createUserAuthService>;
let nowMs: number;

beforeEach(() => {
  nowMs = 1_000_000_000_000;
  docs = createInMemoryDocumentDatabase();
  users = new UsersStore(docs);
  credentials = new CredentialsStore(docs);
  memberships = new MembershipsStore(docs);
  invites = new InvitesStore(docs, () => nowMs);
  passwordResets = new PasswordResetStore(docs, () => nowMs);
  sessions = new SessionsStore(docs, { now: () => nowMs, refreshTtlMs: HOUR, graceWindowMs: 5_000 });

  const registry = new ProviderRegistry();
  registry.register(
    createEmailPasswordProvider({ users, credentials, tenantId: tenant, bcryptCost: 4 }),
  );

  svc = createUserAuthService({
    users,
    credentials,
    memberships,
    invites,
    passwordResets,
    sessions,
    providers: registry,
    passwordPolicy: createPasswordPolicy({ minLength: 8, maxLength: 256, hibpEnabled: false }),
    jwtConfig,
    accessTtlSec: 900,
    refreshTtlSec: 3600,
    bcryptCost: 4,
    now: () => nowMs,
  });
});

const seedActiveUser = async (
  email = 'alice@x.com',
  pw = 'correct-pw-12',
  group: 'tenant-admin' | 'tenant-member' = 'tenant-admin',
) => {
  const userId = `u-${email}`;
  await users.create({ userId, tenantId: tenant, email, status: 'active' });
  await credentials.setCredential({
    userId, providerId: 'email-password', hash: await bcrypt.hash(pw, 4),
  });
  await memberships.addMembership({ userId, tenantId: tenant, groupId: group });
  return userId;
};

// ─── login ──────────────────────────────────────────────────────────────

describe('login', () => {
  it('happy path issues access + refresh + csrf and creates a session', async () => {
    const userId = await seedActiveUser();
    const r = await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
      tenant,
      { userAgent: 'TestUA', ip: '1.2.3.4' },
    );
    expect(r.user).toMatchObject({ userId, email: 'alice@x.com', tenantId: tenant });
    expect(r.access.token).toBeTypeOf('string');
    expect(r.refresh.token).toBeTypeOf('string');
    expect(r.csrf).toBeTypeOf('string');
    expect(await sessions.listFamiliesByUser(userId)).toHaveLength(1);
  });

  it('collapses every failure to AuthError("invalid_credentials") (CD-8)', async () => {
    await expect(
      svc.login(
        { providerId: 'email-password', input: { email: 'nobody@x.com', password: 'whatever' } },
        tenant,
        {},
      ),
    ).rejects.toMatchObject({ name: 'AuthError', code: 'invalid_credentials' });

    const userId = await seedActiveUser();
    await users.setStatus(userId, 'disabled');
    await expect(
      svc.login(
        { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
        tenant,
        {},
      ),
    ).rejects.toMatchObject({ code: 'invalid_credentials' });
  });

  it('throws unknown_provider for an unregistered providerId', async () => {
    await expect(
      svc.login({ providerId: 'google', input: {} }, tenant, {}),
    ).rejects.toMatchObject({ code: 'unknown_provider' });
  });

  it('records device context (userAgent + ip) on the session family', async () => {
    const userId = await seedActiveUser();
    await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
      tenant,
      { userAgent: 'TestUA', ip: '9.9.9.9' },
    );
    const fams = await sessions.listFamiliesByUser(userId);
    expect(fams[0]).toMatchObject({ userAgent: 'TestUA', ipFirst: '9.9.9.9' });
  });
});

// ─── refresh ────────────────────────────────────────────────────────────

describe('refresh', () => {
  it('happy path rotates tokens', async () => {
    await seedActiveUser();
    const loggedIn = await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
      tenant, {},
    );
    nowMs += 1_000;
    const r = await svc.refresh(loggedIn.refresh.token);
    expect(r.access.token).toBeTypeOf('string');
    expect(r.refresh.token).toBeTypeOf('string');
    expect(r.refresh.token).not.toBe(loggedIn.refresh.token);
  });

  it('throws invalid_refresh for a bogus refresh JWT', async () => {
    await expect(svc.refresh('not-a-jwt')).rejects.toMatchObject({ code: 'invalid_refresh' });
  });

  it('rejects an access token presented as a refresh', async () => {
    await seedActiveUser();
    const loggedIn = await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
      tenant, {},
    );
    await expect(svc.refresh(loggedIn.access.token)).rejects.toMatchObject({ code: 'invalid_refresh' });
  });

  it('CD-1: refresh by a disabled user fails AND revokes the family', async () => {
    const userId = await seedActiveUser();
    const loggedIn = await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
      tenant, {},
    );
    await users.setStatus(userId, 'disabled');
    nowMs += 1_000;
    await expect(svc.refresh(loggedIn.refresh.token)).rejects.toMatchObject({ code: 'user_disabled' });
    expect(await sessions.listFamiliesByUser(userId)).toHaveLength(0);
  });

  it('past-grace reuse throws refresh_reuse and the family is dead', async () => {
    const userId = await seedActiveUser();
    const loggedIn = await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
      tenant, {},
    );
    await svc.refresh(loggedIn.refresh.token);
    nowMs += 10_000;
    await expect(svc.refresh(loggedIn.refresh.token)).rejects.toMatchObject({ code: 'refresh_reuse' });
    expect(await sessions.listFamiliesByUser(userId)).toHaveLength(0);
  });

  it('grace-window retry succeeds and keeps the family alive', async () => {
    const userId = await seedActiveUser();
    const loggedIn = await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
      tenant, {},
    );
    const first = await svc.refresh(loggedIn.refresh.token);
    nowMs += 2_000; // still in 5s grace
    const second = await svc.refresh(loggedIn.refresh.token);
    // Same replacement on both calls — single new refresh issued. Identity is
    // the jti, NOT the JWT string: the token is re-signed on every call with
    // the wall-clock `iat` (jose reads Date.now, not the injected `now`), so
    // the strings differ whenever a real second boundary falls in between.
    const a = await verifyUserRefreshToken(first.refresh.token, jwtConfig);
    const b = await verifyUserRefreshToken(second.refresh.token, jwtConfig);
    expect(a.ok).toBe(true);
    expect(b.ok).toBe(true);
    if (!a.ok || !b.ok) { throw new Error('Expected both refresh tokens to verify'); }
    expect(b.payload.jti).toBe(a.payload.jti);
    expect(b.payload.familyId).toBe(a.payload.familyId);
    expect(await sessions.listFamiliesByUser(userId)).toHaveLength(1);
  });

  describe('grace retry across a wall-clock second boundary', () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it('re-signs the same replacement jti with a different JWT string (iat moved), family stays alive', async () => {
      const userId = await seedActiveUser();
      const loggedIn = await svc.login(
        { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
        tenant, {},
      );
      // Pin the real clock 1ms before a second boundary (this is the timing
      // that made the string-equality assertion flaky in CI).
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(1_700_000_000_999);
      const first = await svc.refresh(loggedIn.refresh.token);
      vi.setSystemTime(1_700_000_001_001);
      nowMs += 2_000; // still in 5s grace by the injected clock
      const second = await svc.refresh(loggedIn.refresh.token);

      expect(second.refresh.token).not.toBe(first.refresh.token); // iat differs
      const a = await verifyUserRefreshToken(first.refresh.token, jwtConfig);
      const b = await verifyUserRefreshToken(second.refresh.token, jwtConfig);
      expect(a.ok).toBe(true);
      expect(b.ok).toBe(true);
      if (!a.ok || !b.ok) { throw new Error('Expected both refresh tokens to verify'); }
      expect(b.payload.jti).toBe(a.payload.jti);
      expect(await sessions.listFamiliesByUser(userId)).toHaveLength(1);
    });
  });
});

// ─── logout ─────────────────────────────────────────────────────────────

describe('logout', () => {
  it('revokes the family of the presented refresh', async () => {
    const userId = await seedActiveUser();
    const loggedIn = await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
      tenant, {},
    );
    await svc.logout(loggedIn.refresh.token);
    expect(await sessions.listFamiliesByUser(userId)).toHaveLength(0);
  });

  it('is idempotent (already-logged-out / unknown token)', async () => {
    await expect(svc.logout('garbage')).resolves.not.toThrow();
  });
});

// ─── changePassword ────────────────────────────────────────────────────

describe('changePassword', () => {
  it('happy: rewrites credential, kills other families, keeps current alive', async () => {
    const userId = await seedActiveUser();
    const sessA = await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
      tenant, { userAgent: 'A' },
    );
    const sessB = await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
      tenant, { userAgent: 'B' },
    );

    await svc.changePassword({
      userId,
      currentFamilyId: sessA.familyId,
      currentPassword: 'correct-pw-12',
      newPassword: 'brand-new-pw-99',
    });

    // sessA still alive, sessB dead.
    const fams = await sessions.listFamiliesByUser(userId);
    expect(fams).toHaveLength(1);
    expect(fams[0]?.familyId).toBe(sessA.familyId);

    // Old password no longer works; new one does.
    await expect(
      svc.login({ providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } }, tenant, {}),
    ).rejects.toMatchObject({ code: 'invalid_credentials' });

    const reLogin = await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'brand-new-pw-99' } },
      tenant, {},
    );
    expect(reLogin.user.userId).toBe(userId);

    // The dead family's refresh cannot be used to authenticate.
    await expect(svc.refresh(sessB.refresh.token)).rejects.toMatchObject({ code: 'invalid_refresh' });
  });

  it('wrong current password → invalid_current_password and no state change', async () => {
    const userId = await seedActiveUser();
    const sess = await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
      tenant, {},
    );
    await expect(svc.changePassword({
      userId, currentFamilyId: sess.familyId,
      currentPassword: 'WRONG', newPassword: 'brand-new-pw-99',
    })).rejects.toMatchObject({ code: 'invalid_current_password' });

    // Original password still works.
    await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
      tenant, {},
    );
  });

  it('weak new password → weak_password with structured reason', async () => {
    const userId = await seedActiveUser();
    const sess = await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
      tenant, {},
    );
    await expect(svc.changePassword({
      userId, currentFamilyId: sess.familyId,
      currentPassword: 'correct-pw-12', newPassword: 'short',
    })).rejects.toMatchObject({ code: 'weak_password', reason: 'too_short' });
  });

  // case: S-222.11
  it('bootstrap after a user password change does not compare against the original password', async () => {
    const originalPassword = 'Bootstrap-Password-12';
    const bootstrap = { adminEmail: 'alice@x.com', adminPassword: originalPassword, tenantId: tenant };
    const bootstrapProviders = [{ id: 'email-password', kind: 'password' as const, operational: { state: 'operational' as const, checkedAt: 0 } }];
    const bootstrapErrors: unknown[] = [];
    const bootstrapLogger = { info: () => undefined, warn: () => undefined, error: (...args: unknown[]) => { bootstrapErrors.push(args); } };
    await ensureBootstrapAdmin({ bootstrap, users, credentials, memberships, providers: bootstrapProviders, bcryptCost: 4, logger: bootstrapLogger });
    const userId = (await users.findByEmailTenant(bootstrap.adminEmail, tenant))!.userId;
    const session = await svc.login(
      { providerId: 'email-password', input: { email: bootstrap.adminEmail, password: originalPassword } },
      tenant, {},
    );
    await svc.changePassword({
      userId,
      currentFamilyId: session.familyId,
      currentPassword: originalPassword,
      newPassword: 'Changed-Password-34',
    });

    await expect(ensureBootstrapAdmin({ bootstrap, users, credentials, memberships, providers: bootstrapProviders, bcryptCost: 4, logger: bootstrapLogger }))
      .resolves.toBe('exists-active');
    expect(bootstrapErrors).toHaveLength(0);
    await expect(svc.login(
      { providerId: 'email-password', input: { email: bootstrap.adminEmail, password: 'Changed-Password-34' } },
      tenant, {},
    )).resolves.toMatchObject({ user: { userId } });
    await expect(evaluateAuthReadiness({
      authEnabled: true,
      loopbackOnly: false,
      tenantId: tenant,
      jwtSecretIsDefault: false,
      bootstrap: { status: 'exists-active', email: bootstrap.adminEmail },
      users,
      memberships,
      credentials,
      providers: [{ id: 'email-password', kind: 'password', operational: { state: 'operational', checkedAt: 0 } }],
    })).resolves.toMatchObject({ ok: true, activeAdmins: 1 });
  });
});

// ─── activate ──────────────────────────────────────────────────────────

describe('activate', () => {
  it('happy: creates user, credential, membership, consumes invite, auto-logs in', async () => {
    // admin issues invite
    const { activationToken } = await invites.createInvite({
      email: 'bob@x.com', tenantId: tenant,
      groupId: 'tenant-member', authMode: 'password', createdBy: 'admin', ttlMs: HOUR,
    });

    const r = await svc.activate({
      activationToken,
      password: 'fresh-pw-1234',
      deviceCtx: { userAgent: 'IE5' },
    });

    expect(r.user.email).toBe('bob@x.com');
    expect(r.user.tenantId).toBe(tenant);
    expect(r.access.token).toBeTypeOf('string');
    expect(r.refresh.token).toBeTypeOf('string');

    // User is active.
    const u = await users.findByEmailTenant('bob@x.com', tenant);
    expect(u!.status).toBe('active');
    // Membership matches the invite.
    const m = await memberships.listByUser(u!.userId);
    expect(m[0]?.groupId).toBe('tenant-member');
    // Token cannot be reused.
    const second = await invites.findByToken(activationToken);
    expect(second.kind).toBe('invalid');
  });

  it('unknown token → unknown_invite, no side-effects', async () => {
    await expect(svc.activate({
      activationToken: 'definitely-not-real', password: 'fresh-pw-1234', deviceCtx: {},
    })).rejects.toMatchObject({ code: 'unknown_invite' });
  });

  it('expired invite → catalogued invalid invite', async () => {
    const { activationToken } = await invites.createInvite({
      email: 'bob@x.com', tenantId: tenant,
      groupId: 'tenant-member', authMode: 'password', createdBy: 'admin', ttlMs: 1,
    });
    nowMs += 10;
    await expect(svc.activate({
      activationToken, password: 'fresh-pw-1234', deviceCtx: {},
    })).rejects.toMatchObject({ code: 'KB_AUTH_INVALID_INVITE' });
  });

  it('weak password → weak_password and invite stays usable', async () => {
    const { activationToken } = await invites.createInvite({
      email: 'bob@x.com', tenantId: tenant,
      groupId: 'tenant-member', authMode: 'password', createdBy: 'admin', ttlMs: HOUR,
    });
    await expect(svc.activate({
      activationToken, password: 'short', deviceCtx: {},
    })).rejects.toMatchObject({ code: 'weak_password' });

    // Invite still active so the user can retry with a proper password.
    expect((await invites.findByToken(activationToken)).kind).toBe('ok');
  });

  it('two parallel activations of the same token → exactly one account, one winner (TOCTOU)', async () => {
    const { activationToken } = await invites.createInvite({
      email: 'race@x.com', tenantId: tenant,
      groupId: 'tenant-member', authMode: 'password', createdBy: 'admin', ttlMs: HOUR,
    });

    // Fire both with the identical valid token + password concurrently.
    // The atomic consume() gate must let exactly one through to account
    // creation; the loser must reject cleanly (catalogued invalid invite) WITHOUT
    // creating a second user or crashing on the unique-email index.
    const settled = await Promise.allSettled([
      svc.activate({ activationToken, password: 'fresh-pw-1234', deviceCtx: {} }),
      svc.activate({ activationToken, password: 'fresh-pw-1234', deviceCtx: {} }),
    ]);

    const fulfilled = settled.filter((s) => s.status === 'fulfilled');
    const rejected = settled.filter((s) => s.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: 'KB_AUTH_INVALID_INVITE' });

    // Exactly one user account exists for that email in the tenant.
    const all = await users.listByTenant(tenant);
    expect(all.filter((u) => u.email === 'race@x.com')).toHaveLength(1);
  });
});

describe('admin-generated password reset', () => {
  it('consumes once, changes the password, and revokes every session family', async () => {
    const userId = await seedActiveUser();
    const session = await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
      tenant, {},
    );
    const reset = await svc.issuePasswordReset({ userId, tenantId: tenant, createdBy: 'admin', ttlMs: HOUR });

    await svc.completePasswordReset({ token: reset.token, newPassword: 'Replacement123!' });
    expect(await sessions.listFamiliesByUser(userId)).toHaveLength(0);
    await expect(svc.refresh(session.refresh.token)).rejects.toMatchObject({ code: 'invalid_refresh' });
    await expect(svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } }, tenant, {},
    )).rejects.toMatchObject({ code: 'invalid_credentials' });
    await expect(svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'Replacement123!' } }, tenant, {},
    )).resolves.toMatchObject({ user: { userId } });
    await expect(svc.completePasswordReset({ token: reset.token, newPassword: 'AnotherPassword123!' }))
      .rejects.toMatchObject({ code: 'KB_AUTH_INVALID_PASSWORD_RESET' });
  });

  // case: S-222.11
  it('bootstrap after reset-by-link accepts the active admin without rechecking the old secret', async () => {
    const originalPassword = 'Bootstrap-Password-12';
    const bootstrap = { adminEmail: 'alice@x.com', adminPassword: originalPassword, tenantId: tenant };
    const bootstrapProviders = [{ id: 'email-password', kind: 'password' as const, operational: { state: 'operational' as const, checkedAt: 0 } }];
    const bootstrapLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };
    await ensureBootstrapAdmin({ bootstrap, users, credentials, memberships, providers: bootstrapProviders, bcryptCost: 4, logger: bootstrapLogger });
    const userId = (await users.findByEmailTenant(bootstrap.adminEmail, tenant))!.userId;
    const reset = await svc.issuePasswordReset({ userId, tenantId: tenant, createdBy: 'admin', ttlMs: HOUR });
    await svc.completePasswordReset({ token: reset.token, newPassword: 'Reset-Link-Password-56' });

    await expect(ensureBootstrapAdmin({ bootstrap, users, credentials, memberships, providers: bootstrapProviders, bcryptCost: 4, logger: bootstrapLogger }))
      .resolves.toBe('exists-active');
    await expect(svc.login(
      { providerId: 'email-password', input: { email: bootstrap.adminEmail, password: 'Reset-Link-Password-56' } },
      tenant, {},
    )).resolves.toMatchObject({ user: { userId } });
    await expect(evaluateAuthReadiness({
      authEnabled: true,
      loopbackOnly: false,
      tenantId: tenant,
      jwtSecretIsDefault: false,
      bootstrap: { status: 'exists-active', email: bootstrap.adminEmail },
      users,
      memberships,
      credentials,
      providers: [{ id: 'email-password', kind: 'password', operational: { state: 'operational', checkedAt: 0 } }],
    })).resolves.toMatchObject({ ok: true, activeAdmins: 1 });
  });
});

// ─── AuthError shape ───────────────────────────────────────────────────

describe('AuthError', () => {
  it('exposes a code and is an Error instance', () => {
    const e = new AuthError('invalid_credentials');
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('AuthError');
    expect(e.code).toBe('invalid_credentials');
  });
});

// ─── R2-C2, R2-M2, R2-M3: transactional RBAC activate + surface ────────

describe('activate (RBAC transactional) & session surface (R2-C2, R2-M2, R2-M3)', () => {
  it('login explicitly records surface browser (and supports explicit cli override)', async () => {
    const userId = await seedActiveUser();
    const browserSess = await svc.login(
      { providerId: 'email-password', input: { email: 'alice@x.com', password: 'correct-pw-12' } },
      tenant,
      {},
    );
    expect((await sessions.getFamily(browserSess.familyId))?.surface).toBe('browser');

    const cliSess = await svc.login(
      {
        providerId: 'email-password',
        input: { email: 'alice@x.com', password: 'correct-pw-12' },
        surface: 'cli',
      },
      tenant,
      {},
    );
    expect((await sessions.getFamily(cliSess.familyId))?.surface).toBe('cli');
    expect(await sessions.listFamiliesByUser(userId)).toHaveLength(2);
  });

  it('rejects sso-only and unexpected authMode values via strict allowlist without consuming invite', async () => {
    const ssoInv = await invites.createInvite({
      email: 'sso@x.com',
      tenantId: tenant,
      authMode: 'sso-only',
      createdBy: 'admin',
      ttlMs: HOUR,
    });
    await expect(
      svc.activate({
        activationToken: ssoInv.activationToken,
        password: 'strong-password-123',
        deviceCtx: {},
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_INVALID_INVITE' });
    expect((await invites.findById(ssoInv.inviteId))?.status).toBe('active');

    // Simulate tampered/unexpected authMode directly in DB
    const tamperedInv = await invites.createInvite({
      email: 'tampered@x.com',
      tenantId: tenant,
      authMode: 'password',
      createdBy: 'admin',
      ttlMs: HOUR,
    });
    await docs.updateOne<BaseDocument & { inviteId: string; authMode?: string }>(
      'invites',
      { inviteId: { $eq: tamperedInv.inviteId } },
      { $set: { authMode: 'bogus-mode' } },
    );
    await expect(
      svc.activate({
        activationToken: tamperedInv.activationToken,
        password: 'strong-password-123',
        deviceCtx: {},
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_INVALID_INVITE' });
    expect((await invites.findById(tamperedInv.inviteId))?.status).toBe('active');
  });

  it('enforces issuer ceiling, snapshot validation, atomic rollback, canonical RBAC bindings, and surface inside one transaction', async () => {
    const { RolesStore } = await import('../roles-store.js');
    const { RoleBindingsStore } = await import('../role-bindings-store.js');
    const { ProjectMembershipsStore } = await import('../project-memberships-store.js');
    const { PolicyRevisionsStore } = await import('../policy-revisions-store.js');
    const { SecurityAuditStore } = await import('../security-audit-store.js');
    const { createPolicyPDP } = await import('../policy-pdp.js');
    const { buildInvitePermissionSnapshot } = await import('../invites-store.js');

    const policyRevisions = new PolicyRevisionsStore(docs);
    const roles = new RolesStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions, now: () => nowMs });
    const projectMemberships = new ProjectMembershipsStore(docs, {
      policyRevisions,
      now: () => nowMs,
    });
    const securityAudit = new SecurityAuditStore(docs, () => nowMs);
    const pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      now: () => nowMs,
    });

    await policyRevisions.initializeForNewTenant(tenant);
    await roles.ensureBuiltInRoles(tenant);
    await policyRevisions.ensureRevision(tenant);
    await users.create({
      userId: 'u-issuer',
      tenantId: tenant,
      email: 'issuer@x.com',
      status: 'active',
    });
    await roleBindings.addBinding({
      tenantId: tenant,
      scopeType: 'organization',
      userId: 'u-issuer',
      roleId: 'org-admin',
      originType: 'manual',
      grantedBy: 'system',
    });

    const registry = new ProviderRegistry();
    registry.register(
      createEmailPasswordProvider({ users, credentials, tenantId: tenant, bcryptCost: 4 }),
    );
    const rbacSvc = createUserAuthService({
      users,
      credentials,
      memberships,
      invites,
      passwordResets,
      sessions,
      providers: registry,
      passwordPolicy: createPasswordPolicy({ minLength: 8, maxLength: 256, hibpEnabled: false }),
      jwtConfig,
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
      projectExists: async (_tenantId, projectId) => projectId === 'project-alpha',
      now: () => nowMs,
    });

    const orgMemberRole = (await roles.getRole(tenant, 'org-member'))!;
    const devRole = (await roles.getRole(tenant, 'developer'))!;
    const revBefore = await policyRevisions.getRevision(tenant);

    // 1. Missing snapshot fails closed without burning invite or creating user
    const missingSnap = await invites.createInvite({
      email: 'nosnap@x.com',
      tenantId: tenant,
      authMode: 'password',
      orgRoleIds: ['org-member'],
      createdBy: 'u-issuer',
      ttlMs: HOUR,
    });
    await expect(
      rbacSvc.activate({
        activationToken: missingSnap.activationToken,
        password: 'strong-password-123',
        deviceCtx: {},
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });
    expect((await invites.findById(missingSnap.inviteId))?.status).toBe('active');
    expect(await users.findByEmailTenant('nosnap@x.com', tenant)).toBeNull();

    // 2. Demoted issuer fails closed without burning invite
    const invDemoted = await invites.createInvite({
      email: 'demoted-issuer@x.com',
      tenantId: tenant,
      authMode: 'password',
      projectPolicies: [{ projectId: 'project-alpha', roleIds: ['developer'] }],
      approvedPermissionsSnapshot: buildInvitePermissionSnapshot({
        orgRoles: [{ roleId: 'org-member', permissions: orgMemberRole.permissions }],
        projectRoles: [
          {
            projectId: 'project-alpha',
            roleId: 'developer',
            permissions: devRole.permissions,
          },
        ],
      }),
      durableInviteDelegation: false,
      createdBy: 'u-issuer',
      ttlMs: HOUR,
    });
    await roleBindings.setManualRolesForScope({
      tenantId: tenant,
      scopeType: 'organization',
      userId: 'u-issuer',
      roleIds: ['guest'],
      grantedBy: 'system',
    });
    await expect(
      rbacSvc.activate({
        activationToken: invDemoted.activationToken,
        password: 'strong-password-123',
        deviceCtx: {},
      }),
    ).rejects.toMatchObject({ code: 'KB_AUTH_PRIVILEGE_ESCALATION', httpStatus: 403 });
    expect((await invites.findById(invDemoted.inviteId))?.status).toBe('active');
    expect(await users.findByEmailTenant('demoted-issuer@x.com', tenant)).toBeNull();

    // 3. Re-promote issuer -> succeeds, writes canonical RBAC bindings (NOT legacy memberships), bumps revision, sets surface='browser'
    await roleBindings.setManualRolesForScope({
      tenantId: tenant,
      scopeType: 'organization',
      userId: 'u-issuer',
      roleIds: ['org-admin'],
      grantedBy: 'system',
    });
    const revPreSuccess = await policyRevisions.getRevision(tenant);
    const activated = await rbacSvc.activate({
      activationToken: invDemoted.activationToken,
      password: 'strong-password-123',
      deviceCtx: { userAgent: 'Browser' },
    });
    expect(await policyRevisions.getRevision(tenant)).toBeGreaterThan(revPreSuccess);
    expect(await policyRevisions.getRevision(tenant)).toBeGreaterThan(revBefore);
    expect((await sessions.getFamily(activated.familyId))?.surface).toBe('browser');
    expect((await invites.findById(invDemoted.inviteId))?.status).toBe('used');
    // No legacy memberships row written when canonical RBAC stores are active
    expect(await memberships.listByUser(activated.user.userId)).toHaveLength(0);
    const bindings = await roleBindings.listBindingsForUser(tenant, activated.user.userId);
    expect(
      bindings.some(
        (b) =>
          b.scopeType === 'organization' &&
          b.roleId === 'org-member' &&
          b.originType === 'manual',
      ),
    ).toBe(true);
    expect(
      bindings.some(
        (b) =>
          b.scopeType === 'project' &&
          b.projectId === 'project-alpha' &&
          b.roleId === 'developer' &&
          b.originType === 'manual',
      ),
    ).toBe(true);
  });

  it('R4-H2: password invite activation fails closed when projectExists is missing or returns false without tombstone', async () => {
    const { createInMemoryDocumentDatabase } = await import('@kb-labs/core-platform/inmemory');
    const { PolicyRevisionsStore } = await import('../policy-revisions-store.js');
    const { RolesStore } = await import('../roles-store.js');
    const { RoleBindingsStore } = await import('../role-bindings-store.js');
    const { ProjectMembershipsStore } = await import('../project-memberships-store.js');
    const { SecurityAuditStore } = await import('../security-audit-store.js');
    const { createPolicyPDP } = await import('../policy-pdp.js');
    const { buildInvitePermissionSnapshot } = await import('../invites-store.js');

    const tenant = 'tenant-r4h2';
    const docs = createInMemoryDocumentDatabase();
    const users = new UsersStore(docs);
    const credentials = new CredentialsStore(docs);
    const memberships = new MembershipsStore(docs);
    const sessions = new SessionsStore(docs, { refreshTtlMs: HOUR, graceWindowMs: 5_000 });
    const invites = new InvitesStore(docs, () => nowMs);
    const passwordResets = new PasswordResetStore(docs);
    const policyRevisions = new PolicyRevisionsStore(docs);
    const roles = new RolesStore(docs, { policyRevisions });
    const roleBindings = new RoleBindingsStore(docs, { policyRevisions, now: () => nowMs });
    const projectMemberships = new ProjectMembershipsStore(docs, { policyRevisions, now: () => nowMs });
    const securityAudit = new SecurityAuditStore(docs);
    const pdp = createPolicyPDP({
      users,
      roles,
      roleBindings,
      projectMemberships,
      policyRevisions,
      now: () => nowMs,
    });

    await policyRevisions.initializeForNewTenant(tenant);
    await roles.ensureBuiltInRoles(tenant);
    await users.create({
      userId: 'u-issuer-r4h2',
      tenantId: tenant,
      email: 'issuer-r4h2@x.com',
      status: 'active',
    });
    await roleBindings.addBinding({
      tenantId: tenant,
      scopeType: 'organization',
      userId: 'u-issuer-r4h2',
      roleId: 'org-admin',
      originType: 'manual',
      grantedBy: 'system',
    });

    const registry = new ProviderRegistry();
    registry.register(
      createEmailPasswordProvider({ users, credentials, tenantId: tenant, bcryptCost: 4 }),
    );
    const existingProjects = new Set<string>(['project-alpha']);
    const commonOpts = {
      users,
      credentials,
      memberships,
      invites,
      passwordResets,
      sessions,
      providers: registry,
      passwordPolicy: createPasswordPolicy({ minLength: 8, maxLength: 256, hibpEnabled: false }),
      jwtConfig,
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
      now: () => nowMs,
    };

    const svcWithoutProjectExists = createUserAuthService(commonOpts);
    const svcWithMutableProjects = createUserAuthService({
      ...commonOpts,
      projectExists: async (_tenantId, projectId) => existingProjects.has(projectId),
    });

    const orgMemberRole = (await roles.getRole(tenant, 'org-member'))!;
    const devRole = (await roles.getRole(tenant, 'developer'))!;
    const inv = await invites.createInvite({
      email: 'vanished-pw@x.com',
      tenantId: tenant,
      authMode: 'password',
      projectPolicies: [{ projectId: 'project-alpha', roleIds: ['developer'] }],
      approvedPermissionsSnapshot: buildInvitePermissionSnapshot({
        orgRoles: [{ roleId: 'org-member', permissions: orgMemberRole.permissions }],
        projectRoles: [
          {
            projectId: 'project-alpha',
            roleId: 'developer',
            permissions: devRole.permissions,
          },
        ],
      }),
      createdBy: 'u-issuer-r4h2',
      ttlMs: HOUR,
    });

    // Missing projectExists fails closed
    await expect(
      svcWithoutProjectExists.activate({
        activationToken: inv.activationToken,
        password: 'strong-password-123',
        deviceCtx: {},
      }),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_RESOURCE_NOT_FOUND', httpStatus: 404 });
    expect((await invites.findById(inv.inviteId))?.status).toBe('active');
    expect(await users.findByEmailTenant('vanished-pw@x.com', tenant)).toBeNull();
    expect(await roleBindings.listBindingsByTenant(tenant, { originRef: `invite:${inv.inviteId}` })).toHaveLength(0);

    // Project removed without tombstone fails closed
    existingProjects.delete('project-alpha');
    await expect(
      svcWithMutableProjects.activate({
        activationToken: inv.activationToken,
        password: 'strong-password-123',
        deviceCtx: {},
      }),
    ).rejects.toMatchObject({ code: 'KB_RUNTIME_RESOURCE_NOT_FOUND', httpStatus: 404 });
    expect((await invites.findById(inv.inviteId))?.status).toBe('active');
    expect(await users.findByEmailTenant('vanished-pw@x.com', tenant)).toBeNull();
    expect(await roleBindings.listBindingsByTenant(tenant, { originRef: `invite:${inv.inviteId}` })).toHaveLength(0);
  });
});
