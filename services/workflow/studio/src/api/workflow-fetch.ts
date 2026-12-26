/**
 * Domain-owned CSRF-aware HTTP client for @kb-labs/workflow-studio pages.
 * Keeps federated workflow pages decoupled from studio/app internals.
 */

export interface WorkflowFetchClient {
  fetch<T = unknown>(path: string, init?: RequestInit): Promise<T>;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function readCsrfCookie(): string | undefined {
  if (typeof document === 'undefined' || !document.cookie) {
    return undefined;
  }
  for (const part of document.cookie.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) {
      continue;
    }
    const name = part.slice(0, eq).trim();
    if (name === 'kb_csrf' || name === 'csrf-token') {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return undefined;
}

function unwrapEnvelope<T>(payload: unknown): T {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const record = payload as Record<string, unknown>;
    if (record.ok === true && 'data' in record) {
      return record.data as T;
    }
    if (record.ok === false && record.error && typeof record.error === 'object') {
      const errObj = record.error as Record<string, unknown>;
      const message =
        typeof errObj.message === 'string' ? errObj.message : 'Request failed';
      throw Object.assign(new Error(message), {
        code: typeof errObj.code === 'string' ? errObj.code : undefined,
        error: errObj,
      });
    }
  }
  return payload as T;
}

const defaultWorkflowFetchClient: WorkflowFetchClient = {
  async fetch<T = unknown>(path: string, init: RequestInit = {}): Promise<T> {
    const normalizedPath = path.startsWith('/api/')
      ? path
      : `/api${path.startsWith('/') ? path : `/${path}`}`;
    const method = (init.method ?? 'GET').toUpperCase();
    const headers: Record<string, string> = {};

    if (init.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((value, key) => {
          headers[key] = value;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [key, value] of init.headers) {
          headers[key] = value;
        }
      } else {
        Object.assign(headers, init.headers);
      }
    }

    if (init.body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }

    if (MUTATING_METHODS.has(method)) {
      const csrfToken = readCsrfCookie();
      if (csrfToken) {
        headers['X-CSRF-Token'] = csrfToken;
      }
    }

    const response = await globalThis.fetch(normalizedPath, {
      ...init,
      method,
      credentials: 'include',
      headers,
    });

    if (response.status === 204) {
      return undefined as T;
    }

    const text = await response.text();
    let parsed: unknown = undefined;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }

    if (!response.ok) {
      let message = `HTTP ${response.status}`;
      let code: string | undefined;
      if (parsed && typeof parsed === 'object') {
        const record = parsed as Record<string, unknown>;
        const nested = record.error;
        if (nested && typeof nested === 'object') {
          const errRec = nested as Record<string, unknown>;
          if (typeof errRec.message === 'string') {
            message = errRec.message;
          }
          if (typeof errRec.code === 'string') {
            code = errRec.code;
          }
        } else if (typeof record.message === 'string') {
          message = record.message;
        }
      } else if (typeof parsed === 'string' && parsed.trim()) {
        message = parsed.trim();
      }
      throw Object.assign(new Error(message), {
        status: response.status,
        ...(code ? { code } : {}),
      });
    }

    return unwrapEnvelope<T>(parsed);
  },
};

let activeClient: WorkflowFetchClient = defaultWorkflowFetchClient;

export const workflowApiClient: WorkflowFetchClient = {
  fetch<T = unknown>(path: string, init?: RequestInit): Promise<T> {
    return activeClient.fetch<T>(path, init);
  },
};

export function _setWorkflowFetchForTesting(client: WorkflowFetchClient | null): void {
  activeClient = client ?? defaultWorkflowFetchClient;
}
