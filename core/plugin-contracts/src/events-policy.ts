/**
 * Shared pure policy for Plugin Domain Events.
 *
 * Zero runtime dependencies — consumed by both `@kb-labs/plugin-runtime`
 * and `@kb-labs/gateway-contracts` / gateway services so validation,
 * namespace ownership, and topic matching share a single source of truth.
 */

import type { ManifestV3 } from './manifest.js';

/**
 * Reserved platform and internal event prefixes that plugins may never declare
 * or publish.
 */
export const RESERVED_PLATFORM_EVENT_PREFIXES = [
  'marketplace.',
  'workflow.',
  'metering.',
  'system.',
  'sys.',
  'internal.',
] as const;

/**
 * Authoritative system event namespaces reserved for platform services
 * (kept for backward compatibility with gateway event inbox guards).
 */
export const RESERVED_SYSTEM_EVENT_PREFIXES = [
  'marketplace.',
  'workflow.',
  'metering.',
  'system.',
] as const;

/**
 * Built-in short event namespace owners for first-party platform plugins.
 * Any plugin outside the listed owner is forbidden from declaring or
 * publishing events under these prefixes.
 */
export const BUILTIN_PLUGIN_NAMESPACE_OWNERS: Readonly<Record<string, string>> = {
  'release.': '@kb-labs/release',
  'ops.': '@kb-labs/ops',
  'finops.': '@kb-labs/finops',
};

/** Canonical syntax for dot-separated domain event types (at least two segments). */
export const EVENT_TYPE_PATTERN = /^[a-z][a-z0-9_]*(?:\.[a-z][a-z0-9_]*)+$/;

export const MAX_EVENT_TYPE_LENGTH = 128;
export const MAX_EVENT_DECLARATIONS_PER_PLUGIN = 100;
export const MAX_EVENT_PAYLOAD_BYTES = 65_536;
export const MAX_EVENT_SCHEMA_BYTES = 65_536;
export const MAX_EVENT_SAMPLE_BYTES = 16_384;
export const MAX_EVENT_REQUEST_KEY_LENGTH = 256;

export type EventTypeValidationResult =
  | { readonly valid: true; readonly normalized: string }
  | { readonly valid: false; readonly reason: string };

export interface EventPublishPermissionOptions {
  /**
   * When `true`, allows legacy `permissions.platform.events: true` shorthand.
   * Defaults to `false` (strict explicit `publish` allowlist required).
   */
  readonly allowLegacyBoolean?: boolean;
}

export interface PluginEventValidationIssue {
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

function normalizeNamespaceSegment(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!cleaned) {
    return 'p';
  }
  return /^[a-z]/.test(cleaned) ? cleaned : `p_${cleaned}`;
}

function utf8ByteLength(value: string): number {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(value).byteLength;
  }
  let bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSchemaRef(value: Record<string, unknown>): boolean {
  const keys = Object.keys(value);
  if (keys.length !== 1) {
    return false;
  }
  const ref = value['$ref'];
  const zod = value['zod'];
  return (
    (typeof ref === 'string' && ref.trim().length > 0) ||
    (typeof zod === 'string' && zod.trim().length > 0)
  );
}

function isValidJsonPointer(pointer: unknown): pointer is string {
  if (typeof pointer !== 'string' || pointer.length === 0 || !pointer.startsWith('/')) {
    return false;
  }
  return !/~(?![01])/.test(pointer);
}

function safeJsonSerialize(value: unknown): { ok: true; json: string } | { ok: false; reason: string } {
  try {
    const json = JSON.stringify(value);
    if (typeof json !== 'string') {
      return { ok: false, reason: 'value is not JSON-serializable' };
    }
    return { ok: true, json };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error ? error.message : 'value is not JSON-serializable',
    };
  }
}

/**
 * Derive the deterministic event namespace prefix owned by `pluginId`.
 *
 * Built-in first-party owners resolve to their canonical short prefix
 * (e.g. `@kb-labs/release` → `'release.'`). All other scoped plugins resolve
 * to `<scope>.<name>.` with non-alphanumeric runs normalized to `_`
 * (e.g. `@acme/foo` → `'acme.foo.'`, `@kb-labs/foo` → `'kb_labs.foo.'`).
 */
