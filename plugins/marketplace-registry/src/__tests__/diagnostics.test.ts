import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  RESERVED_AUTHOR_HANDLES,
  canonicalizeAuthorHandle,
  classifyRegistryHttpError,
  formatRecoveryCodesBlock,
  hubAuthRequiredError,
  registryTransportError,
  validateHubAuthResponse,
  validateLocalAuthorHandle,
} from '../diagnostics.js';

function makeValidPat(): string {
  return ['kbl', 'pat', randomBytes(24).toString('base64url')].join('_');
}

function makeRecoveryCodes(): string[] {
  return Array.from({ length: 8 }, (_, idx) => `ABCD-EFGH-JKLM-234${idx + 2}`);
}

describe('marketplace-registry diagnostics', () => {
  it('canonicalizes and validates author handles including reserved names', () => {
    expect(canonicalizeAuthorHandle('  Alice-Dev  ')).toBe('alice-dev');
    expect(validateLocalAuthorHandle('Alice-Dev')).toBeNull();
    expect(validateLocalAuthorHandle('ab')).toBeNull();
    expect(validateLocalAuthorHandle('')).toBe('author handle is required');
    expect(validateLocalAuthorHandle('a')).toMatch(/2-32 chars/);
    expect(validateLocalAuthorHandle('1abc')).toMatch(/2-32 chars/);
    expect(validateLocalAuthorHandle('abc-')).toMatch(/2-32 chars/);
    expect(validateLocalAuthorHandle('a'.repeat(33))).toMatch(/2-32 chars/);

    for (const reserved of ['kb-labs', 'official', 'admin', 'registry']) {
      expect(RESERVED_AUTHOR_HANDLES.has(reserved)).toBe(true);
      expect(validateLocalAuthorHandle(` ${reserved.toUpperCase()} `)).toBe(
        `author handle "${reserved}" is reserved`,
      );
    }
  });

  it('builds anti-confusion hubAuthRequiredError for missing and expired tokens', () => {
    const missing = hubAuthRequiredError('https://hub.example.test', { handle: 'alice' });
    expect(missing.envelope.code).toBe('KB_AUTH_REQUIRED');
    expect(missing.envelope.message).toContain('Not signed in');
    expect(missing.envelope.hint).toContain('separate from your Platform account');
    expect(missing.envelope.hint).toContain('--handle alice');

    const expired = hubAuthRequiredError('https://hub.example.test', { expired: true });
    expect(expired.envelope.message).toContain('expired');
    expect(expired.envelope.hint).toContain('--handle <your-handle>');
    expect(expired.envelope.details).toEqual({
      gatewayUrl: 'https://hub.example.test',
      reason: 'expired',
    });
  });

  it('builds registryTransportError for unreachable, timeout, and malformed kinds', () => {
    const unreachable = registryTransportError('https://hub.example.test', 'unreachable', 'ECONNREFUSED');
    expect(unreachable.envelope.code).toBe('KB_MARKETPLACE_TRANSPORT_FAILED');
    expect(unreachable.envelope.message).toContain('ECONNREFUSED');

    const timeout = registryTransportError('https://hub.example.test', 'timeout');
    expect(timeout.envelope.message).toContain('timed out');

    const malformed = registryTransportError('https://hub.example.test', 'malformed', 'bad JSON');
    expect(malformed.envelope.message).toContain('invalid or unexpected response (bad JSON)');
    expect(malformed.envelope.hint).toContain('not a login failure');
  });

  it('validates Hub auth payloads and rejects malformed tokens, scopes, handles, and recovery codes', () => {
    const origin = 'https://hub.example.test';
    const token = makeValidPat();
    const codes = makeRecoveryCodes();
    const expiresAt = Date.now() + 60_000;

    const valid = validateHubAuthResponse(
      origin,
      'Alice',
      {
        userId: 'u-1',
        tenantId: 'hub',
        handle: 'alice',
        token,
        tokenId: 't-1',
        expiresAt,
        scopes: ['registry:publish'],
        recoveryCodes: codes.map((c) => c.toLowerCase()),
      },
      { requireRecoveryCodes: true },
    );

    expect(valid).toEqual({
      userId: 'u-1',
      tenantId: 'hub',
      handle: 'alice',
      token,
      tokenId: 't-1',
      expiresAt,
      scopes: ['registry:publish'],
      recoveryCodes: codes,
    });

    expect(() =>
      validateHubAuthResponse(origin, 'alice', null, { requireRecoveryCodes: false }),
    ).toThrow(/expected JSON object/);

    expect(() =>
      validateHubAuthResponse(origin, 'alice', { userId: 'u-1', tokenId: 't-1', handle: 'alice', token: 'bad', scopes: ['registry:publish'] }, { requireRecoveryCodes: false }),
    ).toThrow(/invalid token format/);

    expect(() =>
      validateHubAuthResponse(origin, 'alice', { userId: 'u-1', tokenId: 't-1', handle: 'bob', token, scopes: ['registry:publish'] }, { requireRecoveryCodes: false }),
    ).toThrow(/handle mismatch/);

    expect(() =>
      validateHubAuthResponse(origin, 'alice', { userId: 'u-1', tokenId: 't-1', handle: 'alice', token, scopes: ['read:only'] }, { requireRecoveryCodes: false }),
    ).toThrow(/invalid scopes/);

    expect(() =>
      validateHubAuthResponse(origin, 'alice', { userId: 'u-1', tokenId: 't-1', handle: 'alice', token, scopes: ['registry:publish'], expiresAt: -1 }, { requireRecoveryCodes: false }),
    ).toThrow(/invalid expiresAt/);

    const duplicateCodes = [...codes.slice(0, 7), codes[0]!];
    expect(() =>
      validateHubAuthResponse(
        origin,
        'alice',
        { userId: 'u-1', tokenId: 't-1', handle: 'alice', token, scopes: ['registry:publish'], recoveryCodes: duplicateCodes },
        { requireRecoveryCodes: true },
      ),
    ).toThrow(/8 distinct valid recovery codes/);
  });

  it('classifies HTTP error responses into catalog GatewayApiError codes', () => {
    const origin = 'https://hub.example.test';

    expect(
      classifyRegistryHttpError(403, origin, '/publish', { error: { code: 'OFFICIAL_NAMESPACE_FORBIDDEN' } }, { handle: 'alice' }).envelope.code,
    ).toBe('KB_AUTH_FORBIDDEN');
    expect(
      classifyRegistryHttpError(403, origin, '/publish', { error: { code: 'OFFICIAL_NAMESPACE_FORBIDDEN' } }, { handle: 'alice' }).envelope.hint,
    ).toContain('--author alice');

    expect(
      classifyRegistryHttpError(422, origin, '/publish', { error: { code: 'INVALID_MANIFEST', message: 'bad' } }).envelope.code,
    ).toBe('KB_MARKETPLACE_PACKAGE_INVALID');

    expect(
      classifyRegistryHttpError(409, origin, '/publish', { error: { code: 'VERSION_ALREADY_EXISTS' } }).envelope.code,
    ).toBe('KB_MARKETPLACE_VERSION_IMMUTABLE');

    expect(
      classifyRegistryHttpError(409, origin, '/auth/signup', {}).envelope.code,
    ).toBe('KB_MARKETPLACE_IDENTITY_RESERVED');

    expect(
      classifyRegistryHttpError(503, origin, '/auth/signup', {}).envelope.code,
    ).toBe('KB_SERVICE_UNAVAILABLE');

    expect(
      classifyRegistryHttpError(401, origin, '/auth/hub/login', {}).envelope.code,
    ).toBe('KB_AUTH_REQUIRED');

    expect(
      classifyRegistryHttpError(429, origin, '/auth/signup', { error: { details: { retryAfter: '45' } } }).envelope.hint,
    ).toContain('45s');

    expect(
      classifyRegistryHttpError(400, origin, '/auth/signup', { error: { details: { field: 'handle' } } }).envelope.code,
    ).toBe('KB_RUNTIME_INPUT_INVALID');

    expect(
      classifyRegistryHttpError(500, origin, '/publish', {}).envelope.code,
    ).toBe('KB_RUNTIME_UNEXPECTED');
  });

  it('formats recovery codes as a numbered one-time block', () => {
    const codes = makeRecoveryCodes();
    const block = formatRecoveryCodesBlock(codes);
    expect(block).toContain('8 single-use recovery codes');
    expect(block).toContain(`1. ${codes[0]}`);
    expect(block).toContain(`8. ${codes[7]}`);
  });
});
