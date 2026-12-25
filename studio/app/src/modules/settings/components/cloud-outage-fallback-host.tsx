import * as React from 'react';
import {
  isCloudOutageConfirmError,
  isExecuteRequestPath,
  markOutagePromptHandled,
  parseJsonObjectBody,
  registerCloudOutageHandler,
} from '@/auth/cloud-outage';
import { CloudOutageFallbackDialog } from './execution-settings';

interface PendingOutagePrompt {
  projectName?: string;
  resolve: (confirmed: boolean) => void;
}

function getRequestUrl(input: RequestInfo | URL): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function getRequestMethod(input: RequestInfo | URL, init?: RequestInit): string {
  if (init?.method) {
    return init.method.toUpperCase();
  }
  if (typeof input !== 'string' && !(input instanceof URL) && input.method) {
    return input.method.toUpperCase();
  }
  return 'GET';
}

export function CloudOutageFallbackHost() {
  const [queue, setQueue] = React.useState<PendingOutagePrompt[]>([]);
  const mountedRef = React.useRef(true);

  const enqueuePrompt = React.useCallback((projectName?: string): Promise<boolean> => {
    if (!mountedRef.current) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      setQueue((prev) => [...prev, { projectName, resolve }]);
    });
  }, []);

  React.useEffect(() => {
    mountedRef.current = true;
    const unregister = registerCloudOutageHandler(enqueuePrompt);

    if (typeof window === 'undefined' || typeof window.fetch !== 'function') {
      return () => {
        mountedRef.current = false;
        unregister();
      };
    }

    const rawOriginalFetch = window.fetch;
    const originalFetch = rawOriginalFetch.bind(window);
    const wrappedFetch: typeof window.fetch = async (input, init) => {
      const response = await originalFetch(input, init);
      if (response.status !== 409) {
        return response;
      }

      const method = getRequestMethod(input, init);
      if (method !== 'POST') {
        return response;
      }

      const url = getRequestUrl(input);
      if (!isExecuteRequestPath(url)) {
        return response;
      }

      const parsedBody = parseJsonObjectBody(init?.body);
      if (!parsedBody || parsedBody.localFallbackConfirmed === true) {
        return response;
      }

      const errorPayload = await response.clone().json().catch(() => null);
      if (!isCloudOutageConfirmError(errorPayload)) {
        return response;
      }

      const projectName =
        typeof parsedBody.projectName === 'string'
          ? parsedBody.projectName
          : undefined;
      const confirmed = await enqueuePrompt(projectName);
      if (!confirmed) {
        return markOutagePromptHandled(response);
      }

      return originalFetch(input, {
        ...init,
        body: JSON.stringify({
          ...parsedBody,
          localFallbackConfirmed: true,
        }),
      });
    };

    window.fetch = wrappedFetch;

    return () => {
      mountedRef.current = false;
      unregister();
      if (window.fetch === wrappedFetch) {
        window.fetch = rawOriginalFetch;
      }
    };
  }, [enqueuePrompt]);

  const active = queue[0] ?? null;

  const settleActive = React.useCallback((confirmed: boolean) => {
    setQueue((prev) => {
      const [current, ...rest] = prev;
      current?.resolve(confirmed);
      return rest;
    });
  }, []);

  if (!active) {
    return null;
  }

  return (
    <CloudOutageFallbackDialog
      open
      projectName={active.projectName}
      onRunLocally={() => settleActive(true)}
      onCancel={() => settleActive(false)}
    />
  );
}
