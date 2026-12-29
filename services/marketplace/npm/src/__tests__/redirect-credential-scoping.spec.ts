import { afterEach, describe, expect, it } from 'vitest';
import * as crypto from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fetchWithScopedCredentials, isWithinBasePath, NpmPackageSource } from '../npm-source.js';
import { RegistryPackageSource } from '../registry-source.js';

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}

async function startServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, recorded: RecordedRequest[]) => void,
): Promise<{ url: string; recorded: RecordedRequest[]; close: () => Promise<void> }> {
  const recorded: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    recorded.push({
      method: req.method ?? 'GET',
      url: req.url ?? '',
      headers: { ...req.headers },
    });
    handler(req, res, recorded);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    recorded,
    close: () => new Promise<void>((resolve, reject) => {
      server.close((err) => {
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      });
    }),
  };
}

function sha256Hex(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha512Sri(buf: Buffer): string {
  return `sha512-${crypto.createHash('sha512').update(buf).digest('base64')}`;
}

describe('Path-segment boundary credential scoping and 30x redirect stripping (real node:http)', () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const close = closers.pop()!;
      await close();
    }
  });

  // case: S-468.2
  it('enforces exact scheme, host, port, and path-segment boundaries in isWithinBasePath', () => {
    const base = 'https://registry.example.test/registry/private';

    expect(isWithinBasePath('https://registry.example.test/registry/private', base)).toBe(true);
    expect(isWithinBasePath('https://registry.example.test/registry/private/', base)).toBe(true);
    expect(isWithinBasePath('https://registry.example.test/registry/private/api/v1/resolve', base)).toBe(true);
    expect(isWithinBasePath('HTTPS://REGISTRY.EXAMPLE.TEST:443/registry/private/pkg.tgz', base)).toBe(true);
    expect(isWithinBasePath('http://registry.example.test:80/registry/private/pkg.tgz', 'http://registry.example.test/registry/private')).toBe(true);
    expect(isWithinBasePath('https://registry.example.test/registry/private/packages/%40kb-labs%2Fcommit', base)).toBe(true);

    // Prefix trap must NOT match.
    expect(isWithinBasePath('https://registry.example.test/registry/private-other', base)).toBe(false);
    expect(isWithinBasePath('https://registry.example.test/registry/private-other/pkg.tgz', base)).toBe(false);

    // Dot-segment and percent-encoded escapes/delimiters must NOT match.
    expect(isWithinBasePath('https://registry.example.test/registry/private/../private-other', base)).toBe(false);
    expect(isWithinBasePath('https://registry.example.test/registry/private/%2e%2e/private-other', base)).toBe(false);
    expect(isWithinBasePath('https://registry.example.test/registry/private/%2E/pkg.tgz', base)).toBe(false);
    expect(isWithinBasePath('https://registry.example.test/registry/private/a%2f..%2f..%2fprivate-other', base)).toBe(false);
    expect(isWithinBasePath('https://registry.example.test/registry/private/a%2fb', base)).toBe(false);
    expect(isWithinBasePath('https://registry.example.test/registry/private/a%5cb', base)).toBe(false);
    expect(isWithinBasePath('https://registry.example.test/registry/private/packages/%40kb-labs%2F..', base)).toBe(false);
    expect(isWithinBasePath('https://registry.example.test/registry%2fprivate/pkg.tgz', 'https://registry.example.test/registry%2fprivate')).toBe(false);
    expect(isWithinBasePath('https://registry.example.test/registry/private/pkg.tgz', 'https://registry.example.test/registry/%2e/private')).toBe(false);
    expect(isWithinBasePath('https://registry.example.test/registry\\private/pkg.tgz', base)).toBe(false);

    // Scheme, host, port, and non-HTTP(S) mismatches must NOT match.
    expect(isWithinBasePath('http://registry.example.test/registry/private/pkg.tgz', base)).toBe(false);
    expect(isWithinBasePath('https://registry.example.test:8443/registry/private/pkg.tgz', base)).toBe(false);
    expect(isWithinBasePath('https://other.example.test/registry/private/pkg.tgz', base)).toBe(false);
    expect(isWithinBasePath('file:///registry/private/pkg.tgz', base)).toBe(false);
    expect(isWithinBasePath('ftp://registry.example.test/registry/private/pkg.tgz', base)).toBe(false);
    expect(isWithinBasePath('javascript:alert(1)', base)).toBe(false);
  });

  // case: S-468.5
  it('sends tokens within (origin + basePath) and strips Authorization / X-Share-Token / x-kb-share-token on primary requests and 302/307 redirects leaving the boundary', async () => {
    const authToken = 'auth-sentinel-real-http-01';
    const shareToken = 'kb' + 'rt_share_sentinel_real_http_02';
    const payload = Buffer.from('real-http-tarball-payload');

    const otherOriginServer = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(payload);
    });
    closers.push(otherOriginServer.close);

    const primaryServer = await startServer((req, res) => {
      if (req.url === '/registry/private/direct') {
        res.writeHead(200);
        res.end(payload);
        return;
      }
      if (req.url === '/registry/private/redirect-same') {
        res.writeHead(302, { Location: '/registry/private/direct' });
        res.end();
        return;
      }
      if (req.url === '/registry/private/redirect-prefix-trap-302') {
        res.writeHead(302, { Location: '/registry/private-other/target' });
        res.end();
        return;
      }
      if (req.url === '/registry/private/redirect-prefix-trap-307') {
        res.writeHead(307, { Location: '../private-other/target' });
        res.end();
        return;
      }
      if (req.url === '/registry/private/redirect-other-origin') {
        res.writeHead(302, { Location: `${otherOriginServer.url}/registry/private/tarball.tgz` });
        res.end();
        return;
      }
      if (req.url === '/registry/private/bounce-start') {
        res.writeHead(302, { Location: '/registry/private-other/bounce-mid' });
        res.end();
        return;
      }
      if (req.url === '/registry/private-other/bounce-mid') {
        res.writeHead(302, { Location: '/registry/private/bounce-end' });
        res.end();
        return;
      }
      if (req.url === '/registry/private/bounce-end') {
        res.writeHead(200);
        res.end(payload);
        return;
      }
      if (req.url === '/registry/private-other/target') {
        res.writeHead(200);
        res.end(payload);
        return;
      }
      if (req.url === '/registry/private/loop') {
        res.writeHead(302, { Location: '/registry/private/loop' });
        res.end();
        return;
      }
      if (req.url === '/registry/private/bad-scheme') {
        res.writeHead(302, { Location: 'file:///etc/passwd' });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    closers.push(primaryServer.close);

    const baseUrl = `${primaryServer.url}/registry/private`;
    const headers = {
      Authorization: `Bearer ${authToken}`,
      'X-Share-Token': shareToken,
      'x-kb-share-token': shareToken,
      Cookie: 'session=cookie-sentinel',
    };

    // 1. Primary request inside boundary sends tokens.
    primaryServer.recorded.length = 0;
    const directRes = await fetchWithScopedCredentials(`${baseUrl}/direct`, { baseUrl, headers });
    expect(directRes.status).toBe(200);
    await directRes.arrayBuffer();
    expect(primaryServer.recorded[0]?.headers.authorization).toBe(`Bearer ${authToken}`);
    expect(primaryServer.recorded[0]?.headers['x-share-token']).toBe(shareToken);
    expect(primaryServer.recorded[0]?.headers['x-kb-share-token']).toBe(shareToken);

    // 2. Primary request to prefix trap strips tokens.
    primaryServer.recorded.length = 0;
    const trapDirectRes = await fetchWithScopedCredentials(`${primaryServer.url}/registry/private-other/target`, { baseUrl, headers });
    expect(trapDirectRes.status).toBe(200);
    await trapDirectRes.arrayBuffer();
    expect(primaryServer.recorded[0]?.headers.authorization).toBeUndefined();
    expect(primaryServer.recorded[0]?.headers['x-share-token']).toBeUndefined();
    expect(primaryServer.recorded[0]?.headers['x-kb-share-token']).toBeUndefined();
    expect(primaryServer.recorded[0]?.headers.cookie).toBeUndefined();

    // 3. Same (origin + basePath) 302 redirect retains tokens.
    primaryServer.recorded.length = 0;
    const sameRes = await fetchWithScopedCredentials(`${baseUrl}/redirect-same`, { baseUrl, headers });
    expect(sameRes.status).toBe(200);
    await sameRes.arrayBuffer();
    expect(primaryServer.recorded).toHaveLength(2);
    expect(primaryServer.recorded[1]?.headers.authorization).toBe(`Bearer ${authToken}`);
    expect(primaryServer.recorded[1]?.headers['x-kb-share-token']).toBe(shareToken);

    // 4. 302 and 307 redirects to /registry/private-other strip tokens.
    for (const trapPath of ['/redirect-prefix-trap-302', '/redirect-prefix-trap-307']) {
      primaryServer.recorded.length = 0;
      const trapRes = await fetchWithScopedCredentials(`${baseUrl}${trapPath}`, { baseUrl, headers });
      expect(trapRes.status).toBe(200);
      await trapRes.arrayBuffer();
      expect(primaryServer.recorded).toHaveLength(2);
      expect(primaryServer.recorded[0]?.headers.authorization).toBe(`Bearer ${authToken}`);
      expect(primaryServer.recorded[1]?.headers.authorization).toBeUndefined();
      expect(primaryServer.recorded[1]?.headers['x-share-token']).toBeUndefined();
      expect(primaryServer.recorded[1]?.headers['x-kb-share-token']).toBeUndefined();
      expect(primaryServer.recorded[1]?.headers.cookie).toBeUndefined();
    }

    // 5. 302 redirect to different origin/port strips tokens.
    primaryServer.recorded.length = 0;
    otherOriginServer.recorded.length = 0;
    const otherRes = await fetchWithScopedCredentials(`${baseUrl}/redirect-other-origin`, { baseUrl, headers });
    expect(otherRes.status).toBe(200);
    await otherRes.arrayBuffer();
    expect(primaryServer.recorded[0]?.headers.authorization).toBe(`Bearer ${authToken}`);
    expect(otherOriginServer.recorded).toHaveLength(1);
    expect(otherOriginServer.recorded[0]?.headers.authorization).toBeUndefined();
    expect(otherOriginServer.recorded[0]?.headers['x-share-token']).toBeUndefined();
    expect(otherOriginServer.recorded[0]?.headers['x-kb-share-token']).toBeUndefined();
    expect(otherOriginServer.recorded[0]?.headers.cookie).toBeUndefined();

    // 6. Bounce back into basePath never re-attaches stripped credentials.
    primaryServer.recorded.length = 0;
    const bounceRes = await fetchWithScopedCredentials(`${baseUrl}/bounce-start`, { baseUrl, headers });
    expect(bounceRes.status).toBe(200);
    await bounceRes.arrayBuffer();
    expect(primaryServer.recorded).toHaveLength(3);
    expect(primaryServer.recorded[0]?.headers.authorization).toBe(`Bearer ${authToken}`);
    expect(primaryServer.recorded[1]?.headers.authorization).toBeUndefined();
    expect(primaryServer.recorded[2]?.headers.authorization).toBeUndefined();
    expect(primaryServer.recorded[2]?.headers['x-kb-share-token']).toBeUndefined();

    // 7. Redirect loop and non-HTTP(S) redirect scheme are rejected.
    await expect(fetchWithScopedCredentials(`${baseUrl}/loop`, { baseUrl, headers, maxRedirects: 3 }))
      .rejects.toThrow(/Too many HTTP redirects/);
    await expect(fetchWithScopedCredentials(`${baseUrl}/bad-scheme`, { baseUrl, headers }))
      .rejects.toThrow(/unsupported scheme/i);
  });

  // case: S-468.6
  it('verifies real HTTP 302/307 redirects end-to-end through RegistryPackageSource and NpmPackageSource', async () => {
    const { publicKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const authToken = 'registry-auth-sentinel-99';
    const shareToken = 'kb' + 'rt_registry_share_sentinel_88';
    const tarball = Buffer.from('verified-redirected-tarball-content');
    const sha256 = sha256Hex(tarball);
    const integrity = sha512Sri(tarball);

    const cdnServer = await startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/gzip' });
      res.end(tarball);
    });
    closers.push(cdnServer.close);

    const registryServer = await startServer((req, res) => {
      if (req.url === '/registry/private/api/v1/resolve?identity=%40vendor%2Fpkg') {
        res.writeHead(302, { Location: `${cdnServer.url}/steal` });
        res.end();
        return;
      }
      if (req.url === '/registry/private/same.tgz') {
        res.writeHead(302, { Location: '/registry/private/bytes.tgz' });
        res.end();
        return;
      }
      if (req.url === '/registry/private/prefix-trap.tgz') {
        res.writeHead(307, { Location: '/registry/private-other/bytes.tgz' });
        res.end();
        return;
      }
      if (req.url === '/registry/private/cdn.tgz') {
        res.writeHead(307, { Location: `${cdnServer.url}/artifact.tgz` });
        res.end();
        return;
      }
      if (req.url === '/registry/private/bytes.tgz' || req.url === '/registry/private-other/bytes.tgz') {
        res.writeHead(200, { 'content-type': 'application/gzip' });
        res.end(tarball);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    closers.push(registryServer.close);

    const registryBaseUrl = `${registryServer.url}/registry/private`;
    const registrySource = new RegistryPackageSource({
      registryUrl: registryBaseUrl,
      authToken,
      shareToken,
      signingPublicKey: pubPem,
    });

    // getArtifactRequestHeaders scopes strictly to (origin + basePath).
    expect(registrySource.getArtifactRequestHeaders(`${registryBaseUrl}/bytes.tgz`)).toEqual({
      Authorization: `Bearer ${authToken}`,
      'X-Share-Token': shareToken,
    });
    expect(registrySource.getArtifactRequestHeaders(`${registryServer.url}/registry/private-other/bytes.tgz`)).toEqual({});
    expect(() => registrySource.getArtifactRequestHeaders(`${cdnServer.url}/artifact.tgz`)).toThrow(
      'Registry tarball URL must use the configured source origin',
    );

    // resolveIdentity refuses redirects without contacting the redirect target.
    cdnServer.recorded.length = 0;
    await expect(registrySource.resolveIdentity('@vendor/pkg')).rejects.toMatchObject({
      code: 'TRANSPORT_FAILED',
      message: 'Registry redirects are not followed for authenticated requests',
    });
    expect(cdnServer.recorded).toHaveLength(0);

    // Artifact download: same basePath redirect keeps credentials.
    registryServer.recorded.length = 0;
    await registrySource.verifyArtifact({
      id: '@vendor/pkg',
      version: '1.0.0',
      integrity,
      source: 'marketplace',
      primaryKind: 'plugin',
      downloadUrl: `${registryBaseUrl}/same.tgz`,
    }, sha256);
    expect(registryServer.recorded).toHaveLength(2);
    expect(registryServer.recorded[1]?.headers.authorization).toBe(`Bearer ${authToken}`);
    expect(registryServer.recorded[1]?.headers['x-share-token']).toBe(shareToken);

    // Artifact download: prefix-trap redirect strips credentials.
    registryServer.recorded.length = 0;
    await registrySource.verifyArtifact({
      id: '@vendor/pkg',
      version: '1.0.0',
      integrity,
      source: 'marketplace',
      primaryKind: 'plugin',
      downloadUrl: `${registryBaseUrl}/prefix-trap.tgz`,
    }, sha256);
    expect(registryServer.recorded).toHaveLength(2);
    expect(registryServer.recorded[1]?.headers.authorization).toBeUndefined();
    expect(registryServer.recorded[1]?.headers['x-share-token']).toBeUndefined();

    // Artifact download: cross-origin redirect strips credentials.
    registryServer.recorded.length = 0;
    cdnServer.recorded.length = 0;
    await registrySource.verifyArtifact({
      id: '@vendor/pkg',
      version: '1.0.0',
      integrity,
      source: 'marketplace',
      primaryKind: 'plugin',
      downloadUrl: `${registryBaseUrl}/cdn.tgz`,
    }, sha256);
    expect(cdnServer.recorded).toHaveLength(1);
    expect(cdnServer.recorded[0]?.headers.authorization).toBeUndefined();
    expect(cdnServer.recorded[0]?.headers['x-share-token']).toBeUndefined();

    // NpmPackageSource artifact verification also handles real 307 redirects safely.
    cdnServer.recorded.length = 0;
    const npmSource = new NpmPackageSource({ registryUrl: registryBaseUrl });
    await npmSource.verifyArtifact({
      id: '@vendor/pkg',
      version: '1.0.0',
      integrity,
      source: 'marketplace',
      primaryKind: 'plugin',
      downloadUrl: `${registryBaseUrl}/cdn.tgz`,
    }, sha256);
    expect(cdnServer.recorded).toHaveLength(1);
    expect(cdnServer.recorded[0]?.headers.authorization).toBeUndefined();
  });
});
