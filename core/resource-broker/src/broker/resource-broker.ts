/**
 * @module @kb-labs/core-resource-broker/broker/resource-broker
 * Main ResourceBroker implementation - coordinates queues, rate limiting, and execution.
 */

import { randomUUID } from 'node:crypto';
import { isConfirmedZeroLiabilityError } from '@kb-labs/core-retry';
import type {
  IResourceBroker,
  ResourceBrokerOptions,
  ResourceConfig,
  ResourceRequest,
  ResourceResponse,
  ResourceBrokerStats,
  ResourceStats,
  RateLimitBackend,
  RateLimitConfig,
  AcquireResult,
  QueueItem,
  TryAcquireOptions,
  TryAcquireResult,
} from '../types.js';
import { DEFAULT_RATE_LIMIT_CONFIG, DEFAULT_RETRY_CONFIG } from '../types.js';
import { PriorityQueue } from '../queue/priority-queue.js';
import { getRateLimitConfig } from '../rate-limit/presets.js';
import { shouldRetry, sleep } from '../retry/retry-strategy.js';

/**
 * Internal resource registration with resolved config.
 */
interface RegisteredResource {
  config: ResourceConfig;
  rateLimits: RateLimitConfig;
  /** True when the resource was created via `registerLimit` (pressure-only, no queue). */
  limitOnly: boolean;
  stats: {
    totalRequests: number;
    totalSuccess: number;
    totalErrors: number;
    totalWaitTime: number;
    totalProcessingTime: number;
  };
}

/**
 * ResourceBroker - Centralized coordinator for heavy platform resources.
 *
 * Features:
 * - Priority queue (high/normal/low)
 * - Rate limiting with configurable backend (in-memory or distributed)
 * - Automatic retry with exponential backoff
 * - Graceful shutdown
 * - Per-resource statistics
 *
 * The platform doesn't know about plugins - only manages resources.
 * Any caller can enqueue requests with appropriate priority.
 *
 * @example
 * ```typescript
 * const backend = new InMemoryRateLimitBackend();
 * const broker = new ResourceBroker(backend);
 *
 * // Register resources
 * broker.register('llm', {
 *   rateLimits: 'openai-tier-2',
 *   executor: (op, args) => llmAdapter[op](...args),
 * });
 *
 * // Enqueue request
 * const response = await broker.enqueue({
 *   resource: 'llm',
 *   operation: 'complete',
 *   args: [prompt, options],
 *   priority: 'high',
 *   estimatedTokens: 1000,
 * });
 * ```
 */
export class ResourceBroker implements IResourceBroker {
  private resources = new Map<string, RegisteredResource>();
  private queue = new PriorityQueue();
  private processing = false;
  private shuttingDown = false;
  private startTime = Date.now();

  /**
   * Active processing count per resource (for concurrent limit tracking).
   */
  private activeProcessing = new Map<string, number>();

  /**
   * In-flight queued executeItem() count (drained by shutdown without
   * deadlocking on externally held tryAcquire() permits).
   */
  private activeQueuedCount = 0;

  private readonly maxQueueSize: number;

  private static readonly DEFAULT_MAX_QUEUE_SIZE = 1000;

  constructor(
    private rateLimitBackend: RateLimitBackend,
    options?: ResourceBrokerOptions
  ) {
    const configuredMax = options?.maxQueueSize;
    this.maxQueueSize =
      configuredMax !== undefined && Number.isFinite(configuredMax) && configuredMax >= 0
        ? configuredMax
        : ResourceBroker.DEFAULT_MAX_QUEUE_SIZE;
  }

  /**
   * Register a resource with its configuration.
   *
   * @param resource - Resource identifier ('llm', 'embeddings', 'vectorStore')
   * @param config - Resource configuration including executor
   */
  register(resource: string, config: ResourceConfig): void {
    // Resolve rate limits (preset name or config object)
    const rateLimits =
      typeof config.rateLimits === 'string'
        ? getRateLimitConfig(config.rateLimits)
        : config.rateLimits ?? DEFAULT_RATE_LIMIT_CONFIG;

    this.resources.set(resource, {
      config,
      rateLimits,
      limitOnly: false,
      stats: {
        totalRequests: 0,
        totalSuccess: 0,
        totalErrors: 0,
        totalWaitTime: 0,
        totalProcessingTime: 0,
      },
    });

    this.activeProcessing.set(resource, 0);
  }

