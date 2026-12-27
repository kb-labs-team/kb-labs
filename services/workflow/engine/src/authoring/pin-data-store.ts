/**
 * @module @kb-labs/workflow-engine/authoring/pin-data-store
 *
 * Encrypted, sanitized, TTL-enforced Pin Data sample store (ADR-0072 §3.1, S-452).
 *
 * Security invariants:
 * - Server-side recursive sanitization runs BEFORE persisting or returning samples.
 * - Sensitive keys and free-text secret/PII patterns are replaced with typed redaction
 *   sentinels preserving original type metadata.
 * - Payloads are bounded to 64 KB, nesting depth 8, and 200 total fields.
 * - Persisted payloads are encrypted at rest with AES-256-GCM and AAD bound to
 *   `(tenantId, projectId, workflowId, nodeKey)`.
 * - Default scope is `private`; sharing (`project`) requires explicit permission.
 * - TTL expiry (`session` | `24h` | `7d`) is enforced on EVERY read with physical deletion.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BaseDocument, IDocumentDatabase } from '@kb-labs/core-platform'
import type {
  PinDataScope,
  PinDataSourceKind,
  PinDataTtl,
  RedactedSentinelKind,
} from '@kb-labs/workflow-contracts'

export const PIN_DATA_COLLECTION = 'workflow_pin_samples' as const
export const PIN_DATA_MAX_BYTES = 64 * 1024
export const PIN_DATA_MAX_DEPTH = 8
export const PIN_DATA_MAX_FIELDS = 200

const DEFAULT_SESSION_TTL_MS = 8 * 60 * 60 * 1000
const TTL_DURATIONS_MS: Readonly<Record<PinDataTtl, number>> = {
  session: DEFAULT_SESSION_TTL_MS,
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export type PinOriginalValueType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'object'
  | 'array'
  | 'null'

export interface PinRedactionSentinel {
  readonly __redacted: true
  readonly kind: RedactedSentinelKind
  readonly originalType: PinOriginalValueType
  readonly preview: '[REDACTED · secret]' | '[REDACTED · pii]'
  readonly sentinel: '[REDACTED · secret]' | '[REDACTED · pii]'
}

export interface SanitizePinPayloadResult {
  readonly payload: Record<string, unknown>
  readonly redactedFieldCount: number
  readonly truncated: boolean
  readonly truncationReason?: string
  readonly byteLength: number
  readonly maxDepth: number
  readonly fieldCount: number
}

export interface EncryptedPinEnvelope {
  readonly alg: 'aes-256-gcm'
  readonly iv: string
  readonly authTag: string
  readonly ciphertext: string
}

export interface PinDataActor {
  readonly tenantId: string
  readonly projectId: string
  readonly ownerId: string
  readonly canShare?: boolean
  readonly isLocal?: boolean
}

export interface PutPinInput {
  readonly tenantId: string
  readonly projectId: string
  readonly workflowId: string
  readonly nodeKey: string
  readonly ownerId: string
  readonly scope?: PinDataScope
  readonly ttl?: PinDataTtl
  readonly sourceKind?: PinDataSourceKind
  readonly sourceId?: string
  readonly payload: unknown
  readonly contractFingerprint?: string
  readonly nowMs?: number
}

export interface PinDataRecord {
  readonly pinId: string
  readonly tenantId: string
  readonly projectId: string
  readonly workflowId: string
  readonly nodeKey: string
  readonly ownerId: string
  readonly scope: PinDataScope
  readonly ttl: PinDataTtl
  readonly sourceKind: PinDataSourceKind
  readonly sourceId: string
  readonly payload: Record<string, unknown>
  readonly redactedFieldCount: number
  readonly truncated: boolean
  readonly truncationReason?: string
  readonly byteLength: number
  readonly maxDepth: number
  readonly contractFingerprint?: string
  readonly stale?: boolean
  readonly createdAt: string
  readonly expiresAt: string
  readonly expiresAtMs: number
}

interface PinSampleDocument extends BaseDocument {
  pinId: string
  tenantId: string
  projectId: string
  workflowId: string
  nodeKey: string
  ownerId: string
  scope: PinDataScope
  ttl: PinDataTtl
  sourceKind: PinDataSourceKind
  sourceId: string
  redactedFieldCount: number
  truncated: boolean
  truncationReason?: string
  byteLength: number
  maxDepth: number
  contractFingerprint?: string
  createdAtIso: string
  expiresAtIso: string
  expiresAtMs: number
  encryptedPayload: EncryptedPinEnvelope
}

export class PinDataAccessError extends Error {
  readonly statusCode: 403 | 404

  constructor(statusCode: 403 | 404, message: string) {
    super(message)
    this.name = 'PinDataAccessError'
    this.statusCode = statusCode
  }
}

export interface PinDataStoreOptions {
  readonly documentDatabase?: IDocumentDatabase
  readonly encryptionKey?: string | Buffer
  readonly keyStoreDir?: string
  readonly sessionTtlMs?: number
  readonly clock?: () => number
}

// ─── Secret & PII Detectors ──────────────────────────────────────────────────

const SECRET_KEY_NAMES = new Set([
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'bearertoken',
  'sessiontoken',
  'csrftoken',
  'secret',
  'clientsecret',
  'webhooksecret',
  'signingsecret',
  'appsecret',
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'authorization',
  'proxyauthorization',
  'apikey',
  'xapikey',
  'cookie',
  'setcookie',
  'privatekey',
  'sshkey',
  'accesskey',
  'secretaccesskey',
  'credential',
  'credentials',
  'jwt',
  'bearer',
  'sessionid',
  'xhubsignature',
  'xhubsignature256',
  'xsignature',
  'signature',
])

const SECRET_KEY_TOKENS = new Set([
  'token',
  'secret',
  'password',
  'passwd',
  'pwd',
  'passphrase',
  'authorization',
  'apikey',
  'cookie',
  'privatekey',
  'credential',
  'credentials',
  'jwt',
  'bearer',
  'signature',
])

const PII_KEY_NAMES = new Set([
  'email',
  'emailaddress',
  'phone',
  'phonenumber',
  'mobile',
  'telephone',
  'tel',
  'ssn',
  'socialsecurity',
  'socialsecuritynumber',
  'ip',
  'ipaddress',
  'clientip',
  'remoteip',
  'remoteaddr',
  'sourceip',
  'xforwardedfor',
  'xrealip',
  'passport',
  'creditcard',
  'cardnumber',
  'iban',
  'dob',
  'dateofbirth',
  'birthday',
  'birthdate',
  'street',
  'homeaddress',
  'fullname',
  'firstname',
  'lastname',
  'taxid',
  'nationalid',
  'driverslicense',
  'userip',
])

const PII_KEY_TOKENS = new Set([
  'email',
  'phone',
  'phonenumber',
  'mobile',
  'telephone',
  'ssn',
  'passport',
  'iban',
  'creditcard',
  'cardnumber',
  'birthday',
  'birthdate',
  'taxid',
  'nationalid',
])

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}\b/,
  /\bkbl_(?:pat_|app_)?[A-Za-z0-9_-]{8,}\b/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i,
  /\bBasic\s+[A-Za-z0-9+/=]{8,}/i,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /\b(?:pk|sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}\b/,
  /["']?(?:password|passwd|pwd|secret|client[_-]?secret|webhook[_-]?secret|signing[_-]?secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|bearer[_-]?token|token)["']?\s*[:=]\s*["']?(?!\$\{\{)[^\s"',;}{]{4,}/i,
  /https?:\/\/[^/\s:@]+:[^/\s:@]+@/i,
]

const EMAIL_VALUE_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/
const SSN_VALUE_RE = /\b\d{3}-\d{2}-\d{4}\b/
const IPV4_VALUE_RE = /\b(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\b/
const IPV6_VALUE_RE = /(?:^|[^A-Za-z0-9:])(?:(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,7}:|(?:[0-9a-fA-F]{1,4}:){1,6}:[0-9a-fA-F]{1,4}|(?:[0-9a-fA-F]{1,4}:){1,5}(?::[0-9a-fA-F]{1,4}){1,2}|(?:[0-9a-fA-F]{1,4}:){1,4}(?::[0-9a-fA-F]{1,4}){1,3}|(?:[0-9a-fA-F]{1,4}:){1,3}(?::[0-9a-fA-F]{1,4}){1,4}|(?:[0-9a-fA-F]{1,4}:){1,2}(?::[0-9a-fA-F]{1,4}){1,5}|[0-9a-fA-F]{1,4}:(?::[0-9a-fA-F]{1,4}){1,6}|:(?:(?::[0-9a-fA-F]{1,4}){1,7}|:))(?:$|[^A-Za-z0-9:])/
const CREDIT_CARD_VALUE_RE = /\b(?:\d{4}[ -]){3}\d{4}\b|\b\d{4}[ -]\d{6}[ -]\d{5}\b/
const PHONE_VALUE_RE = /(?:^|[^\w])(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}(?:$|[^\w])/
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/

function normalizeKeyCompact(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function splitKeyTokens(key: string): string[] {
  return key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length > 0)
}

function classifyKey(key: string): RedactedSentinelKind | null {
  const compact = normalizeKeyCompact(key)
  if (SECRET_KEY_NAMES.has(compact)) {
    return 'secret'
  }
  const tokens = splitKeyTokens(key)
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    const next = tokens[i + 1]
    if (SECRET_KEY_TOKENS.has(token)) {
      return 'secret'
    }
    if ((token === 'api' || token === 'private' || token === 'access' || token === 'signing' || token === 'client') && (next === 'key' || next === 'secret' || next === 'token')) {
      return 'secret'
    }
  }
  if (PII_KEY_NAMES.has(compact)) {
    return 'pii'
  }
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!
    const next = tokens[i + 1]
    if (PII_KEY_TOKENS.has(token)) {
      return 'pii'
    }
    if (token === 'ip' && (next === 'address' || next === 'addr' || i === tokens.length - 1)) {
      return 'pii'
    }
    if (token === 'client' && (next === 'ip' || next === 'addr')) {
      return 'pii'
    }
    if (token === 'remote' && (next === 'ip' || next === 'addr' || next === 'address')) {
      return 'pii'
    }
    if (token === 'social' && next === 'security') {
      return 'pii'
    }
    if (token === 'date' && next === 'of' && tokens[i + 2] === 'birth') {
      return 'pii'
    }
  }
  return null
}

function classifyStringValue(value: string): RedactedSentinelKind | null {
  for (const pattern of SECRET_VALUE_PATTERNS) {
    if (pattern.test(value)) {
      return 'secret'
    }
  }
  if (EMAIL_VALUE_RE.test(value)) {
    return 'pii'
  }
  if (SSN_VALUE_RE.test(value)) {
    return 'pii'
  }
  if (IPV4_VALUE_RE.test(value)) {
    return 'pii'
  }
  if (IPV6_VALUE_RE.test(value)) {
    return 'pii'
  }
  if (CREDIT_CARD_VALUE_RE.test(value)) {
    return 'pii'
  }
  if (!ISO_DATE_RE.test(value.trim()) && PHONE_VALUE_RE.test(value)) {
    return 'pii'
  }
  return null
}

function detectOriginalType(value: unknown): PinOriginalValueType {
  if (value === null) { return 'null' }
  if (Array.isArray(value)) { return 'array' }
  switch (typeof value) {
    case 'string': return 'string'
    case 'number': return 'number'
    case 'boolean': return 'boolean'
    case 'object': return 'object'
    default: return 'string'
  }
}

export function makeRedactionSentinel(
  kind: RedactedSentinelKind,
  originalType: PinOriginalValueType,
): PinRedactionSentinel {
  const label = kind === 'secret' ? '[REDACTED · secret]' : '[REDACTED · pii]'
  return {
    __redacted: true,
    kind,
    originalType,
    preview: label,
    sentinel: label,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function canonicalizeForHash(value: unknown): string {
  if (value === null || value === undefined) {
    return 'null'
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeForHash).join(',')}]`
  }
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalizeForHash((value as Record<string, unknown>)[key])}`)
  return `{${entries.join(',')}}`
}

export function computeContractFingerprint(schemaOrRevision: string | Record<string, unknown>): string {
  const input = typeof schemaOrRevision === 'string'
    ? schemaOrRevision
    : canonicalizeForHash(schemaOrRevision)
  return createHash('sha256').update(input, 'utf8').digest('hex')
}

export function sanitizePinPayload(rawPayload: unknown): SanitizePinPayloadResult {
  let redactedFieldCount = 0
  let truncated = false
  let truncationReason: string | undefined
  let maxDepthSeen = 0
  let fieldCount = 0
  const seen = new WeakSet<object>()

  const markTruncated = (reason: string): void => {
    truncated = true
    if (!truncationReason) {
      truncationReason = reason
    }
  }

  const visit = (value: unknown, depth: number, keyHint?: string): unknown => {
    if (depth > maxDepthSeen) {
      maxDepthSeen = depth
    }

    if (keyHint !== undefined) {
      const keyKind = classifyKey(keyHint)
      if (keyKind) {
        redactedFieldCount += 1
        return makeRedactionSentinel(keyKind, detectOriginalType(value))
      }
    }

    if (value === null || value === undefined) {
      return null
    }
    if (typeof value === 'boolean' || typeof value === 'number') {
      return Number.isFinite(value) || typeof value === 'boolean' ? value : String(value)
    }
    if (typeof value === 'bigint') {
      return value.toString()
    }
    if (typeof value === 'string') {
      const valueKind = classifyStringValue(value)
      if (valueKind) {
        redactedFieldCount += 1
        return makeRedactionSentinel(valueKind, 'string')
      }
      if (Buffer.byteLength(value, 'utf8') > 16 * 1024) {
        markTruncated('String field truncated to fit payload size limit')
        return `${value.slice(0, 8192)}…[TRUNCATED]`
      }
      return value
    }
    if (typeof value === 'object') {
      if (depth >= PIN_DATA_MAX_DEPTH) {
        markTruncated(`Payload exceeded max nesting depth (${PIN_DATA_MAX_DEPTH})`)
        return '[TRUNCATED · max depth]'
      }
      if (seen.has(value)) {
        markTruncated('Circular reference truncated')
        return '[TRUNCATED · circular]'
      }
      seen.add(value)
      try {
        if (Array.isArray(value)) {
          const out: unknown[] = []
          for (let i = 0; i < value.length; i += 1) {
            fieldCount += 1
            if (fieldCount > PIN_DATA_MAX_FIELDS) {
              markTruncated(`Payload exceeded max field count (${PIN_DATA_MAX_FIELDS})`)
              break
            }
            out.push(visit(value[i], depth + 1))
          }
          return out
        }

        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          if (FORBIDDEN_KEYS.has(k)) {
            continue
          }
          fieldCount += 1
          if (fieldCount > PIN_DATA_MAX_FIELDS) {
            markTruncated(`Payload exceeded max field count (${PIN_DATA_MAX_FIELDS})`)
            break
          }
          out[k] = visit(v, depth + 1, k)
        }
        return out
      } finally {
        seen.delete(value)
      }
    }
    return String(value)
  }

  const sanitizedRoot = visit(rawPayload, 0)
  let payload: Record<string, unknown> = isRecord(sanitizedRoot)
    ? sanitizedRoot
    : { value: sanitizedRoot }

  let serialized = JSON.stringify(payload)
  let byteLength = Buffer.byteLength(serialized, 'utf8')

  if (byteLength > PIN_DATA_MAX_BYTES) {
    markTruncated(`Payload exceeded ${PIN_DATA_MAX_BYTES} byte limit`)
    const bounded: Record<string, unknown> = { __truncated: true }
    let currentBytes = Buffer.byteLength(JSON.stringify(bounded), 'utf8')
    for (const [key, val] of Object.entries(payload)) {
      const entryBytes = Buffer.byteLength(JSON.stringify({ [key]: val }), 'utf8')
      if (currentBytes + entryBytes <= PIN_DATA_MAX_BYTES - 128) {
        bounded[key] = val
        currentBytes += entryBytes
      } else {
        bounded[key] = '[TRUNCATED · byte limit]'
        currentBytes += Buffer.byteLength(JSON.stringify({ [key]: bounded[key] }), 'utf8')
        if (currentBytes >= PIN_DATA_MAX_BYTES - 64) {
          break
        }
      }
    }
    payload = bounded
    serialized = JSON.stringify(payload)
    byteLength = Buffer.byteLength(serialized, 'utf8')
    if (byteLength > PIN_DATA_MAX_BYTES) {
      payload = { __truncated: true, preview: '[TRUNCATED · byte limit]' }
      serialized = JSON.stringify(payload)
      byteLength = Buffer.byteLength(serialized, 'utf8')
    }
  }

  return {
    payload,
    redactedFieldCount,
    truncated,
    ...(truncationReason ? { truncationReason } : {}),
    byteLength,
    maxDepth: maxDepthSeen,
    fieldCount,
  }
}

// ─── AES-256-GCM Encryption Helpers ──────────────────────────────────────────

function resolveEncryptionKey(options: PinDataStoreOptions): Buffer {
  if (options.encryptionKey) {
    if (Buffer.isBuffer(options.encryptionKey) && options.encryptionKey.length === 32) {
      return Buffer.from(options.encryptionKey)
    }
    return createHash('sha256').update(options.encryptionKey).digest()
  }

  const envKey = process.env.KB_PIN_DATA_KEY?.trim()
  if (envKey) {
    return createHash('sha256').update(envKey, 'utf8').digest()
  }

  if (options.keyStoreDir) {
    try {
      const keyFile = join(options.keyStoreDir, '.pin-data.key')
      try {
        const existing = readFileSync(keyFile, 'utf8').trim()
        if (/^[0-9a-f]{64}$/i.test(existing)) {
          return Buffer.from(existing, 'hex')
        }
      } catch {
        // Key does not exist yet — create a new local key with owner-only permissions.
      }
      mkdirSync(options.keyStoreDir, { recursive: true })
      const generated = randomBytes(32)
      writeFileSync(keyFile, generated.toString('hex'), { encoding: 'utf8', mode: 0o600 })
      return generated
    } catch {
      // Fall back to ephemeral process-scoped key if filesystem is unavailable.
    }
  }

  return randomBytes(32)
}

function buildAad(tenantId: string, projectId: string, workflowId: string, nodeKey: string): Buffer {
  return Buffer.from(`${tenantId}:${projectId}:${workflowId}:${nodeKey}`, 'utf8')
}

function encryptPayload(
  key: Buffer,
  payload: Record<string, unknown>,
  aad: Buffer,
): EncryptedPinEnvelope {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(aad)
  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8')
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
  const authTag = cipher.getAuthTag()
  return {
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  }
}

function decryptPayload(
  key: Buffer,
  envelope: EncryptedPinEnvelope,
  aad: Buffer,
): Record<string, unknown> {
  const decipher = createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(envelope.iv, 'base64'),
  )
  decipher.setAAD(aad)
  decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64'))
  const plaintext = Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
    decipher.final(),
  ])
  const parsed: unknown = JSON.parse(plaintext.toString('utf8'))
  return isRecord(parsed) ? parsed : { value: parsed }
}

// ─── PinDataStore ────────────────────────────────────────────────────────────

function isMissingCollectionError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error)
  return /no such table|collection.*does not exist/i.test(msg)
}

export class PinDataStore {
  private readonly docs?: IDocumentDatabase
  private readonly key: Buffer
  private readonly sessionTtlMs: number
  private readonly clock: () => number
  private readonly memory = new Map<string, PinSampleDocument>()
  private collectionReady?: Promise<void>

  constructor(options: PinDataStoreOptions = {}) {
    this.docs = options.documentDatabase
    this.key = resolveEncryptionKey(options)
    this.sessionTtlMs = options.sessionTtlMs ?? DEFAULT_SESSION_TTL_MS
    this.clock = options.clock ?? (() => Date.now())
  }

  private async ensureCollection(): Promise<void> {
    if (!this.docs || typeof this.docs.ensureCollection !== 'function') {
      return
    }
    if (!this.collectionReady) {
      this.collectionReady = this.docs
        .ensureCollection(PIN_DATA_COLLECTION, {
          indexes: [
            { path: ['pinId'], unique: true },
            { path: ['workflowId'] },
          ],
        })
        .catch((error) => {
          this.collectionReady = undefined
          throw error
        })
    }
    await this.collectionReady
  }

  private compositeKey(
    tenantId: string,
    projectId: string,
    workflowId: string,
    nodeKey: string,
    scope: PinDataScope,
    ownerId: string,
  ): string {
    if (scope === 'private') {
      return `${tenantId}\0${projectId}\0${workflowId}\0${nodeKey}\0private\0${ownerId}`
    }
    return `${tenantId}\0${projectId}\0${workflowId}\0${nodeKey}\0project`
  }

  private ttlMsFor(ttl: PinDataTtl): number {
    return ttl === 'session' ? this.sessionTtlMs : TTL_DURATIONS_MS[ttl]
  }

  private async deleteRaw(doc: PinSampleDocument): Promise<void> {
    if (this.docs) {
      try {
        await this.docs.deleteMany<PinSampleDocument>(PIN_DATA_COLLECTION, {
          pinId: doc.pinId,
        })
      } catch (error) {
        if (!isMissingCollectionError(error)) {
          throw error
        }
      }
      return
    }
    this.memory.delete(
      this.compositeKey(
        doc.tenantId,
        doc.projectId,
        doc.workflowId,
        doc.nodeKey,
        doc.scope,
        doc.ownerId,
      ),
    )
  }

  private async findByWorkflow(workflowId: string): Promise<PinSampleDocument[]> {
    if (this.docs) {
      try {
        return await this.docs.find<PinSampleDocument>(PIN_DATA_COLLECTION, { workflowId })
      } catch (error) {
        if (isMissingCollectionError(error)) {
          return []
        }
        throw error
      }
    }
    return [...this.memory.values()].filter((doc) => doc.workflowId === workflowId)
  }

  private async findByWorkflowAndNode(workflowId: string, nodeKey: string): Promise<PinSampleDocument[]> {
    if (this.docs) {
      try {
        return await this.docs.find<PinSampleDocument>(PIN_DATA_COLLECTION, { workflowId, nodeKey })
      } catch (error) {
        if (isMissingCollectionError(error)) {
          return []
        }
        throw error
      }
    }
    return [...this.memory.values()].filter(
      (doc) => doc.workflowId === workflowId && doc.nodeKey === nodeKey,
    )
  }

  private canReadDoc(doc: PinSampleDocument, actor: PinDataActor): boolean {
    if (doc.tenantId !== actor.tenantId || doc.projectId !== actor.projectId) {
      return false
    }
    if (doc.scope === 'project') {
      return true
    }
    return doc.ownerId === actor.ownerId
  }

  private toRecord(doc: PinSampleDocument, currentContractFingerprint?: string): PinDataRecord {
    const aad = buildAad(doc.tenantId, doc.projectId, doc.workflowId, doc.nodeKey)
    const payload = decryptPayload(this.key, doc.encryptedPayload, aad)
    const stale =
      doc.contractFingerprint && currentContractFingerprint
        ? doc.contractFingerprint !== currentContractFingerprint
        : undefined
    return {
      pinId: doc.pinId,
      tenantId: doc.tenantId,
      projectId: doc.projectId,
      workflowId: doc.workflowId,
      nodeKey: doc.nodeKey,
      ownerId: doc.ownerId,
      scope: doc.scope,
      ttl: doc.ttl,
      sourceKind: doc.sourceKind,
      sourceId: doc.sourceId,
      payload,
      redactedFieldCount: doc.redactedFieldCount,
      truncated: doc.truncated,
      ...(doc.truncationReason ? { truncationReason: doc.truncationReason } : {}),
      byteLength: doc.byteLength,
      maxDepth: doc.maxDepth,
      ...(doc.contractFingerprint ? { contractFingerprint: doc.contractFingerprint } : {}),
      ...(stale !== undefined ? { stale } : {}),
      createdAt: doc.createdAtIso,
      expiresAt: doc.expiresAtIso,
      expiresAtMs: doc.expiresAtMs,
    }
  }

  async putPin(input: PutPinInput): Promise<PinDataRecord> {
    const scope: PinDataScope = input.scope ?? 'private'
    const ttl: PinDataTtl = input.ttl ?? 'session'
    const sourceKind: PinDataSourceKind = input.sourceKind ?? 'step_output'
    const sourceId = input.sourceId ?? input.nodeKey
    const nowMs = input.nowMs ?? this.clock()
    const expiresAtMs = nowMs + this.ttlMsFor(ttl)
    const createdAtIso = new Date(nowMs).toISOString()
    const expiresAtIso = new Date(expiresAtMs).toISOString()

    // Sanitize BEFORE encrypting or persisting.
    const sanitized = sanitizePinPayload(input.payload)
    const aad = buildAad(input.tenantId, input.projectId, input.workflowId, input.nodeKey)
    const encryptedPayload = encryptPayload(this.key, sanitized.payload, aad)

    // Remove any previous pin for the same owner/node with the same scope (or same project node if shared).
    const existing = await this.findByWorkflowAndNode(input.workflowId, input.nodeKey)
    for (const prev of existing) {
      if (
        prev.tenantId === input.tenantId &&
        prev.projectId === input.projectId &&
        ((scope === 'private' && prev.scope === 'private' && prev.ownerId === input.ownerId) ||
          (scope === 'project' && prev.scope === 'project'))
      ) {
        await this.deleteRaw(prev)
      }
    }

    const pinId = `pin_${randomUUID()}`
    const docBody: Omit<PinSampleDocument, 'id' | 'createdAt' | 'updatedAt'> = {
      pinId,
      tenantId: input.tenantId,
      projectId: input.projectId,
      workflowId: input.workflowId,
      nodeKey: input.nodeKey,
      ownerId: input.ownerId,
      scope,
      ttl,
      sourceKind,
      sourceId,
      redactedFieldCount: sanitized.redactedFieldCount,
      truncated: sanitized.truncated,
      ...(sanitized.truncationReason ? { truncationReason: sanitized.truncationReason } : {}),
      byteLength: sanitized.byteLength,
      maxDepth: sanitized.maxDepth,
      ...(input.contractFingerprint ? { contractFingerprint: input.contractFingerprint } : {}),
      createdAtIso,
      expiresAtIso,
      expiresAtMs,
      encryptedPayload,
    }

    let stored: PinSampleDocument
    if (this.docs) {
      await this.ensureCollection()
      stored = await this.docs.insertOne<PinSampleDocument>(PIN_DATA_COLLECTION, docBody)
    } else {
      stored = {
        ...docBody,
        id: pinId,
        createdAt: nowMs,
        updatedAt: nowMs,
      }
      this.memory.set(
        this.compositeKey(
          input.tenantId,
          input.projectId,
          input.workflowId,
          input.nodeKey,
          scope,
          input.ownerId,
        ),
        stored,
      )
    }

    return this.toRecord(stored, input.contractFingerprint)
  }

  async listPins(
    workflowId: string,
    actor: PinDataActor,
    options?: { readonly currentContractFingerprint?: string; readonly nowMs?: number },
  ): Promise<PinDataRecord[]> {
    const nowMs = options?.nowMs ?? this.clock()
    const docs = await this.findByWorkflow(workflowId)
    const results: PinDataRecord[] = []

    for (const doc of docs) {
      if (doc.expiresAtMs <= nowMs) {
        await this.deleteRaw(doc)
        continue
      }
      if (!this.canReadDoc(doc, actor)) {
        continue
      }
      results.push(this.toRecord(doc, options?.currentContractFingerprint))
    }

    return results
  }

  async getPin(
    workflowId: string,
    nodeKey: string,
    actor: PinDataActor,
    options?: { readonly currentContractFingerprint?: string; readonly nowMs?: number },
  ): Promise<PinDataRecord | null> {
    const nowMs = options?.nowMs ?? this.clock()
    const docs = await this.findByWorkflowAndNode(workflowId, nodeKey)
    if (docs.length === 0) {
      return null
    }

    let sawExpired = false
    let sawForbidden = false
    const readable: PinSampleDocument[] = []

    for (const doc of docs) {
      if (doc.expiresAtMs <= nowMs) {
        await this.deleteRaw(doc)
        sawExpired = true
        continue
      }
      if (!this.canReadDoc(doc, actor)) {
        sawForbidden = true
        continue
      }
      readable.push(doc)
    }

    if (readable.length === 0) {
      if (sawForbidden && !sawExpired) {
        throw new PinDataAccessError(
          403,
          `Access denied to pinned sample "${nodeKey}" in workflow "${workflowId}".`,
        )
      }
      return null
    }

    // Prefer owner's own private pin over project-shared pin if both exist.
    const own = readable.find((doc) => doc.ownerId === actor.ownerId)
    return this.toRecord(own ?? readable[0]!, options?.currentContractFingerprint)
  }

  async deletePin(
    workflowId: string,
    nodeKey: string,
    actor: PinDataActor,
    options?: { readonly nowMs?: number },
  ): Promise<{ readonly deleted: boolean; readonly expired?: boolean }> {
    const nowMs = options?.nowMs ?? this.clock()
    const docs = await this.findByWorkflowAndNode(workflowId, nodeKey)
    if (docs.length === 0) {
      return { deleted: false }
    }

    let deletedAny = false
    let sawExpired = false
    let sawForbidden = false

    for (const doc of docs) {
      if (doc.expiresAtMs <= nowMs) {
        await this.deleteRaw(doc)
        sawExpired = true
        continue
      }
      const sameTenantProject =
        doc.tenantId === actor.tenantId && doc.projectId === actor.projectId
      const isOwner = sameTenantProject && doc.ownerId === actor.ownerId
      const canDeleteShared = sameTenantProject && doc.scope === 'project' && Boolean(actor.canShare)
      if (!isOwner && !canDeleteShared) {
        sawForbidden = true
        continue
      }
      await this.deleteRaw(doc)
      deletedAny = true
    }

    if (!deletedAny && sawForbidden) {
      throw new PinDataAccessError(
        403,
        `Not authorized to delete pinned sample "${nodeKey}" in workflow "${workflowId}".`,
      )
    }
    return { deleted: deletedAny, ...(sawExpired && !deletedAny ? { expired: true } : {}) }
  }
}
