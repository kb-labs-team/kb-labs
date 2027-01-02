/**
 * Real-filesystem unit & security tests for `attachment-store.ts` (`S-509.1`).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PluginError, toErrorEnvelope, type PluginContextV3 } from '@kb-labs/sdk';
import { mockLogger } from '@kb-labs/sdk/testing';
import { afterEach, describe, expect, it } from 'vitest';
import {
  deleteAttachment,
  normalizeDeclaredMime,
  readAttachment,
  resolveAttachmentCallerScope,
  sanitizeAttachmentFilename,
  saveAttachment,
  validateAttachmentsForCaller,
} from './attachment-store.js';

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const temps: string[] = [];

function makeDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-m4-att-store-'));
  temps.push(dir);
  return dir;
}

function makeCtx(cwd: string, opts: { secured?: boolean; userId?: string } = {}): PluginContextV3 {
  return {
    cwd,
    host: 'rest',
    tenantId: 'tenant-a',
    projectId: 'proj-a',
    hostContext: opts.secured
      ? { securedMode: true, authContext: { source: 'browser-session', userId: opts.userId ?? 'usr_a' } }
      : undefined,
    caller: opts.secured
      ? {
          authenticated: true,
          userId: opts.userId ?? 'usr_a',
          permissions: ['plugin:@kb-labs/agents:run'],
          hasPermission: (p: string) => p === 'plugin:@kb-labs/agents:run',
        }
      : undefined,
    platform: { logger: mockLogger() },
    runtime: {},
  } as unknown as PluginContextV3;
}

afterEach(() => {
  while (temps.length > 0) {
    rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('attachment-store (S-509.1)', () => {
  // case: S-509.1
  it('sanitizes filenames and rejects path traversal, control chars, and active markup MIME types', () => {
    expect(sanitizeAttachmentFilename(' report.png ')).toBe('report.png');
    for (const bad of ['../secret.png', 'a/b.png', 'a\\b.png', 'bad\x00name.png', 'bad\nname.png', 'a'.repeat(201)]) {
      expect(() => sanitizeAttachmentFilename(bad)).toThrow(PluginError);
    }
    expect(normalizeDeclaredMime('image/png; charset=binary')).toBe('image/png');
    for (const blocked of ['image/svg+xml', 'text/html', 'application/xhtml+xml', 'text/xml']) {
      let caught: unknown;
      try { normalizeDeclaredMime(blocked); } catch (err) { caught = err; }
      expect(caught).toBeInstanceOf(PluginError);
      expect(toErrorEnvelope(caught).code).toBe('KB_RUNTIME_INPUT_INVALID');
    }
  });

  // case: S-509.1
  it('saves, reads, validates ACL ownership, and deletes binary PNG attachments on disk', async () => {
    const cwd = makeDir();
    const ownerScope = resolveAttachmentCallerScope(makeCtx(cwd, { secured: true, userId: 'usr_a' }));
    const otherScope = resolveAttachmentCallerScope(makeCtx(cwd, { secured: true, userId: 'usr_b' }));

    const saved = await saveAttachment(
      cwd,
      { name: 'tiny.png', mimeType: 'image/png', contentBase64: TINY_PNG.toString('base64') },
      ownerScope,
    );
    expect(saved.kind).toBe('image');

    const loaded = await readAttachment(cwd, saved.id, ownerScope);
    expect(loaded.meta.id).toBe(saved.id);
    expect(loaded.data.equals(TINY_PNG)).toBe(true);

    await expect(validateAttachmentsForCaller(cwd, [saved.id], undefined, otherScope)).rejects.toSatisfy(
      (err: unknown) => err instanceof PluginError && err.statusCode === 403 && toErrorEnvelope(err).code === 'KB_AUTH_FORBIDDEN',
    );
    await expect(validateAttachmentsForCaller(cwd, [saved.id], undefined, ownerScope)).resolves.toBeUndefined();

    await deleteAttachment(cwd, saved.id, ownerScope);
    await expect(readAttachment(cwd, saved.id, ownerScope)).rejects.toSatisfy(
      (err: unknown) => err instanceof PluginError && err.statusCode === 404,
    );
  });
});