  /**
   * Register a resource for limit-only usage (no executor, no queue).
   *
   * The resource can only be used via `tryAcquire`. Calls to `enqueue` on
   * a limit-only resource resolve with `{ success: false, error }`.
   */
  registerLimit(resource: string, rateLimits: RateLimitConfig | string): void {
    const resolved =
      typeof rateLimits === 'string'
        ? getRateLimitConfig(rateLimits)
        : rateLimits;

    this.resources.set(resource, {
      config: {
        rateLimits,
        executor: async () => {
          throw new Error(
            `Cannot execute on limit-only resource '${resource}' ` +
              `(registered via registerLimit)`
          );
        },
      },
      rateLimits: resolved,
      limitOnly: true,
      stats: {
        totalRequests: 0,
        totalSuccess: 0,
        totalErrors: 0,
        totalWaitTime: 0,
        totalProcessingTime: 0,
      },
    });

    this.activeProcessing.set(resource, 0);
  }

  /**
   * Enqueue a request for execution.
   *
   * @param request - Resource request (without id and createdAt)
   * @returns Promise that resolves with response when execution completes
   */
  enqueue<T>(
    request: Omit<ResourceRequest, 'id' | 'createdAt'>
  ): Promise<ResourceResponse<T>> {
    if (this.shuttingDown) {
      return Promise.resolve({
        success: false,
        error: new Error('ResourceBroker is shutting down'),
        retries: 0,
        waitTime: 0,
        processingTime: 0,
        totalTime: 0,
      });
    }

    const registered = this.resources.get(request.resource);
    if (!registered) {
      return Promise.resolve({
        success: false,
        error: new Error(`Resource not registered: ${request.resource}`),
        retries: 0,
        waitTime: 0,
        processingTime: 0,
        totalTime: 0,
      });
    }

    if (registered.limitOnly) {
      return Promise.resolve({
        success: false,
        error: new Error(
          `Cannot enqueue on limit-only resource '${request.resource}' ` +
            `(registered via registerLimit — use tryAcquire instead)`
        ),
        retries: 0,
        waitTime: 0,
        processingTime: 0,
        totalTime: 0,
      });
    }

    // Reject impossible token requests upfront so they never stall the queue forever
    const estimatedTokens = request.estimatedTokens;
    if (estimatedTokens !== undefined && Number.isFinite(estimatedTokens)) {
      const { maxTokensPerRequest, tokensPerMinute } = registered.rateLimits;
      if (
        maxTokensPerRequest !== undefined &&
        Number.isFinite(maxTokensPerRequest) &&
        maxTokensPerRequest > 0 &&
        estimatedTokens > maxTokensPerRequest
      ) {
        return Promise.resolve({
          success: false,
          error: new Error(
            `Estimated tokens (${estimatedTokens}) exceed maxTokensPerRequest (${maxTokensPerRequest}) for resource '${request.resource}'`
          ),
          retries: 0,
          waitTime: 0,
          processingTime: 0,
          totalTime: 0,
        });
      }
      if (
        tokensPerMinute !== undefined &&
        Number.isFinite(tokensPerMinute) &&
        tokensPerMinute > 0 &&
        estimatedTokens > tokensPerMinute
      ) {
        return Promise.resolve({
          success: false,
          error: new Error(
            `Estimated tokens (${estimatedTokens}) exceed tokensPerMinute (${tokensPerMinute}) for resource '${request.resource}'`
          ),
          retries: 0,
          waitTime: 0,
          processingTime: 0,
          totalTime: 0,
        });
      }
    }

    // Apply queue backpressure when full
    if (this.queue.size() >= this.maxQueueSize) {
      return Promise.resolve({
        success: false,
        error: new Error(
          `ResourceBroker queue is full (maxQueueSize=${this.maxQueueSize}) for resource '${request.resource}'`
        ),
        retries: 0,
        waitTime: 0,
        processingTime: 0,
        totalTime: 0,
      });
    }

    // Create full request
    const fullRequest: ResourceRequest = {
      ...request,
      id: randomUUID(),
      createdAt: Date.now(),
      timeout: request.timeout ?? registered.config.timeout ?? 60000,
      maxRetries: request.maxRetries ?? registered.config.maxRetries ?? DEFAULT_RETRY_CONFIG.maxRetries,
    };

    // Create promise that will be resolved when execution completes
    return new Promise<ResourceResponse<T>>((resolve, reject) => {
      const item: QueueItem = {
        request: fullRequest,
        resolve: resolve as (response: ResourceResponse) => void,
        reject,
        enqueuedAt: Date.now(),
      };

      this.queue.enqueue(item);
      registered.stats.totalRequests++;

      // Start processing if not already running
      this.processQueue();
    });
  }