export function derivePluginEventNamespace(pluginId: string): string {
  const normalizedId = pluginId.trim().toLowerCase();
  for (const [prefix, owner] of Object.entries(BUILTIN_PLUGIN_NAMESPACE_OWNERS)) {
    if (owner.toLowerCase() === normalizedId) {
      return prefix;
    }
  }

  if (normalizedId.startsWith('@')) {
    const slashIndex = normalizedId.indexOf('/');
    if (slashIndex > 1 && slashIndex < normalizedId.length - 1) {
      const scope = normalizeNamespaceSegment(normalizedId.slice(1, slashIndex));
      const name = normalizeNamespaceSegment(normalizedId.slice(slashIndex + 1));
      return `${scope}.${name}.`;
    }
  }

  return `${normalizeNamespaceSegment(normalizedId)}.`;
}

/**
 * Validate a concrete domain event type name (wildcards forbidden).
 */
export function validateEventType(type: string): EventTypeValidationResult {
  if (typeof type !== 'string') {
    return { valid: false, reason: 'Event type must be a string' };
  }
  const normalized = type.trim();
  if (normalized.length === 0) {
    return { valid: false, reason: 'Event type must be a non-empty string' };
  }
  if (type !== normalized) {
    return { valid: false, reason: 'Event type must not contain leading or trailing whitespace' };
  }
  if (normalized.includes('*')) {
    return { valid: false, reason: 'Event type must not contain wildcards' };
  }
  if (normalized.length > MAX_EVENT_TYPE_LENGTH) {
    return {
      valid: false,
      reason: `Event type exceeds maximum length of ${MAX_EVENT_TYPE_LENGTH} characters`,
    };
  }
  if (!EVENT_TYPE_PATTERN.test(normalized)) {
    return {
      valid: false,
      reason: `Event type "${normalized}" must match ${EVENT_TYPE_PATTERN.source}`,
    };
  }
  return { valid: true, normalized };
}

/**
 * Match an event type against an exact topic, a prefix wildcard (`prefix.*`),
 * or the global wildcard (`*`). Safely rejects empty or malformed patterns.
 */
export function matchesEventTopic(pattern: string, eventType: string): boolean {
  if (typeof pattern !== 'string' || typeof eventType !== 'string') {
    return false;
  }
  const normalizedPattern = pattern.trim();
  const normalizedEvent = eventType.trim();
  if (!normalizedPattern || !normalizedEvent) {
    return false;
  }
  if (normalizedPattern === '*') {
    return true;
  }
  if (normalizedPattern.endsWith('.*')) {
    const prefix = normalizedPattern.slice(0, -1);
    if (prefix.length < 2 || prefix.includes('*')) {
      return false;
    }
    return normalizedEvent.startsWith(prefix) && normalizedEvent.length > prefix.length;
  }
  if (normalizedPattern.includes('*')) {
    return false;
  }
  return normalizedPattern === normalizedEvent;
}

/**
 * Returns `true` when `eventType` starts with any reserved platform or internal
 * event prefix (case-insensitive trimmed check).
 */
