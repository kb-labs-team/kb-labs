import { describe, expect, it } from 'vitest';
import {
  HOST_SECRET_ENV_KEYS,
  PLATFORM_SECRET_ENV_KEYS,
  PLATFORM_SECRET_ENV_PREFIXES,
  SENSITIVE_HOST_ENV_KEYS,
  SENSITIVE_HOST_ENV_SUFFIXES,
  filterPlatformSecretEnv,
  filterSensitiveHostEnv,
  isPlatformSecretEnvKey,
  isSensitiveHostEnvKey,
} from '../sandbox-env.js';

describe('sandbox-env', () => {
  it('exposes frozen canonical key, prefix, and suffix lists', () => {
    expect(Object.isFrozen(PLATFORM_SECRET_ENV_KEYS)).toBe(true);
    expect(Object.isFrozen(HOST_SECRET_ENV_KEYS)).toBe(true);
    expect(Object.isFrozen(SENSITIVE_HOST_ENV_KEYS)).toBe(true);
    expect(Object.isFrozen(PLATFORM_SECRET_ENV_PREFIXES)).toBe(true);
    expect(Object.isFrozen(SENSITIVE_HOST_ENV_SUFFIXES)).toBe(true);
    expect(SENSITIVE_HOST_ENV_KEYS).toEqual([
      ...PLATFORM_SECRET_ENV_KEYS,
      ...HOST_SECRET_ENV_KEYS,
    ]);
  });

  it('classifies platform secrets and sensitive host credentials case-insensitively', () => {
    expect(isPlatformSecretEnvKey('KB_STATE_DAEMON_SECRET')).toBe(true);
    expect(isPlatformSecretEnvKey('kb_host_control_token')).toBe(true);
    expect(isPlatformSecretEnvKey('GATEWAY_CUSTOM_SECRET')).toBe(true);
    expect(isPlatformSecretEnvKey('CUSTOM_INTERNAL_SECRET')).toBe(true);
    expect(isPlatformSecretEnvKey('OPENAI_API_KEY')).toBe(false);
    expect(isPlatformSecretEnvKey('SERVICE_PRIVATE_KEY')).toBe(false);

    expect(isSensitiveHostEnvKey('KB_STATE_DAEMON_SECRET')).toBe(true);
    expect(isSensitiveHostEnvKey(['openai', 'api', 'key'].join('_'))).toBe(true);
    expect(isSensitiveHostEnvKey('SERVICE_PRIVATE_KEY')).toBe(true);
    expect(isSensitiveHostEnvKey('NODE_ENV')).toBe(false);
    expect(isSensitiveHostEnvKey('KB_GATEWAY_URL')).toBe(false);
  });

  it('filters platform secrets while preserving safe vars and explicit host creds in filterPlatformSecretEnv', () => {
    const apiKey = ['openai', 'fixture', 'val'].join('-');
    const result = filterPlatformSecretEnv({
      KB_STATE_DAEMON_SECRET: 'state-val',
      GATEWAY_ANY_SECRET: 'gw-val',
      KB_MCP_OAUTH_CLIENT_SECRET: 'oauth-val',
      SOPS_AGE_KEY_FILE: '/tmp/age.key',
      CUSTOM_INTERNAL_SECRET: 'internal-val',
      SERVICE_PRIVATE_KEY: 'private-val',
      OPENAI_API_KEY: apiKey,
      FOO: 'bar',
      UNSET: undefined,
    });

    expect(result).toEqual({
      OPENAI_API_KEY: apiKey,
      FOO: 'bar',
    });
  });

  it('filters both platform secrets and sensitive host creds in filterSensitiveHostEnv', () => {
    const result = filterSensitiveHostEnv({
      KB_STATE_DAEMON_SECRET: 'state-val',
      OPENAI_API_KEY: ['openai', 'fixture', 'val'].join('-'),
      DATABASE_URL: ['postgres://', 'u', ':', 'p', '@localhost/db'].join(''),
      SERVICE_PRIVATE_KEY: 'private-val',
      FOO: 'bar',
      NODE_ENV: 'production',
      KB_GATEWAY_URL: 'http://127.0.0.1:43123',
      UNSET: undefined,
    });

    expect(result).toEqual({
      FOO: 'bar',
      NODE_ENV: 'production',
      KB_GATEWAY_URL: 'http://127.0.0.1:43123',
    });
  });
});