  /**
   * Atomically check and reserve rate-limit capacity without queueing.
   *
   * Use for HTTP-style "check + reject" pressure control. On `allowed=true`,
   * the caller MUST invoke `result.release()` once the work is done. On
   * `allowed=false`, `release` is a no-op so callers can use the
   * unconditional `try { ... } finally { result.release() }` pattern.
   *
   * Throws if the resource has not been registered (programming error,
   * distinct from a rate-limit decision). Returns `{ allowed: false, release: noop }`
   * after `shutdown()`.
   */
  async tryAcquire(
    resource: string,
    opts?: TryAcquireOptions
  ): Promise<TryAcquireResult> {
    const noopRelease = async (): Promise<void> => {};

    if (this.shuttingDown) {
      return {
        allowed: false,
        release: noopRelease,
      };
    }

    const registered = this.resources.get(resource);
    if (!registered) {
      throw new Error(`Resource not registered: ${resource}`);
    }

    const tokens = opts?.tokens ?? 0;
    const result = await this.rateLimitBackend.acquire(
      resource,
      tokens,
      registered.rateLimits
    );

    if (!result.allowed) {
      return { ...result, release: noopRelease };
    }

    if (this.shuttingDown) {
      try {
        await this.rateLimitBackend.release(resource);
      } catch {
        // Best-effort release during shutdown race
      }
      return {
        allowed: false,
        release: noopRelease,
      };
    }

    const currentActive = this.activeProcessing.get(resource) ?? 0;
    this.activeProcessing.set(resource, currentActive + 1);

    let released = false;
    const release = async (): Promise<void> => {
      if (released) {return;}
      released = true;
      await this.rateLimitBackend.release(resource);
      const active = this.activeProcessing.get(resource) ?? 1;
      this.activeProcessing.set(resource, Math.max(0, active - 1));
    };

    return { ...result, release };
  }

