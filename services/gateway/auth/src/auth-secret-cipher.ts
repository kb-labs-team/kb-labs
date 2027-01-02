/**
 * @module @kb-labs/gateway-auth/auth-secret-cipher
 *
 * AES-256-GCM envelope encryption for UI-managed auth provider secrets
 * (S-507.4), with HKDF-SHA256 fallback from `GATEWAY_INTERNAL_SECRET`,
 * keyring rotation via `GATEWAY_AUTH_SECRET_KEY_PREVIOUS`, and UI `env:`
 * variable allowlist/denylist validation.
 */

import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { GatewayAuthError } from './rbac-errors.js';

export interface EncryptedSecretEnvelope {
  readonly v: 1;
  readonly keyId: string;
  readonly iv: string;
  readonly tag: string;
  readonly ciphertext: string;
}

export interface SecretAadContext {
  readonly tenantId: string;
  readonly providerId: string;
  readonly providerNamespaceId: string;
  readonly field: string;
}

export interface AuthSecretCipher {
  isConfigured(): boolean;
  getActiveKeyId(): string | null;
  encrypt(plaintext: string, aad: SecretAadContext): EncryptedSecretEnvelope;
  decrypt(envelope: EncryptedSecretEnvelope, aad: SecretAadContext): string;
}

export interface AuthSecretCipherOptions {
  readonly primaryKey?: string;
  readonly previousKey?: string;
  readonly internalSecret?: string;
}

interface ResolvedKey {
  readonly keyId: string;
  readonly key: Buffer;
}

export const DEFAULT_ALLOWED_SECRET_ENV_PREFIXES: readonly string[] = Object.freeze([
  'KB_AUTH_SECRET_',
  'KB_OIDC_SECRET_',
  'OIDC_',
]);

export const FORBIDDEN_SECRET_ENV_PREFIXES: readonly string[] = Object.freeze([
  'GATEWAY_',
  'KB_MCP_',
  'AWS_',
  'DATABASE_',
  'REDIS_',
  'MONGO_',
]);

const ENV_NAME_PATTERN = /^[A-Z][A-Z0-9_]{1,127}$/;
const HEX_64_PATTERN = /^[0-9a-fA-F]{64}$/;
const HKDF_FALLBACK_INFO = Buffer.from('kb-labs:auth-provider-secrets:v1', 'utf8');
const HKDF_PRIMARY_INFO = Buffer.from('kb-labs:auth-secret-key:v1', 'utf8');
const IV_BYTES = 12;
const KEY_BYTES = 32;

function fingerprintKeyId(key: Buffer): string {
  return `k-${createHash('sha256').update(key).digest('hex').slice(0, 8)}`;
}

function deriveKeyFromMaterial(raw: string, label: 'primary' | 'previous'): ResolvedKey | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  let key: Buffer;
  if (trimmed.startsWith('hex:')) {
    const hex = trimmed.slice(4);
    if (!HEX_64_PATTERN.test(hex)) {
      throw new GatewayAuthError(
        'KB_AUTH_VAULT_KEY_MISSING',
        `Invalid ${label} auth secret key: hex: value must be 64 hex characters (32 bytes).`,
      );
    }
    key = Buffer.from(hex, 'hex');
  } else if (HEX_64_PATTERN.test(trimmed)) {
    key = Buffer.from(trimmed, 'hex');
  } else if (trimmed.startsWith('base64:')) {
    const decoded = Buffer.from(trimmed.slice(7), 'base64');
    if (decoded.length !== KEY_BYTES) {
      throw new GatewayAuthError(
        'KB_AUTH_VAULT_KEY_MISSING',
        `Invalid ${label} auth secret key: base64: value must decode to 32 bytes.`,
      );
    }
    key = decoded;
  } else {
    const maybeBase64 = Buffer.from(trimmed, 'base64');
    if (maybeBase64.length === KEY_BYTES && /^[A-Za-z0-9+/=]{43,44}$/.test(trimmed)) {
      key = maybeBase64;
    } else if (Buffer.byteLength(trimmed, 'utf8') >= KEY_BYTES) {
      key = Buffer.from(
        hkdfSync('sha256', Buffer.from(trimmed, 'utf8'), Buffer.alloc(0), HKDF_PRIMARY_INFO, KEY_BYTES),
      );
    } else {
      throw new GatewayAuthError(
        'KB_AUTH_VAULT_KEY_MISSING',
        `Invalid ${label} auth secret key: must be at least 32 bytes.`,
      );
    }
  }

  return {
    keyId: fingerprintKeyId(key),
    key,
  };
}

