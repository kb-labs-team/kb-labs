/**
 * Out-of-band attachment store (`S-509.1`).
 *
 * Stores binary payloads outside `turns.json`/`events.ndjson` under
 * `<cwd>/.kb/agents/attachments/<id>.bin` + `<id>.meta.json`, enforcing:
 * - strict ID grammar (`att_<24hex>`)
 * - strict MIME allowlist + real magic-byte verification (no SVG, no HTML, no XML active markup)
 * - sanitized filenames (no path separators, traversal, or control chars)
 * - 5 MB payload ceiling
 * - `(tenantId, projectId, ownerUserId)` ACL isolation on read/delete/bind (fails closed in secured mode)
 * - cascade deletion when a session is deleted
 */

import { createHash, randomBytes } from 'node:crypto';
import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { PluginError, type PluginContextV3 } from '@kb-labs/sdk';
import { redactSecrets } from '../backends/redactor.js';
import type { TurnAttachmentRef } from '../contracts/index.js';
import { isSecuredMode, resolveCallerUserId } from './handlers/operator-gate.js';

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENTS_PER_RUN = 10;
export const MAX_TEXT_ATTACHMENT_PROMPT_CHARS = 32 * 1024;

const ATTACHMENT_ID_RE = /^att_[a-f0-9]{24}$/;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const ACTIVE_MARKUP_RE = /(?:<svg\b|<!doctype\s+(?:html|svg)\b|<html\b|<script\b|<iframe\b|<object\b|<embed\b|http:\/\/www\.w3\.org\/2000\/svg)/i;

const IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const PDF_MIME = 'application/pdf';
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

export interface StoredAttachmentMeta extends TurnAttachmentRef {
  tenantId: string;
  projectId: string;
  ownerUserId?: string;
  sessionId?: string;
  createdAt: string;
}

export interface AttachmentCallerScope {
  tenantId: string;
  projectId: string;
  ownerUserId?: string;
  isAdmin: boolean;
  securedMode: boolean;
}

export function resolveAttachmentCallerScope(ctx: PluginContextV3): AttachmentCallerScope {
  const securedMode = isSecuredMode(ctx);
  const caller = ctx.caller;
  const isAdmin = !securedMode
    || Boolean(
      caller
      && caller.authenticated !== false
      && typeof caller.hasPermission === 'function'
      && (caller.hasPermission('plugins:write') || caller.hasPermission('*')),
    );
  const rawOwner = resolveCallerUserId(ctx);
  return {
    tenantId: ctx.tenantId ?? 'local',
    projectId: ctx.projectId ?? ctx.cwd,
    ownerUserId: rawOwner ? rawOwner : undefined,
    isAdmin,
    securedMode,
  };
}

export function isValidAttachmentId(id: unknown): id is string {
  return typeof id === 'string' && ATTACHMENT_ID_RE.test(id);
}

export function attachmentsDir(root: string): string {
  return path.join(path.resolve(root), '.kb', 'agents', 'attachments');
}

function metaPath(root: string, id: string): string {
  return path.join(attachmentsDir(root), `${id}.meta.json`);
}

function binPath(root: string, id: string): string {
  return path.join(attachmentsDir(root), `${id}.bin`);
}

export function sanitizeAttachmentFilename(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new PluginError('Attachment filename is required.', 'KB_RUNTIME_INPUT_INVALID', { field: 'name' });
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 200) {
    throw new PluginError('Attachment filename must be 1–200 characters.', 'KB_RUNTIME_INPUT_INVALID', { field: 'name' });
  }
  if (trimmed.includes('\0') || trimmed.includes('/') || trimmed.includes('\\') || trimmed === '.' || trimmed === '..' || trimmed.includes('..')) {
    throw new PluginError('Attachment filename contains forbidden path characters.', 'KB_RUNTIME_INPUT_INVALID', { field: 'name' });
  }
  if (Array.from(trimmed).some((ch) => { const c = ch.charCodeAt(0); return c < 0x20 || c === 0x7f; })) {
    throw new PluginError('Attachment filename contains control characters.', 'KB_RUNTIME_INPUT_INVALID', { field: 'name' });
  }
  return trimmed;
}

export function normalizeDeclaredMime(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new PluginError('Attachment MIME type is required.', 'KB_RUNTIME_INPUT_INVALID', { field: 'mimeType' });
  }
  const base = raw.split(';', 1)[0]!.trim().toLowerCase();
  if (!base) {
    throw new PluginError('Attachment MIME type is required.', 'KB_RUNTIME_INPUT_INVALID', { field: 'mimeType' });
  }
  if (
    base === 'image/svg+xml'
    || base === 'text/html'
    || base === 'application/xhtml+xml'
    || base === 'text/xml'
    || base === 'application/xml'
  ) {
    throw new PluginError(`Unsupported attachment MIME type "${base}".`, 'KB_RUNTIME_INPUT_INVALID', { field: 'mimeType' });
  }
  if (!IMAGE_MIMES.has(base) && base !== PDF_MIME && !TEXT_MIMES.has(base)) {
    throw new PluginError(`Unsupported attachment MIME type "${base}".`, 'KB_RUNTIME_INPUT_INVALID', { field: 'mimeType' });
  }
  return base;
}