  /**
   * Process queue items continuously.
   */
  private async processQueue(): Promise<void> {
    // Avoid multiple concurrent processors
    if (this.processing) {
      return;
    }

    this.processing = true;

    try {
      while (!this.queue.isEmpty() && !this.shuttingDown) {
        const item = this.queue.peek();
        if (!item) {break;}

        const registered = this.resources.get(item.request.resource);
        if (!registered) {
          // Resource was unregistered - remove exact item, reject and move on
          const removed = this.queue.remove(item.request.id);
          if (removed) {
            removed.reject(new Error(`Resource not registered: ${removed.request.resource}`));
          }
          continue;
        }

        // Check rate limits
        const tokens = item.request.estimatedTokens ?? 0;
        let acquireResult: AcquireResult;
        try {
          acquireResult = await this.rateLimitBackend.acquire(
            item.request.resource,
            tokens,
            registered.rateLimits
          );
        } catch (error) {
          const removed = this.queue.remove(item.request.id);
          if (removed) {
            const err = error instanceof Error ? error : new Error(String(error));
            const now = Date.now();
            registered.stats.totalErrors++;
            registered.stats.totalWaitTime += now - removed.enqueuedAt;
            removed.resolve({
              success: false,
              error: err,
              retries: 0,
              waitTime: now - removed.enqueuedAt,
              processingTime: 0,
              totalTime: now - removed.enqueuedAt,
            });
          }
          continue;
        }

        if (!acquireResult.allowed) {
          // Wait and try again
          await sleep(acquireResult.waitTimeMs ?? 100);
          continue;
        }

        // Remove the exact item we acquired a permit for (a higher-priority item
        // may have arrived during await acquire()).
        const removed = this.queue.remove(item.request.id);
        const currentRegistered = this.resources.get(item.request.resource);

        if (!removed || this.shuttingDown || !currentRegistered) {
          // Always balance the acquired permit when the item cannot execute
          try {
            await this.rateLimitBackend.release(item.request.resource);
          } catch {
            // Best-effort release on shutdown/unregistered/already-removed item
          }
          if (removed) {
            const now = Date.now();
            const reason = this.shuttingDown
              ? new Error('ResourceBroker shutdown')
              : new Error(`Resource not registered: ${removed.request.resource}`);
            removed.resolve({
              success: false,
              error: reason,
              retries: 0,
              waitTime: now - removed.enqueuedAt,
              processingTime: 0,
              totalTime: now - removed.enqueuedAt,
            });
          }
          continue;
        }

        // Track active processing
        const currentActive = this.activeProcessing.get(removed.request.resource) ?? 0;
        this.activeProcessing.set(removed.request.resource, currentActive + 1);
        this.activeQueuedCount += 1;

        // Process in background (don't block queue processing)
        this.executeItem(removed, currentRegistered).catch(() => {
          // Errors are handled in executeItem
        });
      }
    } finally {
      this.processing = false;

      // Check if there are more items (could have been added during processing)
      if (!this.queue.isEmpty() && !this.shuttingDown) {
        // Schedule next processing cycle
        setImmediate(() => this.processQueue());
      }
    }
  }

