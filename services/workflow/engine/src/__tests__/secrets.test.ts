import { afterEach, describe, expect, it, vi } from 'vitest'
import { ErrorEnvelopeError } from '@kb-labs/core-platform'
import { EnvSecretProvider } from '../secrets.js'

const BLOCKED_ENV_KEYS = [
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'DATABASE_URL',
  'REDIS_URL',
  'MONGODB_URI',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'SOPS_AGE_KEY',
  'SOPS_AGE_KEY_FILE',
  'KB_MCP_VAULT_KEY',
  'KB_MCP_VAULT_MASTER_SECRET',
  'GATEWAY_INTERNAL_SECRET',
  'GATEWAY_JWT_SECRET',
  'GATEWAY_CUSTOM_SIGNING_VALUE',
  'KB_STATE_DAEMON_SECRET',
  'KB_HOST_CONTROL_TOKEN',
  'KB_REGISTRY_SIGNING_KEY',
  'KB_RUNTIME_TOKEN',
  'SERVICE_INTERNAL_SECRET',
] as const

describe('F-SV-07: EnvSecretProvider platform key blocking and secured-mode defaults', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('blocks plain lookup of all platform secret env keys and prefixes even when allowPlain is true', async () => {
    const provider = new EnvSecretProvider({ allowPlain: true })
    const syntheticValue = ['fixture', 'secret', 'value', '0123456789'].join('-')

    for (const key of BLOCKED_ENV_KEYS) {
      vi.stubEnv(key, syntheticValue)
      expect(provider.sourceFor(key)).toBe(`KB_SECRET_${key}`)
      expect(() => provider.validate([key])).toThrow(ErrorEnvelopeError)
      await expect(provider.resolve([key])).rejects.toThrow(ErrorEnvelopeError)
      vi.stubEnv(key, undefined)
    }
  })

  it('still resolves explicitly KB_SECRET_-prefixed values for blocked key names', async () => {
    const provider = new EnvSecretProvider({ allowPlain: true })
    const prefixedValue = ['prefixed', 'fixture', 'value', '987654'].join('-')
    vi.stubEnv('OPENAI_API_KEY', 'plain-should-be-ignored-value')
    vi.stubEnv('KB_SECRET_OPENAI_API_KEY', prefixedValue)

    expect(provider.sourceFor('OPENAI_API_KEY')).toBe('KB_SECRET_OPENAI_API_KEY')
    await expect(provider.resolve(['OPENAI_API_KEY'])).resolves.toEqual({
      OPENAI_API_KEY: prefixedValue,
    })
  })

  it('defaults allowPlain to false when KB_SECURED_MODE=true', async () => {
    vi.stubEnv('KB_SECURED_MODE', 'true')
    vi.stubEnv('KB_TOPOLOGY', '')
    vi.stubEnv('MY_WORKFLOW_VAR', 'plain-value-123456')

    const provider = new EnvSecretProvider()
    expect(provider.sourceFor('MY_WORKFLOW_VAR')).toBe('KB_SECRET_MY_WORKFLOW_VAR')
    expect(() => provider.validate(['MY_WORKFLOW_VAR'])).toThrow(ErrorEnvelopeError)

    const prefixedValue = 'prefixed-value-123456'
    vi.stubEnv('KB_SECRET_MY_WORKFLOW_VAR', prefixedValue)
    await expect(provider.resolve(['MY_WORKFLOW_VAR'])).resolves.toEqual({
      MY_WORKFLOW_VAR: prefixedValue,
    })
  })

  it('defaults allowPlain to false when KB_TOPOLOGY=secured', async () => {
    vi.stubEnv('KB_SECURED_MODE', '')
    vi.stubEnv('KB_TOPOLOGY', 'secured')
    vi.stubEnv('MY_TOPOLOGY_VAR', 'plain-value-abcdef')

    const provider = new EnvSecretProvider()
    expect(provider.sourceFor('MY_TOPOLOGY_VAR')).toBe('KB_SECRET_MY_TOPOLOGY_VAR')
    await expect(provider.resolve(['MY_TOPOLOGY_VAR'])).rejects.toThrow(ErrorEnvelopeError)
  })

  it('defaults allowPlain to true outside secured mode', async () => {
    vi.stubEnv('KB_SECURED_MODE', '')
    vi.stubEnv('KB_TOPOLOGY', '')
    const value = 'local-plain-value-12345'
    vi.stubEnv('LOCAL_ONLY_VAR', value)

    const provider = new EnvSecretProvider()
    expect(provider.sourceFor('LOCAL_ONLY_VAR')).toBe('LOCAL_ONLY_VAR')
    await expect(provider.resolve(['LOCAL_ONLY_VAR'])).resolves.toEqual({
      LOCAL_ONLY_VAR: value,
    })
  })

  it('honors explicit allowPlain=true override in secured mode for non-blocked keys only', async () => {
    vi.stubEnv('KB_SECURED_MODE', 'true')
    const customValue = 'override-plain-value-1234'
    vi.stubEnv('NON_BLOCKED_KEY', customValue)
    vi.stubEnv('ANTHROPIC_API_KEY', 'blocked-plain-value-1234')

    const provider = new EnvSecretProvider({ allowPlain: true })
    await expect(provider.resolve(['NON_BLOCKED_KEY'])).resolves.toEqual({
      NON_BLOCKED_KEY: customValue,
    })
    await expect(provider.resolve(['ANTHROPIC_API_KEY'])).rejects.toThrow(ErrorEnvelopeError)
  })
})
