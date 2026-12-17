import { describe, expect, it } from 'vitest';
import {
  applyPortOffset,
  createAdapter,
  HttpServiceTransport,
  manifest,
} from '../index.js';
import type { HttpServiceTransportConfig } from '../index.js';
import { HttpServiceTransport as SharedHttpServiceTransport } from '@kb-labs/shared-http/service-transport';
import type { HttpServiceTransportConfig as SharedHttpServiceTransportConfig } from '@kb-labs/shared-http/service-transport';

describe('@kb-labs/adapters-service-transport-http public API', () => {
  it('keeps the transport, factory, manifest, and config exports stable', async () => {
    const config: HttpServiceTransportConfig = { services: {} };
    const sharedConfig: SharedHttpServiceTransportConfig = config;
    const transport = createAdapter(config);

    expect(HttpServiceTransport).toBe(SharedHttpServiceTransport);
    expect(transport).toBeInstanceOf(HttpServiceTransport);
    expect(sharedConfig).toBe(config);
    expect(applyPortOffset('http://127.0.0.1:5050', 10)).toBe('http://127.0.0.1:5060');
    expect(manifest.id).toBe('service-transport-http');

    await transport.destroy();
  });
});