  /**
   * Execute a single queue item with retry logic.
   */
  private async executeItem(
    item: QueueItem,
    registered: RegisteredResource
  ): Promise<void> {
    const startTime = Date.now();
    const waitTime = startTime - item.enqueuedAt;

    let retries = 0;
    let lastError: Error | undefined;
    // Caller (processQueue) already acquired exactly 1 permit before calling executeItem.
    let hasPermit = true;

    const retryConfig = {
      maxRetries: item.request.maxRetries ?? DEFAULT_RETRY_CONFIG.maxRetries,
      baseDelay: registered.config.baseDelay ?? DEFAULT_RETRY_CONFIG.baseDelay,
      maxDelay: registered.config.maxDelay ?? DEFAULT_RETRY_CONFIG.maxDelay,
      jitter: DEFAULT_RETRY_CONFIG.jitter,
      retryableErrors: DEFAULT_RETRY_CONFIG.retryableErrors,
    };

    let timedOutExecution: Promise<unknown> | undefined;

    try {
      for (let attempt = 0; attempt <= retryConfig.maxRetries; attempt++) {
        if (item.request.beforeUpstreamAttempt) {
          try {
            await item.request.beforeUpstreamAttempt(attempt + 1);
          } catch (hookError) {
            lastError = hookError instanceof Error ? hookError : new Error(String(hookError));
            retries = attempt;
            break;
          }
        }

        let timedOut = false;
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        try {
          // Create timeout promise with cancellable timer
          const timeoutMs = item.request.timeout ?? 60000;
          const timeoutPromise = new Promise<never>((_, reject) => {
            timeoutId = setTimeout(() => {
              timedOut = true;
              reject(new Error(`Request timeout after ${timeoutMs}ms`));
            }, timeoutMs);
          });

          // Execute operation (attach noop catch so a late rejection after timeout is not unhandled)
          const executionPromise = registered.config.executor(
            item.request.operation,
            item.request.args
          );
          executionPromise.catch(() => {});

          let result: unknown;
          try {
            result = await Promise.race([executionPromise, timeoutPromise]);
          } catch (raceError) {
            if (timedOut) {
              timedOutExecution = executionPromise;
            }
            throw raceError;
          } finally {
            if (timeoutId !== undefined) {
              clearTimeout(timeoutId);
              timeoutId = undefined;
            }
          }

          // Success
          const endTime = Date.now();
          const processingTime = endTime - startTime;
          retries = attempt;

          registered.stats.totalSuccess++;
          registered.stats.totalWaitTime += waitTime;
          registered.stats.totalProcessingTime += processingTime;

          item.resolve({
            success: true,
            data: result,
            retries,
            waitTime,
            processingTime,
            totalTime: endTime - item.enqueuedAt,
          });

          return;
        } catch (error) {
          if (timeoutId !== undefined) {
            clearTimeout(timeoutId);
          }

          lastError = error instanceof Error ? error : new Error(String(error));
          retries = attempt;

          // Do not auto-retry executions that timed out via Promise.race with unknown side effects.
          if (timedOut) {
            break;
          }

          // Strict zero-liability retry gate for quota-fenced requests.
          if (item.request.requireZeroLiabilityForRetry && !isConfirmedZeroLiabilityError(error)) {
            break;
          }

          const decision = shouldRetry(error, attempt, retryConfig);

          if (!decision.shouldRetry || this.shuttingDown) {
            break;
          }

          // Release the current permit before backing off so slots are neither held idle nor leaked on retry.
          if (hasPermit) {
            try {
              await this.rateLimitBackend.release(item.request.resource);
            } catch {
              // Best-effort release before retry backoff
            }
            hasPermit = false;
          }

          // Wait before retry
          await sleep(decision.delayMs);

          // Re-acquire rate limit capacity for retry (never execute unpermitted).
          const tokens = item.request.estimatedTokens ?? 0;
          const reacquireDeadline = Date.now() + (item.request.timeout ?? 60000);
          let reacquired = false;

          while (!this.shuttingDown) {
            const currentRegistered = this.resources.get(item.request.resource);
            if (!currentRegistered) {
              lastError = new Error(`Resource not registered: ${item.request.resource}`);
              break;
            }

            let acquireResult: AcquireResult;
            try {
              acquireResult = await this.rateLimitBackend.acquire(
                item.request.resource,
                tokens,
                currentRegistered.rateLimits
              );
            } catch (acquireError) {
              lastError = acquireError instanceof Error ? acquireError : new Error(String(acquireError));
              break;
            }

            if (acquireResult.allowed) {
              hasPermit = true;
              reacquired = true;
              break;
            }

            const retryWaitMs = acquireResult.waitTimeMs ?? 100;
            if (Date.now() + retryWaitMs > reacquireDeadline) {
              lastError = new Error(
                `Rate limit capacity unavailable for retry on resource '${item.request.resource}'`
              );
              break;
            }

            await sleep(retryWaitMs);
          }

          if (!reacquired) {
            break;
          }
        }
      }

      // All retries exhausted
      const endTime = Date.now();
      const processingTime = endTime - startTime;

      registered.stats.totalErrors++;
      registered.stats.totalWaitTime += waitTime;
      registered.stats.totalProcessingTime += processingTime;

      item.resolve({
        success: false,
        error: lastError,
        retries,
        waitTime,
        processingTime,
        totalTime: endTime - item.enqueuedAt,
      });
    } finally {
      let ownershipReleased = false;
      const releaseOwnership = async (): Promise<void> => {
        if (ownershipReleased) {
          return;
        }
        ownershipReleased = true;

        // Release rate limit slot only if still held (strict 1:1 with acquire())
        if (hasPermit) {
          hasPermit = false;
          try {
            await this.rateLimitBackend.release(item.request.resource);
          } catch {
            // Best-effort release
          }
        }

        // Update active processing count without resurrecting an unregistered resource entry
        this.activeQueuedCount = Math.max(0, this.activeQueuedCount - 1);
        const currentActive = this.activeProcessing.get(item.request.resource);
        if (currentActive !== undefined) {
          this.activeProcessing.set(item.request.resource, Math.max(0, currentActive - 1));
        }
      };

      if (timedOutExecution) {
        // Hold the concurrency permit & active slot until the still-running executor actually settles.
        void timedOutExecution.finally(() => {
          void releaseOwnership();
        });
      } else {
        await releaseOwnership();
      }
    }
  }