export function verifyAttachmentMagicBytes(mimeType: string, buf: Buffer): 'image' | 'pdf' | 'text' {
  if (buf.length === 0) {
    throw new PluginError('Attachment payload must not be empty.', 'KB_RUNTIME_INPUT_INVALID', { field: 'contentBase64' });
  }
  if (buf.length > MAX_ATTACHMENT_BYTES) {
    throw new PluginError(
      `Attachment exceeds maximum allowed size of ${MAX_ATTACHMENT_BYTES} bytes.`,
      'KB_RUNTIME_INPUT_INVALID',
      { field: 'contentBase64' },
    );
  }
  if (mimeType === 'image/png') {
    const ok = buf.length >= 8
      && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
    if (!ok) {
      throw new PluginError('File content does not match image/png signature.', 'KB_RUNTIME_INPUT_INVALID', { field: 'mimeType' });
    }
    return 'image';
  }
  if (mimeType === 'image/jpeg') {
    const ok = buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
    if (!ok) {
      throw new PluginError('File content does not match image/jpeg signature.', 'KB_RUNTIME_INPUT_INVALID', { field: 'mimeType' });
    }
    return 'image';
  }
  if (mimeType === 'image/gif') {
    const sig = buf.length >= 6 ? buf.subarray(0, 6).toString('ascii') : '';
    if (sig !== 'GIF87a' && sig !== 'GIF89a') {
      throw new PluginError('File content does not match image/gif signature.', 'KB_RUNTIME_INPUT_INVALID', { field: 'mimeType' });
    }
    return 'image';
  }
  if (mimeType === 'image/webp') {
    const ok = buf.length >= 12
      && buf.subarray(0, 4).toString('ascii') === 'RIFF'
      && buf.subarray(8, 12).toString('ascii') === 'WEBP';
    if (!ok) {
      throw new PluginError('File content does not match image/webp signature.', 'KB_RUNTIME_INPUT_INVALID', { field: 'mimeType' });
    }
    return 'image';
  }
  if (mimeType === PDF_MIME) {
    const ok = buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-';
    if (!ok) {
      throw new PluginError('File content does not match application/pdf signature.', 'KB_RUNTIME_INPUT_INVALID', { field: 'mimeType' });
    }
    return 'pdf';
  }
  // Text allowlist: reject binary null bytes and any active HTML/SVG/script markup anywhere in the text.
  if (buf.includes(0x00)) {
    throw new PluginError('Text attachment must not contain binary null bytes.', 'KB_RUNTIME_INPUT_INVALID', { field: 'contentBase64' });
  }
  const textContent = buf.toString('utf8');
  if (ACTIVE_MARKUP_RE.test(textContent)) {
    throw new PluginError('Active HTML/SVG markup is not permitted in text attachments.', 'KB_RUNTIME_INPUT_INVALID', { field: 'mimeType' });
  }
  return 'text';
}

export function decodeBase64Payload(raw: unknown): Buffer {
  if (typeof raw !== 'string') {
    throw new PluginError('Attachment contentBase64 is required.', 'KB_RUNTIME_INPUT_INVALID', { field: 'contentBase64' });
  }
  const cleaned = raw.replace(/\s+/g, '');
  if (!cleaned || !BASE64_RE.test(cleaned)) {
    throw new PluginError('Attachment contentBase64 must be valid base64.', 'KB_RUNTIME_INPUT_INVALID', { field: 'contentBase64' });
  }
  const estimatedBytes = Math.floor((cleaned.length * 3) / 4);
  if (estimatedBytes > MAX_ATTACHMENT_BYTES + 4) {
    throw new PluginError(
      `Attachment exceeds maximum allowed size of ${MAX_ATTACHMENT_BYTES} bytes.`,
      'KB_RUNTIME_INPUT_INVALID',
      { field: 'contentBase64' },
    );
  }
  return Buffer.from(cleaned, 'base64');
}

function assertAttachmentAccess(meta: StoredAttachmentMeta, scope: AttachmentCallerScope): void {
  if (meta.tenantId !== scope.tenantId || meta.projectId !== scope.projectId) {
    throw new PluginError('Forbidden attachment access.', 'KB_AUTH_FORBIDDEN', { permission: 'attachment:read' });
  }
  if (scope.securedMode && !scope.isAdmin) {
    if (!scope.ownerUserId || !meta.ownerUserId || meta.ownerUserId !== scope.ownerUserId) {
      throw new PluginError('Forbidden attachment access.', 'KB_AUTH_FORBIDDEN', { permission: 'attachment:read' });
    }
  }
}

