/**
 * Real-filesystem & secured-ACL integration tests for out-of-band attachments (`S-509.1`).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginError, toErrorEnvelope, type PluginContextV3 } from '@kb-labs/sdk';
import { createInMemoryDocumentDatabase, mockLogger } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import { createProjectSessionManager } from '../../core/index.js';
import {
  MAX_ATTACHMENT_BYTES,
  attachmentsDir,
  bindAttachmentsToSession,
  resolveAttachmentCallerScope,
} from '../attachment-store.js';
import { SessionControls } from '../session-controls.js';
import {
  deleteAttachmentHandler,
  getAttachmentHandler,
  uploadAttachmentHandler,
} from './attachments-handler.js';
import { deleteAgentSession } from './delete-session-handler.js';

const temps: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-m4-att-'));
  temps.push(dir);
  return dir;
}

function makeCtx(cwd: string, options: {
  secured?: boolean;
  userId?: string;
  permissions?: string[];
  db?: ReturnType<typeof createInMemoryDocumentDatabase>;
} = {}): PluginContextV3 {
  const perms = new Set(options.permissions ?? ['plugin:@kb-labs/agents:run', 'plugin:@kb-labs/agents:read', 'plugin:@kb-labs/agents:sessions-delete']);
  return {
    cwd,
    host: 'rest',
    tenantId: 'tenant-a',
    projectId: 'proj-a',
    hostContext: options.secured
      ? { securedMode: true, authContext: { source: 'browser-session', userId: options.userId ?? 'usr_owner' } }
      : undefined,
    caller: options.secured
      ? {
          authenticated: true,
          userId: options.userId ?? 'usr_owner',
          permissions: [...perms],
          hasPermission: (p: string) => perms.has('*') || perms.has(p),
        }
      : undefined,
    platform: {
      logger: mockLogger(),
      documentDatabase: options.db,
    },
    runtime: {},
  } as unknown as PluginContextV3;
}

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const VALID_JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const VALID_GIF = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary');
const VALID_WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]);
const VALID_PDF = Buffer.from('%PDF-1.7\n1 0 obj<<>>endobj\n', 'utf8');
const VALID_TEXT = Buffer.from('Hello out-of-band attachment!\n', 'utf8');

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('attachments-handler (S-509.1)', () => {
  it('uploads valid PNG/JPEG/WebP/GIF/PDF/text attachments and rejects SVG, HTML, spoofed magic, traversal, empty, and oversize payloads', async () => {
    const cwd = makeDir();
    const ctx = makeCtx(cwd);

    for (const sample of [
      { name: 'shot.png', mimeType: 'image/png', buf: VALID_PNG, kind: 'image' },
      { name: 'photo.jpg', mimeType: 'image/jpeg', buf: VALID_JPEG, kind: 'image' },
      { name: 'anim.gif', mimeType: 'image/gif', buf: VALID_GIF, kind: 'image' },
      { name: 'pic.webp', mimeType: 'image/webp', buf: VALID_WEBP, kind: 'image' },
      { name: 'spec.pdf', mimeType: 'application/pdf', buf: VALID_PDF, kind: 'pdf' },
      { name: 'notes.md', mimeType: 'text/markdown', buf: VALID_TEXT, kind: 'text' },
    ]) {
      const res = await uploadAttachmentHandler.execute(ctx, {
        body: { name: sample.name, mimeType: sample.mimeType, contentBase64: sample.buf.toString('base64') },
      });
      expect(res.attachment.id).toMatch(/^att_[a-f0-9]{24}$/);
      expect(res.attachment.kind).toBe(sample.kind);
      expect(res.attachment.mimeType).toBe(sample.mimeType);
      expect(res.attachment.sizeBytes).toBe(sample.buf.length);
      expect(existsSync(join(attachmentsDir(cwd), `${res.attachment.id}.bin`))).toBe(true);
      expect(existsSync(join(attachmentsDir(cwd), `${res.attachment.id}.meta.json`))).toBe(true);
    }

    // Reject SVG
    await expect(
      uploadAttachmentHandler.execute(ctx, {
        body: {
          name: 'evil.svg',
          mimeType: 'image/svg+xml',
          contentBase64: Buffer.from('<svg onload="alert(1)"/>').toString('base64'),
        },
      }),
    ).rejects.toThrow(/Unsupported attachment MIME type/i);

    // Reject HTML disguised as text/plain
    await expect(
      uploadAttachmentHandler.execute(ctx, {
        body: {
          name: 'evil.txt',
          mimeType: 'text/plain',
          contentBase64: Buffer.from('<!doctype html><script>alert(1)</script>').toString('base64'),
        },
      }),
    ).rejects.toThrow(/Active HTML\/SVG/i);

    // Reject spoofed magic bytes (text bytes declared as image/png)
    await expect(
      uploadAttachmentHandler.execute(ctx, {
        body: {
          name: 'fake.png',
          mimeType: 'image/png',
          contentBase64: Buffer.from('not a real png file').toString('base64'),
        },
      }),
    ).rejects.toThrow(/image\/png signature/i);

    // Reject path-traversal filename
    await expect(
      uploadAttachmentHandler.execute(ctx, {
        body: {
          name: '../escape.txt',
          mimeType: 'text/plain',
          contentBase64: VALID_TEXT.toString('base64'),
        },
      }),
    ).rejects.toThrow(/forbidden path characters/i);

    // Reject empty payload
    await expect(
      uploadAttachmentHandler.execute(ctx, {
        body: { name: 'empty.txt', mimeType: 'text/plain', contentBase64: '' },
      }),
    ).rejects.toThrow(/valid base64|must not be empty/i);

    // Reject XML/SVG/HTML active markup variants (`<?xml?><svg>`, comments, `<script>`, `<iframe>`).
    for (const bad of [
      { name: 'evil.xml', mimeType: 'application/xml', body: '<?xml version="1.0"?><svg></svg>' },
      { name: 'bypass.txt', mimeType: 'text/plain', body: '<?xml version="1.0"?><svg onload="alert(1)"/>' },
      { name: 'comment.md', mimeType: 'text/markdown', body: '<!-- benign --><script>alert(1)</script>' },
      { name: 'iframe.txt', mimeType: 'text/plain', body: 'notes <iframe src="javascript:1"></iframe>' },
    ]) {
      await expect(
        uploadAttachmentHandler.execute(ctx, {
          body: { name: bad.name, mimeType: bad.mimeType, contentBase64: Buffer.from(bad.body).toString('base64') },
        }),
      ).rejects.toSatisfy((err: unknown) => {
        const env = toErrorEnvelope(err);
        return err instanceof PluginError && err.statusCode === 400 && env.code === 'KB_RUNTIME_INPUT_INVALID';
      });
    }

    // Reject oversize payload (> 5 MB) with canonical HTTP 400 (NEVER 500 KB_PLUGIN_CONTRACT_VIOLATION).
    const big = Buffer.alloc(MAX_ATTACHMENT_BYTES + 16, 0x41);
    await expect(
      uploadAttachmentHandler.execute(ctx, {
        body: { name: 'big.txt', mimeType: 'text/plain', contentBase64: big.toString('base64') },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const env = toErrorEnvelope(err);
      return err instanceof PluginError && err.statusCode === 400 && env.code === 'KB_RUNTIME_INPUT_INVALID';
    });

    // Reject upload bound to another user's sessionId in secured mode (403).
    const securedOwner = makeCtx(cwd, { secured: true, userId: 'usr_owner' });
    const securedOther = makeCtx(cwd, { secured: true, userId: 'usr_other' });
    const sOwner = await createProjectSessionManager(securedOwner).createSession({ mode: 'execute', task: 'Mine', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(cwd, sOwner.id, { ownerUserId: 'usr_owner', origin: { kind: 'studio' } });
    await expect(
      uploadAttachmentHandler.execute(securedOther, {
        body: { name: 'ok.txt', mimeType: 'text/plain', contentBase64: VALID_TEXT.toString('base64'), sessionId: sOwner.id },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PluginError && err.statusCode === 403 && toErrorEnvelope(err).code === 'KB_AUTH_FORBIDDEN');

    // Reject unowned upload in secured mode when caller has no userId (403).
    const anonSecured = makeCtx(cwd, { secured: true, userId: '' });
    await expect(
      uploadAttachmentHandler.execute(anonSecured, {
        body: { name: 'anon.txt', mimeType: 'text/plain', contentBase64: VALID_TEXT.toString('base64') },
      }),
    ).rejects.toSatisfy((err: unknown) => err instanceof PluginError && err.statusCode === 403 && toErrorEnvelope(err).code === 'KB_AUTH_FORBIDDEN');
  });

  it('enforces secured owner ACL isolation, keeps base64 out of turns.json, and cascade-deletes attachments on session delete', async () => {
    const cwd = makeDir();
    const db = createInMemoryDocumentDatabase();
    const ownerCtx = makeCtx(cwd, { secured: true, userId: 'usr_owner', db });
    const otherCtx = makeCtx(cwd, { secured: true, userId: 'usr_other', db });

    const manager = createProjectSessionManager(ownerCtx);
    const session = await manager.createSession({ mode: 'execute', task: 'Attachment test', agentId: 'orchestrator' });
    await SessionControls.saveProvenance(cwd, session.id, { ownerUserId: 'usr_owner', origin: { kind: 'studio' } });

    const uploaded = await uploadAttachmentHandler.execute(ownerCtx, {
      body: { name: 'diagram.png', mimeType: 'image/png', contentBase64: VALID_PNG.toString('base64') },
    });
    const attId = uploaded.attachment.id;

    // Non-owner cannot read or delete attachment in secured mode.
    await expect(getAttachmentHandler.execute(otherCtx, { params: { attachmentId: attId } })).rejects.toThrow(/Forbidden/i);
    await expect(deleteAttachmentHandler.execute(otherCtx, { params: { attachmentId: attId } })).rejects.toThrow(/Forbidden/i);

    // Owner binds attachment to session and persists turn metadata without inline base64 or host paths.
    const bound = await bindAttachmentsToSession(cwd, [attId], session.id, resolveAttachmentCallerScope(ownerCtx));
    expect(bound.refs).toHaveLength(1);
    expect(bound.promptBlock).toContain(attId);
    expect(bound.promptBlock).not.toContain(VALID_PNG.toString('base64'));
    expect(bound.promptBlock).not.toContain(cwd);

    await manager.createUserTurn(session.id, 'Inspect diagram', 'run-att-1', undefined, undefined, {
      attachments: bound.refs,
    });
    const turnsRaw = readFileSync(manager.getTurnsPath(session.id), 'utf8');
    expect(turnsRaw).toContain(attId);
    expect(turnsRaw).not.toContain(VALID_PNG.toString('base64'));

    // Cannot re-bind same attachment to a different session.
    const sessionB = await manager.createSession({ mode: 'execute', task: 'Other chat', agentId: 'orchestrator' });
    await expect(
      bindAttachmentsToSession(cwd, [attId], sessionB.id, resolveAttachmentCallerScope(ownerCtx)),
    ).rejects.toThrow(/different session/i);

    // Deleting session cascade-deletes bound attachment files on disk.
    await deleteAgentSession(ownerCtx, session.id);
    expect(existsSync(join(attachmentsDir(cwd), `${attId}.bin`))).toBe(false);
    expect(existsSync(join(attachmentsDir(cwd), `${attId}.meta.json`))).toBe(false);
  });
});
