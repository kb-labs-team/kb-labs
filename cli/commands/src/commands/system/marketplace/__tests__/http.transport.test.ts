import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createErrorEnvelope } from '@kb-labs/core-platform/error-envelope';
import { get } from '../http.js';

let server: Server | undefined;
let home: string | undefined;
const previousHome = process.env.KB_HOME;
const previousMarketplaceUrl = process.env.KB_MARKETPLACE_URL;

async function listen(handler: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => void): Promise<string> {
  server = createServer(handler);
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') { throw new Error('test server did not bind a TCP port'); }
  return `http://127.0.0.1:${address.port}`;
}

describe('Marketplace CLI HTTP transport', () => {
  afterEach(async () => {
    if (server) { await new Promise<void>(resolve => server!.close(() => resolve())); server = undefined; }
    if (home) { await rm(home, { recursive: true, force: true }); home = undefined; }
    if (previousHome === undefined) { delete process.env.KB_HOME; } else { process.env.KB_HOME = previousHome; }
    if (previousMarketplaceUrl === undefined) { delete process.env.KB_MARKETPLACE_URL; } else { process.env.KB_MARKETPLACE_URL = previousMarketplaceUrl; }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('maps an unexpected Marketplace 5xx envelope to a retryable service error', async () => {
    home = await mkdtemp(join(tmpdir(), 'kb-cli-marketplace-http-'));
    process.env.KB_HOME = home;
    process.env.KB_MARKETPLACE_URL = await listen((_request, response) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: false, error: createErrorEnvelope('KB_RUNTIME_UNEXPECTED', { message: 'An unexpected error occurred.', hint: 'Run logs.' }) }));
    });

    await expect(get('/catalog', { q: 'commit', kind: 'plugin' })).rejects.toMatchObject({
      envelope: {
        code: 'KB_SERVICE_UNAVAILABLE',
        message: 'The Marketplace catalog is unavailable.',
        hint: expect.stringContaining('Marketplace service'),
        details: { service: 'Marketplace catalog' },
      },
    });
  });

  it.each([401, 403])('preserves explicit auth/forbidden envelopes for HTTP %s', async status => {
    home = await mkdtemp(join(tmpdir(), 'kb-cli-marketplace-http-'));
    process.env.KB_HOME = home;
    process.env.KB_MARKETPLACE_URL = await listen((_request, response) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      const error = status === 401
        ? createErrorEnvelope('KB_AUTH_REQUIRED', { details: { gatewayUrl: '<url>' } })
        : createErrorEnvelope('KB_AUTH_FORBIDDEN', { details: { permission: 'platform-settings:read' }, message: 'Permission denied.', hint: 'Request access.' });
      response.end(JSON.stringify({ ok: false, error }));
    });

    await expect(get('/catalog', { q: 'commit', kind: 'plugin' })).rejects.toMatchObject({
      envelope: { code: status === 401 ? 'KB_AUTH_REQUIRED' : 'KB_AUTH_FORBIDDEN' },
    });
  });

  it('uses the Marketplace service label for non-catalog operations', async () => {
    home = await mkdtemp(join(tmpdir(), 'kb-cli-marketplace-http-'));
    process.env.KB_HOME = home;
    process.env.KB_MARKETPLACE_URL = await listen((_request, response) => {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: false, error: createErrorEnvelope('KB_RUNTIME_UNEXPECTED') }));
    });

    await expect(get('/packages')).rejects.toMatchObject({
      envelope: { code: 'KB_SERVICE_UNAVAILABLE', details: { service: 'Marketplace service' } },
    });
  });

  it('maps a timed out transport to a retryable Marketplace service error', async () => {
    home = await mkdtemp(join(tmpdir(), 'kb-cli-marketplace-http-'));
    process.env.KB_HOME = home;
    process.env.KB_MARKETPLACE_URL = 'http://127.0.0.1:43210';
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(Object.assign(new Error('timed out'), { name: 'AbortError' })));

    await expect(get('/catalog')).rejects.toMatchObject({
      envelope: {
        code: 'KB_SERVICE_UNAVAILABLE',
        details: { service: 'Marketplace catalog', timeout: expect.stringMatching(/ms$/) },
      },
    });
  });

  it('maps a refused connection to a configured Marketplace service to a retryable service error', async () => {
    home = await mkdtemp(join(tmpdir(), 'kb-cli-marketplace-http-'));
    process.env.KB_HOME = home;
    const unreachable = await listen((_request, response) => response.end('{}'));
    await new Promise<void>(resolve => server!.close(() => resolve()));
    server = undefined;
    process.env.KB_MARKETPLACE_URL = unreachable;

    await expect(get('/catalog', { q: 'commit', kind: 'plugin' })).rejects.toMatchObject({
      envelope: { code: 'KB_SERVICE_UNAVAILABLE', details: { service: 'Marketplace catalog' } },
    });
  });
});
