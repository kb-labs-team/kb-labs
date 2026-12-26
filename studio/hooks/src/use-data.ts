import { useQuery, useMutation, type UseQueryOptions, type MutateOptions } from '@tanstack/react-query';
import { useProjectScope } from './project-scope-context.js';
import { resolvePluginApiPath } from './project-api-path.js';

// ─── Shared REST Fetch Client ────────────────────────────────────────

/**
 * Optional auth-aware fetch adapter registered by the Studio host shell so
 * `studioFetch`, `useData`, and `useMutateData` inherit session cookies, CSRF
 * headers, and single-flight 401 token refresh without coupling
 * `@kb-labs/studio-hooks` to app internals.
 */
export type StudioFetchAdapter = (url: string, init?: RequestInit) => Promise<Response>;

let registeredFetchAdapter: StudioFetchAdapter | null = null;

export function setStudioFetchAdapter(adapter: StudioFetchAdapter | null): void {
  registeredFetchAdapter = adapter;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const CSRF_COOKIE_NAMES = ['kb_csrf', 'csrf-token'] as const;

export class StudioApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly hint?: string;
  readonly payload?: unknown;

  constructor(options: {
    status: number;
    message: string;
    code?: string;
    hint?: string;
    payload?: unknown;
  }) {
    super(options.message);
    this.name = 'StudioApiError';
    this.status = options.status;
    this.code = options.code;
    this.hint = options.hint;
    this.payload = options.payload;
  }
}

export interface StudioFetchInit extends RequestInit {
  /** Optional origin override (defaults to KB_API_BASE_URL origin or same-origin). */
  baseUrl?: string;
  /** Optional fetch implementation override (useful for tests). */
  fetchImpl?: typeof fetch;
  /** Return the parsed JSON body directly without unwrapping `{ ok, data }`. */
  rawEnvelope?: boolean;
  /** Allow an empty body on non-204/205 OK responses without `Content-Length: 0` to resolve as `undefined`. */
  allowEmptyResponse?: boolean;
}

function readCsrfCookieValue(): string | undefined {
  if (typeof document === 'undefined' || !document.cookie) {
    return undefined;
  }
  const pairs = document.cookie.split(';');
  for (const cookieName of CSRF_COOKIE_NAMES) {
    for (const pair of pairs) {
      const idx = pair.indexOf('=');
      if (idx === -1) {
        continue;
      }
      if (pair.slice(0, idx).trim() === cookieName) {
        const raw = pair.slice(idx + 1).trim();
        if (!raw) {
          continue;
        }
        try {
          return decodeURIComponent(raw);
        } catch {
          return raw;
        }
      }
    }
  }
  return undefined;
}

function getCurrentWindowOrigin(): string | undefined {
  if (typeof window === 'undefined' || typeof window.location?.origin !== 'string') {
    return undefined;
  }
  const { origin } = window.location;
  if (!origin || origin === 'null' || !/^https?:\/\//i.test(origin)) {
    return undefined;
  }
  return origin;
}

function parseHttpOrigin(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return undefined;
    }
    return parsed.origin;
  } catch {
    return undefined;
  }
}

interface ResolvedStudioUrl {
  url: string;
  trustedOrigin?: string;
  sameOrigin: boolean;
  windowOrigin?: string;
}

