/**
 * `index` and `reindex` wire contracts.
 */

import { z } from 'zod';
import { optionalIndexIdSchema, optionalSafeRelativePathSchema } from './validation';

export const IndexRequestSchema = z.object({
  /** Index/corpus id; defaults to config.defaultIndex. */
  indexId: optionalIndexIdSchema,
  /** Glob/path scope to index; defaults to the whole workspace. */
  scope: optionalSafeRelativePathSchema,
  /** Full rebuild instead of incremental delta. */
  full: z.boolean().optional(),
});
export type IndexRequest = z.infer<typeof IndexRequestSchema>;

export const IndexResponseSchema = z.object({
  indexId: z.string(),
  filesIndexed: z.number(),
  chunks: z.number(),
  durationMs: z.number(),
});
export type IndexResponse = z.infer<typeof IndexResponseSchema>;

export const ReindexRequestSchema = z.object({
  indexId: optionalIndexIdSchema,
  full: z.boolean().optional(),
});
export type ReindexRequest = z.infer<typeof ReindexRequestSchema>;
