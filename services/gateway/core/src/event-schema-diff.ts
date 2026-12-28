/**
 * Canonical JSON serialization, SHA-256 event schema digest computation, and
 * structural JSON Schema compatibility diffing for Plugin Domain Events.
 */

import { createHash } from 'node:crypto';
import type { EventSchemaDiff, EventSchemaDiffChange } from '@kb-labs/gateway-contracts';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeForCanonicalJson(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    throw new TypeError('Cannot canonically serialize circular JSON value');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const normalized = normalizeForCanonicalJson(item, seen);
        return normalized === undefined ? null : normalized;
      });
    }
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry === undefined) {
        continue;
      }
      sorted[key] = normalizeForCanonicalJson(entry, seen);
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

/**
 * Deterministically serializes a JSON value with lexicographically sorted keys.
 */
export function canonicalJsonStringify(value: unknown): string {
  const normalized = normalizeForCanonicalJson(value, new WeakSet<object>());
  const json = JSON.stringify(normalized);
  if (typeof json !== 'string') {
    throw new TypeError('Value is not JSON-serializable');
  }
  return json;
}

/**
 * Computes a deterministic SHA-256 hex digest of a canonicalized JSON Schema.
 */
export function computeEventSchemaDigest(schema: Readonly<Record<string, unknown>>): string {
  return createHash('sha256').update(canonicalJsonStringify(schema)).digest('hex');
}

function normalizeSchemaType(raw: unknown): string | undefined {
  if (typeof raw === 'string') {
    return raw;
  }
  if (Array.isArray(raw) && raw.every((entry): entry is string => typeof entry === 'string')) {
    return [...new Set(raw)].sort().join('|');
  }
  return undefined;
}

function extractRequiredSet(schema: Readonly<Record<string, unknown>>): Set<string> {
  const raw = schema['required'];
  if (!Array.isArray(raw)) {
    return new Set();
  }
  return new Set(raw.filter((item): item is string => typeof item === 'string'));
}

function extractPropertiesMap(
  schema: Readonly<Record<string, unknown>>,
): Record<string, Readonly<Record<string, unknown>>> {
  const raw = schema['properties'];
  if (!isPlainRecord(raw)) {
    return {};
  }
  const result: Record<string, Readonly<Record<string, unknown>>> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (isPlainRecord(value)) {
      result[key] = value;
    }
  }
  return result;
}

function joinPath(prefix: string, segment: string): string {
  return prefix ? `${prefix}.${segment}` : segment;
}

function diffEnumValues(
  path: string,
  oldEnum: unknown,
  newEnum: unknown,
  changed: EventSchemaDiffChange[],
): void {
  if (!Array.isArray(oldEnum) && !Array.isArray(newEnum)) {
    return;
  }
  const displayPath = path || '$';
  if (!Array.isArray(oldEnum) && Array.isArray(newEnum)) {
    // Introducing an enum constraint where any value was previously accepted is narrowing (breaking).
    changed.push({
      path: `${displayPath}.enum`,
      from: undefined,
      to: newEnum,
      breaking: true,
    });
    return;
  }
  if (Array.isArray(oldEnum) && !Array.isArray(newEnum)) {
    // Removing an enum constraint widens accepted values (non-breaking).
    changed.push({
      path: `${displayPath}.enum`,
      from: oldEnum,
      to: undefined,
      breaking: false,
    });
    return;
  }
  if (!Array.isArray(oldEnum) || !Array.isArray(newEnum)) {
    return;
  }

  const oldSet = new Set(oldEnum.map((v) => canonicalJsonStringify(v)));
  const newSet = new Set(newEnum.map((v) => canonicalJsonStringify(v)));
  let removedAny = false;
  let addedAny = false;
  for (const val of oldSet) {
    if (!newSet.has(val)) {
      removedAny = true;
      break;
    }
  }
  for (const val of newSet) {
    if (!oldSet.has(val)) {
      addedAny = true;
      break;
    }
  }
  if (removedAny || addedAny) {
    changed.push({
      path: `${displayPath}.enum`,
      from: oldEnum,
      to: newEnum,
      breaking: removedAny,
    });
  }
}

function diffSchemaNode(
  path: string,
  oldNode: Readonly<Record<string, unknown>>,
  newNode: Readonly<Record<string, unknown>>,
  added: string[],
  removed: string[],
  changed: EventSchemaDiffChange[],
): void {
  const displayPath = path || '$';
  const oldType = normalizeSchemaType(oldNode['type']);
  const newType = normalizeSchemaType(newNode['type']);
  if (oldType !== newType) {
    changed.push({
      path: `${displayPath}.type`,
      from: oldNode['type'],
      to: newNode['type'],
      breaking: true,
    });
  }

  diffEnumValues(path, oldNode['enum'], newNode['enum'], changed);

  const oldRequired = extractRequiredSet(oldNode);
  const newRequired = extractRequiredSet(newNode);
  const oldProps = extractPropertiesMap(oldNode);
  const newProps = extractPropertiesMap(newNode);

  const allPropKeys = new Set([...Object.keys(oldProps), ...Object.keys(newProps)]);
  const newlyRequiredFields = new Set<string>();

  for (const reqKey of newRequired) {
    if (!oldRequired.has(reqKey)) {
      newlyRequiredFields.add(reqKey);
      const propPath = joinPath(path, reqKey);
      const wasInOldProps = Object.prototype.hasOwnProperty.call(oldProps, reqKey);
      changed.push({
        path: propPath,
        from: wasInOldProps ? 'optional' : 'absent',
        to: 'required',
        breaking: true,
      });
    }
  }

  for (const reqKey of oldRequired) {
    if (!newRequired.has(reqKey) && Object.prototype.hasOwnProperty.call(newProps, reqKey)) {
      changed.push({
        path: joinPath(path, reqKey),
        from: 'required',
        to: 'optional',
        breaking: false,
      });
    }
  }

  for (const key of [...allPropKeys].sort()) {
    const propPath = joinPath(path, key);
    const inOld = Object.prototype.hasOwnProperty.call(oldProps, key);
    const inNew = Object.prototype.hasOwnProperty.call(newProps, key);
    if (!inOld && inNew) {
      added.push(propPath);
      continue;
    }
    if (inOld && !inNew) {
      removed.push(propPath);
      if (!newlyRequiredFields.has(key)) {
        changed.push({
          path: propPath,
          from: oldProps[key],
          to: undefined,
          breaking: true,
        });
      }
      continue;
    }
    if (inOld && inNew) {
      diffSchemaNode(propPath, oldProps[key]!, newProps[key]!, added, removed, changed);
    }
  }
}

/**
 * Compares two inline JSON Schemas and classifies structural compatibility.
 *
 * - Additive optional properties are non-breaking (`compatible: true`).
 * - Added required properties, removed properties, type changes, and narrowed
 *   enums are breaking (`compatible: false`).
 */
export function diffPluginEventSchemas(
  oldSchema: Readonly<Record<string, unknown>>,
  newSchema: Readonly<Record<string, unknown>>,
): EventSchemaDiff {
  const added: string[] = [];
  const removed: string[] = [];
  const changed: EventSchemaDiffChange[] = [];

  diffSchemaNode('', oldSchema, newSchema, added, removed, changed);

  const compatible = removed.length === 0 && !changed.some((entry) => entry.breaking);
  return {
    compatible,
    added,
    removed,
    changed,
  };
}