function normalizeStudioUrl(endpoint: string, baseUrl?: string): ResolvedStudioUrl {
  const windowOrigin = getCurrentWindowOrigin();
  const configuredApiOrigin = getApiOrigin() || undefined;

  let explicitBaseOrigin: string | undefined;
  if (baseUrl !== undefined && baseUrl !== '') {
    explicitBaseOrigin = parseHttpOrigin(baseUrl);
    if (!explicitBaseOrigin) {
      throw new StudioApiError({
        status: 0,
        code: 'INVALID_URL',
        message: `Invalid Studio baseUrl: ${baseUrl}`,
      });
    }
  }

  const defaultOrigin = explicitBaseOrigin ?? configuredApiOrigin;
  const trimmedEndpoint = endpoint.trimStart();
  const isAbsoluteLike =
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmedEndpoint) || trimmedEndpoint.startsWith('//');

  if (isAbsoluteLike) {
    let parsed: URL;
    try {
      if (trimmedEndpoint.startsWith('//')) {
        const relativeBase = windowOrigin ?? defaultOrigin;
        if (!relativeBase) {
          throw new StudioApiError({
            status: 0,
            code: 'UNTRUSTED_ORIGIN',
            message: 'Refusing protocol-relative Studio request without a trusted origin',
          });
        }
        parsed = new URL(trimmedEndpoint, relativeBase);
      } else {
        parsed = new URL(trimmedEndpoint);
      }
    } catch (err) {
      if (err instanceof StudioApiError) {
        throw err;
      }
      throw new StudioApiError({
        status: 0,
        code: 'INVALID_URL',
        message: 'Invalid Studio request URL',
      });
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new StudioApiError({
        status: 0,
        code: 'UNTRUSTED_ORIGIN',
        message: `Refusing non-HTTP Studio request protocol: ${parsed.protocol}`,
      });
    }

    const trustedOrigins = new Set<string>();
    if (windowOrigin) {
      trustedOrigins.add(windowOrigin);
    }
    if (configuredApiOrigin) {
      trustedOrigins.add(configuredApiOrigin);
    }
    if (explicitBaseOrigin) {
      trustedOrigins.add(explicitBaseOrigin);
    }

    if (!trustedOrigins.has(parsed.origin)) {
      throw new StudioApiError({
        status: 0,
        code: 'UNTRUSTED_ORIGIN',
        message: `Refusing Studio request to untrusted origin: ${parsed.origin}`,
      });
    }

    return {
      url: parsed.href,
      trustedOrigin: parsed.origin,
      sameOrigin: windowOrigin !== undefined && parsed.origin === windowOrigin,
      windowOrigin,
    };
  }

  const path = endpoint.startsWith('/api/')
    ? endpoint
    : `/api${endpoint.startsWith('/') ? endpoint : `/${endpoint}`}`;
  // Preserve Studio's same-origin /api/* proxy in browser runtimes when no explicit
  // baseUrl is provided (Gateway disables credentialed CORS via origin: false).
  const targetOrigin = explicitBaseOrigin ?? (windowOrigin ? undefined : configuredApiOrigin);
  const url = targetOrigin ? `${targetOrigin}${path}` : path;
  const baseForValidation = targetOrigin ?? windowOrigin;

  if (!baseForValidation) {
    return {
      url,
      trustedOrigin: undefined,
      sameOrigin: false,
      windowOrigin,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(url, baseForValidation);
  } catch {
    throw new StudioApiError({
      status: 0,
      code: 'INVALID_URL',
      message: 'Invalid Studio request URL',
    });
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new StudioApiError({
      status: 0,
      code: 'UNTRUSTED_ORIGIN',
      message: `Refusing non-HTTP Studio request protocol: ${parsed.protocol}`,
    });
  }

  if (parsed.origin !== baseForValidation) {
    throw new StudioApiError({
      status: 0,
      code: 'UNTRUSTED_ORIGIN',
      message: `Refusing Studio request to untrusted origin: ${parsed.origin}`,
    });
  }

  return {
    url,
    trustedOrigin: parsed.origin,
    sameOrigin: windowOrigin !== undefined && parsed.origin === windowOrigin,
    windowOrigin,
  };
}

function normalizeHeaders(input?: HeadersInit): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!input) {
    return headers;
  }
  if (input instanceof Headers) {
    input.forEach((value, key) => {
      headers[key] = value;
    });
  } else if (Array.isArray(input)) {
    for (const [key, value] of input) {
      headers[key] = value;
    }
  } else {
    Object.assign(headers, input);
  }
  return headers;
}

