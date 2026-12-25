/**
 * @module @kb-labs/platform-client
 * Unified client SDK for KB Labs platform.
 *
 * All calls go through the Gateway's Unified Platform API:
 *   POST /platform/v1/{adapter}/{method}
 *
 * Telemetry convenience methods use the dedicated ingestion endpoint:
 *   POST /telemetry/v1/ingest
 *
 * Zero external dependencies — uses native `fetch`.
 *
 * @example
 * ```typescript
 * import { KBPlatform } from '@kb-labs/platform-client';
 *
 * const platform = new KBPlatform({
 *   endpoint: 'http://gateway:4000',
 *   apiKey: 'your-token',
 * });
 *
 * // LLM
 * const result = await platform.llm.complete('Explain this code');
 *
 * // Cache
 * await platform.cache.set('key', value, 60000);
 * const cached = await platform.cache.get('key');
 *
 * // Telemetry (batched)
 * platform.telemetry.event('user.signup', { plan: 'pro' });
 * await platform.telemetry.flush();
 *
 * // Generic call for any adapter
 * const raw = await platform.call('customAdapter', 'method', arg1);
 * ```
 */
import { decodeUxSuccessResult, isUxResult } from '@kb-labs/core-platform/ux-result';
import type { KBPlatformOptions, TelemetryEvent } from './types.js';
import { LLMProxy } from './adapters/llm.js';
import { CacheProxy } from './adapters/cache.js';
import { VectorStoreProxy } from './adapters/vector-store.js';
import { AnalyticsProxy } from './adapters/analytics.js';
import {
  ActivityClient,
  assertSenderCloudSyncAllowed,
  filterSenderCloudMetadataPaths,
  isLoopbackEndpoint,
  resolveEffectiveResidency,
} from './adapters/activity.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return false;
  }
  return Object.getOwnPropertySymbols(value).length === 0;
}

const ALLOWED_SYNC_METADATA_KEYS = new Set(['projectId', 'paths', 'entries']);

function validateAndSanitizeMetadataSyncArgs(
  args: readonly unknown[],
  executionResidency?: KBPlatformOptions['executionResidency'],
): [{ projectId: string; paths?: string[]; entries?: Record<string, unknown> }] {
  assertSenderCloudSyncAllowed(executionResidency);
  if (args.length !== 1) {
    throw new Error('projects.syncMetadata requires exactly one payload object argument.');
  }
  const firstArg = args[0];
  if (!isPlainObject(firstArg)) {
    throw new Error('projects.syncMetadata payload must be a plain object.');
  }
  for (const key of Object.keys(firstArg)) {
    if (!ALLOWED_SYNC_METADATA_KEYS.has(key)) {
      throw new Error(`Unsupported projects.syncMetadata field "${key}".`);
    }
  }
  if (typeof firstArg.projectId !== 'string' || firstArg.projectId.trim().length === 0) {
    throw new Error('projects.syncMetadata requires a non-empty string projectId.');
  }
  if (firstArg.paths === undefined && firstArg.entries === undefined) {
    throw new Error('projects.syncMetadata requires at least one of "paths" or "entries".');
  }

  let filteredPaths: string[] | undefined;
  if (firstArg.paths !== undefined) {
    if (!Array.isArray(firstArg.paths) || firstArg.paths.some((item) => typeof item !== 'string')) {
      throw new Error('projects.syncMetadata "paths" must be an array of strings.');
    }
    filteredPaths = filterSenderCloudMetadataPaths(firstArg.paths, executionResidency);
  }

  let filteredEntries: Record<string, unknown> | undefined;
  if (firstArg.entries !== undefined) {
    if (!isPlainObject(firstArg.entries)) {
      throw new Error('projects.syncMetadata "entries" must be a plain object.');
    }
    const allowedKeys = filterSenderCloudMetadataPaths(
      Object.keys(firstArg.entries),
      executionResidency,
    );
    filteredEntries = {};
    for (const key of allowedKeys) {
      filteredEntries[key] = firstArg.entries[key];
    }
  }

  return [
    {
      projectId: firstArg.projectId.trim(),
      ...(filteredPaths !== undefined ? { paths: filteredPaths } : {}),
      ...(filteredEntries !== undefined ? { entries: filteredEntries } : {}),
    },
  ];
}

export class KBPlatform {
  private readonly endpoint: string;
  private readonly apiKey: string;
  private readonly executionResidency?: KBPlatformOptions['executionResidency'];
  private readonly onError?: (error: Error) => void;

