import { createErrorEnvelope, ErrorEnvelopeError } from '@kb-labs/core-platform'

export interface SecretProvider {
  validate(names: string[]): void
  resolve(names: string[]): Promise<Record<string, string>>
  sourceFor(name: string): string
}

export const MIN_WORKFLOW_SECRET_LENGTH = 8

export function createMissingSecretError(provider: SecretProvider, name: string): ErrorEnvelopeError {
  const source = provider.sourceFor(name)
  return new ErrorEnvelopeError(createErrorEnvelope('KB_CONFIG_SECRET_MISSING', {
    details: { secretName: name, variable: source },
    message: `Workflow secret "${name}" is declared but missing.`,
    hint: `Set ${source}, then run "kb workflow lint".`,
  }))
}

export interface EnvSecretProviderOptions {
  /** Prefix applied when looking up secrets in environment variables. Defaults to `KB_SECRET_`. */
  prefix?: string
  /** When true, plain and prefixed environment variable names are checked. Defaults to `false` in secured mode (`KB_SECURED_MODE=true` or `KB_TOPOLOGY=secured`), `true` otherwise. */
  allowPlain?: boolean
}

const PLATFORM_SECRET_ENV_KEYS = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'DATABASE_URL',
  'REDIS_URL',
  'MONGODB_URI',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GATEWAY_INTERNAL_SECRET',
  'GATEWAY_JWT_SECRET',
  'KB_STATE_DAEMON_SECRET',
  'KB_HOST_CONTROL_TOKEN',
  'KB_REGISTRY_SIGNING_KEY',
  'KB_RUNTIME_TOKEN',
])

const BLOCKED_PLATFORM_SECRET_ENV_PREFIXES = [
  'SOPS_AGE_KEY',
  'KB_MCP_VAULT_',
  'GATEWAY_',
] as const

function isBlockedPlatformSecretEnvKey(name: string): boolean {
  const upper = name.toUpperCase()
  return (
    PLATFORM_SECRET_ENV_KEYS.has(upper) ||
    upper.endsWith('_INTERNAL_SECRET') ||
    BLOCKED_PLATFORM_SECRET_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix))
  )
}

function isSecuredEnv(): boolean {
  const isSecuredTopology =
    process.env.KB_SECURED_MODE === 'true' || process.env.KB_TOPOLOGY === 'secured'
  const explicitLocal =
    (process.env.KB_DEPLOYMENT_MODE === 'local' || process.env.KB_MCP_AUTH_MODE === 'local') &&
    !isSecuredTopology
  if (explicitLocal) {
    return false
  }
  return isSecuredTopology || Boolean(process.env.GATEWAY_INTERNAL_SECRET)
}

export class EnvSecretProvider implements SecretProvider {
  private readonly prefix: string
  private readonly allowPlain: boolean

  constructor(options: EnvSecretProviderOptions = {}) {
    this.prefix = options.prefix ?? 'KB_SECRET_'
    this.allowPlain = options.allowPlain ?? !isSecuredEnv()
  }

  sourceFor(name: string): string {
    if (this.allowPlain && !isBlockedPlatformSecretEnvKey(name) && process.env[name] !== undefined) {return name}
    return `${this.prefix}${name}`
  }

  validate(names: string[]): void {
    for (const name of names) {
      const value = this.lookup(name)
      if (value === undefined) {
        throw createMissingSecretError(this, name)
      }
      if (value.length < MIN_WORKFLOW_SECRET_LENGTH) {
        throw new ErrorEnvelopeError(createErrorEnvelope('KB_CONFIG_INVALID', {
          details: { path: `secret.${name}` },
          message: `Workflow secret "${name}" must contain at least ${MIN_WORKFLOW_SECRET_LENGTH} characters.`,
          hint: `Set ${this.sourceFor(name)} to a value with at least ${MIN_WORKFLOW_SECRET_LENGTH} characters, then run "kb workflow lint".`,
        }))
      }
    }
  }

  async resolve(names: string[]): Promise<Record<string, string>> {
    this.validate(names)
    const resolved: Record<string, string> = {}
    for (const name of names) {
      const value = this.lookup(name)
      if (value === undefined) {throw createMissingSecretError(this, name)}
      resolved[name] = value
    }
    return resolved
  }

  private lookup(name: string): string | undefined {
    const prefixed = `${this.prefix}${name}`
    if (isBlockedPlatformSecretEnvKey(name)) {
      return typeof process.env[prefixed] === 'string' ? process.env[prefixed] : undefined
    }
    const candidates = this.allowPlain
      ? [process.env[name], process.env[prefixed]]
      : [process.env[prefixed]]
    return candidates.find((candidate) => typeof candidate === 'string')
  }
}

export function createDefaultSecretProvider(): SecretProvider {
  return new EnvSecretProvider()
}

export interface SecretRedactionRule {
  name: string
  pattern: RegExp
  replacement: string
}

export const CANONICAL_SECRET_PATTERNS: readonly SecretRedactionRule[] = Object.freeze([
  {
    name: 'kbl-token',
    pattern: /\bkbl_(?:pat|app|host|enroll)_[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED:kbl-token]',
  },
  {
    name: 'kbrt-token',
    pattern: /\bkbrt_[A-Za-z0-9_-]{16,}\b/g,
    replacement: '[REDACTED:kbrt-token]',
  },
  {
    name: 'private-key',
    pattern: /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----[\s\S]{1,16384}?-----END [A-Z0-9 ]{0,32}PRIVATE KEY-----/g,
    replacement: '[REDACTED:private-key]',
  },
  {
    name: 'jwt',
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replacement: '[REDACTED:jwt]',
  },
  {
    name: 'bearer-token',
    pattern: /Bearer\s+[A-Za-z0-9._~+/=-]{16,}/gi,
    replacement: 'Bearer [REDACTED]',
  },
])

const SECRET_KEY_PATTERN = /(?:^|_)(?:token|secret|password|passwd|api_key|credential|credentials|authorization|private_key|cookie|cookies)(?:$|_)/i

export function isSecretKeyName(key: string): boolean {
  const normalized = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .toLowerCase()
  return SECRET_KEY_PATTERN.test(normalized)
}

export function redactSecretString(value: string): string {
  let result = value
  for (const { pattern, replacement } of CANONICAL_SECRET_PATTERNS) {
    result = result.replace(pattern, replacement)
  }
  return result
}

export function redactSecretsDeep(value: unknown, active: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === 'string') {
    return redactSecretString(value)
  }
  if (value === null || typeof value !== 'object') {
    return value
  }
  if (active.has(value)) {
    return '[Circular]'
  }
  if (Array.isArray(value)) {
    active.add(value)
    try {
      return value.map((item) => redactSecretsDeep(item, active))
    } finally {
      active.delete(value)
    }
  }
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) {
    return value
  }
  active.add(value)
  try {
    const redacted: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value)) {
      if (isSecretKeyName(key) && entry !== null && entry !== undefined) {
        redacted[key] = '[REDACTED]'
      } else {
        redacted[key] = redactSecretsDeep(entry, active)
      }
    }
    return redacted
  } finally {
    active.delete(value)
  }
}
