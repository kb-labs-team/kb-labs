/**
 * @module @kb-labs/gateway-app/events/catalog
 *
 * Project-scoped Plugin Domain Event catalog builder and strict, zero-eval
 * JSON Schema payload validator (ADR-0071 / S-461).
 */

import { createHash } from 'node:crypto';
import {
  MAX_EVENT_PAYLOAD_BYTES,
  validatePluginEventExports,
  type ManifestV3,
  type PluginEventExport,
} from '@kb-labs/plugin-contracts';
import type { EventCatalogEntry, EventCatalogSampleVariant } from '@kb-labs/gateway-contracts';
import { canonicalJsonStringify, computeEventSchemaDigest } from '@kb-labs/gateway-core';

export const DEFAULT_MAX_PAYLOAD_DEPTH = 16;

export interface ProjectEventManifest {
  readonly id: string;
  readonly displayName?: string;
  readonly version?: string;
  readonly exports?: ManifestV3['exports'];
  readonly permissions?: ManifestV3['permissions'];
  readonly availability?: string;
  readonly locales?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface BuildProjectEventCatalogOptions {
  readonly projectId: string;
  readonly manifests: readonly ProjectEventManifest[];
  readonly locale?: string;
  readonly dictionaries?: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface ProjectEventCatalogResult {
  readonly entries: EventCatalogEntry[];
  readonly revision: number;
}

export interface PayloadValidationIssue {
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export type JsonSchemaValidationResult =
  | { readonly valid: true }
  | {
      readonly valid: false;
      readonly code: 'INVALID_PAYLOAD' | 'PAYLOAD_TOO_LARGE' | 'PAYLOAD_TOO_DEEP';
      readonly issues: PayloadValidationIssue[];
    };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSchemaRefOnly(schema: Readonly<Record<string, unknown>>): boolean {
  const keys = Object.keys(schema);
  if (keys.length !== 1) {
    return false;
  }
  return (
    (typeof schema['$ref'] === 'string' && schema['$ref'].trim().length > 0) ||
    (typeof schema['zod'] === 'string' && schema['zod'].trim().length > 0)
  );
}

function humanizeEventType(type: string): string {
  return type
    .split(/[._-]+/)
    .filter((segment) => segment.length > 0)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(' ');
}

function lookupLocalizedString(
  key: string,
  locale: string,
  manifest: ProjectEventManifest,
  dictionaries?: Readonly<Record<string, Readonly<Record<string, string>>>>,
): string | undefined {
  const candidates = locale === 'en' ? [locale] : [locale, 'en'];
  for (const candidate of candidates) {
    const fromManifest = manifest.locales?.[candidate]?.[key];
    if (typeof fromManifest === 'string' && fromManifest.trim().length > 0) {
      return fromManifest;
    }
    const fromGlobal = dictionaries?.[candidate]?.[key];
    if (typeof fromGlobal === 'string' && fromGlobal.trim().length > 0) {
      return fromGlobal;
    }
  }
  return undefined;
}

function extractInvalidEventIndices(
  manifest: Pick<ManifestV3, 'id' | 'exports' | 'permissions'>,
): { skipAll: boolean; invalidIndices: Set<number> } {
  const issues = validatePluginEventExports(manifest);
  const invalidIndices = new Set<number>();
  let skipAll = false;
  for (const issue of issues) {
    const match = /^exports\.events\[(\d+)\]/.exec(issue.path);
    if (match && match[1] !== undefined) {
      invalidIndices.add(Number(match[1]));
    } else if (issue.code === 'EVENT_EXPORTS_INVALID' || issue.code === 'EVENT_DECLARATIONS_LIMIT_EXCEEDED') {
      skipAll = true;
    }
  }
  return { skipAll, invalidIndices };
}

function computeCatalogRevision(entries: readonly Omit<EventCatalogEntry, 'revision'>[]): number {
  if (entries.length === 0) {
    return 0;
  }
  const digest = createHash('sha256')
    .update(
      canonicalJsonStringify(
        entries.map((entry) => ({
          source: entry.source,
          type: entry.type,
          version: entry.version,
          schemaDigest: entry.schemaDigest,
          title: entry.title,
          granularity: entry.granularity,
          availability: entry.availability,
        })),
      ),
    )
    .digest('hex');
  return parseInt(digest.slice(0, 7), 16);
}

/**
 * Returns the validated inline JSON Schema for `(pluginId, type, version)` if
 * declared and policy-compliant in `manifest`.
 */
export function resolveAuthorizedPluginEventDeclaration(
  manifest: ProjectEventManifest,
  type: string,
  version: number,
): { declaration: PluginEventExport; schema: Record<string, unknown>; schemaDigest: string } | null {
  const rawEvents = manifest.exports?.events;
  if (!Array.isArray(rawEvents)) {
    return null;
  }
  const { skipAll, invalidIndices } = extractInvalidEventIndices(manifest);
  if (skipAll) {
    return null;
  }
  for (let i = 0; i < rawEvents.length; i += 1) {
    if (invalidIndices.has(i)) {
      continue;
    }
    const decl = rawEvents[i];
    if (!decl || decl.type !== type || decl.version !== version) {
      continue;
    }
    if (!isPlainRecord(decl.schema) || isSchemaRefOnly(decl.schema)) {
      return null;
    }
    return {
      declaration: decl,
      schema: decl.schema,
      schemaDigest: computeEventSchemaDigest(decl.schema),
    };
  }
  return null;
}

/**
 * Builds the project-scoped Event Catalog from installed plugin manifests.
 *
 * Invalid or unauthorized declarations are excluded by `validatePluginEventExports`.
 * Works purely from manifest metadata with zero online `kb-node` workers.
 */
export function buildProjectEventCatalog(
  options: BuildProjectEventCatalogOptions,
): ProjectEventCatalogResult {
  const locale = (options.locale ?? 'en').trim().toLowerCase() || 'en';
  const unsorted: Array<Omit<EventCatalogEntry, 'revision'>> = [];

  for (const manifest of options.manifests) {
    const rawEvents = manifest.exports?.events;
    if (!Array.isArray(rawEvents) || rawEvents.length === 0) {
      continue;
    }
    const { skipAll, invalidIndices } = extractInvalidEventIndices(manifest);
    if (skipAll) {
      continue;
    }

    const producer = manifest.displayName?.trim() || manifest.id;
    const availability = manifest.availability?.trim() || 'installed';

    for (let i = 0; i < rawEvents.length; i += 1) {
      if (invalidIndices.has(i)) {
        continue;
      }
      const decl = rawEvents[i]!;
      if (!isPlainRecord(decl.schema) || isSchemaRefOnly(decl.schema)) {
        continue;
      }
      const schemaDigest = computeEventSchemaDigest(decl.schema);
      const title =
        lookupLocalizedString(decl.titleKey, locale, manifest, options.dictionaries) ??
        humanizeEventType(decl.type);
      const description =
        decl.descriptionKey !== undefined
          ? lookupLocalizedString(decl.descriptionKey, locale, manifest, options.dictionaries)
          : undefined;

      let sampleVariants: Record<string, EventCatalogSampleVariant> | undefined;
      if (decl.sampleVariants) {
        sampleVariants = {};
        for (const [variantKey, rawVariant] of Object.entries(decl.sampleVariants)) {
          if (!isPlainRecord(rawVariant) || typeof rawVariant.labelKey !== 'string' || !isPlainRecord(rawVariant.data)) {
            continue;
          }
          sampleVariants[variantKey] = {
            labelKey:
              lookupLocalizedString(rawVariant.labelKey, locale, manifest, options.dictionaries) ??
              rawVariant.labelKey,
            data: { ...rawVariant.data },
          };
        }
      }

      unsorted.push({
        source: `plugin:${manifest.id}`,
        producer,
        type: decl.type,
        version: decl.version,
        schemaDigest,
        schema: { ...decl.schema },
        title,
        ...(description !== undefined ? { description } : {}),
        granularity: decl.granularity ?? 'primary',
        ...(decl.sample !== undefined ? { sample: { ...decl.sample } } : {}),
        ...(sampleVariants !== undefined ? { sampleVariants } : {}),
        ...(decl.correlationKey !== undefined ? { correlationKey: decl.correlationKey } : {}),
        ...(decl.idempotencyFields !== undefined
          ? { idempotencyFields: [...decl.idempotencyFields] }
          : {}),
        availability,
      });
    }
  }

  unsorted.sort((a, b) => {
    const granA = a.granularity === 'primary' ? 0 : 1;
    const granB = b.granularity === 'primary' ? 0 : 1;
    if (granA !== granB) {
      return granA - granB;
    }
    const producerCmp = a.producer.toLowerCase().localeCompare(b.producer.toLowerCase());
    if (producerCmp !== 0) {
      return producerCmp;
    }
    const typeCmp = a.type.localeCompare(b.type);
    if (typeCmp !== 0) {
      return typeCmp;
    }
    return b.version - a.version;
  });

  const revision = computeCatalogRevision(unsorted);
  return {
    entries: unsorted.map((entry) => ({ ...entry, revision })),
    revision,
  };
}

function measureJsonDepth(value: unknown, currentDepth: number, maxDepth: number): number {
  if (value === null || typeof value !== 'object') {
    return currentDepth;
  }
  const nextDepth = currentDepth + 1;
  if (nextDepth > maxDepth) {
    return nextDepth;
  }
  let maxSeen = nextDepth;
  if (Array.isArray(value)) {
    for (const item of value) {
      const depth = measureJsonDepth(item, nextDepth, maxDepth);
      if (depth > maxSeen) {
        maxSeen = depth;
      }
      if (maxSeen > maxDepth) {
        return maxSeen;
      }
    }
  } else {
    for (const entry of Object.values(value as Record<string, unknown>)) {
      const depth = measureJsonDepth(entry, nextDepth, maxDepth);
      if (depth > maxSeen) {
        maxSeen = depth;
      }
      if (maxSeen > maxDepth) {
        return maxSeen;
      }
    }
  }
  return maxSeen;
}

function matchesSingleType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case 'null':
      return value === null;
    case 'boolean':
      return typeof value === 'boolean';
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'array':
      return Array.isArray(value);
    case 'object':
      return isPlainRecord(value);
    default:
      return true;
  }
}

function joinIssuePath(prefix: string, segment: string): string {
  return prefix ? `${prefix}.${segment}` : segment;
}

function validateNode(
  value: unknown,
  schema: Readonly<Record<string, unknown>>,
  path: string,
  issues: PayloadValidationIssue[],
): void {
  const expectedType = schema['type'];
  if (typeof expectedType === 'string') {
    if (!matchesSingleType(value, expectedType)) {
      issues.push({
        path: path || '$',
        code: 'TYPE_MISMATCH',
        message: `Expected type "${expectedType}" at "${path || '$'}"`,
      });
      return;
    }
  } else if (Array.isArray(expectedType) && expectedType.every((t): t is string => typeof t === 'string')) {
    if (!expectedType.some((t) => matchesSingleType(value, t))) {
      issues.push({
        path: path || '$',
        code: 'TYPE_MISMATCH',
        message: `Expected one of types [${expectedType.join(', ')}] at "${path || '$'}"`,
      });
      return;
    }
  }

  if (Array.isArray(schema['enum'])) {
    const encoded = canonicalJsonStringify(value);
    const allowed = schema['enum'].some((candidate) => canonicalJsonStringify(candidate) === encoded);
    if (!allowed) {
      issues.push({
        path: path || '$',
        code: 'ENUM_MISMATCH',
        message: `Value at "${path || '$'}" is not in the allowed enum set`,
      });
      return;
    }
  }

  if (Object.prototype.hasOwnProperty.call(schema, 'const')) {
    if (canonicalJsonStringify(value) !== canonicalJsonStringify(schema['const'])) {
      issues.push({
        path: path || '$',
        code: 'CONST_MISMATCH',
        message: `Value at "${path || '$'}" does not match required constant`,
      });
      return;
    }
  }

  if (typeof value === 'string') {
    if (typeof schema['minLength'] === 'number' && value.length < schema['minLength']) {
      issues.push({
        path: path || '$',
        code: 'MIN_LENGTH',
        message: `String at "${path || '$'}" is shorter than minLength ${schema['minLength']}`,
      });
    }
    if (typeof schema['maxLength'] === 'number' && value.length > schema['maxLength']) {
      issues.push({
        path: path || '$',
        code: 'MAX_LENGTH',
        message: `String at "${path || '$'}" exceeds maxLength ${schema['maxLength']}`,
      });
    }
    if (typeof schema['pattern'] === 'string') {
      try {
        const re = new RegExp(schema['pattern']);
        if (!re.test(value)) {
          issues.push({
            path: path || '$',
            code: 'PATTERN_MISMATCH',
            message: `String at "${path || '$'}" does not match required pattern`,
          });
        }
      } catch {
        // Ignore malformed schema pattern safely rather than throwing on eval/regex syntax.
      }
    }
  }

  if (typeof value === 'number') {
    if (typeof schema['minimum'] === 'number' && value < schema['minimum']) {
      issues.push({
        path: path || '$',
        code: 'MINIMUM',
        message: `Number at "${path || '$'}" is less than minimum ${schema['minimum']}`,
      });
    }
    if (typeof schema['maximum'] === 'number' && value > schema['maximum']) {
      issues.push({
        path: path || '$',
        code: 'MAXIMUM',
        message: `Number at "${path || '$'}" exceeds maximum ${schema['maximum']}`,
      });
    }
  }

  if (Array.isArray(value) && isPlainRecord(schema['items'])) {
    for (let i = 0; i < value.length; i += 1) {
      validateNode(value[i], schema['items'], `${path || '$'}[${i}]`, issues);
    }
  }

  if (isPlainRecord(value)) {
    const props = isPlainRecord(schema['properties']) ? schema['properties'] : undefined;
    if (Array.isArray(schema['required'])) {
      for (const reqKey of schema['required']) {
        if (typeof reqKey !== 'string') {
          continue;
        }
        if (!Object.prototype.hasOwnProperty.call(value, reqKey) || value[reqKey] === undefined) {
          issues.push({
            path: joinIssuePath(path, reqKey),
            code: 'REQUIRED_MISSING',
            message: `Required property "${joinIssuePath(path, reqKey)}" is missing`,
          });
        }
      }
    }

    if (props) {
      for (const [key, propSchema] of Object.entries(props)) {
        if (
          Object.prototype.hasOwnProperty.call(value, key) &&
          value[key] !== undefined &&
          isPlainRecord(propSchema)
        ) {
          validateNode(value[key], propSchema, joinIssuePath(path, key), issues);
        }
      }

      if (schema['additionalProperties'] === false) {
        for (const key of Object.keys(value)) {
          if (!Object.prototype.hasOwnProperty.call(props, key)) {
            issues.push({
              path: joinIssuePath(path, key),
              code: 'ADDITIONAL_PROPERTY_FORBIDDEN',
              message: `Unexpected additional property "${joinIssuePath(path, key)}"`,
            });
          }
        }
      }
    } else if (schema['additionalProperties'] === false && Object.keys(value).length > 0) {
      for (const key of Object.keys(value)) {
        issues.push({
          path: joinIssuePath(path, key),
          code: 'ADDITIONAL_PROPERTY_FORBIDDEN',
          message: `Unexpected additional property "${joinIssuePath(path, key)}"`,
        });
      }
    }
  }
}

/**
 * Strict, zero-eval, dependency-free JSON Schema validator for plugin event payloads.
 * Error messages intentionally omit raw payload values to avoid leaking sensitive data.
 */
export function validatePayloadAgainstJsonSchema(
  data: unknown,
  schema: Readonly<Record<string, unknown>>,
  options?: { readonly maxDepth?: number; readonly maxBytes?: number },
): JsonSchemaValidationResult {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_PAYLOAD_DEPTH;
  const maxBytes = options?.maxBytes ?? MAX_EVENT_PAYLOAD_BYTES;

  let serialized: string;
  try {
    serialized = JSON.stringify(data);
    if (typeof serialized !== 'string') {
      return {
        valid: false,
        code: 'INVALID_PAYLOAD',
        issues: [{ path: '$', code: 'NOT_JSON_SERIALIZABLE', message: 'Payload is not JSON-serializable' }],
      };
    }
  } catch {
    return {
      valid: false,
      code: 'INVALID_PAYLOAD',
      issues: [{ path: '$', code: 'NOT_JSON_SERIALIZABLE', message: 'Payload is not JSON-serializable' }],
    };
  }

  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength > maxBytes) {
    return {
      valid: false,
      code: 'PAYLOAD_TOO_LARGE',
      issues: [
        {
          path: '$',
          code: 'PAYLOAD_TOO_LARGE',
          message: `Payload size ${byteLength} bytes exceeds maximum allowed ${maxBytes} bytes`,
        },
      ],
    };
  }

  const depth = measureJsonDepth(data, 0, maxDepth);
  if (depth > maxDepth) {
    return {
      valid: false,
      code: 'PAYLOAD_TOO_DEEP',
      issues: [
        {
          path: '$',
          code: 'PAYLOAD_TOO_DEEP',
          message: `Payload nesting depth exceeds maximum allowed depth of ${maxDepth}`,
        },
      ],
    };
  }

  if (!isPlainRecord(data)) {
    return {
      valid: false,
      code: 'INVALID_PAYLOAD',
      issues: [{ path: '$', code: 'TYPE_MISMATCH', message: 'Event payload must be a JSON object' }],
    };
  }

  const issues: PayloadValidationIssue[] = [];
  validateNode(data, schema, '', issues);
  if (issues.length > 0) {
    return { valid: false, code: 'INVALID_PAYLOAD', issues };
  }
  return { valid: true };
}
