import { describe, expect, it } from 'vitest';
import { parseTokenResponse } from '../daemon.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

const VALID_TOKEN_PAIR = {
  accessToken: 'access-jwt-token',
  refreshToken: 'refresh-jwt-token',
  expiresIn: 900,
  tokenType: 'Bearer' as const,
};

describe('parseTokenResponse (S-479.4)', () => {
  it('unwraps and parses a Gateway UX-enveloped success response', async () => {
    const res = jsonResponse({ ok: true, data: VALID_TOKEN_PAIR });

    await expect(parseTokenResponse(res, 'fetchTokens')).resolves.toEqual(VALID_TOKEN_PAIR);
  });

  it('parses a raw un-enveloped token pair response', async () => {
    const res = jsonResponse(VALID_TOKEN_PAIR);

    await expect(parseTokenResponse(res, 'refreshTokens')).resolves.toEqual(VALID_TOKEN_PAIR);
  });

  it('throws an informative error containing code and message for a Gateway error envelope', async () => {
    const res = jsonResponse({
      ok: false,
      error: {
        code: 'KB_AUTH_INVALID_CREDENTIALS',
        message: 'Invalid credentials',
      },
    });

    await expect(parseTokenResponse(res, 'fetchTokens')).rejects.toThrow(
      /fetchTokens.*KB_AUTH_INVALID_CREDENTIALS.*Invalid credentials/,
    );
  });

  it('throws an informative validation error when required token fields are missing', async () => {
    const res = jsonResponse({
      ok: true,
      data: { accessToken: 'only-access-token' },
    });

    await expect(parseTokenResponse(res, 'fetchTokens')).rejects.toThrow(
      /fetchTokens: invalid token response:.*refreshToken.*expiresIn.*tokenType/s,
    );
  });
});
