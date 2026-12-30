export const TEST_SERVICES_SCHEMA = 'kb.test-services/v1' as const;

export type TestServiceKind = 'llm' | 'github' | 's3' | 'telegram' | 'netproxy' | 'releases';

export interface InstanceInfo {
  id: string;
  kind: TestServiceKind;
  name?: string;
  url: string;
  env: Record<string, string>;
  createdAt: string;
}

export interface AcquireInstanceRequest {
  kind: TestServiceKind;
  name?: string;
  config?: Record<string, unknown>;
}

export interface HealthResponse {
  ok: boolean;
  schema: typeof TEST_SERVICES_SCHEMA | string;
  instances: number;
}

export interface ReadinessInfo {
  schema: typeof TEST_SERVICES_SCHEMA | string;
  controlUrl: string;
  adminToken: string;
  pid: number;
  instances: InstanceInfo[];
}

export interface ListInstancesResponse {
  instances: InstanceInfo[];
}

export interface DeleteInstanceResponse {
  deleted: boolean;
  id: string;
}

export interface RecordedEvent {
  seq: number;
  timestamp: string;
  method: string;
  path: string;
  query?: string;
  status: number;
  durationMs: number;
  faultApplied?: string;
  headers?: Record<string, string>;
  requestBody?: string;
  responseBody?: string;
  truncated?: boolean;
}

export interface ListEventsQuery {
  sinceSeq?: number;
  method?: string;
  pathPrefix?: string;
}

export interface ListEventsResponse {
  events: RecordedEvent[];
}

export interface ClearEventsResponse {
  cleared: boolean;
}

export interface FaultRule {
  name?: string;
  method?: string;
  pathExact?: string;
  pathPrefix?: string;
  status?: number;
  retryAfterMs?: number;
  headers?: Record<string, string>;
  body?: string;
  delayMs?: number;
  drop?: boolean;
  once?: boolean;
  count?: number;
}

export interface FaultRulesResponse {
  rules: FaultRule[];
}

export interface VerifyRequest {
  minRequests?: number;
  maxRequests?: number;
  method?: string;
  pathPrefix?: string;
  forbidStatus5xx?: boolean;
}

export interface VerifyResponse {
  ok: boolean;
  matched: number;
  violations: string[];
  truncated?: boolean;
}

export interface EmitGithubWebhookRequest {
  targetUrl: string;
  event: string;
  deliveryId?: string;
  payload?: Record<string, unknown>;
}

export interface EmitGithubWebhookResponse {
  status: number;
  deliveryId: string;
  signature: string;
}

export interface TestServicesClientOptions {
  controlUrl: string;
  adminToken: string;
  fetch?: typeof globalThis.fetch;
}

export interface StartTestServicesPoolOptions {
  /** Override path to the kb-testservices binary (defaults to KB_TESTSERVICES_BIN or auto-discovery). */
  binaryPath?: string;
  /** Listen address passed to `--listen` (default: `127.0.0.1:0`). */
  listen?: string;
  /** Extra CLI arguments passed to `kb-testservices serve`. */
  args?: string[];
  /** Extra environment variables merged with `process.env`. */
  env?: Record<string, string | undefined>;
  /** Working directory for the child process. */
  cwd?: string;
  /** Readiness timeout in milliseconds (default: 15_000). */
  startupTimeoutMs?: number;
  /** Graceful shutdown timeout before SIGKILL in milliseconds (default: 5_000). */
  shutdownTimeoutMs?: number;
}