  /**
   * Get broker statistics.
   */
  getStats(): ResourceBrokerStats {
    const resources: Record<string, ResourceStats> = {};
    let totalRequests = 0;
    let totalSuccess = 0;
    let totalErrors = 0;

    for (const [resourceName, registered] of this.resources) {
      const queueByPriority = this.queue.sizeByPriority();
      const queueSize = this.queue.sizeByResource(resourceName);
      const activeRequests = this.activeProcessing.get(resourceName) ?? 0;

      // Get rate limit stats (synchronously create placeholder, async update later)
      const rateLimitStats = {
        resource: resourceName,
        tokensThisMinute: 0,
        requestsThisMinute: 0,
        requestsThisSecond: 0,
        activeRequests,
        totalRequests: registered.stats.totalRequests,
        totalTokens: 0,
        waitCount: 0,
        totalWaitTime: registered.stats.totalWaitTime,
      };

      const avgWaitTime =
        registered.stats.totalRequests > 0
          ? registered.stats.totalWaitTime / registered.stats.totalRequests
          : 0;

      const avgProcessingTime =
        registered.stats.totalRequests > 0
          ? registered.stats.totalProcessingTime / registered.stats.totalRequests
          : 0;

      resources[resourceName] = {
        rateLimits: rateLimitStats,
        queueSize,
        queueByPriority,
        totalRequests: registered.stats.totalRequests,
        totalSuccess: registered.stats.totalSuccess,
        totalErrors: registered.stats.totalErrors,
        avgWaitTime,
        avgProcessingTime,
      };

      totalRequests += registered.stats.totalRequests;
      totalSuccess += registered.stats.totalSuccess;
      totalErrors += registered.stats.totalErrors;
    }

    return {
      resources,
      totalRequests,
      totalSuccess,
      totalErrors,
      queueSize: this.queue.size(),
      uptime: Date.now() - this.startTime,
    };
  }

  /**
   * Graceful shutdown - drain queues and stop processing.
   *
   * @param timeoutMs - Maximum time to wait for drain (default: 30000)
   */
  async shutdown(timeoutMs = 30000): Promise<void> {
    this.shuttingDown = true;

    // Immediately fail all queued items that have not started executing
    const now = Date.now();
    const remaining = this.queue.clear();
    for (const item of remaining) {
      item.resolve({
        success: false,
        error: new Error('ResourceBroker shutdown'),
        retries: 0,
        waitTime: now - item.enqueuedAt,
        processingTime: 0,
        totalTime: now - item.enqueuedAt,
      });
    }

    // Bounded-wait for in-flight queued executeItem() calls to drain
    // (externally held tryAcquire() permits may be released after shutdown).
    const startTime = Date.now();
    while (this.activeQueuedCount > 0 && Date.now() - startTime < timeoutMs) {
      const remainingMs = timeoutMs - (Date.now() - startTime);
      if (remainingMs <= 0) {
        break;
      }
      await sleep(Math.min(25, remainingMs));
    }
  }

  /**
   * Check if broker is shutting down.
   */
  isShuttingDown(): boolean {
    return this.shuttingDown;
  }

  /**
   * Get registered resource names.
   */
  getRegisteredResources(): string[] {
    return Array.from(this.resources.keys());
  }

  /**
   * Check if a resource is registered.
   */
  hasResource(resource: string): boolean {
    return this.resources.has(resource);
  }

  /**
   * Unregister a resource.
   * Note: Pending requests for this resource will fail.
   */
  unregister(resource: string): void {
    this.resources.delete(resource);
    this.activeProcessing.delete(resource);
  }
}
