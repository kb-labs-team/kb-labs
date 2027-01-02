/**
 * Platform services Mind consumes.
 *
 * No custom ports, no platform internals — just a narrow slice of
 * `PlatformServices` from `@kb-labs/sdk`. The engine never knows which concrete
 * adapter (Qdrant, in-memory, …) sits behind these interfaces; `entry` passes
 * `ctx.platform` straight through, tests pass `createTestContext().platform`.
 */

import type { PlatformServices } from '@kb-labs/sdk';
import { assertValidIndexId } from './path-policy';

export type MindServices = Pick<
  PlatformServices,
  'vectorStore' | 'embeddings' | 'cache' | 'storage' | 'logger'
> & {
  llm?: PlatformServices['llm'];
};

// Re-export the platform adapter interfaces so the rest of core imports them
// from one place — still sourced from @kb-labs/sdk, never platform internals.
export type {
  PlatformServices,
  IVectorStore,
  IEmbeddings,
  ILLM,
  ICache,
  IStorage,
  ILogger,
} from '@kb-labs/sdk';

// Vector value types live under the public `@kb-labs/sdk/adapters` subpath.
export type { VectorRecord, VectorSearchResult, VectorFilter } from '@kb-labs/sdk/adapters';

/**
 * Normalize a Mind index id into the plugin's permitted vectorStore collection
 * namespace (`mind:<indexId>`). Keeps every call within `vectorStore: { collections: ['mind:'] }`.
 */
export function toMindCollection(indexId: string): string {
  const rawId = indexId.startsWith('mind:') ? indexId.slice('mind:'.length) : indexId;
  return `mind:${assertValidIndexId(rawId)}`;
}
