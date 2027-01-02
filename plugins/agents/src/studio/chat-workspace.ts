import type { AgentContextRef } from '../contracts/index.js';

export interface ChatOrganization {
  name?: string;
  task?: string;
  pinned?: boolean;
  archived?: boolean;
}

export function draftKey(projectId: string | null, sessionId: string | null): string {
  return `kb-agent-draft:${JSON.stringify([projectId, sessionId])}`;
}

export function filterChats<T extends ChatOrganization>(chats: T[], search: string, archived: boolean): T[] {
  const query = search.trim().toLowerCase();
  return chats.filter(chat => Boolean(chat.archived) === archived && (chat.name || chat.task || '').toLowerCase().includes(query))
    .sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
}

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_DRAFT = 10;

const TEXT_MIMES = new Set([
  'text/plain',
  'text/markdown',
  'application/json',
  'text/csv',
  'text/typescript',
  'text/javascript',
  'text/yaml',
  'application/x-yaml',
]);

export function attachmentKind(mimeType: string): 'image' | 'pdf' | 'text' | 'unsupported' {
  const normalized = mimeType.split(';', 1)[0]!.trim().toLowerCase();
  if (normalized === 'image/png' || normalized === 'image/jpeg' || normalized === 'image/webp' || normalized === 'image/gif') {
    return 'image';
  }
  if (normalized === 'application/pdf') {
    return 'pdf';
  }
  if (TEXT_MIMES.has(normalized)) {
    return 'text';
  }
  return 'unsupported';
}

export function inferAttachmentMime(file: Pick<File, 'name' | 'type'>): string {
  if (file.type && file.type.trim()) {
    return file.type.split(';', 1)[0]!.trim().toLowerCase();
  }
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) { return 'text/markdown'; }
  if (lower.endsWith('.txt') || lower.endsWith('.log')) { return 'text/plain'; }
  if (lower.endsWith('.json')) { return 'application/json'; }
  if (lower.endsWith('.csv')) { return 'text/csv'; }
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) { return 'text/typescript'; }
  if (lower.endsWith('.js') || lower.endsWith('.jsx') || lower.endsWith('.mjs')) { return 'text/javascript'; }
  if (lower.endsWith('.yaml') || lower.endsWith('.yml')) { return 'text/yaml'; }
  if (lower.endsWith('.pdf')) { return 'application/pdf'; }
  if (lower.endsWith('.png')) { return 'image/png'; }
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) { return 'image/jpeg'; }
  if (lower.endsWith('.webp')) { return 'image/webp'; }
  if (lower.endsWith('.gif')) { return 'image/gif'; }
  return '';
}

export interface DraftAttachment {
  id: string;
  attachmentId?: string;
  name: string;
  mimeType: string;
  kind: 'image' | 'pdf' | 'text';
  sizeBytes: number;
  sha256?: string;
  previewUrl?: string;
  uploading?: boolean;
  error?: string;
}

export interface ChatDraft {
  text: string;
  attachments: DraftAttachment[];
  contextRefs?: AgentContextRef[];
}

const drafts = new Map<string, ChatDraft>();

export function readDraft(key: string): ChatDraft {
  const existing = drafts.get(key);
  if (existing) { return existing; }
  let text = '';
  try { text = sessionStorage.getItem(key) ?? ''; } catch { /* Storage may be unavailable. */ }
  return { text, attachments: [], contextRefs: [] };
}

export function writeDraft(key: string, draft: ChatDraft): void {
  drafts.set(key, draft);
  try {
    if (draft.text) { sessionStorage.setItem(key, draft.text); }
    else { sessionStorage.removeItem(key); }
  } catch { /* Keep the in-memory draft. */ }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) { return '0 B'; }
  if (bytes < 1024) { return `${bytes} B`; }
  if (bytes < 1024 * 1024) { return `${(bytes / 1024).toFixed(1)} KB`; }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function fileToBase64(file: File, kind: 'image' | 'pdf' | 'text'): Promise<{ contentBase64: string; previewUrl?: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? '');
      const commaIdx = result.indexOf(',');
      const contentBase64 = commaIdx >= 0 ? result.slice(commaIdx + 1) : result;
      resolve({
        contentBase64,
        previewUrl: kind === 'image' ? result : undefined,
      });
    };
    reader.onerror = () => reject(new Error('Could not read attachment'));
    reader.readAsDataURL(file);
  });
}
