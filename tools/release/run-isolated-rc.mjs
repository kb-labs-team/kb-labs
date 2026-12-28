import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';

// Runs inside the pinned Linux smoke image with Docker networking disabled.
// The image supplies Node, the reviewed registry and the compiled Go test binary.
export async function runIsolatedRC(env = process.env, { startupTimeoutMs = 600000 } = {}) {
  for (const key of ['KB_CREATE_BINARY','KB_CREATE_RELEASE_INDEX','KB_CREATE_EXPECTED_BINARY_SHA256',
    'KB_CREATE_EXPECTED_INDEX_SHA256','KB_CREATE_PACKAGE_TAG','KB_OFFLINE_DIRECTORY',
    'KB_OFFLINE_MANIFEST','KB_OFFLINE_MANIFEST_SHA256','KB_OFFLINE_LOCK','KB_OFFLINE_LOCK_SHA256',
    'KB_RC_PACKAGES','KB_RC_CANDIDATE','KB_RC_REGISTRY_SCRIPT','KB_RC_SMOKE_BINARY']) {
    if (!env[key]) throw new Error('Missing ' + key);
  }
  const registry = spawn(process.execPath, [env.KB_RC_REGISTRY_SCRIPT, env.KB_RC_PACKAGES, env.KB_RC_CANDIDATE, '0'],
    { env: {...env, KB_CANDIDATE_OFFLINE:'1'}, stdio: ['ignore','pipe','inherit'] });
  let smoke;
  try {
    const url = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Registry startup timed out')), startupTimeoutMs);
      registry.once('exit', () => { clearTimeout(timer); reject(new Error('Registry exited')); });
      registry.once('error', error => { clearTimeout(timer); reject(error); });
      let line = '';
      registry.stdout.on('data', data => {
        line += data.toString();
        if (line.length > 256) { clearTimeout(timer); reject(new Error('Invalid registry address')); }
        if (line.includes('\n')) {
          clearTimeout(timer);
          const address = line.split('\n')[0];
          if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(address)) reject(new Error('Invalid registry address'));
          else resolve(address);
        }
      });
    });
    smoke = spawn(env.KB_RC_SMOKE_BINARY, ['-test.v', '-test.run=^TestPublishedV2JourneyInstallsUpdatesAndRunsTheHost$', '-test.timeout=45m'],
      { env: {...env, KB_CREATE_ISOLATED_RC:'1', KB_REGISTRY_URL:url,
        npm_config_registry:url, COREPACK_NPM_REGISTRY:url, KB_CREATE_DOWNLOAD_BASE_URL:url}, stdio:['ignore','pipe','inherit'] });
    let pending = '', passed = false;
    smoke.stdout.on('data', chunk => {
      process.stdout.write(chunk);
      pending += chunk.toString();
      const lines = pending.split('\n');
      pending = lines.pop().slice(-4096);
      if (lines.some(line => /^--- PASS: TestPublishedV2JourneyInstallsUpdatesAndRunsTheHost \(.*\)$/.test(line.trim()))) passed = true;
    });
    const [code, signal] = await once(smoke, 'close');
    if (code !== 0 || signal || !passed || registry.exitCode !== null || registry.signalCode !== null)
      throw new Error('Isolated RC smoke failed or did not execute');
  } finally {
    smoke?.kill();
    registry.kill();
  }
}

export function dockerSmokeArgs({ image, inputs }) {
  if (!/^(?:[a-z0-9][a-z0-9./:_-]*@)?sha256:[a-f0-9]{64}$/.test(image ?? '')) throw new Error('Pinned smoke image required');
  for (const path of [inputs]) {
    if (typeof path !== 'string' || !path.startsWith('/') || /[,:\n]/.test(path)) throw new Error('Absolute mount path required');
  }
  // The image owns the reviewed entrypoint and reads its input contract from
  // /inputs/contract.json. No host networking, image pulling or writable inputs.
  return ['run','--rm','--pull','never','--network','none','--read-only','--tmpfs','/tmp:rw,exec,size=4g',
    '--mount','type=bind,src='+inputs+',dst=/inputs,readonly',
    '--entrypoint','node',image,'/opt/kb-rc/run-isolated-rc.mjs','--inside'];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv[2] !== '--inside') throw new Error('Use the pinned smoke image entrypoint');
  const contract = JSON.parse(readFileSync('/inputs/contract.json', 'utf8'));
  if (!/^[a-f0-9]{64}$/.test(contract.binarySha256 ?? '') ||
      !/^[a-f0-9]{64}$/.test(contract.indexSha256 ?? '') ||
      !/^[a-f0-9]{64}$/.test(contract.manifestSha256 ?? '') ||
      !/^[a-f0-9]{64}$/.test(contract.lockSha256 ?? '') ||
      !/^candidate-platform-\d+\.\d+\.\d+-rc\.[1-9]\d*-stable-[a-f0-9]{12}$/.test(contract.packageTag ?? ''))
    throw new Error('Invalid independently verified smoke contract');
  const signatureExists = existsSync('/inputs/release-index.json.sig');
  if (contract.indexSignatureSha256 !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(contract.indexSignatureSha256) || !signatureExists)
      throw new Error('Missing or invalid release-index.json.sig contract');
  }
  if (contract.releaseIndexPublicKey && (!signatureExists || !/^[a-f0-9]{64}$/.test(contract.indexSignatureSha256 ?? ''))) {
    throw new Error('Missing release-index.json.sig required by releaseIndexPublicKey');
  }
  mkdirSync('/tmp/home', { recursive: true });
  await runIsolatedRC({
    PATH: process.env.PATH, HOME:'/tmp/home', TMPDIR:'/tmp',
    COREPACK_HOME:'/opt/kb-rc/corepack',
    KB_RC_PNPM_METADATA:'/opt/kb-rc/pnpm.json', KB_RC_PNPM_TARBALL:'/opt/kb-rc/pnpm-11.4.0.tgz',
    KB_CREATE_BINARY:'/inputs/kb-create', KB_CREATE_RELEASE_INDEX:'/inputs/release-index.json',
    ...(signatureExists ? { KB_CREATE_RELEASE_INDEX_SIGNATURE:'/inputs/release-index.json.sig' } : {}),
    ...(contract.indexSignatureSha256 ? { KB_CREATE_EXPECTED_INDEX_SIGNATURE_SHA256:contract.indexSignatureSha256 } : {}),
    ...(contract.releaseIndexPublicKey ? { KB_CREATE_RELEASE_INDEX_PUBLIC_KEY:contract.releaseIndexPublicKey } : {}),
    KB_CREATE_EXPECTED_BINARY_SHA256:contract.binarySha256,
    KB_CREATE_EXPECTED_INDEX_SHA256:contract.indexSha256, KB_CREATE_PACKAGE_TAG:contract.packageTag,
    KB_OFFLINE_DIRECTORY:'/inputs/offline', KB_OFFLINE_MANIFEST:'/inputs/offline/manifest.json',
    KB_OFFLINE_MANIFEST_SHA256:contract.manifestSha256, KB_OFFLINE_LOCK:'/inputs/pnpm-lock.yaml',
    KB_OFFLINE_LOCK_SHA256:contract.lockSha256, KB_RC_PACKAGES:'/inputs/packages',
    KB_RC_CANDIDATE:'/inputs/candidate', KB_RC_REGISTRY_SCRIPT:'/opt/kb-rc/candidate-package-registry.mjs',
    KB_RC_SMOKE_BINARY:'/opt/kb-rc/smoke',
  });
}
