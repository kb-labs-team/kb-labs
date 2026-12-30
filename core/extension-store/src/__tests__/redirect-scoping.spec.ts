import * as crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isWithinBasePath, PnpmInstaller } from '../pnpm-installer.js';

interface RecordedRequest {
  path: string;
  headers: IncomingHttpHeaders;
}

const tempDirs: string[] = [];
const servers: Server[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) { reject(error); }
      else { resolve(); }
    });
  })));
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function startServer(
  handler: (req: RecordedRequest, res: import('node:http').ServerResponse) => void,
): Promise<{ url: string; recorded: RecordedRequest[] }> {
  const recorded: RecordedRequest[] = [];
  const server = createServer((req, res) => {
    const entry: RecordedRequest = {
      path: req.url ?? '/',
      headers: req.headers,
    };
    recorded.push(entry);
    handler(entry, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') { throw new Error('local server did not bind'); }
  servers.push(server);
  return { url: `http://127.0.0.1:${address.port}`, recorded };
}

async function createFixture(): Promise<{
  dir: string;
  pnpmPath: string;
  tarball: Buffer;
  expectedIntegrity: string;
}> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'extension-store-redirect-'));
  tempDirs.push(dir);
  const pnpmPath = path.join(dir, 'pnpm.mjs');
  await fs.writeFile(
    pnpmPath,
    `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const project = process.cwd();
const manifest = JSON.parse(fs.readFileSync(path.join(project, 'package.json'), 'utf8'));
const name = Object.keys(manifest.dependencies)[0];
const target = path.join(project, 'node_modules', ...name.split('/'));
fs.mkdirSync(target, { recursive: true });
fs.writeFileSync(path.join(target, 'package.json'), JSON.stringify({ name, version: '1.2.3' }));
`,
    { mode: 0o755 },
  );
  const packageDir = path.join(dir, 'package');
  await fs.mkdir(packageDir);
  await fs.writeFile(path.join(packageDir, 'package.json'), JSON.stringify({ name: '@kb-labs/demo', version: '1.2.3' }));
  await fs.writeFile(path.join(packageDir, 'index.js'), 'module.exports = {};\n');
  const archive = path.join(dir, 'demo.tgz');
  execFileSync('tar', ['-czf', archive, '-C', dir, 'package']);
  const tarball = await fs.readFile(archive);
  const expectedIntegrity = `sha512-${crypto.createHash('sha512').update(tarball).digest('base64')}`;
  return { dir, pnpmPath, tarball, expectedIntegrity };
}

const credentialHeaders = {
  Authorization: 'Bearer auth-sentinel',
  'Proxy-Authorization': 'Basic proxy-sentinel',
  'X-Share-Token': 'share-sentinel',
  'X-KB-Share-Token': 'kb-share-sentinel',
  Cookie: 'session=cookie-sentinel',
  'X-Non-Secret': 'keep-me',
};

describe('isWithinBasePath', () => {
  it('enforces scheme, hostname, default-normalized port, segment boundaries, and rejects encoded traversal', () => {
    const base = 'https://registry.example.test/registry/private';

    expect(isWithinBasePath('https://registry.example.test/registry/private', base)).toBe(true);
    expect(isWithinBasePath('https://registry.example.test/registry/private/', base)).toBe(true);
    expect(isWithinBasePath('https://registry.example.test/registry/private/blobs/pkg.tgz', base)).toBe(true);
    expect(isWithinBasePath('HTTPS://REGISTRY.EXAMPLE.TEST:443/registry/private/pkg.tgz', base)).toBe(true);
    expect(isWithinBasePath('http://registry.example.test:80/registry/private/pkg.tgz', 'http://registry.example.test/registry/private')).toBe(true);
    expect(isWithinBasePath('https://registry.example.test/registry/private/packages/%40kb-labs%2Fdemo', base)).toBe(true);

    expect(isWithinBasePath('https://registry.example.test/registry/private-other', base)).toBe(false);
    expect(isWithinBasePath('https://registry.example.test/registry/private-other/pkg.tgz', base)).toBe(false);
    expect(isWithinBasePath('https://registry.example.test/registry/private/../private-other/pkg.tgz', base)).toBe(false);
    expect(isWithinBasePath('https://registry.example.test/registry/private/%2e%2e/private-other/pkg.tgz', base)).toBe(false);
    expect(isWithinBasePath('https://registry.example.test/registry/private/a%2f..%2f..%2fprivate-other/pkg.tgz', base)).toBe(false);
    expect(isWithinBasePath('https://registry.example.test/registry/private/%5c..%5cprivate-other/pkg.tgz', base)).toBe(false);
    expect(isWithinBasePath('http://registry.example.test/registry/private/pkg.tgz', base)).toBe(false);
    expect(isWithinBasePath('https://registry.example.test:8443/registry/private/pkg.tgz', base)).toBe(false);
    expect(isWithinBasePath('https://other.example.test/registry/private/pkg.tgz', base)).toBe(false);
    expect(isWithinBasePath('file:///registry/private/pkg.tgz', base)).toBe(false);
  });
});

