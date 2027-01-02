/**
 * Deterministic, collision-safe LLM wire tool-name registry.
 *
 * OpenAI, Anthropic, Gemini, and Codex App Server enforce `^[a-zA-Z0-9_-]{1,64}$`
 * on function/tool names. Internal `ToolManager` qualified names (for example
 * `mcp.<server>.<tool>` after namespace-prefix collision resolution) can contain
 * dots or exceed 64 characters. This module translates internal names to valid
 * wire names on outbound calls and maps inbound calls back losslessly.
 */

import { createHash } from 'node:crypto';

export const MAX_WIRE_TOOL_NAME_LENGTH = 64;
const VALID_WIRE_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export interface WireToolRegistry {
  toWire(internalName: string): string;
  fromWire(wireName: string): string;
}

function compactWithHash(base: string, seed: string): string {
  const hash6 = createHash('sha256').update(seed, 'utf8').digest('hex').slice(0, 6);
  const maxPrefix = MAX_WIRE_TOOL_NAME_LENGTH - 7;
  const prefix = base.slice(0, maxPrefix).replace(/[_-]+$/, '') || 'tool';
  return `${prefix}_${hash6}`;
}

export function sanitizeWireToolName(internalName: string): string {
  if (VALID_WIRE_NAME_RE.test(internalName)) {
    return internalName;
  }
  const sanitized = internalName
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '') || 'tool';
  if (sanitized.length <= MAX_WIRE_TOOL_NAME_LENGTH) {
    return sanitized;
  }
  return compactWithHash(sanitized, internalName);
}

export function createWireToolRegistry(
  tools: readonly { qualifiedName: string }[],
): WireToolRegistry {
  const internalToWire = new Map<string, string>();
  const wireToInternal = new Map<string, string>();

  // Reserve already-valid names first so they stay verbatim whenever possible.
  const ordered = [...tools].sort((a, b) => {
    const aValid = VALID_WIRE_NAME_RE.test(a.qualifiedName) ? 0 : 1;
    const bValid = VALID_WIRE_NAME_RE.test(b.qualifiedName) ? 0 : 1;
    if (aValid !== bValid) {
      return aValid - bValid;
    }
    return a.qualifiedName.localeCompare(b.qualifiedName);
  });

  for (const { qualifiedName } of ordered) {
    if (internalToWire.has(qualifiedName)) {
      continue;
    }
    let candidate = sanitizeWireToolName(qualifiedName);
    let attempt = 0;
    while (wireToInternal.has(candidate) && wireToInternal.get(candidate) !== qualifiedName) {
      attempt += 1;
      candidate = compactWithHash(candidate, `${qualifiedName}#${attempt}`);
    }
    internalToWire.set(qualifiedName, candidate);
    wireToInternal.set(candidate, qualifiedName);
  }

  return {
    toWire(internalName: string): string {
      const mapped = internalToWire.get(internalName);
      if (mapped) {
        return mapped;
      }
      let candidate = sanitizeWireToolName(internalName);
      let attempt = 0;
      while (wireToInternal.has(candidate) && wireToInternal.get(candidate) !== internalName) {
        attempt += 1;
        candidate = compactWithHash(candidate, `${internalName}#${attempt}`);
      }
      internalToWire.set(internalName, candidate);
      wireToInternal.set(candidate, internalName);
      return candidate;
    },
    fromWire(wireName: string): string {
      return wireToInternal.get(wireName) ?? wireName;
    },
  };
}
