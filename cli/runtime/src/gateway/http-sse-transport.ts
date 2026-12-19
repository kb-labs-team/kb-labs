/**
 * @module cli-core/gateway/http-sse-transport
 *
 * HTTP SSE transport for CLI Gateway client.
 * Default transport — simpler than WebSocket, sufficient for most CLI use cases.
 *
 * POST /api/v1/execute → 200 OK, Transfer-Encoding: chunked
 * Each line = JSON event (ndjson format).
 */

import type { ExecutionEvent } from '@kb-labs/core-contracts';
import { randomUUID } from 'node:crypto';
import { createErrorEnvelope, ErrorEnvelopeError } from '@kb-labs/core-platform';
import type {
  IGatewayClient,
  GatewayClientConfig,
  GatewayExecuteRequest,
  GatewayProjectCommandRequest,
} from '@kb-labs/sdk/gateway';
import { AuthSessionOwner } from '@kb-labs/sdk/gateway';
import { authRequiredForGateway } from '@kb-labs/sdk/gateway';

export type HttpSseGatewayTransportConfig = GatewayClientConfig & {
  platformRoot?: string;
};

export class HttpSseGatewayTransport implements IGatewayClient {
  private readonly config: HttpSseGatewayTransportConfig;
  private readonly auth = new AuthSessionOwner();
  private abortControllers = new Map<string, AbortController>();
  private projectRuntimeExecutions = new Set<string>();

  constructor(config: HttpSseGatewayTransportConfig) {
    this.config = config;
  }

  async *execute(request: GatewayExecuteRequest): AsyncIterable<ExecutionEvent> {
    const creds = await this.getValidCredentials();
    const url = `${this.config.gatewayUrl}/api/v1/execute`;
    const controller = new AbortController();
    const _timeout = request.timeoutMs ?? this.config.requestTimeoutMs ?? 30_000;

    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${creds.accessToken}`,
        'Accept': 'application/x-ndjson',
      },
      body: JSON.stringify(request),
      signal: controller.signal,
    });

    // 401 → auto-refresh and retry once
    if (response.status === 401 && this.config.autoRefresh !== false) {
      const refreshed = await creds.refresh();
      const retryResponse = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${refreshed.accessToken}`,
          'Accept': 'application/x-ndjson',
        },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      if (!retryResponse.ok) {
        throw await this.auth.decodeFailure('Gateway execute', retryResponse, this.config.gatewayUrl);
      }
      yield* this.readNdjsonStream(retryResponse, controller);
      return;
    }

    if (!response.ok) {
      throw await this.auth.decodeFailure('Gateway execute', response, this.config.gatewayUrl);
    }

    // Track abort controller for cancellation
    // Use requestId from first event, but we need to start reading first
    yield* this.readNdjsonStream(response, controller);
  }

  async *executeProject(projectId: string, request: GatewayProjectCommandRequest): AsyncIterable<ExecutionEvent> {
    const controller = new AbortController();
    const requestId = request.requestId;
    this.abortControllers.set(requestId, controller);
    this.projectRuntimeExecutions.add(requestId);
    try {
    const creds = await this.getValidCredentials();
    const url = `${this.config.gatewayUrl}/api/v1/projects/${encodeURIComponent(projectId)}/rest/commands/execute`;
    let response: Response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${creds.accessToken}`,
          'Accept': 'application/x-ndjson',
        },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
    } catch {
      if (controller.signal.aborted) { throw new DOMException('Request aborted', 'AbortError'); }
      throw new ErrorEnvelopeError(createErrorEnvelope('KB_HOST_UNREACHABLE', {
        details: {
          address: new URL(this.config.gatewayUrl).origin,
          ...(this.config.platformRoot ? { platformRoot: this.config.platformRoot } : {}),
        },
        ...(this.config.platformRoot
          ? { hint: `Run "kb-create start --platform-root ${this.config.platformRoot}" and retry the command.` }
          : {}),
        correlationId: randomUUID(),
      }));
    }
    if (!response.ok) {
      throw await this.auth.decodeFailure('Project runtime execution', response, this.config.gatewayUrl);
    }
    yield* this.readNdjsonStream(response, controller, true, requestId);
    } finally {
      this.abortControllers.delete(requestId);
      this.projectRuntimeExecutions.delete(requestId);
    }
  }

  async cancel(executionId: string, reason?: string): Promise<void> {
    // Aborting a project-service stream closes the Gateway-to-runtime request;
    // the project runtime maps that disconnect to its backend AbortSignal.
    const controller = this.abortControllers.get(executionId);
    if (controller) {
      controller.abort();
      this.abortControllers.delete(executionId);
    }
    if (this.projectRuntimeExecutions.delete(executionId)) { return; }

    // Send cancel request to Gateway
    const creds = await this.getValidCredentials();
    const response = await fetch(`${this.config.gatewayUrl}/api/v1/execute/${executionId}/cancel`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${creds.accessToken}`,
      },
      body: JSON.stringify({ reason: reason ?? 'user' }),
    });
    if (!response.ok) {
      throw await this.auth.decodeFailure('Gateway cancel', response, this.config.gatewayUrl);
    }
  }

  async *subscribe(executionId: string): AsyncIterable<ExecutionEvent> {
    const creds = await this.getValidCredentials();
    const url = `${this.config.gatewayUrl}/api/v1/execute/${executionId}/events`;
    const controller = new AbortController();

    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'Authorization': `Bearer ${creds.accessToken}`,
        'Accept': 'application/x-ndjson',
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      throw await this.auth.decodeFailure('Gateway subscribe', response, this.config.gatewayUrl);
    }

    yield* this.readNdjsonStream(response, controller);
  }

  async ping(): Promise<boolean> {
    try {
      const response = await fetch(`${this.config.gatewayUrl}/health`, {
        method: 'GET',
        signal: AbortSignal.timeout(5000),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  async close(): Promise<void> {
    for (const controller of this.abortControllers.values()) {
      controller.abort();
    }
    this.abortControllers.clear();
  }

  // ── Private ──

  private async getValidCredentials() {
    const creds = await this.auth.load(this.config.credentialKind, { gatewayUrl: this.config.gatewayUrl }, {
      refreshExpired: this.config.autoRefresh !== false,
    });
    if (!creds) {
      throw authRequiredForGateway(this.config.gatewayUrl);
    }

    return creds;
  }

  private async *readNdjsonStream(
    response: Response,
    controller: AbortController,
    projectRuntime = false,
    requestId?: string,
  ): AsyncIterable<ExecutionEvent> {
    const body = response.body;
    if (!body) {
      throw new Error('Gateway returned empty response body');
    }

    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let executionId: string | undefined;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {break;}

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        // Keep last incomplete line in buffer
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) {continue;}

          const event = JSON.parse(trimmed) as ExecutionEvent;

          // Track executionId for cancellation
          if (!executionId && 'executionId' in event) {
            executionId = event.executionId;
            this.abortControllers.set(executionId, controller);
            if (projectRuntime) { this.projectRuntimeExecutions.add(executionId); }
          }

          yield event;
        }
      }

      // Process remaining buffer
      if (buffer.trim()) {
        yield JSON.parse(buffer.trim()) as ExecutionEvent;
      }
    } finally {
      reader.releaseLock();
      if (executionId) {
        this.abortControllers.delete(executionId);
        this.projectRuntimeExecutions.delete(executionId);
      }
      if (requestId) {
        this.abortControllers.delete(requestId);
        this.projectRuntimeExecutions.delete(requestId);
      }
    }
  }
}
