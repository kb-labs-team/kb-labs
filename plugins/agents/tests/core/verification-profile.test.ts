import { describe, expect, it, vi } from 'vitest';
import type { VerificationProfile, VerificationRequest } from '../../src/core/tools/verification-profile.js';
import type { ToolPack } from '../../src/contracts/tool-pack.js';

describe('verification-profile contracts', () => {
  it('supports opening and closing a VerificationProfile through VerificationRequest', async () => {
    const close = vi.fn(async () => undefined);
    const pack: ToolPack = {
      name: 'verify-pack',
      tools: [],
    };
    const profile: VerificationProfile = {
      name: 'go-focused',
      isolated: true,
      changedOnly: true,
      instructions: 'Run verify_go alone with {}.',
      pack,
      close,
    };
    const request: VerificationRequest = {
      selection: 'go-focused',
      open: vi.fn(async (_root, _selection, _signal) => profile),
    };

    const controller = new AbortController();
    const opened = await request.open('/tmp/repo', request.selection, controller.signal);

    expect(opened.name).toBe('go-focused');
    expect(opened.isolated).toBe(true);
    expect(opened.changedOnly).toBe(true);
    expect(opened.pack).toBe(pack);
    expect(opened.instructions).toBe('Run verify_go alone with {}.');

    await opened.close();
    expect(close).toHaveBeenCalledTimes(1);
    expect(request.open).toHaveBeenCalledWith('/tmp/repo', 'go-focused', controller.signal);
  });
});