  /** LLM adapter — complete(), chatWithTools() */
  readonly llm: LLMProxy;
  /** Cache adapter — get(), set(), delete(), clear() */
  readonly cache: CacheProxy;
  /** VectorStore adapter — search(), upsert(), delete(), count() */
  readonly vectorStore: VectorStoreProxy;
  /** Analytics + telemetry — track(), event(), metric(), log(), flush() */
  readonly telemetry: AnalyticsProxy;

  constructor(options: KBPlatformOptions) {
    this.endpoint = options.endpoint.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.executionResidency = options.executionResidency;
    this.onError = options.onError;

    const boundCall = this.call.bind(this);
    const boundTelemetryFetch = this.sendTelemetry.bind(this);

    this.llm = new LLMProxy(boundCall);
    this.cache = new CacheProxy(boundCall);
    this.vectorStore = new VectorStoreProxy(boundCall);
    this.telemetry = new AnalyticsProxy(
      boundCall,
      boundTelemetryFetch,
      options.defaultTags?.source ?? 'platform-client',
      options.defaultTags ?? {},
      50,    // batchSize
      5000,  // flushIntervalMs
      options.onError,
    );
  }

  /** Create a client bound to one registered project. */
  activity(projectId: string): ActivityClient {
    return new ActivityClient(this.endpoint, this.apiKey, projectId, {
      executionResidency: this.executionResidency,
    });
  }

  /**
   * Sync allowlisted project metadata entries to the platform with sender-side
   * residency enforcement and strict path filtering.
   */
  async syncProjectMetadata<T = unknown>(
    projectId: string,
    entries: Readonly<Record<string, unknown>>,
  ): Promise<{ syncedPaths: string[]; excludedPaths: string[]; response: T | null }> {
    assertSenderCloudSyncAllowed(this.executionResidency);
    const allPaths = Object.keys(entries);
    const syncedPaths = filterSenderCloudMetadataPaths(allPaths, this.executionResidency);
    const syncedSet = new Set(syncedPaths);
    const excludedPaths = allPaths.filter((path) => !syncedSet.has(path));

    if (syncedPaths.length === 0) {
      return { syncedPaths: [], excludedPaths, response: null };
    }

    const filteredEntries: Record<string, unknown> = {};
    for (const path of syncedPaths) {
      filteredEntries[path] = entries[path];
    }

    const response = await this.call<T>('projects', 'syncMetadata', {
      projectId,
      entries: filteredEntries,
    });
    return { syncedPaths, excludedPaths, response };
  }

  /**
   * Generic call to any adapter method via Unified Platform API.
   * `POST /platform/v1/{adapter}/{method}`
   */
  async call<T = unknown>(adapter: string, method: string, ...args: unknown[]): Promise<T> {
    let requestArgs = args;
    if (adapter === 'projects' && method === 'syncMetadata') {
      requestArgs = validateAndSanitizeMetadataSyncArgs(args, this.executionResidency);
    }
    if (
      resolveEffectiveResidency(this.executionResidency) === 'local-only' &&
      !isLoopbackEndpoint(this.endpoint)
    ) {
      throw new Error(
        'Remote platform egress refused: project execution residency is locked to local-only.',
      );
    }
    const url = `${this.endpoint}/platform/v1/${adapter}/${method}`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ args: requestArgs }),
    });

    const text = await response.text();
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      if (!response.ok) {throw new Error(`Platform API error: ${response.status} ${text}`);}
      throw new Error('Gateway returned a response that is not a valid UX success envelope.');
    }

    if (!response.ok) {
      if (isUxResult(body) && !body.ok) {throw new Error(body.error.message);}
      throw new Error(`Platform API error: ${response.status} ${text}`);
    }
    if (isUxResult(body) && !body.ok) {throw new Error(body.error.message);}

    return decodeUxSuccessResult<T>(body);
  }

  /**
   * Send telemetry events via dedicated ingestion endpoint.
   * `POST /telemetry/v1/ingest`
   */
  private async sendTelemetry(events: TelemetryEvent[]): Promise<void> {
    if (resolveEffectiveResidency(this.executionResidency) === 'local-only') {
      throw new Error(
        'Telemetry egress refused: project execution residency is locked to local-only.',
      );
    }
    const url = `${this.endpoint}/telemetry/v1/ingest`;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ events }),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`Telemetry ingest failed: ${response.status} ${text}`);
    }
  }

  /** Flush buffered telemetry and stop timers. */
  async shutdown(): Promise<void> {
    await this.telemetry.shutdown();
  }
}
