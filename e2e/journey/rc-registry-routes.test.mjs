import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const hash = b => createHash('sha256').update(b).digest('hex');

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
    child=spawn(process.execPath,['e2e/journey/candidate-package-registry.mjs',join(dir,'packages'),candidate,'0'],{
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
