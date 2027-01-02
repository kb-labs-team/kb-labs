/**
 * Out-of-band binary/text attachment REST handlers (`S-509.1`).
 */

import { PluginError, defineHandler, rethrowForRest, type PluginContextV3, type RestInput } from '@kb-labs/sdk';
import type {
  GetAttachmentResponse,
  UploadAttachmentRequest,
  UploadAttachmentResponse,
} from '../../contracts/index.js';
import {
  deleteAttachment,
  readAttachment,
  resolveAttachmentCallerScope,
  saveAttachment,
  toAttachmentRef,
} from '../attachment-store.js';
import { assertAgentCapability } from './operator-gate.js';
import { assertSessionAccess } from './session-access.js';
import { validSessionId } from './session-organization-handler.js';

export const uploadAttachmentHandler = defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<UploadAttachmentRequest>,
  ): Promise<UploadAttachmentResponse> {
    try {
      assertAgentCapability(ctx, 'run');
      const body = input.body as Partial<UploadAttachmentRequest> | undefined;
      if (!body || typeof body !== 'object') {
        throw new PluginError('Attachment payload is required.', 'KB_RUNTIME_INPUT_INVALID');
      }

      let sessionId: string | undefined;
      if (body.sessionId !== undefined) {
        sessionId = validSessionId(body.sessionId);
        await assertSessionAccess(ctx, sessionId, {
          capability: 'run',
          allowAutomation: false,
          actionLabel: 'attach files to this session',
        });
      }

      const scope = resolveAttachmentCallerScope(ctx);
      const saved = await saveAttachment(
        ctx.cwd,
        {
          name: body.name,
          mimeType: body.mimeType,
          contentBase64: body.contentBase64,
          sessionId,
        },
        scope,
      );
      return { attachment: toAttachmentRef(saved) };
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export const getAttachmentHandler = defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, unknown, { attachmentId?: string }>,
  ): Promise<GetAttachmentResponse> {
    try {
      assertAgentCapability(ctx, 'read');
      const attachmentId = (input.params as Record<string, string> | undefined)?.attachmentId ?? '';
      const scope = resolveAttachmentCallerScope(ctx);
      const { meta, data } = await readAttachment(ctx.cwd, attachmentId, scope);
      return {
        attachment: {
          ...toAttachmentRef(meta),
          contentBase64: data.toString('base64'),
          ...(meta.sessionId ? { sessionId: meta.sessionId } : {}),
        },
      };
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export const deleteAttachmentHandler = defineHandler({
  async execute(
    ctx: PluginContextV3,
    input: RestInput<unknown, unknown, { attachmentId?: string }>,
  ): Promise<{ deleted: true; attachmentId: string }> {
    try {
      assertAgentCapability(ctx, 'run');
      const attachmentId = (input.params as Record<string, string> | undefined)?.attachmentId ?? '';
      const scope = resolveAttachmentCallerScope(ctx);
      await deleteAttachment(ctx.cwd, attachmentId, scope);
      return { deleted: true, attachmentId };
    } catch (err) {
      rethrowForRest(err);
    }
  },
});

export default uploadAttachmentHandler;