export function toAttachmentRef(meta: StoredAttachmentMeta): TurnAttachmentRef {
  return {
    id: meta.id,
    name: meta.name,
    mimeType: meta.mimeType,
    kind: meta.kind,
    sizeBytes: meta.sizeBytes,
    sha256: meta.sha256,
  };
}

export async function saveAttachment(
  root: string,
  input: { name: unknown; mimeType: unknown; contentBase64: unknown; sessionId?: string },
  scope: AttachmentCallerScope,
): Promise<StoredAttachmentMeta> {
  if (scope.securedMode && !scope.isAdmin && !scope.ownerUserId) {
    throw new PluginError(
      'Authenticated owner identity is required to upload attachments in secured mode.',
      'KB_AUTH_FORBIDDEN',
      { permission: 'plugin:@kb-labs/agents:run' },
    );
  }
  const name = sanitizeAttachmentFilename(input.name);
  const mimeType = normalizeDeclaredMime(input.mimeType);
  const buf = decodeBase64Payload(input.contentBase64);
  const kind = verifyAttachmentMagicBytes(mimeType, buf);
  const id = `att_${randomBytes(12).toString('hex')}`;
  const sha256 = createHash('sha256').update(buf).digest('hex');

  const dir = attachmentsDir(root);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const meta: StoredAttachmentMeta = {
    id,
    name,
    mimeType,
    kind,
    sizeBytes: buf.length,
    sha256,
    tenantId: scope.tenantId,
    projectId: scope.projectId,
    ...(scope.ownerUserId ? { ownerUserId: scope.ownerUserId } : {}),
    ...(input.sessionId ? { sessionId: input.sessionId } : {}),
    createdAt: new Date().toISOString(),
  };

  const bPath = binPath(root, id);
  const mPath = metaPath(root, id);
  const bTmp = `${bPath}.${randomBytes(4).toString('hex')}.tmp`;
  const mTmp = `${mPath}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    await fs.writeFile(bTmp, buf, { mode: 0o600 });
    await fs.rename(bTmp, bPath);
    await fs.writeFile(mTmp, JSON.stringify(meta, null, 2), { mode: 0o600 });
    await fs.rename(mTmp, mPath);
  } catch (err) {
    await fs.rm(bTmp, { force: true }).catch(() => undefined);
    await fs.rm(mTmp, { force: true }).catch(() => undefined);
    await fs.rm(bPath, { force: true }).catch(() => undefined);
    await fs.rm(mPath, { force: true }).catch(() => undefined);
    throw err;
  }
  return meta;
}

async function readMetaRaw(root: string, id: string): Promise<StoredAttachmentMeta | null> {
  if (!isValidAttachmentId(id)) {
    throw new PluginError('Invalid attachment ID.', 'KB_RUNTIME_INPUT_INVALID', { field: 'attachmentId' });
  }
  const mPath = metaPath(root, id);
  try {
    const flags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
    const handle = await fs.open(mPath, flags);
    try {
      const raw = await handle.readFile('utf8');
      return JSON.parse(raw) as StoredAttachmentMeta;
    } finally {
      await handle.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw err;
  }
}

export async function readAttachment(
  root: string,
  id: string,
  scope: AttachmentCallerScope,
): Promise<{ meta: StoredAttachmentMeta; data: Buffer }> {
  const meta = await readMetaRaw(root, id);
  if (!meta) {
    throw new PluginError('Attachment not found.', 'KB_RUNTIME_RESOURCE_NOT_FOUND');
  }
  assertAttachmentAccess(meta, scope);
  const bPath = binPath(root, id);
  const flags = fsConstants.O_RDONLY | (typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0);
  const handle = await fs.open(bPath, flags);
  try {
    const data = await handle.readFile();
    return { meta, data };
  } finally {
    await handle.close();
  }
}

export async function deleteAttachment(
  root: string,
  id: string,
  scope: AttachmentCallerScope,
): Promise<void> {
  const meta = await readMetaRaw(root, id);
  if (!meta) {
    throw new PluginError('Attachment not found.', 'KB_RUNTIME_RESOURCE_NOT_FOUND');
  }
  assertAttachmentAccess(meta, scope);
  await Promise.all([
    fs.rm(binPath(root, id), { force: true }),
    fs.rm(metaPath(root, id), { force: true }),
  ]);
}

/**
 * Non-mutating preflight validation for `attachmentIds` before creating sessions,
 * worktrees, or truncating turns (`S-509.1`, `S-509.3`).
 */
export async function validateAttachmentsForCaller(
  root: string,
  attachmentIds: string[],
  expectedSessionId: string | undefined,
  scope: AttachmentCallerScope,
): Promise<void> {
  if (!Array.isArray(attachmentIds)) {
    throw new PluginError('attachmentIds must be an array.', 'KB_RUNTIME_INPUT_INVALID', { field: 'attachmentIds' });
  }
  if (attachmentIds.length > MAX_ATTACHMENTS_PER_RUN) {
    throw new PluginError(
      `At most ${MAX_ATTACHMENTS_PER_RUN} attachments may be attached per turn.`,
      'KB_RUNTIME_INPUT_INVALID',
      { field: 'attachmentIds' },
    );
  }
  const seen = new Set<string>();
  for (const rawId of attachmentIds) {
    if (!isValidAttachmentId(rawId)) {
      throw new PluginError('Invalid attachment ID.', 'KB_RUNTIME_INPUT_INVALID', { field: 'attachmentIds' });
    }
    if (seen.has(rawId)) {
      continue;
    }
    seen.add(rawId);
    const meta = await readMetaRaw(root, rawId);
    if (!meta) {
      throw new PluginError('Attachment not found.', 'KB_RUNTIME_RESOURCE_NOT_FOUND');
    }
    assertAttachmentAccess(meta, scope);
    if (meta.sessionId && (!expectedSessionId || meta.sessionId !== expectedSessionId)) {
      throw new PluginError(
        'Attachment is already bound to a different session.',
        'KB_AUTH_FORBIDDEN',
        { permission: 'attachment:bind' },
      );
    }
  }
}

export interface BoundAttachmentResult {
  refs: TurnAttachmentRef[];
  promptBlock: string;
}

/**
 * Validate ownership & session binding for `attachmentIds`, persist `sessionId`,
 * and build a bounded, secret-redacted prompt block WITHOUT leaking host paths.
 */
export async function bindAttachmentsToSession(
  root: string,
  attachmentIds: string[],
  sessionId: string,
  scope: AttachmentCallerScope,
): Promise<BoundAttachmentResult> {
  await validateAttachmentsForCaller(root, attachmentIds, sessionId, scope);

  const seen = new Set<string>();
  const refs: TurnAttachmentRef[] = [];
  const promptParts: string[] = [];

  for (const rawId of attachmentIds) {
    if (seen.has(rawId)) {
      continue;
    }
    seen.add(rawId);

    const { meta, data } = await readAttachment(root, rawId, scope);
    if (meta.sessionId !== sessionId) {
      const updated: StoredAttachmentMeta = { ...meta, sessionId };
      const mPath = metaPath(root, rawId);
      const mTmp = `${mPath}.${randomBytes(4).toString('hex')}.tmp`;
      await fs.writeFile(mTmp, JSON.stringify(updated, null, 2), { mode: 0o600 });
      await fs.rename(mTmp, mPath);
    }

    refs.push(toAttachmentRef(meta));
    if (meta.kind === 'text') {
      const text = redactSecrets(data.toString('utf8'));
      const truncated = text.length > MAX_TEXT_ATTACHMENT_PROMPT_CHARS;
      const slice = truncated ? text.slice(0, MAX_TEXT_ATTACHMENT_PROMPT_CHARS) : text;
      promptParts.push(
        `Attachment (${meta.id}, ${meta.name}, ${meta.mimeType}, ${meta.sizeBytes} bytes${truncated ? ', truncated' : ''}):\n${slice}`,
      );
    } else {
      promptParts.push(
        `Attachment (${meta.id}, ${meta.name}, ${meta.mimeType}, ${meta.sizeBytes} bytes, sha256=${meta.sha256}): stored out-of-band; retrieve via attachment API GET /v1/plugins/agents/attachments/${meta.id}`,
      );
    }
  }

  return {
    refs,
    promptBlock: promptParts.join('\n\n'),
  };
}

/**
 * Cascade-delete all attachments bound to `sessionId` when the session is deleted.
 */
export async function deleteSessionAttachments(root: string, sessionId: string): Promise<number> {
  const dir = attachmentsDir(root);
  let entries: string[];
  try {
    entries = await fs.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return 0;
    }
    throw err;
  }

  let deleted = 0;
  for (const entry of entries) {
    if (!entry.endsWith('.meta.json')) {
      continue;
    }
    const id = entry.slice(0, -'.meta.json'.length);
    if (!isValidAttachmentId(id)) {
      continue;
    }
    try {
      const meta = JSON.parse(await fs.readFile(path.join(dir, entry), 'utf8')) as StoredAttachmentMeta;
      if (meta.sessionId === sessionId) {
        await Promise.all([
          fs.rm(binPath(root, id), { force: true }),
          fs.rm(metaPath(root, id), { force: true }),
        ]);
        deleted++;
      }
    } catch {
      // Ignore unreadable or concurrently deleted metadata entries.
    }
  }
  return deleted;
}
