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

export function attachmentKind(mimeType: string): 'text' | 'image' | 'unsupported' {
  if (mimeType === 'text/plain' || mimeType === 'text/markdown') { return 'text'; }
  if (['image/png', 'image/jpeg', 'image/webp'].includes(mimeType)) { return 'image'; }
  return 'unsupported';
}

export interface DraftAttachment {
  id: string;
  name: string;
  mimeType: string;
  dataUrl: string;
}

export interface ChatDraft {
  text: string;
  attachments: DraftAttachment[];
}

const drafts = new Map<string, ChatDraft>();

export function readDraft(key: string): ChatDraft {
  const existing = drafts.get(key);
  if (existing) { return existing; }
  let text = '';
  try { text = sessionStorage.getItem(key) ?? ''; } catch { /* Storage may be unavailable. */ }
  return { text, attachments: [] };
}

export function writeDraft(key: string, draft: ChatDraft): void {
  drafts.set(key, draft);
  try {
    if (draft.text) { sessionStorage.setItem(key, draft.text); }
    else { sessionStorage.removeItem(key); }
  } catch { /* Keep the in-memory draft. */ }
}

export function readAttachment(file: File): Promise<DraftAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ id: crypto.randomUUID(), name: file.name, mimeType: file.type, dataUrl: String(reader.result) });
    reader.onerror = () => reject(new Error('Could not read attachment'));
    reader.readAsDataURL(file);
  });
}
