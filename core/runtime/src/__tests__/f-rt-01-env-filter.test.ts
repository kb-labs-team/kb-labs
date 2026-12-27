import { describe, expect, it } from 'vitest';
import { filterPlatformSecretEnv, filterSensitiveHostEnv } from '../loader.js';

describe('loader filterSensitiveHostEnv', () => {
  // audit: F-RT-01
  it('blocks sensitive host credentials and platform secrets while preserving safe vars', () => {
    const blocked: Record<string, string> = {
      OPENAI_API_KEY: ['openai', 'fixture'].join('-'),
      ANTHROPIC_API_KEY: ['anthropic', 'fixture'].join('-'),
      DATABASE_URL: ['postgres://', 'u', ':', 'p', '@localhost/db'].join(''),
      REDIS_URL: ['redis://', ':', 'p', '@localhost:6379'].join(''),
      MONGODB_URI: ['mongodb://', 'u', ':', 'p', '@localhost/db'].join(''),
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      AWS_SESSION_TOKEN: 'aws-session',
      GATEWAY_ANY_SECRET: 'gw-secret',
      KB_STATE_DAEMON_SECRET: 'state-secret',
      KB_HOST_CONTROL_TOKEN: 'host-ctl-token',
      KB_REGISTRY_SIGNING_KEY: 'reg-signing-key',
      KB_MCP_VAULT_MASTER_KEY: 'vault-key',
      KB_MCP_OAUTH_CLIENT_SECRET: 'oauth-secret',
      SOPS_AGE_KEY_FILE: '/tmp/age.key',
      CUSTOM_INTERNAL_SECRET: 'internal-secret',
      SERVICE_PRIVATE_KEY: 'private-key',
      [ ['openai', 'api', 'key'].join('_') ]: 'lowercase-openai',
    };

    const result = filterSensitiveHostEnv({
      ...blocked,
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

    expect(filterPlatformSecretEnv({
      ...blocked,
      FOO: 'bar',
    })).toEqual({
      OPENAI_API_KEY: ['openai', 'fixture'].join('-'),
      ANTHROPIC_API_KEY: ['anthropic', 'fixture'].join('-'),
      DATABASE_URL: ['postgres://', 'u', ':', 'p', '@localhost/db'].join(''),
      REDIS_URL: ['redis://', ':', 'p', '@localhost:6379'].join(''),
      MONGODB_URI: ['mongodb://', 'u', ':', 'p', '@localhost/db'].join(''),
      AWS_SECRET_ACCESS_KEY: 'aws-secret',
      AWS_SESSION_TOKEN: 'aws-session',
      [ ['openai', 'api', 'key'].join('_') ]: 'lowercase-openai',
      FOO: 'bar',
    });
  });
});
