import { useQuery, useMutation, type UseQueryOptions, type MutateOptions } from '@tanstack/react-query';
import { useProjectScope } from './project-scope-context.js';
import { resolvePluginApiPath } from './project-api-path.js';

/**
 * Optional auth-aware fetch adapter registered by the Studio host shell so
 * `useData` and `useMutateData` inherit session cookies, CSRF headers, and
 * single-flight 401 token refresh without coupling `@kb-labs/studio-hooks`
 * to app internals.
 */
export type StudioFetchAdapter = (url: string, init?: RequestInit) => Promise<Response>;

let registeredFetchAdapter: StudioFetchAdapter | null = null;

export function setStudioFetchAdapter(adapter: StudioFetchAdapter | null): void {
  registeredFetchAdapter = adapter;
}

function getFetchFn(): StudioFetchAdapter {
  return registeredFetchAdapter ?? ((url, init) => fetch(url, init));
}

function buildRequestHeaders(hasBody: boolean, origin: string): Record<string, string> {
  const headers: Record<string, string> = hasBody ? { 'Content-Type': 'application/json' } : {};
  if (typeof document !== 'undefined' && (!origin || origin === window.location.origin)) {
    const csrf = document.cookie.match(/(?:^|;\s*)kb_csrf=([^;]+)/)?.[1];
    if (csrf) {
      headers['X-CSRF-Token'] = decodeURIComponent(csrf);
    }
  }
  return headers;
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
    queryFn: () => fetchJson(url),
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
      const origin = getApiOrigin();
      const headers = buildRequestHeaders(hasBody, origin);
      const res = await getFetchFn()(`${origin}/api${url}`, {
        method,
        headers,
        credentials: 'include',
        body: hasBody ? JSON.stringify(payload) : undefined,
      });
      if (!res.ok) {
        const body: unknown = await res.json().catch(() => undefined);
        if (body && typeof body === 'object' && 'ok' in body && body.ok === false && 'error' in body) {
          const error = body.error;
          if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' && error.message.trim()) {
            throw new Error(error.message);
          }
        }
        throw new Error(`${method} ${url} failed: ${res.status} ${res.statusText}`);
      }
      const json = await res.json() as Record<string, unknown>;
      // Unwrap platform envelope { ok, data, meta }
      if (json && typeof json === 'object' && 'ok' in json && 'data' in json) {
        return json.data as TOutput;
      }
      return json as TOutput;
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
      try { return new URL(base).origin; } catch { /* fall through */ }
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
  return await fetchJson(resolvePluginApiPath(endpoint, projectId), signal) as T;
}

async function fetchJson(endpoint: string, signal?: AbortSignal): Promise<unknown> {
  const url = `${getApiOrigin()}/api${endpoint}`;
  const init: RequestInit = { credentials: 'include', ...(signal ? { signal } : {}) };
  const res = await getFetchFn()(url, init);
  if (!res.ok) {
    const body: unknown = await res.json().catch(() => undefined);
    if (body && typeof body === 'object' && 'ok' in body && body.ok === false && 'error' in body) {
      const error = body.error;
      if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
        const code = 'code' in error && typeof error.code === 'string' ? error.code : undefined;
        const hint = 'hint' in error && typeof error.hint === 'string' ? error.hint : undefined;
        throw new Error([code, error.message, hint].filter(Boolean).join(' · '));
      }
    }
    throw new Error(`GET ${endpoint} failed: ${res.status} ${res.statusText}`);
  }
  const json = await res.json() as Record<string, unknown>;
  // Unwrap platform envelope { ok, data, meta }
  if (json && typeof json === 'object' && 'ok' in json && 'data' in json) {
    return json.data;
  }
  return json;
}
