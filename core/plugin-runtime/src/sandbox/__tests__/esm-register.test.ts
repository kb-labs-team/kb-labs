import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { registerEsmSandbox } from '../esm-register.js';

describe('esm-register', () => {
  const nonexistentHooksUrl = pathToFileURL('/nonexistent-kb-esm-loader-hook.mjs').href;
  const pluginRootUrl = pathToFileURL('/tmp/kb-esm-register-test').href;

  it('returns inactive handle in compat mode when failClosed is false and hooks fail to load', async () => {
    const handle = await registerEsmSandbox({
      pluginRootUrl,
      permissions: {},
      mode: 'compat',
      failClosed: false,
      hooksUrl: nonexistentHooksUrl,
    });

    expect(handle.active).toBe(false);
    expect(handle.reason).toBe('register-failed');
    expect(handle.mode).toBe('compat');
    await expect(handle.deactivate()).resolves.toBeUndefined();
  });

  it('fails closed with PERMISSION_DENIED in enforce mode when hooks fail to load', async () => {
    await expect(
      registerEsmSandbox({
        pluginRootUrl,
        permissions: {},
        mode: 'enforce',
        hooksUrl: nonexistentHooksUrl,
      }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});
