import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// case: S-375.1
test('host-owned runtime packages use shared HTTP without a Marketplace adapter dependency', () => {
  const workspaceRoot = fileURLToPath(new URL('../..', import.meta.url));
  const workspace = JSON.parse(execFileSync('corepack', ['pnpm', '-r', 'list', '--depth', '-1', '--json'], {
    cwd: workspaceRoot,
    encoding: 'utf8',
  }));
  const manifests = new Map(workspace.map(({ path }) => {
    const manifest = JSON.parse(readFileSync(join(path, 'package.json'), 'utf8'));
    return [manifest.name, manifest];
  }));

  const adapter = '@kb-labs/adapters-service-transport-http';
  for (const root of ['@kb-labs/host-app', '@kb-labs/project-runtime-app', '@kb-labs/gateway-app']) {
    const manifest = manifests.get(root);
    assert.ok(manifest, `workspace package ${root} exists`);
    assert.ok(manifest.dependencies?.['@kb-labs/shared-http'], `${root} depends on shared HTTP at runtime`);

    const visited = new Set();
    const visit = (name) => {
      if (visited.has(name)) return;
      visited.add(name);
      const current = manifests.get(name);
      for (const dependency of [
        ...Object.keys(current?.dependencies ?? {}),
        ...Object.keys(current?.optionalDependencies ?? {}),
      ]) {
        if (manifests.has(dependency)) visit(dependency);
      }
    };
    visit(root);
    assert.equal(visited.has(adapter), false, `${root} production dependency closure excludes ${adapter}`);
  }
});

test('Marketplace transport adapter stays within the SDK-only adapter boundary', () => {
  const workspaceRoot = fileURLToPath(new URL('../..', import.meta.url));
  const adapterPath = join(workspaceRoot, 'adapters/service-transport-http');
  const sharedHttpPath = join(workspaceRoot, 'shared/http');
  const adapter = JSON.parse(readFileSync(join(adapterPath, 'package.json'), 'utf8'));
  const sharedHttp = JSON.parse(readFileSync(join(sharedHttpPath, 'package.json'), 'utf8'));
  const adapterTransport = readFileSync(join(adapterPath, 'src/transport.ts'), 'utf8');

  assert.equal(adapter.dependencies?.['@kb-labs/shared-http'], undefined,
    'extension package must not declare @kb-labs/shared-http as a runtime dependency (S-268.15)');
  assert.equal(adapter.peerDependencies?.['@kb-labs/shared-http'], undefined,
    'adapter must not declare forbidden @kb-labs/shared-http peer dependency');
  assert.equal(adapter.devDependencies?.['@kb-labs/shared-http'], undefined,
    'adapter must not declare forbidden @kb-labs/shared-http dev dependency');
  assert.equal(adapter.peerDependencies?.['@kb-labs/sdk'], 'workspace:*',
    'adapter must bind to the platform via @kb-labs/sdk peer dependency');
  assert.deepEqual(sharedHttp.exports?.['./service-transport'], {
    types: './dist/service-transport.d.ts',
    import: './dist/service-transport.js',
  }, 'shared-http must keep publishing the typed transport subpath for platform services');
  assert.match(adapterTransport, /from '@kb-labs\/sdk'/,
    'adapter transport must import contracts from @kb-labs/sdk');
  assert.doesNotMatch(adapterTransport, /@kb-labs\/shared-http/,
    'adapter transport must not import @kb-labs/shared-http directly');
});
