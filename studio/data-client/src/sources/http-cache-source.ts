/**
 * @module @kb-labs/studio-data-client/sources/http-cache-source
 * HTTP implementation of CacheDataSource
 */

import type { HttpClient } from '../client/http-client';
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path';
import type { CacheDataSource, CacheInvalidationResult } from './cache-source';

/**
 * HTTP implementation of CacheDataSource
 */
export class HttpCacheSource implements CacheDataSource {
  constructor(private client: HttpClient, private projectId?: string) {}

  async invalidateCache(): Promise<CacheInvalidationResult> {
    if (!this.projectId) { throw new Error('Select a project to invalidate its cache.'); }
    return this.client.fetch<CacheInvalidationResult>(projectServicePath(this.projectId, 'rest', 'cache/invalidate'), {
      method: 'POST',
      baseURL: '',
      // No Content-Type header needed for empty body POST
    });
  }
}
