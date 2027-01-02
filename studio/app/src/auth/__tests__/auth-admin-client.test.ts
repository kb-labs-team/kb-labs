import { describe, expect, it, vi } from 'vitest';
import {
  extractGatewayError,
  inspectInviteToken,
  isConfigConflictError,
  isOwnerStepUpRequiredError,
  startInviteSso,
} from '../auth-admin-client.js';

describe('auth-admin-client helpers and invite endpoints', () => {
  it('parses structured Gateway error envelopes and identifies step-up and config conflict codes', () => {
    const stepUpErr = {
      status: 409,
      body: {
        error: {
          code: 'KB_AUTH_OWNER_PROTECTED',
          message: 'Owner step-up required',
          details: { reason: 'step_up_required' },
        },
      },
    };
    expect(extractGatewayError(stepUpErr)).toMatchObject({
      status: 409,
      code: 'KB_AUTH_OWNER_PROTECTED',
      message: 'Owner step-up required',
    });
    expect(isOwnerStepUpRequiredError(stepUpErr)).toBe(true);
    expect(isConfigConflictError({ body: { error: { code: 'KB_AUTH_CONFIG_CONFLICT' } } })).toBe(true);
  });

  it('inspects invite tokens and starts cookie-bound SSO activation', async () => {
    const okFetch = vi.fn(async (url: string | URL | Request) => {
      if (String(url).includes('/inspect')) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              valid: true,
              authMode: 'sso-only',
              emailHint: 'u***@acme.com',
              allowedProviders: [],
              allowPassword: false,
              expiresAt: 1_900_000_000_000,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({ ok: true, data: { redirectUrl: '/api/auth/oauth/acme/start' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const inspected = await inspectInviteToken('inv_123', okFetch);
    expect(inspected.ok).toBe(true);

    const started = await startInviteSso('inv_123', 'acme', okFetch);
    expect(started).toEqual({ ok: true, redirectUrl: '/api/auth/oauth/acme/start' });
  });
});