describe('PnpmInstaller authenticated redirect scoping', () => {
  it('(a) keeps credential headers on redirects within the initial authenticated base path', async () => {
    const { dir, pnpmPath, tarball, expectedIntegrity } = await createFixture();
    const server = await startServer((req, res) => {
      if (req.path === '/registry/private/demo.tgz') {
        res.writeHead(302, { Location: '/registry/private/blobs/demo.tgz' }).end('redirecting');
        return;
      }
      if (req.path === '/registry/private/blobs/demo.tgz') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(tarball);
        return;
      }
      res.writeHead(404).end();
    });

    const result = await new PnpmInstaller({ pnpmPath }).install({
      name: '@kb-labs/demo',
      version: '1.2.3',
      spec: `${server.url}/registry/private/demo.tgz`,
      expectedIntegrity,
      artifactHeaders: credentialHeaders,
      projectDir: path.join(dir, 'project-same-base'),
      casDir: path.join(dir, 'store-same-base'),
    });

    expect(result.integrity).toBe(expectedIntegrity);
    expect(server.recorded).toHaveLength(2);
    for (const req of server.recorded) {
      expect(req.headers.authorization).toBe('Bearer auth-sentinel');
      expect(req.headers['proxy-authorization']).toBe('Basic proxy-sentinel');
      expect(req.headers['x-share-token']).toBe('share-sentinel');
      expect(req.headers['x-kb-share-token']).toBe('kb-share-sentinel');
      expect(req.headers.cookie).toBe('session=cookie-sentinel');
      expect(req.headers['x-non-secret']).toBe('keep-me');
    }
  });

  it('(b) strips credential headers on prefix-trap redirect to /registry/private-other and succeeds', async () => {
    const { dir, pnpmPath, tarball, expectedIntegrity } = await createFixture();
    const server = await startServer((req, res) => {
      if (req.path === '/registry/private/demo.tgz') {
        res.writeHead(307, { Location: '/registry/private-other/demo.tgz' }).end('redirecting');
        return;
      }
      if (req.path === '/registry/private-other/demo.tgz') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(tarball);
        return;
      }
      res.writeHead(404).end();
    });

    const result = await new PnpmInstaller({ pnpmPath }).install({
      name: '@kb-labs/demo',
      version: '1.2.3',
      spec: `${server.url}/registry/private/demo.tgz`,
      expectedIntegrity,
      artifactHeaders: credentialHeaders,
      projectDir: path.join(dir, 'project-prefix-trap'),
      casDir: path.join(dir, 'store-prefix-trap'),
    });

    expect(result.integrity).toBe(expectedIntegrity);
    expect(server.recorded).toHaveLength(2);
    expect(server.recorded[0]?.headers['x-share-token']).toBe('share-sentinel');
    const second = server.recorded[1]!.headers;
    expect(second.authorization).toBeUndefined();
    expect(second['proxy-authorization']).toBeUndefined();
    expect(second['x-share-token']).toBeUndefined();
    expect(second['x-kb-share-token']).toBeUndefined();
    expect(second.cookie).toBeUndefined();
    expect(second['x-non-secret']).toBe('keep-me');
  });

  it('(c) strips credential headers on cross-origin redirect and succeeds', async () => {
    const { dir, pnpmPath, tarball, expectedIntegrity } = await createFixture();
    const otherOrigin = await startServer((req, res) => {
      if (req.path === '/registry/private/demo.tgz') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(tarball);
        return;
      }
      res.writeHead(404).end();
    });
    const primary = await startServer((req, res) => {
      if (req.path === '/registry/private/demo.tgz') {
        res.writeHead(303, { Location: `${otherOrigin.url}/registry/private/demo.tgz` }).end('redirecting');
        return;
      }
      res.writeHead(404).end();
    });

    const result = await new PnpmInstaller({ pnpmPath }).install({
      name: '@kb-labs/demo',
      version: '1.2.3',
      spec: `${primary.url}/registry/private/demo.tgz`,
      expectedIntegrity,
      artifactHeaders: credentialHeaders,
      projectDir: path.join(dir, 'project-cross-origin'),
      casDir: path.join(dir, 'store-cross-origin'),
    });

    expect(result.integrity).toBe(expectedIntegrity);
    expect(primary.recorded).toHaveLength(1);
    expect(primary.recorded[0]?.headers.authorization).toBe('Bearer auth-sentinel');
    expect(otherOrigin.recorded).toHaveLength(1);
    const leaked = otherOrigin.recorded[0]!.headers;
    expect(leaked.authorization).toBeUndefined();
    expect(leaked['proxy-authorization']).toBeUndefined();
    expect(leaked['x-share-token']).toBeUndefined();
    expect(leaked['x-kb-share-token']).toBeUndefined();
    expect(leaked.cookie).toBeUndefined();
    expect(leaked['x-non-secret']).toBe('keep-me');
  });

  it('(d) does not re-attach credential headers after bouncing outside and back into the base path', async () => {
    const { dir, pnpmPath, tarball, expectedIntegrity } = await createFixture();
    const server = await startServer((req, res) => {
      if (req.path === '/registry/private/demo.tgz') {
        res.writeHead(301, { Location: '/registry/private-other/bounce.tgz' }).end('hop-1');
        return;
      }
      if (req.path === '/registry/private-other/bounce.tgz') {
        res.writeHead(308, { Location: '/registry/private/final.tgz' }).end('hop-2');
        return;
      }
      if (req.path === '/registry/private/final.tgz') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' }).end(tarball);
        return;
      }
      res.writeHead(404).end();
    });

    const result = await new PnpmInstaller({ pnpmPath }).install({
      name: '@kb-labs/demo',
      version: '1.2.3',
      spec: `${server.url}/registry/private/demo.tgz`,
      expectedIntegrity,
      artifactHeaders: credentialHeaders,
      projectDir: path.join(dir, 'project-bounce'),
      casDir: path.join(dir, 'store-bounce'),
    });

    expect(result.integrity).toBe(expectedIntegrity);
    expect(server.recorded).toHaveLength(3);
    expect(server.recorded[0]?.headers['x-kb-share-token']).toBe('kb-share-sentinel');
    for (const req of server.recorded.slice(1)) {
      expect(req.headers.authorization).toBeUndefined();
      expect(req.headers['proxy-authorization']).toBeUndefined();
      expect(req.headers['x-share-token']).toBeUndefined();
      expect(req.headers['x-kb-share-token']).toBeUndefined();
      expect(req.headers.cookie).toBeUndefined();
      expect(req.headers['x-non-secret']).toBe('keep-me');
    }
  });

  it('(e) fails closed on non-HTTP(S) redirects and redirect loops exceeding 5 hops', async () => {
    const { dir, pnpmPath, expectedIntegrity } = await createFixture();
    const schemeServer = await startServer((_req, res) => {
      res.writeHead(302, { Location: 'file:///etc/passwd' }).end('bad-scheme');
    });

    await expect(new PnpmInstaller({ pnpmPath }).install({
      name: '@kb-labs/demo',
      version: '1.2.3',
      spec: `${schemeServer.url}/registry/private/demo.tgz`,
      expectedIntegrity,
      artifactHeaders: credentialHeaders,
      projectDir: path.join(dir, 'project-bad-scheme'),
      casDir: path.join(dir, 'store-bad-scheme'),
    })).rejects.toMatchObject({ code: 'KB_PLUGIN_INSTALL_FAILED' });

    const loopServer = await startServer((req, res) => {
      const match = /^\/registry\/private\/hop-(\d+)\.tgz$/.exec(req.path);
      const next = match ? Number(match[1]) + 1 : 1;
      res.writeHead(302, { Location: `/registry/private/hop-${next}.tgz` }).end('loop');
    });

    await expect(new PnpmInstaller({ pnpmPath }).install({
      name: '@kb-labs/demo',
      version: '1.2.3',
      spec: `${loopServer.url}/registry/private/hop-0.tgz`,
      expectedIntegrity,
      artifactHeaders: credentialHeaders,
      projectDir: path.join(dir, 'project-loop'),
      casDir: path.join(dir, 'store-loop'),
    })).rejects.toMatchObject({ code: 'KB_PLUGIN_INSTALL_FAILED' });
    // Initial request (hop 0) + 5 redirects (hops 1..5) = 6 total requests.
    expect(loopServer.recorded).toHaveLength(6);
  });
});