function canonicalizeAad(ctx: SecretAadContext): Buffer {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      tenantId: ctx.tenantId,
      providerId: ctx.providerId,
      providerNamespaceId: ctx.providerNamespaceId,
      field: ctx.field,
    }),
    'utf8',
  );
}

/**
 * Create an AES-256-GCM cipher for UI-managed provider secrets.
 * Resolves `GATEWAY_AUTH_SECRET_KEY`, optional decrypt-only
 * `GATEWAY_AUTH_SECRET_KEY_PREVIOUS`, and optional HKDF-SHA256 fallback from
 * `GATEWAY_INTERNAL_SECRET` (>= 32 chars).
 */
export function createAuthSecretCipher(options: AuthSecretCipherOptions = {}): AuthSecretCipher {
  const rawPrimary = options.primaryKey ?? process.env.GATEWAY_AUTH_SECRET_KEY;
  const rawPrevious = options.previousKey ?? process.env.GATEWAY_AUTH_SECRET_KEY_PREVIOUS;
  const rawInternal = options.internalSecret ?? process.env.GATEWAY_INTERNAL_SECRET;

  const keysById = new Map<string, Buffer>();
  let primary: ResolvedKey | null = null;

  // Always include HKDF internal fallback key in decryption keyring when available,
  // so rotating from HKDF fallback to an explicit GATEWAY_AUTH_SECRET_KEY continues
  // decrypting existing `hkdf-internal-v1` envelopes seamlessly (`H2`).
  let internalFallback: ResolvedKey | null = null;
  if (typeof rawInternal === 'string' && Buffer.byteLength(rawInternal, 'utf8') >= KEY_BYTES) {
    const derived = Buffer.from(
      hkdfSync('sha256', Buffer.from(rawInternal, 'utf8'), Buffer.alloc(0), HKDF_FALLBACK_INFO, KEY_BYTES),
    );
    internalFallback = {
      keyId: 'hkdf-internal-v1',
      key: derived,
    };
    keysById.set(internalFallback.keyId, internalFallback.key);
  }

  if (typeof rawPrimary === 'string' && rawPrimary.trim().length > 0) {
    primary = deriveKeyFromMaterial(rawPrimary, 'primary');
    if (primary) {
      keysById.set(primary.keyId, primary.key);
    }
  } else if (internalFallback) {
    primary = internalFallback;
  }

  if (typeof rawPrevious === 'string' && rawPrevious.trim().length > 0) {
    const previous = deriveKeyFromMaterial(rawPrevious, 'previous');
    if (previous) {
      keysById.set(previous.keyId, previous.key);
    }
  }

  return {
    isConfigured(): boolean {
      return primary !== null;
    },

    getActiveKeyId(): string | null {
      return primary ? primary.keyId : null;
    },

    encrypt(plaintext: string, aad: SecretAadContext): EncryptedSecretEnvelope {
      if (!primary) {
        throw new GatewayAuthError(
          'KB_AUTH_VAULT_KEY_MISSING',
          'Auth secret vault key is not configured. Set GATEWAY_AUTH_SECRET_KEY (or use env: secret references).',
        );
      }
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', primary.key, iv, { authTagLength: 16 });
      cipher.setAAD(canonicalizeAad(aad));
      const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return {
        v: 1,
        keyId: primary.keyId,
        iv: iv.toString('base64url'),
        tag: tag.toString('base64url'),
        ciphertext: encrypted.toString('base64url'),
      };
    },

    decrypt(envelope: EncryptedSecretEnvelope, aad: SecretAadContext): string {
      if (keysById.size === 0) {
        throw new GatewayAuthError(
          'KB_AUTH_VAULT_KEY_MISSING',
          'Auth secret vault key is not configured. Cannot decrypt stored provider secret.',
        );
      }
      if (!envelope || envelope.v !== 1 || typeof envelope.keyId !== 'string') {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'Malformed encrypted secret envelope.',
          { details: { field: 'encryptedSecret' } },
        );
      }
      const key = keysById.get(envelope.keyId);
      if (!key) {
        throw new GatewayAuthError(
          'KB_AUTH_VAULT_KEY_MISSING',
          `Auth secret vault key "${envelope.keyId}" is not available for decryption.`,
        );
      }
      const ivBuf = Buffer.from(envelope.iv, 'base64url');
      const tagBuf = Buffer.from(envelope.tag, 'base64url');
      if (ivBuf.length !== IV_BYTES || tagBuf.length !== 16) {
        throw new GatewayAuthError(
          'KB_RUNTIME_INPUT_INVALID',
          'Malformed encrypted secret IV or authentication tag length.',
          { details: { field: 'encryptedSecret' } },
        );
      }
      const decipher = createDecipheriv('aes-256-gcm', key, ivBuf, { authTagLength: 16 });
      decipher.setAAD(canonicalizeAad(aad));
      decipher.setAuthTag(tagBuf);
      const decrypted = Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, 'base64url')),
        decipher.final(),
      ]);
      return decrypted.toString('utf8');
    },
  };
}

