/** @vitest-environment jsdom */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  authAwareFetchAdapter,
  normalizeApiTokensList,
  normalizeInvitesList,
  normalizePlatformAppsList,
  normalizeProjectAccess,
  normalizeRolesList,
  normalizeSessionsList,
  normalizeUsersList,
} from '../use-auth-queries.js';

afterEach(() => {
  vi.unstubAllGlobals();
  if (typeof document !== 'undefined') {
    document.cookie = 'kb_csrf=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/';
  }
});

describe('use-auth-queries runtime normalizers', () => {
  // case: S-102.4
  it('normalizes Gateway { sessions } envelope, plain arrays, and missing userAgent without crashing', () => {
    const sample = {
      familyId: 'fam-1',
      userAgent: 'Mozilla/5.0',
      ipFirst: '127.0.0.1',
      lastUsedAt: '2026-12-26T14:00:00.000Z',
      isCurrent: true,
    };
    const withoutUa = {
      familyId: 'fam-2',
      ipFirst: '127.0.0.1',
      lastUsedAt: '2026-12-26T14:00:00.000Z',
      isCurrent: false,
    };

    expect(normalizeSessionsList({ sessions: [sample] })).toEqual([sample]);
    expect(normalizeSessionsList({ ok: true, data: { sessions: [sample] } })).toEqual([sample]);
    expect(normalizeSessionsList({ sessions: [withoutUa] })).toEqual([{ ...withoutUa, userAgent: '' }]);
    expect(normalizeSessionsList([sample])).toEqual([sample]);
    expect(normalizeSessionsList({})).toEqual([]);
    expect(normalizeSessionsList(null)).toEqual([]);
  });

  // case: S-102.4
  it('rebuilds X-CSRF-Token from the rotated kb_csrf cookie when retrying after 401 refresh', async () => {
    document.cookie = 'kb_csrf=stale-csrf; path=/';
    const seenHeaders: Array<string | null> = [];
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/auth/refresh')) {
        document.cookie = 'kb_csrf=rotated-csrf; path=/';
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      seenHeaders.push(new Headers(init?.headers).get('X-CSRF-Token'));
      if (seenHeaders.length === 1) {
        return new Response(JSON.stringify({ ok: false }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', mockFetch);

    const res = await authAwareFetchAdapter('/api/v1/projects/p1/execution-residency', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': 'stale-csrf' },
      body: JSON.stringify({ executionResidency: null }),
    });

    expect(res.status).toBe(200);
    expect(seenHeaders).toEqual(['stale-csrf', 'rotated-csrf']);
  });

  it('does not attach X-CSRF-Token on cross-origin mutating 401 retries', async () => {
    document.cookie = 'kb_csrf=host-only-csrf; path=/';
    const seenHeaders: Array<string | null> = [];
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes('/auth/refresh')) {
        document.cookie = 'kb_csrf=rotated-host-csrf; path=/';
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      seenHeaders.push(new Headers(init?.headers).get('X-CSRF-Token'));
      if (seenHeaders.length === 1) {
        return new Response(JSON.stringify({ ok: false }), { status: 401 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal('fetch', mockFetch);

    const res = await authAwareFetchAdapter('https://cross-origin.example/api/v1/items', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'test' }),
    });

    expect(res.status).toBe(200);
    expect(seenHeaders).toEqual([null, null]);
  });

  // case: S-103.8
  it('normalizes API tokens envelopes', () => {
    const token = { tokenId: 'tok-1', name: 'CI', issuedAt: 1 };
    expect(normalizeApiTokensList({ tokens: [token] })).toEqual([token]);
    expect(normalizeApiTokensList({ ok: true, data: { tokens: [token] } })).toEqual([token]);
    expect(normalizeApiTokensList([token])).toEqual([token]);
  });

  // case: S-106.1
  it('normalizes users, invites, roles, and platform apps envelopes', () => {
    expect(normalizeUsersList({ users: [{ userId: 'u1' }] })).toEqual([{ userId: 'u1' }]);
    expect(normalizeInvitesList({ invites: [{ inviteId: 'i1' }] })).toEqual([{ inviteId: 'i1' }]);
    expect(normalizeRolesList({ ok: true, data: { roles: [{ roleId: 'r1' }] } })).toEqual([{ roleId: 'r1' }]);
    expect(normalizeRolesList([{ roleId: 'r2' }])).toEqual([{ roleId: 'r2' }]);
    expect(normalizePlatformAppsList({ ok: true, data: { apps: [{ appId: 'a1' }] } })).toEqual([{ appId: 'a1' }]);
  });

  // case: S-401.2
  it('normalizes project access envelope with guaranteed members array', () => {
    expect(normalizeProjectAccess({ ok: true, data: { projectId: 'p1', visibility: 'private' } })).toEqual({
      projectId: 'p1',
      visibility: 'private',
      members: [],
    });
    expect(normalizeProjectAccess({ projectId: 'p2', members: [{ userId: 'u1' }] })).toEqual({
      projectId: 'p2',
      members: [{ userId: 'u1' }],
    });
  });
});
