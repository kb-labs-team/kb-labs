/**
 * Unit tests for QueuedLLM wrapper - metadata routing
 *
 * These tests verify that QueuedLLM correctly reads metadata.resource
 * from LLMRouter and routes requests to the appropriate ResourceBroker resource.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { QueuedLLM } from '../queued-llm.js';
import type { ILLM, LLMResponse } from '@kb-labs/core-platform';
import type { IResourceBroker, ResourceRequest, ResourceResponse, TryAcquireOptions, TryAcquireResult } from '../../types.js';

type EnqueueRequest = Omit<ResourceRequest, 'id' | 'createdAt'>;

describe('QueuedLLM', () => {
  let mockBroker: IResourceBroker;
  let mockLLM: ILLM;
  let queuedLLM: QueuedLLM;
  let enqueueCall: EnqueueRequest | null;
  let enqueueCalled: boolean;

  const mockResponse: LLMResponse = {
    content: 'Mock response',
    model: 'gpt-4o-mini',
    usage: { promptTokens: 10, completionTokens: 5 },
  };

  let tryAcquireRelease: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let tryAcquireMock: ReturnType<typeof vi.fn<(resource: string, opts?: TryAcquireOptions) => Promise<TryAcquireResult>>>;

  beforeEach(() => {
    enqueueCall = null;
    enqueueCalled = false;
    tryAcquireRelease = vi.fn<() => Promise<void>>(async () => {});
    tryAcquireMock = vi.fn<(resource: string, opts?: TryAcquireOptions) => Promise<TryAcquireResult>>(async () => ({
      allowed: true,
      release: tryAcquireRelease,
    }));

    // Mock broker that captures enqueue calls
    mockBroker = {
      enqueue: async <T>(request: EnqueueRequest): Promise<ResourceResponse<T>> => {
        enqueueCalled = true;
        enqueueCall = request;
        return {
          success: true,
          data: mockResponse as T,
          retries: 0,
          waitTime: 0,
          processingTime: 10,
          totalTime: 10,
        };
      },
      register: () => {},
      registerLimit: () => {},
      tryAcquire: tryAcquireMock,
      getStats: () => ({
        resources: {},
        totalRequests: 0,
        totalSuccess: 0,
        totalErrors: 0,
        queueSize: 0,
        uptime: 0,
      }),
      shutdown: async () => {},
      isShuttingDown: () => false,
    };

    // Mock LLM (used for stream passthrough)
    mockLLM = {
      complete: vi.fn(async () => mockResponse),
      stream: vi.fn(async function* () {
        yield 'chunk1';
        yield 'chunk2';
      }),
    };

    queuedLLM = new QueuedLLM(mockBroker, mockLLM);
  });

  describe('metadata.resource routing', () => {
    it('should use default "llm" resource when no metadata provided', async () => {
      await queuedLLM.complete('Hello');

      expect(enqueueCall).not.toBeNull();
      expect(enqueueCall!.resource).toBe('llm');
    });

    // case: S-293.5
    it('uses the registered default resource for the router default', async () => {
      await queuedLLM.complete('Hello', { metadata: { resource: 'llm:default' } });
      expect(enqueueCall!.resource).toBe('llm');
    });

    it('should use metadata.resource when provided by LLMRouter', async () => {
      await queuedLLM.complete('Hello', {
        metadata: {
          tier: 'medium',
          provider: 'anthropic',
          resource: 'llm:anthropic',
        },
      });

      expect(enqueueCall).not.toBeNull();
      expect(enqueueCall!.resource).toBe('llm:anthropic');
    });

    it('should route to llm:openai for OpenAI provider', async () => {
      await queuedLLM.complete('Hello', {
        model: 'gpt-4o-mini',
        metadata: {
          tier: 'small',
          provider: 'openai',
          resource: 'llm:openai',
        },
      });

      expect(enqueueCall!.resource).toBe('llm:openai');
    });

    it('should route to llm:vibeproxy for Vibeproxy provider', async () => {
      await queuedLLM.complete('Hello', {
        model: 'claude-sonnet-4-5',
        metadata: {
          tier: 'medium',
          provider: 'vibeproxy',
          resource: 'llm:vibeproxy',
        },
      });

      expect(enqueueCall!.resource).toBe('llm:vibeproxy');
    });

    it('should fallback to "llm" when metadata exists but resource is undefined', async () => {
      await queuedLLM.complete('Hello', {
        metadata: {
          tier: 'small',
          provider: 'openai',
          // resource is undefined
        },
      });

      expect(enqueueCall!.resource).toBe('llm');
    });

    it('should preserve full metadata in args for downstream wrappers', async () => {
      const options = {
        model: 'gpt-4o',
        temperature: 0.7,
        metadata: {
          tier: 'large' as const,
          provider: 'openai',
          resource: 'llm:openai',
        },
      };

      await queuedLLM.complete('Hello', options);

      // Verify args include the full options with metadata
      expect(enqueueCall!.args).toEqual(['Hello', options]);
    });
  });

  describe('priority handling', () => {
    it('should use default "normal" priority', async () => {
      await queuedLLM.complete('Hello');

      expect(enqueueCall!.priority).toBe('normal');
    });

    it('should use provided priority', async () => {
      await queuedLLM.complete('Hello', { priority: 'high' } as any);

      expect(enqueueCall!.priority).toBe('high');
    });
  });

  describe('token estimation', () => {
    it('should estimate tokens from prompt', async () => {
      await queuedLLM.complete('Hello world');

      expect(enqueueCall!.estimatedTokens).toBeGreaterThan(0);
    });

    it('should estimate more tokens for longer prompts', async () => {
      await queuedLLM.complete('Short');
      const shortTokens = enqueueCall!.estimatedTokens;

      await queuedLLM.complete('This is a much longer prompt with many more words');
      const longTokens = enqueueCall!.estimatedTokens;

      expect(longTokens).toBeGreaterThan(shortTokens!);
    });
  });

  describe('error handling', () => {
    it('should throw when broker returns failure', async () => {
      mockBroker.enqueue = async <T>(): Promise<ResourceResponse<T>> => ({
        success: false,
        error: new Error('Rate limit exceeded'),
        retries: 0,
        waitTime: 0,
        processingTime: 0,
        totalTime: 0,
      });

      await expect(queuedLLM.complete('Hello')).rejects.toThrow('Rate limit exceeded');
    });

    it('should throw generic error when broker fails without error object', async () => {
      mockBroker.enqueue = async <T>(): Promise<ResourceResponse<T>> => ({
        success: false,
        retries: 0,
        waitTime: 0,
        processingTime: 0,
        totalTime: 0,
      });

      await expect(queuedLLM.complete('Hello')).rejects.toThrow('LLM request failed');
    });
  });

  describe('stream permit guard', () => {
    it('acquires and releases permit on full stream consumption without queueing', async () => {
      const chunks: string[] = [];
      for await (const chunk of queuedLLM.stream('Hello')) {
        chunks.push(chunk);
      }

      expect(chunks).toEqual(['chunk1', 'chunk2']);
      expect(enqueueCalled).toBe(false);
      expect(tryAcquireMock).toHaveBeenCalledWith('llm', expect.objectContaining({ tokens: expect.any(Number) }));
      expect(tryAcquireRelease).toHaveBeenCalledTimes(1);
      expect(mockLLM.stream).toHaveBeenCalledWith('Hello', undefined);
    });

    it('releases permit on early break from stream iteration', async () => {
      const chunks: string[] = [];
      for await (const chunk of queuedLLM.stream('Hello')) {
        chunks.push(chunk);
        break;
      }

      expect(chunks).toEqual(['chunk1']);
      expect(tryAcquireMock).toHaveBeenCalledTimes(1);
      expect(tryAcquireRelease).toHaveBeenCalledTimes(1);
    });

    it('releases permit when underlying stream throws', async () => {
      mockLLM.stream = vi.fn(async function* () {
        yield 'chunk1';
        throw new Error('stream failure');
      });

      const chunks: string[] = [];
      await expect(async () => {
        for await (const chunk of queuedLLM.stream('Hello')) {
          chunks.push(chunk);
        }
      }).rejects.toThrow('stream failure');

      expect(chunks).toEqual(['chunk1']);
      expect(tryAcquireMock).toHaveBeenCalledTimes(1);
      expect(tryAcquireRelease).toHaveBeenCalledTimes(1);
    });

    it('rejects stream when broker tryAcquire denies permit', async () => {
      tryAcquireMock.mockResolvedValueOnce({
        allowed: false,
        release: tryAcquireRelease,
      });

      await expect(async () => {
        for await (const _chunk of queuedLLM.stream('Hello')) {
          // should not yield
        }
      }).rejects.toThrow(/rate limit exceeded/i);

      expect(mockLLM.stream).not.toHaveBeenCalled();
      expect(tryAcquireRelease).not.toHaveBeenCalled();
    });
  });

  describe('chatWithTools permit guard', () => {
    it('acquires and releases permit on successful chatWithTools call', async () => {
      const mockToolResponse = {
        content: 'Tool response',
        model: 'gpt-4o',
        usage: { promptTokens: 20, completionTokens: 10 },
        toolCalls: [{ id: '1', name: 'test', input: {} }],
      };

      mockLLM.chatWithTools = vi.fn(async () => mockToolResponse);

      const result = await queuedLLM.chatWithTools(
        [{ role: 'user', content: 'Hello' }],
        { tools: [], model: 'gpt-4o' }
      );

      expect(result).toEqual(mockToolResponse);
      expect(tryAcquireMock).toHaveBeenCalledWith('llm', expect.objectContaining({ tokens: expect.any(Number) }));
      expect(tryAcquireRelease).toHaveBeenCalledTimes(1);
      expect(mockLLM.chatWithTools).toHaveBeenCalled();
    });

    it('releases permit when chatWithTools throws', async () => {
      mockLLM.chatWithTools = vi.fn(async () => {
        throw new Error('tool failure');
      });

      await expect(
        queuedLLM.chatWithTools([{ role: 'user', content: 'Hello' }], { tools: [], model: 'gpt-4o' })
      ).rejects.toThrow('tool failure');

      expect(tryAcquireMock).toHaveBeenCalledTimes(1);
      expect(tryAcquireRelease).toHaveBeenCalledTimes(1);
    });

    it('rejects chatWithTools when broker tryAcquire denies permit', async () => {
      mockLLM.chatWithTools = vi.fn(async () => ({
        content: 'Tool response',
        model: 'gpt-4o',
        usage: { promptTokens: 20, completionTokens: 10 },
        toolCalls: [],
      }));
      tryAcquireMock.mockResolvedValueOnce({
        allowed: false,
        release: tryAcquireRelease,
      });

      await expect(
        queuedLLM.chatWithTools([{ role: 'user', content: 'Hello' }], { tools: [], model: 'gpt-4o' })
      ).rejects.toThrow(/rate limit exceeded/i);

      expect(mockLLM.chatWithTools).not.toHaveBeenCalled();
      expect(tryAcquireRelease).not.toHaveBeenCalled();
    });

    it('should throw if realLLM does not support chatWithTools', async () => {
      // Remove chatWithTools from mockLLM
      delete (mockLLM as any).chatWithTools;

      await expect(
        queuedLLM.chatWithTools([{ role: 'user', content: 'Hello' }], { tools: [], model: 'gpt-4o' })
      ).rejects.toThrow('Underlying LLM does not support chatWithTools');
    });
  });

  describe('beforeUpstreamAttempt dispatch fence', () => {
    it('forwards beforeUpstreamAttempt and enables requireZeroLiabilityForRetry on complete()', async () => {
      const hook = vi.fn(async (_attempt: number) => {});
      await queuedLLM.complete('Hello', { beforeUpstreamAttempt: hook });

      expect(enqueueCall!.beforeUpstreamAttempt).toBe(hook);
      expect(enqueueCall!.requireZeroLiabilityForRetry).toBe(true);
    });

    it('forces requireZeroLiabilityForRetry=true when beforeUpstreamAttempt is set even if explicitly false', async () => {
      const hook = vi.fn(async (_attempt: number) => {});
      await queuedLLM.complete('Hello', {
        beforeUpstreamAttempt: hook,
        requireZeroLiabilityForRetry: false,
      });

      expect(enqueueCall!.beforeUpstreamAttempt).toBe(hook);
      expect(enqueueCall!.requireZeroLiabilityForRetry).toBe(true);
    });

    it('invokes beforeUpstreamAttempt(1) after permit acquisition and before stream(), releasing on throw', async () => {
      const events: string[] = [];
      tryAcquireMock.mockImplementationOnce(async () => {
        events.push('acquire');
        return {
          allowed: true,
          release: async () => {
            events.push('release');
          },
        };
      });
      mockLLM.stream = vi.fn(async function* () {
        events.push('stream');
        yield 'chunk1';
      });

      const chunks: string[] = [];
      for await (const chunk of queuedLLM.stream('Hello', {
        beforeUpstreamAttempt: async (attempt) => {
          events.push(`fence:${attempt}`);
        },
      })) {
        chunks.push(chunk);
      }

      expect(chunks).toEqual(['chunk1']);
      expect(events).toEqual(['acquire', 'fence:1', 'stream', 'release']);

      const fenceErr = new Error('KB_QUOTA_EXCEEDED');
      mockLLM.stream = vi.fn(async function* () {
        yield 'never';
      });
      tryAcquireRelease.mockClear();
      await expect(async () => {
        for await (const _chunk of queuedLLM.stream('Hello', {
          beforeUpstreamAttempt: async () => {
            throw fenceErr;
          },
        })) {
          // unreachable
        }
      }).rejects.toBe(fenceErr);
      expect(mockLLM.stream).not.toHaveBeenCalled();
      expect(tryAcquireRelease).toHaveBeenCalledTimes(1);
    });

    it('invokes beforeUpstreamAttempt(1) after permit acquisition and before chatWithTools(), releasing on throw', async () => {
      const events: string[] = [];
      tryAcquireMock.mockImplementationOnce(async () => {
        events.push('acquire');
        return {
          allowed: true,
          release: async () => {
            events.push('release');
          },
        };
      });
      mockLLM.chatWithTools = vi.fn(async () => {
        events.push('chatWithTools');
        return {
          content: 'Tool response',
          model: 'gpt-4o',
          usage: { promptTokens: 20, completionTokens: 10 },
          toolCalls: [],
        };
      });

      await queuedLLM.chatWithTools(
        [{ role: 'user', content: 'Hello' }],
        {
          tools: [],
          model: 'gpt-4o',
          beforeUpstreamAttempt: async (attempt) => {
            events.push(`fence:${attempt}`);
          },
        }
      );

      expect(events).toEqual(['acquire', 'fence:1', 'chatWithTools', 'release']);

      const fenceErr = new Error('KB_QUOTA_EXCEEDED');
      mockLLM.chatWithTools = vi.fn(async () => {
        throw new Error('should not be called');
      });
      tryAcquireRelease.mockClear();
      await expect(
        queuedLLM.chatWithTools(
          [{ role: 'user', content: 'Hello' }],
          {
            tools: [],
            model: 'gpt-4o',
            beforeUpstreamAttempt: async () => {
              throw fenceErr;
            },
          }
        )
      ).rejects.toBe(fenceErr);
      expect(mockLLM.chatWithTools).not.toHaveBeenCalled();
      expect(tryAcquireRelease).toHaveBeenCalledTimes(1);
    });
  });

  describe('model forwarding', () => {
    it('forwards model property and getModel() from wrapped LLM', () => {
      const withProp = Object.assign(mockLLM, { model: 'gpt-5-mini' });
      expect(new QueuedLLM(mockBroker, withProp).model).toBe('gpt-5-mini');

      const withGetter = Object.assign(mockLLM, { model: undefined, getModel: () => 'claude-haiku-4-5' });
      expect(new QueuedLLM(mockBroker, withGetter).model).toBe('claude-haiku-4-5');

      const bare = {
        complete: vi.fn(async () => mockResponse),
        stream: vi.fn(async function* () { yield 'chunk'; }),
      };
      expect(new QueuedLLM(mockBroker, bare).model).toBeUndefined();
    });
  });
});
