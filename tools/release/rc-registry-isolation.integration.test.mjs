import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const enabled = process.env.KB_TEST_RC_REGISTRY === '1';
const config = fileURLToPath(new URL('../../.kb/verdaccio/config.rc.yaml', import.meta.url));
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 60000 }).trim();

test('S-377.2 isolated registry rejects missing packages without upstream access', { skip: !enabled }, () => {
  const image = process.env.KB_RC_VERDACCIO_IMAGE ?? 'verdaccio/verdaccio:5';
  // Never pull images or attach existing volumes. Cleanup uses only the ID returned by run.
  const id = docker('run', '--detach', '--rm', '--pull=never', '--network=none',
    '--tmpfs', '/verdaccio/storage:rw,mode=1777',
    '--mount', `type=bind,source=${config},target=/verdaccio/conf/config.yaml,readonly`, image);
  assert.match(id, /^[a-f0-9]{64}$/);
  try {
    const result = docker('exec', id, 'node', '-e', `
      (async () => {
        let response;
        for (let i = 0; i < 40; i++) {
          try { response = await fetch('http://127.0.0.1:4873/@kb-labs%2fmissing-rc-isolation-test'); break; }
          catch { await new Promise(resolve => setTimeout(resolve, 250)); }
        }
        if (!response) throw new Error('Registry failed to start');
        process.stdout.write(String(response.status));
      })().catch(error => { console.error(error); process.exitCode = 1; });
    `);
    assert.equal(result, '404');
    const network = docker('inspect', '--format', '{{.HostConfig.NetworkMode}}', id);
    assert.equal(network, 'none');
  } finally {
    try { docker('rm', '--force', id); } catch { /* --rm already removed this container */ }
  }
});