/**
 * Validate an environment variable name supplied through Studio UI for
 * `clientSecretEnv`. Enforces strict naming, denylist precedence, and
 * allowlisted prefix matching (`S-507.4`).
 */
export function validateUiSecretEnvVar(
  envName: string,
  allowedPrefixes?: readonly string[],
): string {
  const trimmed = envName.trim();
  if (!ENV_NAME_PATTERN.test(trimmed)) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Invalid secret environment variable name "${trimmed}".`,
      { details: { field: 'clientSecretEnv' } },
    );
  }
  for (const forbidden of FORBIDDEN_SECRET_ENV_PREFIXES) {
    if (trimmed.startsWith(forbidden)) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        `Environment variable "${trimmed}" is forbidden for UI-managed auth providers.`,
        { details: { field: 'clientSecretEnv' } },
      );
    }
  }
  const effectiveAllowed =
    allowedPrefixes && allowedPrefixes.length > 0
      ? allowedPrefixes
      : DEFAULT_ALLOWED_SECRET_ENV_PREFIXES;
  for (const prefix of effectiveAllowed) {
    if (typeof prefix !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(prefix)) {
      throw new GatewayAuthError(
        'KB_RUNTIME_INPUT_INVALID',
        'Configured allowedSecretEnvPrefixes entries must be non-empty uppercase ASCII prefixes.',
        { details: { field: 'allowedSecretEnvPrefixes' } },
      );
    }
  }
  if (!effectiveAllowed.some((prefix) => trimmed.startsWith(prefix))) {
    throw new GatewayAuthError(
      'KB_RUNTIME_INPUT_INVALID',
      `Environment variable "${trimmed}" must start with one of: ${effectiveAllowed.join(', ')}.`,
      { details: { field: 'clientSecretEnv' } },
    );
  }
  return trimmed;
}

export function cloneEncryptedSecretEnvelope(
  envelope: EncryptedSecretEnvelope,
): EncryptedSecretEnvelope {
  return {
    v: envelope.v,
    keyId: envelope.keyId,
    iv: envelope.iv,
    tag: envelope.tag,
    ciphertext: envelope.ciphertext,
  };
}
