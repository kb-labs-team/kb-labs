import { describe, expect, it, vi } from 'vitest';
import { publishTcpListenAddress } from '../publish-listen-address.js';

describe('publishTcpListenAddress', () => {
  it('publishes the assigned TCP port', async () => {
    const publish = vi.fn(async () => undefined);

    await publishTcpListenAddress({ address: '127.0.0.1', family: 'IPv4', port: 43210 }, '127.0.0.1', publish, 'test');

    expect(publish).toHaveBeenCalledWith({ host: '127.0.0.1', port: 43210 });
  });

  it('leaves unix socket listeners unpublished', async () => {
    const publish = vi.fn(async () => undefined);

    await publishTcpListenAddress('/tmp/kb-test.sock', '127.0.0.1', publish, 'test');

    expect(publish).not.toHaveBeenCalled();
  });

  it('fails if the server has no bound address', async () => {
    await expect(publishTcpListenAddress(null, '127.0.0.1', async () => undefined, 'test'))
      .rejects.toThrow('test did not bind a listen address.');
  });
});