export function isReservedEventNamespace(eventType: string): boolean {
  if (typeof eventType !== 'string') {
    return false;
  }
  const normalized = eventType.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  return RESERVED_PLATFORM_EVENT_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/**
 * Returns `true` when `eventType` belongs to a reserved system namespace
 * (case-insensitive trimmed prefix check against `RESERVED_SYSTEM_EVENT_PREFIXES`).
 */
export function isReservedSystemEventType(eventType: string): boolean {
  if (typeof eventType !== 'string') {
    return false;
  }
  const normalized = eventType.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  return RESERVED_SYSTEM_EVENT_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

/**
 * Returns `true` when `pluginId` is authorized to own `eventType`.
 *
 * Always returns `false` for reserved platform namespaces. Checks built-in
 * short-prefix owners first so foreign plugins cannot claim `release.*`,
 * `ops.*`, or `finops.*`; otherwise verifies the derived plugin namespace.
 */
export function isNamespaceOwnedByPlugin(pluginId: string, eventType: string): boolean {
  if (typeof pluginId !== 'string' || typeof eventType !== 'string') {
    return false;
  }
  const normalizedPlugin = pluginId.trim().toLowerCase();
  const normalizedEvent = eventType.trim().toLowerCase();
  if (!normalizedPlugin || !normalizedEvent) {
    return false;
  }
  if (isReservedEventNamespace(normalizedEvent)) {
    return false;
  }
  for (const [prefix, owner] of Object.entries(BUILTIN_PLUGIN_NAMESPACE_OWNERS)) {
    if (normalizedEvent.startsWith(prefix)) {
      return owner.toLowerCase() === normalizedPlugin;
    }
  }
  const ownedPrefix = derivePluginEventNamespace(normalizedPlugin);
  return normalizedEvent.startsWith(ownedPrefix) && normalizedEvent.length > ownedPrefix.length;
}

/**
 * Strict check verifying whether `eventsPermission` grants publish access
 * for `eventType`.
 *
 * Missing, `false`, and subscribe-only specs are denied. Boolean `true` is
 * denied unless the caller explicitly sets `options.allowLegacyBoolean = true`.
 */
export function isEventPublishPermitted(
  eventsPermission: unknown,
  eventType: string,
  options?: EventPublishPermissionOptions,
): boolean {
  if (typeof eventType !== 'string' || eventType.trim().length === 0) {
    return false;
  }
  if (eventsPermission === true) {
    return options?.allowLegacyBoolean === true;
  }
  if (typeof eventsPermission !== 'object' || eventsPermission === null || Array.isArray(eventsPermission)) {
    return false;
  }
  const publish = (eventsPermission as { publish?: unknown }).publish;
  if (!Array.isArray(publish)) {
    return false;
  }
  return publish.some(
    (pattern) => typeof pattern === 'string' && matchesEventTopic(pattern, eventType),
  );
}

/**
 * Validate `manifest.exports.events` declarations against syntax, ownership,
 * uniqueness, permission coverage, JSON Pointer, and size policies.
 */
export function validatePluginEventExports(
  manifest: Pick<ManifestV3, 'id' | 'exports' | 'permissions'>,
): Array<PluginEventValidationIssue> {
  const issues: Array<PluginEventValidationIssue> = [];
  const rawEvents = manifest.exports?.events;
  if (rawEvents === undefined) {
    return issues;
  }

  if (!Array.isArray(rawEvents)) {
    issues.push({
      code: 'EVENT_EXPORTS_INVALID',
      path: 'exports.events',
      message: 'exports.events must be an array',
    });
    return issues;
  }

  if (rawEvents.length > MAX_EVENT_DECLARATIONS_PER_PLUGIN) {
    issues.push({
      code: 'EVENT_DECLARATIONS_LIMIT_EXCEEDED',
      path: 'exports.events',
      message: `Plugin declares ${rawEvents.length} events, exceeding the limit of ${MAX_EVENT_DECLARATIONS_PER_PLUGIN}`,
    });
  }

  const seenTypeVersions = new Set<string>();
  const eventsPermission = manifest.permissions?.platform?.events;

  rawEvents.forEach((decl, index) => {
    const basePath = `exports.events[${index}]`;
    if (!isPlainRecord(decl)) {
      issues.push({
        code: 'EVENT_DECLARATION_INVALID',
        path: basePath,
        message: 'Event declaration must be an object',
      });
      return;
    }

    const typeResult = validateEventType(decl['type'] as string);
    let validType: string | undefined;
    if (!typeResult.valid) {
      issues.push({
        code:
          typeof decl['type'] === 'string' && decl['type'].includes('*')
            ? 'EVENT_TYPE_WILDCARD'
            : 'EVENT_TYPE_INVALID',
        path: `${basePath}.type`,
        message: typeResult.reason,
      });
    } else {
      validType = typeResult.normalized;
      if (isReservedEventNamespace(validType)) {
        issues.push({
          code: 'EVENT_NAMESPACE_RESERVED',
          path: `${basePath}.type`,
          message: `Event type "${validType}" uses a reserved platform namespace`,
        });
      } else if (!isNamespaceOwnedByPlugin(manifest.id, validType)) {
        issues.push({
          code: 'EVENT_NAMESPACE_FOREIGN',
          path: `${basePath}.type`,
          message: `Event type "${validType}" is outside the namespace owned by "${manifest.id}"`,
        });
      }

      if (!isEventPublishPermitted(eventsPermission, validType)) {
        issues.push({
          code: 'EVENT_PUBLISH_PERMISSION_MISSING',
          path: `${basePath}.type`,
          message: `Event type "${validType}" is not covered by an explicit permissions.platform.events.publish pattern`,
        });
      }
    }

    const version = decl['version'];
    const validVersion =
      typeof version === 'number' && Number.isInteger(version) && version >= 1
        ? version
        : undefined;
    if (validVersion === undefined) {
      issues.push({
        code: 'EVENT_VERSION_INVALID',
        path: `${basePath}.version`,
        message: 'Event version must be a positive integer',
      });
    }

    if (validType !== undefined && validVersion !== undefined) {
      const key = `${validType}@${validVersion}`;
      if (seenTypeVersions.has(key)) {
        issues.push({
          code: 'EVENT_DUPLICATE_VERSION',
          path: basePath,
          message: `Duplicate event declaration for "${validType}" version ${validVersion}`,
        });
      } else {
        seenTypeVersions.add(key);
      }
    }

    const titleKey = decl['titleKey'];
    if (typeof titleKey !== 'string' || titleKey.trim().length === 0) {
      issues.push({
        code: 'EVENT_TITLE_KEY_INVALID',
        path: `${basePath}.titleKey`,
        message: 'Event titleKey must be a non-empty string',
      });
    }

    const descriptionKey = decl['descriptionKey'];
    if (descriptionKey !== undefined && (typeof descriptionKey !== 'string' || descriptionKey.trim().length === 0)) {
      issues.push({
        code: 'EVENT_DESCRIPTION_KEY_INVALID',
        path: `${basePath}.descriptionKey`,
        message: 'Event descriptionKey must be a non-empty string when provided',
      });
    }

    const granularity = decl['granularity'];
    if (granularity !== undefined && granularity !== 'primary' && granularity !== 'detail') {
      issues.push({
        code: 'EVENT_GRANULARITY_INVALID',
        path: `${basePath}.granularity`,
        message: 'Event granularity must be "primary" or "detail"',
      });
    }

    const schema = decl['schema'];
    if (!isPlainRecord(schema)) {
      issues.push({
        code: 'EVENT_SCHEMA_INVALID',
        path: `${basePath}.schema`,
        message: 'Event schema must be an inline JSON Schema object or SchemaRef',
      });
    } else if (!isSchemaRef(schema)) {
      const serialized = safeJsonSerialize(schema);
      if (!serialized.ok) {
        issues.push({
          code: 'EVENT_SCHEMA_INVALID',
          path: `${basePath}.schema`,
          message: `Event schema is not JSON-serializable: ${serialized.reason}`,
        });
      } else if (utf8ByteLength(serialized.json) > MAX_EVENT_SCHEMA_BYTES) {
        issues.push({
          code: 'EVENT_SCHEMA_TOO_LARGE',
          path: `${basePath}.schema`,
          message: `Inline event schema exceeds maximum size of ${MAX_EVENT_SCHEMA_BYTES} bytes`,
        });
      }
    }

    const sample = decl['sample'];
    if (sample !== undefined) {
      if (!isPlainRecord(sample)) {
        issues.push({
          code: 'EVENT_SAMPLE_INVALID',
          path: `${basePath}.sample`,
          message: 'Event sample must be a plain object',
        });
      } else {
        const serialized = safeJsonSerialize(sample);
        if (!serialized.ok) {
          issues.push({
            code: 'EVENT_SAMPLE_INVALID',
            path: `${basePath}.sample`,
            message: `Event sample is not JSON-serializable: ${serialized.reason}`,
          });
        } else if (utf8ByteLength(serialized.json) > MAX_EVENT_SAMPLE_BYTES) {
          issues.push({
            code: 'EVENT_SAMPLE_TOO_LARGE',
            path: `${basePath}.sample`,
            message: `Event sample exceeds maximum size of ${MAX_EVENT_SAMPLE_BYTES} bytes`,
          });
        }
      }
    }

    const sampleVariants = decl['sampleVariants'];
    if (sampleVariants !== undefined) {
      if (!isPlainRecord(sampleVariants)) {
        issues.push({
          code: 'EVENT_SAMPLE_VARIANTS_INVALID',
          path: `${basePath}.sampleVariants`,
          message: 'Event sampleVariants must be an object map',
        });
      } else {
        for (const [variantKey, variant] of Object.entries(sampleVariants)) {
          const variantPath = `${basePath}.sampleVariants.${variantKey}`;
          if (!isPlainRecord(variant)) {
            issues.push({
              code: 'EVENT_SAMPLE_VARIANT_INVALID',
              path: variantPath,
              message: 'Sample variant must be an object',
            });
            continue;
          }
          if (typeof variant['labelKey'] !== 'string' || variant['labelKey'].trim().length === 0) {
            issues.push({
              code: 'EVENT_SAMPLE_VARIANT_INVALID',
              path: `${variantPath}.labelKey`,
              message: 'Sample variant labelKey must be a non-empty string',
            });
          }
          const data = variant['data'];
          if (!isPlainRecord(data)) {
            issues.push({
              code: 'EVENT_SAMPLE_VARIANT_INVALID',
              path: `${variantPath}.data`,
              message: 'Sample variant data must be a plain object',
            });
            continue;
          }
          const serialized = safeJsonSerialize(data);
          if (!serialized.ok) {
            issues.push({
              code: 'EVENT_SAMPLE_VARIANT_INVALID',
              path: `${variantPath}.data`,
              message: `Sample variant data is not JSON-serializable: ${serialized.reason}`,
            });
          } else if (utf8ByteLength(serialized.json) > MAX_EVENT_SAMPLE_BYTES) {
            issues.push({
              code: 'EVENT_SAMPLE_TOO_LARGE',
              path: `${variantPath}.data`,
              message: `Sample variant data exceeds maximum size of ${MAX_EVENT_SAMPLE_BYTES} bytes`,
            });
          }
        }
      }
    }

    const correlationKey = decl['correlationKey'];
    if (correlationKey !== undefined && !isValidJsonPointer(correlationKey)) {
      issues.push({
        code: 'EVENT_CORRELATION_KEY_INVALID',
        path: `${basePath}.correlationKey`,
        message: 'correlationKey must be a valid RFC 6901 JSON Pointer starting with "/"',
      });
    }

    const idempotencyFields = decl['idempotencyFields'];
    if (idempotencyFields !== undefined) {
      if (!Array.isArray(idempotencyFields)) {
        issues.push({
          code: 'EVENT_IDEMPOTENCY_FIELD_INVALID',
          path: `${basePath}.idempotencyFields`,
          message: 'idempotencyFields must be an array of RFC 6901 JSON Pointers',
        });
      } else {
        idempotencyFields.forEach((field, fieldIndex) => {
          if (!isValidJsonPointer(field)) {
            issues.push({
              code: 'EVENT_IDEMPOTENCY_FIELD_INVALID',
              path: `${basePath}.idempotencyFields[${fieldIndex}]`,
              message: 'Each idempotency field must be a valid RFC 6901 JSON Pointer starting with "/"',
            });
          }
        });
      }
    }

    const deprecated = decl['deprecated'];
    if (deprecated !== undefined) {
      if (!isPlainRecord(deprecated)) {
        issues.push({
          code: 'EVENT_DEPRECATION_INVALID',
          path: `${basePath}.deprecated`,
          message: 'deprecated must be an object',
        });
      } else {
        if (typeof deprecated['since'] !== 'string' || deprecated['since'].trim().length === 0) {
          issues.push({
            code: 'EVENT_DEPRECATION_INVALID',
            path: `${basePath}.deprecated.since`,
            message: 'deprecated.since must be a non-empty string',
          });
        }
        const replacement = deprecated['replacement'];
        if (replacement !== undefined) {
          if (!isPlainRecord(replacement)) {
            issues.push({
              code: 'EVENT_DEPRECATION_INVALID',
              path: `${basePath}.deprecated.replacement`,
              message: 'deprecated.replacement must be an object',
            });
          } else {
            const repType = validateEventType(replacement['type'] as string);
            if (!repType.valid) {
              issues.push({
                code: 'EVENT_DEPRECATION_INVALID',
                path: `${basePath}.deprecated.replacement.type`,
                message: repType.reason,
              });
            }
            const repVersion = replacement['version'];
            if (typeof repVersion !== 'number' || !Number.isInteger(repVersion) || repVersion < 1) {
              issues.push({
                code: 'EVENT_DEPRECATION_INVALID',
                path: `${basePath}.deprecated.replacement.version`,
                message: 'deprecated.replacement.version must be a positive integer',
              });
            }
          }
        }
        const removalAfter = deprecated['removalAfter'];
        if (removalAfter !== undefined && (typeof removalAfter !== 'string' || removalAfter.trim().length === 0)) {
          issues.push({
            code: 'EVENT_DEPRECATION_INVALID',
            path: `${basePath}.deprecated.removalAfter`,
            message: 'deprecated.removalAfter must be a non-empty string when provided',
          });
        }
      }
    }
  });

  return issues;
}
