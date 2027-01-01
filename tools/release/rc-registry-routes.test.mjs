import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
const candidateRegistryScript = fileURLToPath(new URL('./candidate-package-registry.mjs', import.meta.url));
const hash = b => createHash('sha256').update(b).digest('hex');

async function getFreePort() {
  const srv = net.createServer();
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  await new Promise(resolve => srv.close(resolve));
  return port;
}

test('S-377.2 serves only the sealed binary source and pinned toolchain routes', async () => {
  const dir = await mkdtemp(join(tmpdir(),'kb-rc-routes-'));
  let child;
  try {
    const candidate = join(dir,'candidate');
    await mkdir(join(candidate,'binaries'), {recursive:true});
    await mkdir(join(dir,'packages'));
    const binary = Buffer.from('binary');
    await writeFile(join(candidate,'binaries','kb-gateway-linux-amd64'),binary);
    await writeFile(join(candidate,'release-index.json'),JSON.stringify({binaries:[{
      url:'https://github.com/kb-labs-team/kb-labs/releases/download/v1.2.3-binaries/kb-gateway-linux-amd64',
      filename:'kb-gateway-linux-amd64',sha256:hash(binary)
    }]}));
    const lock='{"lockfileVersion":"9.0","packages":{}}', manifest='{"packages":[]}';
    await writeFile(join(dir,'lock'),lock);
    await writeFile(join(dir,'manifest'),manifest);
    await writeFile(join(dir,'pnpm.json'),JSON.stringify({name:'pnpm',version:'11.4.0',dist:{integrity:'sha512-test',signatures:[{keyid:'test',sig:'test'}]}}));
    await writeFile(join(dir,'pnpm.tgz'),'pnpm bytes');
    child=spawn(process.execPath,[candidateRegistryScript,join(dir,'packages'),candidate,'0'],{
      env:{...process.env,KB_CANDIDATE_OFFLINE:'1',KB_OFFLINE_DIRECTORY:dir,
        KB_OFFLINE_LOCK:join(dir,'lock'),KB_OFFLINE_LOCK_SHA256:hash(lock),
        KB_OFFLINE_MANIFEST:join(dir,'manifest'),KB_OFFLINE_MANIFEST_SHA256:hash(manifest),
        KB_RC_PNPM_METADATA:join(dir,'pnpm.json'),KB_RC_PNPM_TARBALL:join(dir,'pnpm.tgz')},
      stdio:['ignore','pipe','inherit']
    });
    const [data]=await Promise.race([
      once(child.stdout,'data',{signal:AbortSignal.timeout(10000)}),
      once(child,'exit').then(([code,signal]) => { throw new Error('Registry exited before announcing its URL: '+(code ?? signal)); }),
    ]);
    const url=data.toString().trim();
    assert.equal(await (await fetch(url+'/v1.2.3-binaries/kb-gateway-linux-amd64')).text(),'binary');
    assert.equal((await fetch(url+'/v1.2.4-binaries/kb-gateway-linux-amd64')).status,404);
    const pnpm=await (await fetch(url+'/pnpm/11.4.0')).json();
    assert.equal(pnpm.dist.signatures[0].sig,'test');
    assert.equal(await (await fetch(pnpm.dist.tarball)).text(),'pnpm bytes');
    await writeFile(join(candidate,'binaries','kb-gateway-linux-amd64'),'changed');
    assert.equal((await fetch(url+'/v1.2.3-binaries/kb-gateway-linux-amd64')).status,404);
  } finally { if(child) child.kill(); await rm(dir,{recursive:true,force:true}); }
});

