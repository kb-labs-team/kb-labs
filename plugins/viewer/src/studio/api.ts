import { useEffect, useState } from 'react';
import type { ArchitectureIndex, ViewerFileEntry } from '../contracts/index.js';

export interface ViewerResponse {
  architecture: ArchitectureIndex;
  files: ViewerFileEntry[];
}

export interface FileResponse {
  path: string;
  kind: string;
  content?: string;
  data?: string;
}

export interface ConvertedFile {
  path: string;
  pdfName: string;
  data: string;
}

export interface ViewerSource {
  id: string;
  title: string;
}

export interface ViewerFailure {
  code: string;
  message: string;
  hint: string;
  correlationId?: string;
}

export class ViewerRequestError extends Error {
  constructor(readonly failure: ViewerFailure) {
    super(failure.message);
  }
}

export const API = '/v1/plugins/viewer';

export function resolveViewerUrl(url: string, projectId: string | null): string {
  if (projectId && url.startsWith('/v1/')) {
    return `/api/v1/projects/${encodeURIComponent(projectId)}/rest/${url.slice('/v1/'.length)}`;
  }
  return `/api${url}`;
}

export function buildViewerQuery(params: {
  source?: string;
  folder?: string;
  node?: string;
  file?: string;
}): Record<string, string> {
  const next: Record<string, string> = {};
  if (params.source && params.source !== 'workspace') { next.source = params.source; }
  if (params.folder) { next.folder = params.folder; }
  if (params.node) { next.node = params.node; }
  if (params.file) { next.file = params.file; }
  return next;
}

export function iconForEntry(kind: ViewerFileEntry['kind']): string {
  if (kind === 'directory') { return 'FolderOutlined'; }
  if (kind === 'diagram') { return 'NodeIndexOutlined'; }
  if (kind === 'pdf') { return 'FilePdfOutlined'; }
  if (kind === 'office') { return 'FileWordOutlined'; }
  return 'FileTextOutlined';
}

export function kindFromPath(path: string): ViewerFileEntry['kind'] {
  const ext = path.split('.').pop()?.toLowerCase();
  if (ext === 'md' || ext === 'mdx') { return 'markdown'; }
  if (['mmd', 'mermaid', 'puml', 'plantuml'].includes(ext ?? '')) { return 'diagram'; }
  if (ext === 'pdf') { return 'pdf'; }
  if (['doc', 'docx'].includes(ext ?? '')) { return 'office'; }
  return 'other';
}

export function useViewerRequest<T>(url: string, projectId: string | null, enabled = true) {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<ViewerFailure>();
  const [isLoading, setIsLoading] = useState(enabled);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    if (!enabled) {
      setIsLoading(false);
      return;
    }
    let active = true;
    setIsLoading(true);
    setError(undefined);
    void requestJson<T>(url, projectId)
      .then((result) => {
        if (active) {
          setData(result);
          setIsLoading(false);
        }
      })
      .catch((reason: unknown) => {
        if (active) {
          setData(undefined);
          setError(
            reason instanceof ViewerRequestError
              ? reason.failure
              : {
                  code: 'KB_RUNTIME_UNEXPECTED',
                  message: 'Failed to load Viewer data.',
                  hint: 'Retry the request. If the problem persists, contact the project administrator.',
                },
          );
          setIsLoading(false);
        }
      });
    return () => { active = false; };
  }, [enabled, projectId, revision, url]);

  return {
    data,
    error,
    isLoading,
    refetch: async () => { setRevision((value) => value + 1); },
  };
}

export async function requestJson<T>(url: string, projectId: string | null): Promise<T> {
  const response = await fetch(resolveViewerUrl(url, projectId));
  const json: unknown = await response.json().catch(() => undefined);
  if (isFailure(json)) { throw new ViewerRequestError(json.error); }
  if (!response.ok) {
    throw new ViewerRequestError({
      code: 'KB_RUNTIME_UNEXPECTED',
      message: 'Viewer request failed.',
      hint: 'Retry the request. If the problem persists, contact the project administrator.',
    });
  }
  if (isSuccess<T>(json)) { return json.data; }
  throw new ViewerRequestError({
    code: 'KB_RUNTIME_UNEXPECTED',
    message: 'Viewer returned an unexpected response format.',
    hint: 'Refresh the page and try again.',
  });
}

export async function postJson<T>(url: string, projectId: string | null, body: unknown): Promise<T> {
  const response = await fetch(resolveViewerUrl(url, projectId), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json: unknown = await response.json().catch(() => undefined);
  if (isFailure(json)) { throw new ViewerRequestError(json.error); }
  if (!response.ok || !isSuccess<T>(json)) {
    throw new ViewerRequestError({
      code: 'KB_RUNTIME_UNEXPECTED',
      message: 'Viewer request failed.',
      hint: 'Retry the request. If the problem persists, contact the project administrator.',
    });
  }
  return json.data;
}

function isFailure(value: unknown): value is { ok: false; error: ViewerFailure } {
  if (!value || typeof value !== 'object' || !('ok' in value) || value.ok !== false || !('error' in value)) {
    return false;
  }
  const err = value.error;
  return Boolean(
    err && typeof err === 'object'
      && 'code' in err && typeof err.code === 'string'
      && 'message' in err && typeof err.message === 'string'
      && 'hint' in err && typeof err.hint === 'string',
  );
}

function isSuccess<T>(value: unknown): value is { ok: true; data: T } {
  return Boolean(value && typeof value === 'object' && 'ok' in value && value.ok === true && 'data' in value);
}

export function errorText(error: unknown): string {
  return error instanceof ViewerRequestError
    ? `${error.failure.code}: ${error.failure.message} — ${error.failure.hint}`
    : error instanceof Error
      ? error.message
      : 'Unknown error';
}
