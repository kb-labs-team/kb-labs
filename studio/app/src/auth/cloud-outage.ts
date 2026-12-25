export type CloudOutageConfirmHandler = (projectName?: string) => Promise<boolean>;

interface ErrorShape {
  message?: unknown;
  details?: { reason?: unknown; path?: unknown } | null;
  error?: {
    message?: unknown;
    details?: { reason?: unknown; path?: unknown } | null;
  } | null;
  body?: {
    message?: unknown;
    details?: { reason?: unknown; path?: unknown } | null;
    error?: {
      message?: unknown;
      details?: { reason?: unknown; path?: unknown } | null;
    } | null;
  } | null;
}

const CLOUD_OUTAGE_PATH_SUFFIX = '/executionResidency/cloudFallback';
const CLOUD_OUTAGE_MESSAGE = 'Cloud unreachable — run locally?';
const CLOUD_OUTAGE_REASON = 'cloud_unreachable_confirm_local';

export const OUTAGE_PROMPT_HANDLED = Symbol.for('kb.cloudOutagePromptHandled');

export function markOutagePromptHandled(response: Response): Response {
  Object.defineProperty(response, OUTAGE_PROMPT_HANDLED, {
    value: true,
    enumerable: false,
    configurable: true,
  });
  return response;
}

export function isOutagePromptHandled(value: unknown): boolean {
  return Boolean(
    value &&
      typeof value === 'object' &&
      ((value as Record<PropertyKey, unknown>)[OUTAGE_PROMPT_HANDLED] === true ||
        (value as { outagePromptHandled?: unknown }).outagePromptHandled === true),
  );
}

let activeHandler: CloudOutageConfirmHandler | null = null;

export function registerCloudOutageHandler(handler: CloudOutageConfirmHandler): () => void {
  activeHandler = handler;
  return () => {
    if (activeHandler === handler) {
      activeHandler = null;
    }
  };
}

export function hasCloudOutageHandler(): boolean {
  return activeHandler !== null;
}

export function promptCloudOutageFallback(projectName?: string): Promise<boolean> {
  if (!activeHandler) {
    return Promise.resolve(false);
  }
  return activeHandler(projectName);
}

export function isCloudOutageConfirmError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as ErrorShape;
  const pathCandidates = [
    candidate.body?.error?.details?.path,
    candidate.body?.details?.path,
    candidate.error?.details?.path,
    candidate.details?.path,
  ];
  if (
    pathCandidates.some(
      (value) => typeof value === 'string' && value.endsWith(CLOUD_OUTAGE_PATH_SUFFIX),
    )
  ) {
    return true;
  }

  const messageCandidates = [
    candidate.body?.error?.message,
    candidate.body?.message,
    candidate.error?.message,
    candidate.message,
  ];
  if (
    messageCandidates.some(
      (value) => typeof value === 'string' && value.includes(CLOUD_OUTAGE_MESSAGE),
    )
  ) {
    return true;
  }

  const reasonCandidates = [
    candidate.body?.error?.details?.reason,
    candidate.body?.details?.reason,
    candidate.error?.details?.reason,
    candidate.details?.reason,
  ];
  return reasonCandidates.some((value) => value === CLOUD_OUTAGE_REASON);
}

export function isExecuteRequestPath(rawPath: string): boolean {
  if (!rawPath) {
    return false;
  }
  try {
    const base = typeof window !== 'undefined' ? window.location.origin : 'http://localhost';
    const pathname = new URL(rawPath, base).pathname.replace(/\/+$/, '');
    return pathname === '/v1/execute' || pathname === '/api/v1/execute';
  } catch {
    const clean = rawPath.split('?')[0]?.split('#')[0]?.replace(/\/+$/, '');
    return clean === '/v1/execute' || clean === '/api/v1/execute';
  }
}

export function parseJsonObjectBody(body: BodyInit | null | undefined): Record<string, unknown> | null {
  if (typeof body !== 'string' || !body.trim()) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}
