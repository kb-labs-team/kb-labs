import { describe, expect, it } from 'vitest';
import { createEnvShim } from '../runtime/env-shim.js';
import { selectPermittedEnvironment } from '../sandbox/environment.js';
import {
  filterSensitiveHostEnv,
  isSensitiveHostEnvKey,
  sanitizeChildEnv,
} from '../sandbox/sanitize-env.js';

const SENSITIVE_ENV_FIXTURES: Record<string, string> = {
  OPENAI_API_KEY: ['openai', 'fixture', 'val'].join('-'),
  ANTHROPIC_API_KEY: ['anthropic', 'fixture', 'val'].join('-'),
  DATABASE_URL: ['postgres://', 'u', ':', 'p', '@localhost/db'].join(''),
  REDIS_URL: ['redis://', ':', 'p', '@localhost:6379'].join(''),
  MONGODB_URI: ['mongodb://', 'u', ':', 'p', '@localhost/db'].join(''),
  AWS_SECRET_ACCESS_KEY: ['aws', 'secret', 'fixture'].join('-'),
  AWS_SESSION_TOKEN: ['aws', 'session', 'fixture'].join('-'),
  GATEWAY_CUSTOM_SECRET: 'gw-val',
  KB_STATE_DAEMON_SECRET: 'state-val',
  KB_HOST_CONTROL_TOKEN: 'host-ctl-val',
  KB_REGISTRY_SIGNING_KEY: 'reg-key-val',
  KB_MCP_VAULT_MASTER_KEY: 'vault-val',
  KB_MCP_OAUTH_CLIENT_SECRET: 'oauth-val',
  SOPS_AGE_KEY_FILE: '/tmp/age.key',
  CUSTOM_INTERNAL_SECRET: 'internal-val',
  APP_PRIVATE_KEY: 'private-key-val',
};

describe('plugin runtime environment overrides', () => {
  // case: S-010.7
  it('reads explicit execution environment values without changing process.env', () => {
    const previousGatewayUrl = process.env.KB_GATEWAY_URL;
    const env = createEnvShim({
      permissions: { env: { read: ['KB_GATEWAY_URL'] } },
      environment: { KB_GATEWAY_URL: 'http://127.0.0.1:43123' },
    });

    expect(env('KB_GATEWAY_URL')).toBe('http://127.0.0.1:43123');
    expect(process.env.KB_GATEWAY_URL).toBe(previousGatewayUrl);
  });

  // audit: F-RT-01
  it('blocks sensitive host and platform secrets from wildcard env.read while keeping non-secret vars', () => {
    const environment = {
      ...SENSITIVE_ENV_FIXTURES,
      FOO: 'bar',
      NODE_ENV: 'test',
      KB_GATEWAY_URL: 'http://127.0.0.1:43123',
    };
    const env = createEnvShim({
      permissions: { env: { read: ['*'] } },
      environment,
    });

    for (const key of Object.keys(SENSITIVE_ENV_FIXTURES)) {
      expect(isSensitiveHostEnvKey(key), key).toBe(true);
      expect(isSensitiveHostEnvKey(key.toLowerCase()), key.toLowerCase()).toBe(true);
      expect(env(key), key).toBeUndefined();
    }
    expect(env('FOO')).toBe('bar');
    expect(env('NODE_ENV')).toBe('test');
    expect(env('KB_GATEWAY_URL')).toBe('http://127.0.0.1:43123');
  });

  // audit: F-RT-01
  it('blocks sensitive credentials on prefix wildcards and platform secrets on explicit grants', () => {
    const environment = {
      ...SENSITIVE_ENV_FIXTURES,
      FOO: 'bar',
      NODE_ENV: 'production',
    };
    const prefixEnv = createEnvShim({
      permissions: { env: { read: ['OPENAI_*', 'GATEWAY_*', 'KB_MCP_VAULT_*', 'FOO'] } },
      environment,
    });

    expect(prefixEnv('OPENAI_API_KEY')).toBeUndefined();
    expect(prefixEnv('GATEWAY_CUSTOM_SECRET')).toBeUndefined();
    expect(prefixEnv('KB_MCP_VAULT_MASTER_KEY')).toBeUndefined();
    expect(prefixEnv('FOO')).toBe('bar');
    expect(prefixEnv('NODE_ENV')).toBe('production');

    const explicitPlatformSecretEnv = createEnvShim({
      permissions: {
        env: {
          read: [
            'KB_STATE_DAEMON_SECRET',
            'KB_HOST_CONTROL_TOKEN',
            'KB_REGISTRY_SIGNING_KEY',
            'GATEWAY_CUSTOM_SECRET',
            'KB_MCP_OAUTH_CLIENT_SECRET',
            'SOPS_AGE_KEY_FILE',
            'CUSTOM_INTERNAL_SECRET',
          ],
        },
      },
      environment,
    });

    expect(explicitPlatformSecretEnv('KB_STATE_DAEMON_SECRET')).toBeUndefined();
    expect(explicitPlatformSecretEnv('KB_HOST_CONTROL_TOKEN')).toBeUndefined();
    expect(explicitPlatformSecretEnv('KB_REGISTRY_SIGNING_KEY')).toBeUndefined();
    expect(explicitPlatformSecretEnv('GATEWAY_CUSTOM_SECRET')).toBeUndefined();
    expect(explicitPlatformSecretEnv('KB_MCP_OAUTH_CLIENT_SECRET')).toBeUndefined();
    expect(explicitPlatformSecretEnv('SOPS_AGE_KEY_FILE')).toBeUndefined();
    expect(explicitPlatformSecretEnv('CUSTOM_INTERNAL_SECRET')).toBeUndefined();
  });

  // audit: F-RT-01
  it('filters sensitive host secrets in selectPermittedEnvironment, filterSensitiveHostEnv, and sanitizeChildEnv', () => {
    const environment = {
      ...SENSITIVE_ENV_FIXTURES,
      FOO: 'bar',
      NODE_ENV: 'test',
    };

    const selected = selectPermittedEnvironment({ env: { read: ['*'] } }, environment);
    expect(selected).toEqual({ FOO: 'bar', NODE_ENV: 'test' });

    const filtered = filterSensitiveHostEnv({ ...environment, UNSET: undefined });
    expect(filtered).toEqual({ FOO: 'bar', NODE_ENV: 'test' });

    const sanitized = sanitizeChildEnv(environment);
    expect(sanitized).toEqual({ FOO: 'bar', NODE_ENV: 'test' });
  });
});
