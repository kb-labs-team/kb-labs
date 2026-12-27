import { MessageChannel } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  initialize,
  resolveModule,
  type EsmViolationTelemetry,
} from '../esm-loader-hooks.js';

function createAckWaiter(port: MessageChannel['port2'], expectedSeq: number) {
  return new Promise<Record<string, unknown>>((resolve) => {
    const onMessage = (message: Record<string, unknown>) => {
      if (message?.type === 'policy-updated' && message?.seq === expectedSeq) {
        port.off('message', onMessage);
        resolve(message);
      }
    };
    port.on('message', onMessage);
  });
}

describe('esm-loader-hooks', () => {
  it('ignores imports outside pluginRootUrl including sibling prefix directories', async () => {
    const { port1, port2 } = new MessageChannel();
    const events: EsmViolationTelemetry[] = [];
    port2.on('message', (msg: EsmViolationTelemetry) => {
      if (msg?.type === 'sandbox:violation') {
        events.push(msg);
      }
    });

    initialize({
      pluginRootUrl: pathToFileURL('/tmp/kb-plugin').href,
      permissions: {},
      mode: 'enforce',
      port: port1,
    });

    const passthrough = async (specifier: string) => ({ url: `resolved:${specifier}` });
    const siblingParent = pathToFileURL('/tmp/kb-plugin-evil/entry.js').href;
    await expect(resolveModule('node:net', { parentURL: siblingParent }, passthrough)).resolves.toEqual({
      url: 'resolved:node:net',
    });
    expect(events).toHaveLength(0);

    port1.close();
    port2.close();
  });

  it('blocks data: and blob: imports and enforces BLOCKED_BUILTINS in compat while warning on node:fs', async () => {
    const { port1, port2 } = new MessageChannel();
    const events: EsmViolationTelemetry[] = [];
    port2.on('message', (msg: EsmViolationTelemetry) => {
      if (msg?.type === 'sandbox:violation') {
        events.push(msg);
      }
    });

    initialize({
      pluginRootUrl: pathToFileURL('/tmp/kb-plugin').href,
      permissions: {},
      mode: 'compat',
      port: port1,
    });

    const passthrough = async (specifier: string) => ({ url: `resolved:${specifier}` });
    const insideParent = pathToFileURL('/tmp/kb-plugin/index.js').href;

    await expect(
      resolveModule('data:text/javascript,export default 1', { parentURL: insideParent }, passthrough),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    await expect(
      resolveModule('blob:https://example.com/123', { parentURL: insideParent }, passthrough),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    await expect(
      resolveModule('node:net', { parentURL: insideParent }, passthrough),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });

    await expect(
      resolveModule('node:fs', { parentURL: insideParent }, passthrough),
    ).resolves.toEqual({ url: 'resolved:node:fs' });

    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    expect(events.some((e) => e.specifier === 'node:net' && e.decision === 'block')).toBe(true);
    expect(events.some((e) => e.specifier === 'node:fs' && e.decision === 'allow')).toBe(true);

    port1.close();
    port2.close();
  });

  it('acknowledges update-policy and set-enabled control messages', async () => {
    const { port1, port2 } = new MessageChannel();
    initialize({
      pluginRootUrl: pathToFileURL('/tmp/kb-plugin').href,
      permissions: {},
      mode: 'enforce',
      port: port1,
    });

    const ack1 = createAckWaiter(port2, 1);
    port2.postMessage({ type: 'set-enabled', seq: 1, enabled: false });
    await expect(ack1).resolves.toMatchObject({ type: 'policy-updated', seq: 1 });

    const passthrough = async (specifier: string) => ({ url: `resolved:${specifier}` });
    const insideParent = pathToFileURL('/tmp/kb-plugin/index.js').href;
    await expect(resolveModule('node:net', { parentURL: insideParent }, passthrough)).resolves.toEqual({
      url: 'resolved:node:net',
    });

    const ack2 = createAckWaiter(port2, 2);
    port2.postMessage({
      type: 'update-policy',
      seq: 2,
      pluginRootUrl: pathToFileURL('/tmp/kb-plugin').href,
      permissions: {},
      mode: 'enforce',
      enabled: true,
    });
    await expect(ack2).resolves.toMatchObject({ type: 'policy-updated', seq: 2 });
    await expect(resolveModule('node:net', { parentURL: insideParent }, passthrough)).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });

    port1.close();
    port2.close();
  });
});