function hasHeaderCI(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase();
  return Object.keys(headers).some((k) => k.toLowerCase() === lower);
}

/**
 * Unified authenticated fetch client for Studio host and federated plugins.
 * Sends `credentials: 'include'`, attaches `X-CSRF-Token` on mutating same-origin
 * requests from `kb_csrf`/`csrf-token`, unwraps `{ ok, data }`, and throws `StudioApiError`.
 */
export async function studioFetch<T = unknown>(
  endpoint: string,
  init: StudioFetchInit = {},
): Promise<T> {
  const {
    baseUrl,
    fetchImpl,
    rawEnvelope = false,
    allowEmptyResponse = false,
    ...requestInit
  } = init;
  const method = (requestInit.method ?? 'GET').toUpperCase();
  const { url, trustedOrigin, sameOrigin, windowOrigin } = normalizeStudioUrl(endpoint, baseUrl);
  const headers = normalizeHeaders(requestInit.headers);
  const hasBody = requestInit.body !== undefined && requestInit.body !== null;
  let attachedCsrf = false;

  if (hasBody && typeof requestInit.body === 'string' && !hasHeaderCI(headers, 'content-type')) {
    headers['Content-Type'] = 'application/json';
  }
  if (MUTATING_METHODS.has(method) && sameOrigin && !hasHeaderCI(headers, 'x-csrf-token')) {
    const csrf = readCsrfCookieValue();
    if (csrf) {
      headers['X-CSRF-Token'] = csrf;
      attachedCsrf = true;
    }
  }

  const doFetch = fetchImpl ?? registeredFetchAdapter ?? globalThis.fetch;
  const res = await doFetch(url, {
    ...requestInit,
    method,
    credentials: requestInit.credentials ?? 'include',
    redirect: 'error',
    headers,
  });

  // Defensive check in case a custom fetchImpl ignores `redirect: 'error'`
  // or returns a synthetic redirected response.
  if (res.redirected && res.url) {
    const redirectedOrigin = parseHttpOrigin(res.url);
    const allowedRedirectOrigin = attachedCsrf ? windowOrigin : trustedOrigin;
    if (!redirectedOrigin || !allowedRedirectOrigin || redirectedOrigin !== allowedRedirectOrigin) {
      throw new StudioApiError({
        status: res.status || 0,
        code: 'UNTRUSTED_REDIRECT',
        message: redirectedOrigin
          ? `Refusing redirected Studio response from untrusted origin: ${redirectedOrigin}`
          : `Refusing redirected Studio response with invalid URL for ${method} ${url}`,
      });
    }
  }

  const contentType = res.headers?.get?.('content-type')?.toLowerCase() ?? '';
  const isHtml = contentType.includes('text/html') || contentType.includes('application/xhtml+xml');
  const isBodyless =
    res.status === 204 || res.status === 205 || res.headers?.get?.('content-length') === '0';

  if (res.ok && isBodyless) {
    return undefined as T;
  }

  if (res.ok && isHtml) {
    throw new StudioApiError({
      status: res.status,
      code: 'UNEXPECTED_CONTENT_TYPE',
      message: `${method} ${url} returned unexpected HTML response (${res.status})`,
    });
  }

  let parsed: unknown = undefined;
  if (!isBodyless) {
    if (typeof res.text === 'function') {
      // Do not swallow stream/AbortError failures during body read.
      const rawText = await res.text();
      if (rawText.trim().length > 0) {
        try {
          parsed = JSON.parse(rawText);
        } catch {
          if (res.ok) {
            throw new StudioApiError({
              status: res.status,
              code: 'INVALID_JSON',
              message: `${method} ${url} returned invalid JSON (${res.status})`,
            });
          }
        }
      } else if (res.ok) {
        if (allowEmptyResponse) {
          return undefined as T;
        }
        throw new StudioApiError({
          status: res.status,
          code: 'EMPTY_RESPONSE',
          message: 'Empty response body received from server',
        });
      }
    } else if (typeof res.json === 'function') {
      try {
        parsed = await res.json();
      } catch (err) {
        if (err instanceof SyntaxError) {
          if (res.ok) {
            throw new StudioApiError({
              status: res.status,
              code: 'INVALID_JSON',
              message: `${method} ${url} returned invalid JSON (${res.status})`,
            });
          }
        } else {
          throw err;
        }
      }
    }
  }

  const envelope =
    parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;

  if (!res.ok || envelope?.ok === false) {
    const errObj =
      envelope?.error && typeof envelope.error === 'object'
        ? (envelope.error as Record<string, unknown>)
        : undefined;
    const code =
      (typeof envelope?.code === 'string' && envelope.code) ||
      (typeof errObj?.code === 'string' && errObj.code) ||
      undefined;
    const hint = typeof errObj?.hint === 'string' && errObj.hint.trim() ? errObj.hint : undefined;
    const message =
      typeof errObj?.message === 'string' && errObj.message.trim()
        ? errObj.message
        : `${method} ${url} failed: ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;

    throw new StudioApiError({
      status: res.status,
      code,
      hint,
      message,
      payload: parsed,
    });
  }

  if (!rawEnvelope && envelope && 'ok' in envelope && 'data' in envelope) {
    return envelope.data as T;
  }
  return parsed as T;
}

// ─── useData ────────────────────────────────────────────────────────

export interface UseDataOptions<T> {
  /** Polling interval in ms (0 = no polling) */
  pollingMs?: number;
  /** Enable/disable the query */
  enabled?: boolean;
  /** Stale time override in ms */
  staleTime?: number;
  /** Override query retries for this read. */
  retry?: boolean | number;
  /** Transform response before returning */
  select?: (data: unknown) => T;
  /** Additional query params appended to endpoint */
  params?: Record<string, string | number | boolean>;
}

export interface UseDataReturn<T> {
  data: T | undefined;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  refetch: () => Promise<unknown>;
  isFetching: boolean;
}

/**
 * Data fetching hook wrapping TanStack Query.
 * Fetches from the platform REST API (same origin).
 *
 * @example
 * ```tsx
 * const { data, isLoading } = useData<Commit[]>('/v1/plugins/commit/history');
 * const { data: filtered } = useData('/v1/plugins/commit/files', { params: { scope } });
 * ```
 */
export function useData<T = unknown>(
  endpoint: string,
  options?: UseDataOptions<T>,
): UseDataReturn<T> {
  const projectId = useProjectScope();
  const hasEndpoint = endpoint.trim().length > 0;
  const scopedEndpoint = hasEndpoint ? resolvePluginApiPath(endpoint, projectId) : '';
  const url = hasEndpoint ? buildUrl(scopedEndpoint, options?.params) : '';

  const query = useQuery<unknown, Error, T>({
    queryKey: ['studio-data', url],
    queryFn: async ({ signal }) => {
      try {
        return await studioFetch<unknown>(url, { signal });
      } catch (err) {
        if (err instanceof StudioApiError && (err.code || err.hint)) {
          throw new StudioApiError({
            status: err.status,
            code: err.code,
            hint: err.hint,
            payload: err.payload,
            message: [err.code, err.message, err.hint].filter(Boolean).join(' · '),
          });
        }
        throw err;
      }
    },
    enabled: hasEndpoint && (options?.enabled ?? true),
    staleTime: options?.staleTime,
    ...(options?.retry !== undefined ? { retry: options.retry } : {}),
    refetchInterval: options?.pollingMs || undefined,
    select: options?.select as UseQueryOptions<unknown, Error, T>['select'],
  });

  return {
    data: query.data,
    isLoading: query.isLoading,
    isError: query.isError,
    error: query.error,
    refetch: query.refetch,
    isFetching: query.isFetching,
  };
}

// ─── useMutateData ──────────────────────────────────────────────────

export interface MutateDataOptions<TInput> {
  method?: 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  /** Transform input before sending as request body (useful with dynamic endpoints) */
  mapBody?: (input: TInput) => unknown;
}

export interface UseMutateDataReturn<TInput, TOutput> {
  mutate: (input: TInput, options?: MutateOptions<TOutput, Error, TInput>) => void;
  mutateAsync: (input: TInput) => Promise<TOutput>;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  data: TOutput | undefined;
}

/**
 * Mutation hook for POST/PUT/PATCH/DELETE.
 *
 * Endpoint can be a string or a function that receives the input and returns the URL.
 * Use a function when the URL depends on runtime values (e.g. a selected entity ID).
 *
 * @example
 * ```tsx
 * const { mutateAsync } = useMutateData<CommitInput, CommitResult>('/v1/plugins/commit/create');
 * await mutateAsync({ scope, message });
 *
 * // Dynamic endpoint:
 * const { mutate } = useMutateData<RunInput, RunResult>(
 *   (input) => `/v1/workflows/${input.workflowId}/runs`,
 * );
 * ```
 */
export function useMutateData<TInput = unknown, TOutput = unknown>(
  endpoint: string | ((input: TInput) => string),
  methodOrOptions: 'POST' | 'PUT' | 'PATCH' | 'DELETE' | MutateDataOptions<TInput> = 'POST',
): UseMutateDataReturn<TInput, TOutput> {
  const projectId = useProjectScope();
  const opts = typeof methodOrOptions === 'string'
    ? { method: methodOrOptions } as MutateDataOptions<TInput>
    : methodOrOptions;
  const method = opts.method ?? 'POST';
  const mapBody = opts.mapBody;

  const mutation = useMutation<TOutput, Error, TInput>({
    mutationFn: async (input: TInput) => {
      const requestEndpoint = typeof endpoint === 'function' ? endpoint(input) : endpoint;
      const url = resolvePluginApiPath(requestEndpoint, projectId);
      const payload = mapBody ? mapBody(input) : input;
      const hasBody = payload !== undefined && payload !== null;
      return studioFetch<TOutput>(url, {
        method,
        body: hasBody ? JSON.stringify(payload) : undefined,
      });
    },
  });

  return {
    mutate: mutation.mutate,
    mutateAsync: mutation.mutateAsync,
    isLoading: mutation.isPending,
    isError: mutation.isError,
    error: mutation.error,
    data: mutation.data,
  };
}

// ─── Helpers ────────────────────────────────────────────────────────

/**
 * Returns the API gateway origin from the runtime config injected by server.js.
 * Falls back to '' (same-origin) when running with a dev proxy.
 */
function getApiOrigin(): string {
  if (typeof window !== 'undefined') {
    const cfg = (window as unknown as Record<string, unknown>)['__KB_STUDIO_CONFIG__'] as Record<string, string> | undefined;
    const base = cfg?.KB_API_BASE_URL;
    if (base) {
      return parseHttpOrigin(base) ?? '';
    }
  }
  return '';
}

function buildUrl(
  endpoint: string,
  params?: Record<string, string | number | boolean>,
): string {
  if (!params || Object.keys(params).length === 0) { return endpoint; }
  const searchParams = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) {
      searchParams.set(key, String(value));
    }
  }
  const sep = endpoint.includes('?') ? '&' : '?';
  return `${endpoint}${sep}${searchParams.toString()}`;
}

/** Read plugin data in an explicitly selected project, outside React hooks. */
export async function fetchStudioPluginData<T = unknown>(
  projectId: string,
  endpoint: string,
  signal?: AbortSignal,
): Promise<T> {
  if (!projectId || !endpoint.startsWith('/v1/plugins/') || endpoint.includes('..') || endpoint.includes('\\')) {
    throw new Error('A project and plugin endpoint are required');
  }
  return studioFetch<T>(resolvePluginApiPath(endpoint, projectId), { signal });
}
