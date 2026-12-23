import test from 'node:test';
import assert from 'node:assert/strict';
import { dockerSmokeArgs, runIsolatedRC } from './run-isolated-rc.mjs';

test('S-377.2 smoke requires a pinned image and read-only inputs without networking', async () => {
  const image = 'registry.example/kb-rc@sha256:' + 'a'.repeat(64);
  const args = dockerSmokeArgs({image,inputs:'/tmp/candidate'});
  assert.equal(args[args.indexOf('--network') + 1], 'none');
  assert.ok(args.includes('type=bind,src=/tmp/candidate,dst=/inputs,readonly'));
  assert.ok(args.includes('--pull') && args.includes('never'));
  assert.throws(()=>dockerSmokeArgs({image:'registry.example/kb-rc:latest',inputs:'/tmp/candidate'}));
  assert.throws(()=>dockerSmokeArgs({image,inputs:'/tmp/a,other'}));
  await assert.rejects(runIsolatedRC({}), /Missing/);
});

import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('S-377.2 starts a real registry and smoke process and propagates failures', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-rc-process-'));
  try {
    const registry = join(dir,'registry.mjs');
    const smoke = join(dir,'smoke');
    await writeFile(registry, "import {createServer} from 'node:http'; const server=createServer((q,r)=>r.end('ok')); server.listen(0,'127.0.0.1',()=>console.log('http://127.0.0.1:'+server.address().port));");
    await writeFile(smoke, "#!/usr/bin/env node\nfetch(process.env.KB_REGISTRY_URL).then(r=>r.text()).then(x=>{if(x!=='ok'||process.env.KB_CREATE_ISOLATED_RC!=='1'||process.env.KB_CREATE_DOWNLOAD_BASE_URL!==process.env.KB_REGISTRY_URL||process.env.COREPACK_NPM_REGISTRY!==process.env.KB_REGISTRY_URL)process.exit(1);console.log('--- PASS: TestPublishedV2JourneyInstallsUpdatesAndRunsTheHost (0.01s)')}).catch(()=>process.exit(1));\n", {mode:0o700});
    const env = Object.fromEntries(['KB_CREATE_BINARY','KB_CREATE_RELEASE_INDEX','KB_CREATE_EXPECTED_BINARY_SHA256',
      'KB_CREATE_EXPECTED_INDEX_SHA256','KB_CREATE_PACKAGE_TAG','KB_OFFLINE_DIRECTORY',
      'KB_OFFLINE_MANIFEST','KB_OFFLINE_MANIFEST_SHA256','KB_OFFLINE_LOCK','KB_OFFLINE_LOCK_SHA256',
      'KB_RC_PACKAGES','KB_RC_CANDIDATE'].map(k=>[k,'fixture']));
    Object.assign(env, {PATH:process.env.PATH, KB_RC_REGISTRY_SCRIPT:registry, KB_RC_SMOKE_BINARY:smoke});
    await runIsolatedRC(env);
    await writeFile(smoke, '#!/usr/bin/env node\nprocess.exit(7);\n');
    await assert.rejects(runIsolatedRC(env), /smoke failed/);
    await writeFile(smoke, '#!/usr/bin/env node\nprocess.exit(0);');
    await assert.rejects(runIsolatedRC(env), /did not execute/);
    await writeFile(registry, "import {createServer} from 'node:http'; const s=createServer(); s.listen(0,'127.0.0.1',()=>{console.log('http://127.0.0.1:'+s.address().port);setTimeout(()=>process.exit(2),50)});");
    await writeFile(smoke, "#!/usr/bin/env node\nsetTimeout(()=>console.log('--- PASS: TestPublishedV2JourneyInstallsUpdatesAndRunsTheHost (1s)'),300);");
    await assert.rejects(runIsolatedRC(env), /did not execute/);
    await writeFile(registry, 'setInterval(()=>{},1000);');
    await assert.rejects(runIsolatedRC(env, {startupTimeoutMs:50}), /startup timed out/);
    await writeFile(registry, 'process.exit(2);');
    await assert.rejects(runIsolatedRC(env), /Registry exited/);
  } finally { await rm(dir,{recursive:true,force:true}); }
});
