import { afterEach, describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import {
  createAuthSecretCipher,
  validateUiSecretEnvVar,
} from '../auth-secret-cipher.js';

const AAD = {
  tenantId: 'tenant-1',
  providerId: 'corp-oidc',
  providerNamespaceId: 'ns-corp-1',
  field: 'clientSecret',
};

const ENV_KEYS = [
  'GATEWAY_AUTH_SECRET_KEY',
  'GATEWAY_AUTH_SECRET_KEY_PREVIOUS',
  'GATEWAY_INTERNAL_SECRET',
] as const;

afterEach(() => {
  for (const key of ENV_KEYS) {
    delete process.env[key];
  }
});

describe('auth-secret-cipher (S-506.4)', () => {
  it('round-trips AES-256-GCM secrets with unique random IVs per write', () => {
    const primaryKey = randomBytes(32).toString('hex');
    const cipher = createAuthSecretCipher({ primaryKey });
    expect(cipher.isConfigured()).toBe(true);
    expect(cipher.getActiveKeyId()).toMatch(/^k-[a-f0-9]{8}$/);

    const e1 = cipher.encrypt('super-secret-value', AAD);
    const e2 = cipher.encrypt('super-secret-value', AAD);

    expect(e1.v).toBe(1);
    expect(e1.iv).not.toBe(e2.iv);
    expect(e1.ciphertext).not.toBe(e2.ciphertext);
    expect(e1.ciphertext).not.toContain('super-secret-value');

    expect(cipher.decrypt(e1, AAD)).toBe('super-secret-value');
    expect(cipher.decrypt(e2, AAD)).toBe('super-secret-value');
  });

  it('rejects decryption when any AAD coordinate is tampered', () => {
    const cipher = createAuthSecretCipher({ primaryKey: randomBytes(32).toString('base64') });
    const env = cipher.encrypt('oidc-secret', AAD);

    expect(() => cipher.decrypt(env, { ...AAD, tenantId: 'tenant-other' })).toThrow();
    expect(() => cipher.decrypt(env, { ...AAD, providerId: 'other-oidc' })).toThrow();
    expect(() => cipher.decrypt(env, { ...AAD, providerNamespaceId: 'ns-other' })).toThrow();
    expect(() => cipher.decrypt(env, { ...AAD, field: 'otherField' })).toThrow();
  });

  it('supports key rotation via GATEWAY_AUTH_SECRET_KEY_PREVIOUS', () => {
    const oldKey = randomBytes(32).toString('hex');
    const newKey = randomBytes(32).toString('hex');

    const oldCipher = createAuthSecretCipher({ primaryKey: oldKey });
    const oldEnvelope = oldCipher.encrypt('legacy-secret', AAD);

    const rotatedCipher = createAuthSecretCipher({
      primaryKey: newKey,
      previousKey: oldKey,
    });
    expect(rotatedCipher.getActiveKeyId()).not.toBe(oldCipher.getActiveKeyId());
    expect(rotatedCipher.decrypt(oldEnvelope, AAD)).toBe('legacy-secret');

    const freshEnvelope = rotatedCipher.encrypt('new-secret', AAD);
    expect(freshEnvelope.keyId).toBe(rotatedCipher.getActiveKeyId());
    expect(() => oldCipher.decrypt(freshEnvelope, AAD)).toThrow();
  });

  it('derives HKDF-SHA256 fallback key from GATEWAY_INTERNAL_SECRET (>= 32 chars)', () => {
    const internalSecret = 'a'.repeat(40);
    const cipher = createAuthSecretCipher({
      primaryKey: '',
      previousKey: '',
      internalSecret,
    });
    expect(cipher.isConfigured()).toBe(true);
    expect(cipher.getActiveKeyId()).toBe('hkdf-internal-v1');

    const env = cipher.encrypt('hkdf-secret', AAD);
    expect(cipher.decrypt(env, AAD)).toBe('hkdf-secret');
  });

  it('fails closed with KB_AUTH_VAULT_KEY_MISSING when no key material is available', () => {
    const cipher = createAuthSecretCipher({
      primaryKey: '',
      previousKey: '',
      internalSecret: '',
    });
    expect(cipher.isConfigured()).toBe(false);
    expect(cipher.getActiveKeyId()).toBeNull();
    expect(() => cipher.encrypt('x', AAD)).toThrow(
      expect.objectContaining({ code: 'KB_AUTH_VAULT_KEY_MISSING' }),
    );
  });

  it('enforces UI clientSecretEnv allowlist and denylist precedence', () => {
    expect(validateUiSecretEnvVar('KB_AUTH_SECRET_CORP')).toBe('KB_AUTH_SECRET_CORP');
    expect(validateUiSecretEnvVar('KB_OIDC_SECRET_OKTA')).toBe('KB_OIDC_SECRET_OKTA');
    expect(validateUiSecretEnvVar('OIDC_CLIENT_SECRET')).toBe('OIDC_CLIENT_SECRET');
    expect(validateUiSecretEnvVar('MY_CORP_SECRET', ['MY_CORP_'])).toBe('MY_CORP_SECRET');

    for (const forbidden of [
      'GATEWAY_JWT_SECRET',
      'GATEWAY_AUTH_SECRET_KEY',
      'AWS_SECRET_ACCESS_KEY',
      'DATABASE_URL',
      'REDIS_PASSWORD',
      'MONGO_URI',
      'KB_MCP_TOKEN',
      'UNALLOWLISTED_VAR',
      'lowercase_var',
    ]) {
      expect(() => validateUiSecretEnvVar(forbidden, ['GATEWAY_', 'AWS_', 'KB_AUTH_SECRET_'])).toThrow(
        expect.objectContaining({ code: 'KB_RUNTIME_INPUT_INVALID' }),
      );
    }

    // L5: empty or non-uppercase prefix entries in allowedSecretEnvPrefixes must fail closed
    for (const badPrefixes of [[''], ['kb_lower_'], ['BAD-DASH_']]) {
      expect(() => validateUiSecretEnvVar('KB_AUTH_SECRET_OK', badPrefixes)).toThrow(
        expect.objectContaining({ code: 'KB_RUNTIME_INPUT_INVALID' }),
      );
    }
  });

  it('keeps hkdf-internal-v1 decryptable after adopting an explicit GATEWAY_AUTH_SECRET_KEY and pins 16-byte GCM tags (H2, L4)', () => {
    const internalSecret = 'i'.repeat(40);
    const primaryKey = randomBytes(32).toString('hex');

    const hkdfOnlyCipher = createAuthSecretCipher({
      primaryKey: '',
      internalSecret,
    });
    const hkdfEnvelope = hkdfOnlyCipher.encrypt('pre-upgrade-secret', AAD);
    expect(hkdfEnvelope.keyId).toBe('hkdf-internal-v1');

    // Operator later configures explicit GATEWAY_AUTH_SECRET_KEY while keeping GATEWAY_INTERNAL_SECRET
    const upgradedCipher = createAuthSecretCipher({
      primaryKey,
      internalSecret,
    });
    expect(upgradedCipher.getActiveKeyId()).not.toBe('hkdf-internal-v1');
    expect(upgradedCipher.decrypt(hkdfEnvelope, AAD)).toBe('pre-upgrade-secret');

    const fresh = upgradedCipher.encrypt('post-upgrade-secret', AAD);
    expect(fresh.keyId).toBe(upgradedCipher.getActiveKeyId());

    // L4: truncated auth tag (< 16 bytes) or wrong IV length must fail closed
    const truncatedTag = Buffer.from(fresh.tag, 'base64url').subarray(0, 12).toString('base64url');
    expect(() => upgradedCipher.decrypt({ ...fresh, tag: truncatedTag }, AAD)).toThrow(
      expect.objectContaining({ code: 'KB_RUNTIME_INPUT_INVALID' }),
    );
    const shortIv = Buffer.from(fresh.iv, 'base64url').subarray(0, 8).toString('base64url');
    expect(() => upgradedCipher.decrypt({ ...fresh, iv: shortIv }, AAD)).toThrow(
      expect.objectContaining({ code: 'KB_RUNTIME_INPUT_INVALID' }),
    );
  });
});
