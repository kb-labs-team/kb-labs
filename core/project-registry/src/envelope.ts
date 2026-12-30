/**
 * @module @kb-labs/core-project-registry/envelope
 *
 * Renders project failures as the unified error envelope (ADR-0049). Shared by
 * `kb project *` and the host API so both report the same code, message and
 * hint for the same failure.
 */

import { homedir } from 'node:os';
import { realpathSync } from 'node:fs';
import { createCatalogErrorEnvelope, toErrorEnvelope, type ErrorEnvelope } from '@kb-labs/core-platform';
import { isProjectRegistryError } from './errors.js';

const HOME_PATH_BOUNDARIES = new Set([':', ',', ';', '.', '!', '?', '(', ')', '[', ']', '{', '}', '<', '>', '"', "'", '`']);

/** Replaces the active process HOME prefix with `~` so envelopes never carry fixture or user home paths. */
function redactHome(value: string): string {
  const configuredHome = process.env.HOME?.trim() || homedir();
  const homePaths = new Set([configuredHome, homedir()]);
  for (const home of [...homePaths]) {
    try {
      homePaths.add(realpathSync.native(home));
    } catch {
      // HOME may point at a path that does not exist yet; its lexical form still redacts.
    }
  }

  let redacted = value;
  for (const home of [...homePaths].sort((left, right) => right.length - left.length)) {
    if (home.length <= 1) { continue; }
    const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const prefix = new RegExp(escaped, 'g');
    redacted = redacted.replace(prefix, (match, offset: number, source: string) => {
      const next = source[offset + match.length];
      return next === undefined || next === '/' || next === '\\' || /\s/.test(next)
        || HOME_PATH_BOUNDARIES.has(next) ? '~' : match;
    });
  }
  return redacted;
}

/** A registry failure keeps its catalog code; anything else becomes the generic unexpected-error envelope. */
export function projectErrorEnvelope(error: unknown): ErrorEnvelope {
  if (isProjectRegistryError(error)) {
    const request = structuredClone(error.request);
    const details = request.details;
    for (const [key, value] of Object.entries(details)) {
      if (typeof value === 'string') {
        Object.defineProperty(details, key, { value: redactHome(value), writable: true, enumerable: true, configurable: true });
      }
    }
    return createCatalogErrorEnvelope(request);
  }
  return toErrorEnvelope(error);
}