test('KB_CANDIDATE_REGISTRY_PUBLIC_ORIGIN rewrites advertised tarball origins and validates port/URL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-rc-public-origin-'));
  let child;
  try {
    const candidate = join(dir, 'candidate');
    await mkdir(candidate, { recursive: true });
    await mkdir(join(dir, 'packages'), { recursive: true });
    await writeFile(join(candidate, 'release-index.json'), JSON.stringify({}));
    const lock = '{"lockfileVersion":"9.0","packages":{}}';
    const manifest = '{"packages":[]}';
    await writeFile(join(dir, 'lock'), lock);
    await writeFile(join(dir, 'manifest'), manifest);
    await writeFile(join(dir, 'pnpm.json'), JSON.stringify({ name: 'pnpm', version: '11.4.0', dist: { integrity: 'sha512-test' } }));
    await writeFile(join(dir, 'pnpm.tgz'), 'pnpm bytes');

    const port = await getFreePort();
    const publicOrigin = `http://verdaccio:${port}`;
    const baseEnv = {
      ...process.env,
      KB_CANDIDATE_OFFLINE: '1',
      KB_OFFLINE_DIRECTORY: dir,
      KB_OFFLINE_LOCK: join(dir, 'lock'),
      KB_OFFLINE_LOCK_SHA256: hash(lock),
      KB_OFFLINE_MANIFEST: join(dir, 'manifest'),
      KB_OFFLINE_MANIFEST_SHA256: hash(manifest),
      KB_RC_PNPM_METADATA: join(dir, 'pnpm.json'),
      KB_RC_PNPM_TARBALL: join(dir, 'pnpm.tgz'),
    };

    child = spawn(
      process.execPath,
      [candidateRegistryScript, join(dir, 'packages'), candidate, String(port)],
      { env: { ...baseEnv, KB_CANDIDATE_REGISTRY_PUBLIC_ORIGIN: publicOrigin }, stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const [data] = await Promise.race([
      once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) }),
      once(child, 'exit').then(([code, signal]) => { throw new Error('Registry exited prematurely: ' + (code ?? signal)); }),
    ]);
    assert.equal(data.toString().trim(), publicOrigin);
    const pnpm = await (await fetch(`http://127.0.0.1:${port}/pnpm/11.4.0`)).json();
    assert.equal(pnpm.dist.tarball, `${publicOrigin}/offline-toolchain/pnpm.tgz`);
    child.kill();
    await once(child, 'exit');
    child = undefined;

    // Port mismatch must exit non-zero.
    const mismatch = spawn(
      process.execPath,
      [candidateRegistryScript, join(dir, 'packages'), candidate, '0'],
      { env: { ...baseEnv, KB_CANDIDATE_REGISTRY_PUBLIC_ORIGIN: 'http://verdaccio:4873' }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const [mismatchCode] = await once(mismatch, 'exit');
    assert.notEqual(mismatchCode, 0);

    // Invalid scheme / path must exit non-zero.
    const badOrigin = spawn(
      process.execPath,
      [candidateRegistryScript, join(dir, 'packages'), candidate, '0'],
      { env: { ...baseEnv, KB_CANDIDATE_REGISTRY_PUBLIC_ORIGIN: 'https://verdaccio:4873/extra' }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const [badCode] = await once(badOrigin, 'exit');
    assert.notEqual(badCode, 0);
  } finally {
    if (child) child.kill();
    await rm(dir, { recursive: true, force: true });
  }
});

test('candidate-package-registry emits dist-tags.canary for -canary. packages and omits it for stable-only packages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-rc-dist-tags-'));
  let child;
  try {
    const candidate = join(dir, 'candidate');
    const packages = join(dir, 'packages');
    await mkdir(candidate, { recursive: true });
    await mkdir(packages, { recursive: true });
    await writeFile(join(candidate, 'release-index.json'), JSON.stringify({}));

    const packPkg = async (subdir, name, version, filename) => {
      const src = join(dir, subdir, 'package');
      await mkdir(src, { recursive: true });
      await writeFile(join(src, 'package.json'), JSON.stringify({ name, version }));
      execFileSync('tar', ['-czf', join(packages, filename), '-C', join(dir, subdir), 'package']);
    };

    await packPkg('canary-pkg', '@kb-labs/commit', '2.125.0-canary.abc123456', 'commit-canary.tgz');
    await packPkg('stable-pkg', '@kb-labs/stable-only', '2.125.0', 'stable-only.tgz');

    const lock = '{"lockfileVersion":"9.0","packages":{}}';
    const manifest = '{"packages":[]}';
    await writeFile(join(dir, 'lock'), lock);
    await writeFile(join(dir, 'manifest'), manifest);

    child = spawn(
      process.execPath,
      [candidateRegistryScript, packages, candidate, '0'],
      {
        env: {
          ...process.env,
          KB_CANDIDATE_OFFLINE: '1',
          KB_OFFLINE_DIRECTORY: dir,
          KB_OFFLINE_LOCK: join(dir, 'lock'),
          KB_OFFLINE_LOCK_SHA256: hash(lock),
          KB_OFFLINE_MANIFEST: join(dir, 'manifest'),
          KB_OFFLINE_MANIFEST_SHA256: hash(manifest),
        },
        stdio: ['ignore', 'pipe', 'inherit'],
      },
    );
    const [data] = await Promise.race([
      once(child.stdout, 'data', { signal: AbortSignal.timeout(10000) }),
      once(child, 'exit').then(([code, signal]) => { throw new Error('Registry exited prematurely: ' + (code ?? signal)); }),
    ]);
    const url = data.toString().trim();

    const canaryMeta = await (await fetch(`${url}/@kb-labs%2Fcommit`)).json();
    assert.equal(canaryMeta['dist-tags'].latest, '2.125.0-canary.abc123456');
    assert.equal(canaryMeta['dist-tags'].canary, '2.125.0-canary.abc123456');

    const stableMeta = await (await fetch(`${url}/@kb-labs%2Fstable-only`)).json();
    assert.equal(stableMeta['dist-tags'].latest, '2.125.0');
    assert.equal(stableMeta['dist-tags'].canary, undefined);
  } finally {
    if (child) child.kill();
    await rm(dir, { recursive: true, force: true });
  }
});
