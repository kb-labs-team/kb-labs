import { describe, expect, it } from 'vitest';
import {
  applyPortOffset,
  createAdapter,
  HttpServiceTransport,
  manifest,
} from '../index.js';
import type { HttpServiceTransportConfig } from '../index.js';

describe('@kb-labs/adapters-service-transport-http public API', () => {
  it('keeps the transport, factory, manifest, and config exports stable', async () => {
    const config: HttpServiceTransportConfig = {
      services: {
        gateway: { url: 'http://127.0.0.1:5050' },
      },
      offset: 10,
    };
    const transport = createAdapter(config);

    expect(transport).toBeInstanceOf(HttpServiceTransport);
    expect(applyPortOffset('http://127.0.0.1:5050', 10)).toBe('http://127.0.0.1:5060');
    expect(transport.connectionInfo('gateway')).toEqual({
      baseUrl: 'http://127.0.0.1:5060',
      socketPath: undefined,
    });
    expect(transport.listenAddress('gateway')).toEqual({ port: 5060 });
    expect(manifest.id).toBe('service-transport-http');

    await transport.destroy();
  });
});
