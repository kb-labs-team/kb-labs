/**
 * Integration tests for log query endpoints
 */

import { beforeEach, describe, expect, it, vi, afterEach } from 'vitest';
import Fastify from 'fastify';

import type { RestApiConfig } from '@kb-labs/rest-api-core';
import { registerLogRoutes } from '../logs.js';
import { registerEnvelopeMiddleware } from '../../middleware/envelope.js';
import { platform } from '@kb-labs/core-runtime';
import type { LogRecord, ILogReader } from '@kb-labs/core-platform';

const BASE_CONFIG: RestApiConfig = {
  port: 3000,
  basePath: '/api/v1',
  apiVersion: 'test',
  cors: {
    origins: [],
    allowCredentials: true,
    profile: 'dev',
  },
  plugins: [],
  mockMode: false,
};

// Helper to create mock log
const createMockLog = (id: string, level: string, message: string, timestamp = Date.now()): LogRecord => ({
  id,
  timestamp,
  level: level as LogRecord['level'],
  message,
  fields: { plugin: 'test', executionId: 'exec-123' },
  source: 'test',
});

describe('Log Routes Integration Tests', () => {
  let app: ReturnType<typeof Fastify>;
  let mockLogService: Partial<ILogReader>;

  beforeEach(async () => {
    vi.clearAllMocks();

    // Create mock log service
    mockLogService = {
      query: vi.fn(),
      getById: vi.fn(),
      search: vi.fn(),
      subscribe: vi.fn(),
      getStats: vi.fn(),
      getCapabilities: vi.fn(),
    };

    // Mock platform.logs
    vi.spyOn(platform, 'logs', 'get').mockReturnValue(mockLogService as ILogReader);

    app = Fastify({ logger: false });
    registerEnvelopeMiddleware(app, BASE_CONFIG);
    await registerLogRoutes(app);
  });

  afterEach(async () => {
    await app.close();
    vi.restoreAllMocks();
  });

  describe('GET /api/v1/logs', () => {
    it('should query logs with filters', async () => {
      const mockLogs = [
        createMockLog('log-1', 'error', 'Error 1', 1000),
        createMockLog('log-2', 'error', 'Error 2', 2000),
      ];

      (mockLogService.query as any).mockResolvedValue({
        logs: mockLogs,
        total: 2,
        hasMore: false,
        source: 'persistence',
      });

      (mockLogService.getStats as any).mockResolvedValue({
        persistence: {
          totalLogs: 100,
          oldestTimestamp: 1000,
          newestTimestamp: 2000,
          sizeBytes: 1024,
        },
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs?level=error&limit=10',
      });

      expect(response.statusCode).toBe(200);
      const payload = response.json();

      expect(payload.ok).toBe(true);
      expect(payload.data.logs).toHaveLength(2);
      expect(payload.data.total).toBe(2);
      expect(payload.data.hasMore).toBe(false);
      expect(payload.data.source).toBe('persistence');

      expect(mockLogService.query).toHaveBeenCalledWith(
        expect.objectContaining({ level: 'error' }),
        expect.objectContaining({ limit: 10 })
      );
    });

    it('filters plugin history by plugin ID and exposes it to Studio', async () => {
      const pluginLog = createMockLog('plugin-log', 'error', 'Plugin handler failed');
      pluginLog.fields = {
        pluginId: '@kb-labs/journey-workflow-command',
        runId: 'workflow-run-270',
        executionId: 'step-execution-270',
      };
      mockLogService.query = vi.fn().mockResolvedValue({
        logs: [pluginLog], total: 1, hasMore: false, source: 'persistence',
      });
      mockLogService.getStats = vi.fn().mockResolvedValue({});

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs?plugin=%40kb-labs%2Fjourney-workflow-command&runId=workflow-run-270&executionId=step-execution-270&level=error',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().data.logs[0]).toMatchObject({
        plugin: '@kb-labs/journey-workflow-command',
        runId: 'workflow-run-270',
        executionId: 'step-execution-270',
        level: 'error',
      });
      expect(mockLogService.query).toHaveBeenCalledWith(
        expect.objectContaining({
          pluginId: '@kb-labs/journey-workflow-command',
          runId: 'workflow-run-270',
          executionId: 'step-execution-270',
          level: 'error',
        }),
        expect.anything(),
      );
    });

    // case: S-122.3
    it('should apply run and execution filters before paginating history', async () => {
      const matchingLog = createMockLog('log-run', 'error', 'RUN_DIAGNOSTIC_MARKER');
      matchingLog.fields = { runId: 'run-123', executionId: 'exec-123' };
      mockLogService.query = vi.fn().mockResolvedValue({
        logs: [matchingLog],
        total: 1,
        hasMore: false,
        source: 'persistence',
      });
      mockLogService.getStats = vi.fn().mockResolvedValue({});

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs?runId=run-123&executionId=exec-123&limit=1&offset=0',
      });

      expect(response.statusCode).toBe(200);
      const payload = response.json();
      expect(payload.data.logs).toHaveLength(1);
      expect(payload.data.logs[0].msg).toBe('RUN_DIAGNOSTIC_MARKER');
      expect(payload.data.filters.runId).toBe('run-123');
      expect(payload.data.filters.executionId).toBe('exec-123');
      expect(mockLogService.query).toHaveBeenCalledWith(
        expect.objectContaining({ runId: 'run-123', executionId: 'exec-123' }),
        expect.objectContaining({ limit: 1, offset: 0 }),
      );
    });

    it('should use search when search query provided', async () => {
      const mockLogs = [
        createMockLog('log-1', 'error', 'Authentication failed'),
      ];

      (mockLogService.search as any).mockResolvedValue({
        logs: mockLogs,
        total: 1,
        hasMore: false,
      });

      (mockLogService.getStats as any).mockResolvedValue({});

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs?search=authentication',
      });

      expect(response.statusCode).toBe(200);
      const payload = response.json();

      expect(payload.ok).toBe(true);
      expect(payload.data.logs).toHaveLength(1);

      expect(mockLogService.search).toHaveBeenCalledWith(
        'authentication',
        expect.objectContaining({ limit: 100, offset: 0 })
      );
      expect(mockLogService.query).not.toHaveBeenCalled();
    });

    it('should handle pagination', async () => {
      const mockLogs = Array.from({ length: 5 }, (_, i) =>
        createMockLog(`log-${i}`, 'info', `Info ${i}`)
      );

      (mockLogService.query as any).mockResolvedValue({
        logs: mockLogs,
        total: 50,
        hasMore: true,
        source: 'buffer',
      });

      (mockLogService.getStats as any).mockResolvedValue({});

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs?limit=5&offset=10',
      });

      expect(response.statusCode).toBe(200);
      const payload = response.json();

      expect(payload.data.hasMore).toBe(true);
      expect(payload.data.total).toBe(50);

      expect(mockLogService.query).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ limit: 5, offset: 10 })
      );
    });

    it('should return stats in response', async () => {
      (mockLogService.query as any).mockResolvedValue({
        logs: [],
        total: 0,
        hasMore: false,
        source: 'persistence',
      });

      (mockLogService.getStats as any).mockResolvedValue({
        buffer: {
          size: 100,
          maxSize: 1000,
          oldestTimestamp: 1000,
          newestTimestamp: 2000,
        },
        persistence: {
          totalLogs: 5000,
          oldestTimestamp: 100,
          newestTimestamp: 3000,
          sizeBytes: 1024000,
        },
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs',
      });

      expect(response.statusCode).toBe(200);
      const payload = response.json();

      expect(payload.data.stats.buffer).toBeDefined();
      expect(payload.data.stats.buffer.size).toBe(100);
      expect(payload.data.stats.persistence).toBeDefined();
      expect(payload.data.stats.persistence.totalLogs).toBe(5000);
    });

    it('should handle errors gracefully', async () => {
      (mockLogService.query as any).mockRejectedValue(
        new Error('No log storage backend available')
      );

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs',
      });

      expect(response.statusCode).toBe(503);
      const payload = response.json();

      expect(payload.ok).toBe(false);
      expect(payload.error).toMatchObject({ code: 'KB_RUNTIME_UNEXPECTED', hint: expect.any(String), correlationId: expect.any(String) });
    });

    // case: S-378.2
    // case: S-378.4
    it('matches short plugin ID against scoped @kb-labs plugin records and returns query summary', async () => {
      mockLogService.query = vi.fn().mockResolvedValue({
        logs: [
          {
            id: 'l-1',
            timestamp: 1000,
            level: 'error',
            message: 'Scoped agent error',
            fields: { plugin: '@kb-labs/agents', traceId: 't-1', executionId: 'e-1' },
            source: 'rest',
          },
          {
            id: 'l-2',
            timestamp: 2000,
            level: 'warn',
            message: 'Scoped agent warning',
            fields: { plugin: '@kb-labs/agents', traceId: 't-1', executionId: 'e-2' },
            source: 'rest',
          },
          {
            id: 'l-3',
            timestamp: 3000,
            level: 'info',
            message: 'Unrelated plugin log',
            fields: { plugin: '@kb-labs/mind', traceId: 't-2' },
            source: 'rest',
          },
        ],
        total: 3,
        hasMore: false,
        source: 'persistence',
      });
      mockLogService.getStats = vi.fn().mockResolvedValue({});

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs?plugin=agents',
      });

      expect(response.statusCode).toBe(200);
      const payload = response.json();
      expect(payload.data.total).toBe(2);
      expect(payload.data.logs.map((l: { id: string }) => l.id)).toEqual(['l-1', 'l-2']);
      expect(payload.data.summary).toEqual({
        errors: 1,
        warnings: 1,
        traces: 1,
        executions: 2,
        exact: true,
      });
    });

    // case: S-378.2
    it('falls back to alias scan when scoped plugin filter has no canonical pluginId matches', async () => {
      const queryMock = vi.fn()
        .mockResolvedValueOnce({ logs: [], total: 0, hasMore: false, source: 'persistence' })
        .mockResolvedValueOnce({
          logs: [
            {
              id: 'short-agent-log',
              timestamp: 1500,
              level: 'error',
              message: 'Short plugin id error',
              fields: { plugin: 'agents', traceId: 't-alias' },
              source: 'rest',
            },
          ],
          total: 1,
          hasMore: false,
          source: 'persistence',
        });
      mockLogService.query = queryMock;
      mockLogService.getStats = vi.fn().mockResolvedValue({});

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs?plugin=%40kb-labs%2Fagents',
      });

      expect(response.statusCode).toBe(200);
      const payload = response.json();
      expect(payload.data.total).toBe(1);
      expect(payload.data.logs[0].id).toBe('short-agent-log');
      expect(queryMock).toHaveBeenCalledTimes(2);
    });

    // case: S-378.4
    it('aggregates paginated search summaries over platform.logs.search results', async () => {
      const searchMock = vi.fn()
        .mockResolvedValueOnce({
          logs: [createMockLog('s-1', 'error', 'Unique needle error', 1000)],
          total: 2,
          hasMore: true,
          source: 'persistence',
        })
        .mockResolvedValueOnce({
          logs: [
            createMockLog('s-1', 'error', 'Unique needle error', 1000),
            createMockLog('s-2', 'warn', 'Unique needle warn', 2000),
          ],
          total: 2,
          hasMore: false,
          source: 'persistence',
        });
      const queryMock = vi.fn();
      mockLogService.search = searchMock;
      mockLogService.query = queryMock;
      mockLogService.getStats = vi.fn().mockResolvedValue({});

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs?search=unique-needle-token&limit=1&offset=0',
      });

      expect(response.statusCode).toBe(200);
      const payload = response.json();
      expect(payload.data.summary).toEqual({
        errors: 1,
        warnings: 1,
        traces: 0,
        executions: 1,
        exact: true,
      });
      expect(queryMock).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/v1/logs/:id', () => {
    it('should return log by ID', async () => {
      const mockLog = createMockLog('log-123', 'error', 'Test error');

      (mockLogService.getById as any).mockResolvedValue(mockLog);

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs/log-123',
      });

      expect(response.statusCode).toBe(200);
      const payload = response.json();

      expect(payload.ok).toBe(true);
      expect(payload.data.log.msg).toBe('Test error');
      expect(payload.data.log.level).toBe('error');

      expect(mockLogService.getById).toHaveBeenCalledWith('log-123');
    });

    it('should return 404 when log not found', async () => {
      (mockLogService.getById as any).mockResolvedValue(null);

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs/non-existent',
      });

      expect(response.statusCode).toBe(404);
      const payload = response.json();

      expect(payload.ok).toBe(false);
      expect(payload.error).toMatchObject({ code: 'KB_RUNTIME_UNEXPECTED', hint: expect.any(String) });
    });

    it('should handle errors', async () => {
      (mockLogService.getById as any).mockRejectedValue(
        new Error('Database connection failed')
      );

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs/log-123',
      });

      expect(response.statusCode).toBe(500);
      const payload = response.json();

      expect(payload.ok).toBe(false);
      expect(payload.error).toMatchObject({ code: 'KB_RUNTIME_UNEXPECTED', hint: expect.any(String) });
    });
  });

  describe('GET /api/v1/logs/stream', () => {
    it('should return 503 when streaming not supported', async () => {
      (mockLogService.getCapabilities as any).mockReturnValue({
        hasBuffer: false,
        hasPersistence: true,
        hasSearch: true,
        hasStreaming: false,
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs/stream',
      });

      expect(response.statusCode).toBe(503);
      const payload = response.json();

      expect(payload.error).toMatchObject({ code: 'KB_RUNTIME_UNEXPECTED', hint: expect.any(String) });
    });

    // case: S-122.3
    it('should pass run and execution filters to the scoped log stream', async () => {
      mockLogService.getCapabilities = vi.fn().mockReturnValue({
        hasBuffer: true,
        hasPersistence: true,
        hasSearch: true,
        hasStreaming: true,
      });
      mockLogService.subscribe = vi.fn((callback: (log: LogRecord) => void) => {
        void callback;
        return () => {};
      });

      const origin = await app.listen({ port: 0, host: '127.0.0.1' });
      const abort = new AbortController();
      try {
        const response = await fetch(`${origin}/api/v1/logs/stream?runId=run-123&executionId=exec-123`, {
          signal: abort.signal,
        });
        expect(response.status).toBe(200);
        expect(mockLogService.subscribe).toHaveBeenCalledWith(
          expect.any(Function),
          { runId: 'run-123', executionId: 'exec-123' },
        );
      } finally {
        abort.abort();
      }
    });

    // Note: SSE streaming is hard to test in unit tests
    // Would need separate E2E tests with real SSE client
  });

  describe('GET /api/v1/logs/stats', () => {
    it('should return combined statistics', async () => {
      (mockLogService.getStats as any).mockResolvedValue({
        buffer: {
          size: 150,
          maxSize: 1000,
          oldestTimestamp: 5000,
          newestTimestamp: 10000,
        },
        persistence: {
          totalLogs: 10000,
          oldestTimestamp: 1000,
          newestTimestamp: 10000,
          sizeBytes: 5120000,
        },
      });

      (mockLogService.getCapabilities as any).mockReturnValue({
        hasBuffer: true,
        hasPersistence: true,
        hasSearch: true,
        hasStreaming: true,
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs/stats',
      });

      expect(response.statusCode).toBe(200);
      const payload = response.json();

      expect(payload.ok).toBe(true);
      expect(payload.data.capabilities).toEqual({
        hasBuffer: true,
        hasPersistence: true,
        hasSearch: true,
        hasStreaming: true,
      });

      expect(payload.data.buffer).toBeDefined();
      expect(payload.data.buffer.size).toBe(150);

      expect(payload.data.persistence).toBeDefined();
      expect(payload.data.persistence.totalLogs).toBe(10000);
    });

    it('should handle only buffer stats', async () => {
      (mockLogService.getStats as any).mockResolvedValue({
        buffer: {
          size: 50,
          maxSize: 1000,
          oldestTimestamp: null,
          newestTimestamp: null,
        },
      });

      (mockLogService.getCapabilities as any).mockReturnValue({
        hasBuffer: true,
        hasPersistence: false,
        hasSearch: false,
        hasStreaming: true,
      });

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs/stats',
      });

      expect(response.statusCode).toBe(200);
      const payload = response.json();

      expect(payload.data.buffer).toBeDefined();
      expect(payload.data.persistence).toBeUndefined();
      expect(payload.data.capabilities.hasPersistence).toBe(false);
    });

    it('should handle errors', async () => {
      (mockLogService.getStats as any).mockRejectedValue(
        new Error('Stats unavailable')
      );

      const response = await app.inject({
        method: 'GET',
        url: '/api/v1/logs/stats',
      });

      expect(response.statusCode).toBe(500);
      const payload = response.json();

      expect(payload.ok).toBe(false);
      expect(payload.error).toMatchObject({ code: 'KB_RUNTIME_UNEXPECTED', hint: expect.any(String) });
    });
  });

  describe('POST /api/v1/logs/summarize', () => {
    // case: S-122.3
    it('passes workflow run and step execution filters to storage before its limit', async () => {
      const mockLogs = [createMockLog('log-old-run', 'error', 'RUN_DIAGNOSTIC_MARKER')];
      (mockLogService.query as any).mockResolvedValue({
        logs: mockLogs,
        total: 1,
        hasMore: false,
        source: 'persistence',
      });
      vi.spyOn(platform, 'llm', 'get').mockReturnValue({
        complete: vi.fn().mockResolvedValue({ content: 'Run-specific summary' }),
      } as any);

      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/logs/summarize',
        payload: {
          question: 'Summarize this workflow run',
          filters: { runId: 'run-old', executionId: 'step-old', traceId: 'trace-old' },
        },
      });

      expect(response.statusCode).toBe(200);
      expect(mockLogService.query).toHaveBeenCalledWith(
        expect.objectContaining({ runId: 'run-old', executionId: 'step-old', traceId: 'trace-old', from: undefined, to: undefined }),
        { limit: 1000 },
      );
    });

    it('should summarize logs with LLM', async () => {
      const mockLogs = [
        createMockLog('log-1', 'error', 'Database connection failed'),
        createMockLog('log-2', 'error', 'Timeout connecting to DB'),
      ];

      (mockLogService.query as any).mockResolvedValue({
        logs: mockLogs,
        total: 2,
        hasMore: false,
        source: 'persistence',
      });

      // Mock platform.llm
      const mockLLM = {
        complete: vi.fn().mockResolvedValue({
          content: 'Database connection issues detected. Multiple timeouts occurred.',
        }),
      };
      vi.spyOn(platform, 'llm', 'get').mockReturnValue(mockLLM as any);

      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/logs/summarize',
        payload: {
          timeRange: {
            from: new Date(Date.now() - 3600000).toISOString(),
            to: new Date().toISOString(),
          },
          filters: { level: 'error' },
          question: 'What errors occurred?',
        },
      });

      expect(response.statusCode).toBe(200);
      const payload = response.json();

      expect(payload.ok).toBe(true);
      expect(payload.data.aiSummary).toContain('Database connection issues');
      expect(payload.data.summary.total).toBe(2);

      expect(mockLogService.query).toHaveBeenCalled();
      expect(mockLLM.complete).toHaveBeenCalled();
    });

    it('should handle missing LLM gracefully', async () => {
      const mockLogs = [
        createMockLog('log-1', 'error', 'Error 1'),
      ];

      (mockLogService.query as any).mockResolvedValue({
        logs: mockLogs,
        total: 1,
        hasMore: false,
        source: 'buffer',
      });

      // No LLM available
      vi.spyOn(platform, 'llm', 'get').mockReturnValue(undefined as any);

      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/logs/summarize',
        payload: {
          question: 'What happened?',
        },
      });

      expect(response.statusCode).toBe(200);
      const payload = response.json();

      expect(payload.ok).toBe(true);
      expect(payload.data.aiSummary).toContain('Log Summary'); // Fallback summary
      expect(payload.data.message).toContain('LLM not configured');
    });

    it('should handle errors', async () => {
      (mockLogService.query as any).mockRejectedValue(
        new Error('Query failed')
      );

      const response = await app.inject({
        method: 'POST',
        url: '/api/v1/logs/summarize',
        payload: {},
      });

      expect(response.statusCode).toBe(500);
      const payload = response.json();

      expect(payload.ok).toBe(false);
      expect(payload.error).toMatchObject({ code: 'KB_RUNTIME_UNEXPECTED', hint: expect.any(String) });
    });
  });

  describe('GET /api/v1/logs extended filters', () => {
    // case: S-378.4
    it('supports comma-separated level, service, traceId, and reasonCode filters', async () => {
      const records: LogRecord[] = [
        {
          id: 'l-1',
          timestamp: 1000,
          level: 'warn',
          message: 'Shadowed plugin',
          source: 'kb-project-runtime',
          fields: { serviceId: 'kb-project-runtime', traceId: 'tr-1', reasonCode: 'plugin_discovery_failed' },
        },
        {
          id: 'l-2',
          timestamp: 2000,
          level: 'error',
          message: 'Route failed',
          source: 'rest',
          fields: { serviceId: 'rest', traceId: 'tr-2', reasonCode: 'route_mount_failed' },
        },
        {
          id: 'l-3',
          timestamp: 3000,
          level: 'info',
          message: 'OK',
          source: 'rest',
          fields: { serviceId: 'rest', traceId: 'tr-2' },
        },
      ];

      vi.mocked(mockLogService.query!).mockResolvedValue({
        logs: records,
        total: records.length,
        hasMore: false,
        source: 'persistence',
      });
      vi.mocked(mockLogService.getStats!).mockResolvedValue({});

      const multiLevel = await app.inject({ method: 'GET', url: '/api/v1/logs?level=warn,error&limit=10' });
      expect(multiLevel.statusCode).toBe(200);
      expect(multiLevel.json().data.logs.map((l: { id: string }) => l.id)).toEqual(['l-1', 'l-2']);
      expect(multiLevel.json().data.total).toBe(2);

      const multiLevelUpper = await app.inject({ method: 'GET', url: '/api/v1/logs?level=WARN,ERROR&limit=10' });
      expect(multiLevelUpper.statusCode).toBe(200);
      expect(multiLevelUpper.json().data.logs.map((l: { id: string }) => l.id)).toEqual(['l-1', 'l-2']);

      const byServiceAndTrace = await app.inject({ method: 'GET', url: '/api/v1/logs?service=rest&traceId=tr-2&level=error&limit=10' });
      expect(byServiceAndTrace.statusCode).toBe(200);
      expect(byServiceAndTrace.json().data.logs.map((l: { id: string }) => l.id)).toEqual(['l-2']);

      const byReason = await app.inject({ method: 'GET', url: '/api/v1/logs?reasonCode=plugin_discovery_failed&limit=10' });
      expect(byReason.statusCode).toBe(200);
      expect(byReason.json().data.logs.map((l: { id: string }) => l.id)).toEqual(['l-1']);
    });
  });
});
