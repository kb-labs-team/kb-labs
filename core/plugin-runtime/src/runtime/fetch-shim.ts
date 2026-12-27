/**
 * Sandboxed fetch implementation with URL whitelist
 */

import type { PermissionSpec, FetchShim } from '@kb-labs/plugin-contracts';
import { PermissionError } from '@kb-labs/plugin-contracts';
import { HTTP_FETCH_PROTOCOLS, matchesNetworkUrlPattern } from './network-url-pattern.js';

export interface CreateFetchShimOptions {
  permissions: PermissionSpec;
  pluginId: string;
}

/**
 * Create a sandboxed fetch with URL whitelist
 */
export function createFetchShim(options: CreateFetchShimOptions): FetchShim {
  const { permissions, pluginId } = options;

  const allowedPatterns = permissions.network?.fetch ?? [];

  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    // Extract URL
    let url: string;
    if (typeof input === 'string') {
      url = input;
    } else if (input instanceof URL) {
      url = input.toString();
    } else {
      // Request object
      url = input.url;
    }

    // Check if URL is allowed
    const isAllowed = allowedPatterns.some(pattern =>
      matchesNetworkUrlPattern(url, pattern, HTTP_FETCH_PROTOCOLS)
    );

    if (!isAllowed) {
      throw new PermissionError('Network access denied', { plugin: pluginId, permission: 'network.fetch' });
    }

    // Call native fetch
    return globalThis.fetch(input, init);
  };
}

// TODO: TCP enforcement shim — when net-shim is added, check
//   permissions.network?.tcp?.connect[] against outbound TCP connections
//   using globToRegex() (same pattern as fetch enforcement above).
// TODO: WebSocket enforcement shim — intercept new WebSocket(url) and
//   validate url against permissions.network?.ws?.connect[].
