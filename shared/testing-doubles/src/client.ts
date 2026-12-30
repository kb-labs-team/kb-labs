import type {
  AcquireInstanceRequest,
  ClearEventsResponse,
  DeleteInstanceResponse,
  EmitGithubWebhookRequest,
  EmitGithubWebhookResponse,
  FaultRule,
  FaultRulesResponse,
  HealthResponse,
  InstanceInfo,
  ListEventsQuery,
  ListEventsResponse,
  ListInstancesResponse,
  TestServicesClientOptions,
  VerifyRequest,
  VerifyResponse,
} from './types.js';

export class TestServicesError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly responseBody: unknown;

  constructor(
    message: string,
    details: { status: number; method: string; path: string; responseBody: unknown },
  ) {
    super(message);
    this.name = 'TestServicesError';
    this.status = details.status;
    this.method = details.method;
    this.path = details.path;
    this.responseBody = details.responseBody;
  }
}

export class TestServicesClient {
  readonly controlUrl: string;
  private readonly adminToken: string;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(options: TestServicesClientOptions) {
    this.controlUrl = options.controlUrl.replace(/\/+$/, '');
    this.adminToken = options.adminToken;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  private async request<T>(
    method: string,
    path: string,
    options?: { auth?: boolean; body?: unknown },
  ): Promise<T> {
    const auth = options?.auth ?? true;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (auth) {
      headers.Authorization = `Bearer ${this.adminToken}`;
    }
    let bodyText: string | undefined;
    if (options?.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      bodyText = JSON.stringify(options.body);
    }

    const res = await this.fetchImpl(`${this.controlUrl}${path}`, {
      method,
      headers,
      body: bodyText,
    });

    const rawText = await res.text();
    let parsed: unknown = rawText;
    if (rawText.length > 0) {
      try {
        parsed = JSON.parse(rawText) as unknown;
      } catch {
        // Keep raw text for error reporting.
      }
    }

    if (!res.ok) {
      const detail = typeof parsed === 'string'
        ? parsed
        : JSON.stringify(parsed);
      throw new TestServicesError(
        `kb-testservices ${method} ${path} failed with ${res.status}: ${detail}`,
        { status: res.status, method, path, responseBody: parsed },
      );
    }

    return parsed as T;
  }

  async health(): Promise<HealthResponse> {
    return this.request<HealthResponse>('GET', '/health', { auth: false });
  }

  async acquire(spec: AcquireInstanceRequest): Promise<InstanceInfo> {
    return this.request<InstanceInfo>('POST', '/v1/instances', { body: spec });
  }

  async list(): Promise<InstanceInfo[]> {
    const res = await this.request<ListInstancesResponse>('GET', '/v1/instances');
    return res.instances;
  }

  async get(id: string): Promise<InstanceInfo> {
    return this.request<InstanceInfo>('GET', `/v1/instances/${encodeURIComponent(id)}`);
  }

  async release(id: string): Promise<DeleteInstanceResponse> {
    return this.request<DeleteInstanceResponse>('DELETE', `/v1/instances/${encodeURIComponent(id)}`);
  }

  async events(id: string, query?: ListEventsQuery): Promise<ListEventsResponse['events']> {
    const params = new URLSearchParams();
    if (query?.sinceSeq !== undefined) {
      params.set('sinceSeq', String(query.sinceSeq));
    }
    if (query?.method) {
      params.set('method', query.method);
    }
    if (query?.pathPrefix) {
      params.set('pathPrefix', query.pathPrefix);
    }
    const qs = params.toString();
    const path = qs
      ? `/v1/instances/${encodeURIComponent(id)}/events?${qs}`
      : `/v1/instances/${encodeURIComponent(id)}/events`;
    const res = await this.request<ListEventsResponse>('GET', path);
    return res.events;
  }

  async clearEvents(id: string): Promise<ClearEventsResponse> {
    return this.request<ClearEventsResponse>('DELETE', `/v1/instances/${encodeURIComponent(id)}/events`);
  }

  async getFaults(id: string): Promise<FaultRule[]> {
    const res = await this.request<FaultRulesResponse>('GET', `/v1/instances/${encodeURIComponent(id)}/faults`);
    return res.rules;
  }

  async setFaults(id: string, rules: FaultRule[]): Promise<FaultRule[]> {
    const res = await this.request<FaultRulesResponse>('POST', `/v1/instances/${encodeURIComponent(id)}/faults`, {
      body: { rules },
    });
    return res.rules;
  }

  async verify(id: string, req: VerifyRequest = {}): Promise<VerifyResponse> {
    return this.request<VerifyResponse>('POST', `/v1/instances/${encodeURIComponent(id)}/verify`, {
      body: req,
    });
  }

  async emitGithubWebhook(
    id: string,
    req: EmitGithubWebhookRequest,
  ): Promise<EmitGithubWebhookResponse> {
    return this.request<EmitGithubWebhookResponse>(
      'POST',
      `/v1/instances/${encodeURIComponent(id)}/github/emit-webhook`,
      { body: req },
    );
  }

  async setReleasesIndex(
    id: string,
    index: Record<string, unknown>,
  ): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(
      'POST',
      `/v1/instances/${encodeURIComponent(id)}/releases/index`,
      { body: index },
    );
  }
}
