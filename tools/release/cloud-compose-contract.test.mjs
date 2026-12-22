import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const composePath = new URL('../../infra/docker-compose.backend.yml', import.meta.url);
const composeRaw = readFileSync(composePath, 'utf8');

const KB_SERVICES = [
  'kb-state-daemon',
  'kb-marketplace-registry',
  'kb-marketplace',
  'kb-gateway',
  'kb-rest-api',
  'kb-workflow',
  'kb-mcp',
  'kb-studio',
];

const ALL_SERVICES = ['kb-redis', 'kb-minio', ...KB_SERVICES];

const EXPECTED_PROBES = {
  'kb-redis': 'redis-cli',
  'kb-minio': 'mc',
  'kb-state-daemon': 'http://127.0.0.1:7777/health',
  'kb-marketplace-registry': 'http://127.0.0.1:5071/health',
  'kb-marketplace': 'http://127.0.0.1:5070/health',
  'kb-gateway': 'http://127.0.0.1:4000/health',
  'kb-rest-api': 'http://127.0.0.1:5050/health',
  'kb-workflow': 'http://127.0.0.1:7778/health',
  'kb-mcp': 'http://127.0.0.1:7779/health',
  'kb-studio': 'http://127.0.0.1:3000/',
};

function parseTopLevelSection(source, sectionName) {
  const lines = source.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => line === `${sectionName}:`);
  assert.notEqual(startIdx, -1, `missing top-level section "${sectionName}:"`);
  const entries = new Map();
  let currentKey = null;
  let currentLines = [];

  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^[A-Za-z0-9_-]+:/.test(line)) break;
    const entryMatch = /^  ([a-zA-Z0-9_-]+):\s*$/.exec(line);
    if (entryMatch) {
      if (currentKey !== null) {
        entries.set(currentKey, currentLines.join('\n'));
      }
      currentKey = entryMatch[1];
      currentLines = [];
      continue;
    }
    if (currentKey !== null) {
      currentLines.push(line);
    }
  }
  if (currentKey !== null) {
    entries.set(currentKey, currentLines.join('\n'));
  }
  return entries;
}

function parseMemToMiB(spec) {
  const match = /^([0-9]+)(m|g)$/i.exec(spec);
  assert.ok(match, `unsupported memory limit format: ${spec}`);
  const value = Number(match[1]);
  return match[2].toLowerCase() === 'g' ? value * 1024 : value;
}

function extractIndentedSubBlock(serviceBlock, key) {
  const lines = serviceBlock.split(/\r?\n/);
  const startIdx = lines.findIndex((line) => new RegExp(`^    ${key}:\\s*$`).test(line));
  if (startIdx === -1) return null;
  const body = [];
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === '' || line.trim().startsWith('#')) {
      body.push(line);
      continue;
    }
    if (!line.startsWith('      ')) break;
    body.push(line);
  }
  return body.join('\n');
}

function extractEnvLines(serviceBlock) {
  const envBlock = extractIndentedSubBlock(serviceBlock, 'environment');
  if (!envBlock) return [];
  return envBlock
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2).trim());
}

function extractVolumeLines(serviceBlock) {
  const volBlock = extractIndentedSubBlock(serviceBlock, 'volumes');
  if (!volBlock) return [];
  return volBlock
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('- '))
    .map((line) => line.slice(2).trim());
}

test('all 8 KB services preserve BASE_IMAGE_TAG pins', () => {
  const services = parseTopLevelSection(composeRaw, 'services');
  assert.deepEqual([...services.keys()].sort(), [...ALL_SERVICES].sort());

  for (const svc of KB_SERVICES) {
    const block = services.get(svc);
    assert.ok(block, `missing service ${svc}`);
    const imagePattern = new RegExp(
      `^    image:\\s+\\$\\{KB_IMAGE_REGISTRY:-ghcr\\.io/kb-labs-team\\}/${svc}:\\$\\{BASE_IMAGE_TAG:\\?[^}]+\\}\\s*$`,
      'm',
    );
    assert.match(block, imagePattern, `${svc} must pin image tag with \${BASE_IMAGE_TAG:?...}`);
  }
});

test('all 10 services define real healthchecks and overridable 4GB-VPS resource limits', () => {
  const services = parseTopLevelSection(composeRaw, 'services');
  let totalMemMiB = 0;
  let coreMemMiB = 0;

  for (const svc of ALL_SERVICES) {
    const block = services.get(svc);
    assert.ok(block, `missing service ${svc}`);

    const healthcheck = extractIndentedSubBlock(block, 'healthcheck');
    assert.ok(healthcheck, `${svc} must define a healthcheck`);
    assert.match(healthcheck, /^      test:\s*\[/m, `${svc} healthcheck must define CMD test array`);
    assert.match(healthcheck, /^      interval:\s*\S+/m, `${svc} healthcheck must define interval`);
    assert.match(healthcheck, /^      timeout:\s*\S+/m, `${svc} healthcheck must define timeout`);
    assert.match(healthcheck, /^      retries:\s*[0-9]+/m, `${svc} healthcheck must define retries`);
    assert.ok(
      healthcheck.includes(EXPECTED_PROBES[svc]),
      `${svc} healthcheck must probe ${EXPECTED_PROBES[svc]}`,
    );

    const memMatch = /^    mem_limit:\s*\$\{(KB_[A-Z0-9_]+_MEM_LIMIT):-([0-9]+[mg])\}\s*$/m.exec(block);
    assert.ok(memMatch, `${svc} must define overridable mem_limit \${KB_*_MEM_LIMIT:-<size>}`);
    const memMiB = parseMemToMiB(memMatch[2]);
    totalMemMiB += memMiB;
    if (!/^    profiles:\s*\[registry\]/m.test(block)) {
      coreMemMiB += memMiB;
    }

    const cpusMatch = /^    cpus:\s*"?\$\{(KB_[A-Z0-9_]+_CPUS):-([0-9]+(?:\.[0-9]+)?)\}"?\s*$/m.exec(block);
    assert.ok(cpusMatch, `${svc} must define overridable cpus \${KB_*_CPUS:-<num>}`);
    assert.ok(Number(cpusMatch[2]) > 0, `${svc} default cpus must be positive`);
  }

  // Registry healthcheck must pass the container's GATEWAY_INTERNAL_SECRET env var (S-268.23).
  const registryHealth = extractIndentedSubBlock(services.get('kb-marketplace-registry'), 'healthcheck');
  assert.match(registryHealth, /x-internal-secret/);
  assert.match(registryHealth, /process\.env\.GATEWAY_INTERNAL_SECRET/);

  assert.ok(totalMemMiB <= 4096, `default mem_limit sum with registry (${totalMemMiB} MiB) exceeds 4 GB VPS`);
  assert.ok(coreMemMiB <= 3584, `default core mem_limit sum (${coreMemMiB} MiB) leaves less than 512 MiB headroom on 4 GB VPS`);
});

test('stateful services mount declared persistent named volumes at real paths', () => {
  const services = parseTopLevelSection(composeRaw, 'services');
  const volumes = parseTopLevelSection(composeRaw, 'volumes');

  const expectedMounts = [
    ['kb-redis', 'redis_data:/data'],
    ['kb-minio', 'minio_data:/data'],
    ['kb-state-daemon', 'state_data:/app/.kb/data/state'],
    ['kb-marketplace-registry', 'registry_data:/app/.kb/data'],
    ['kb-gateway', 'gateway_data:/app/.kb/data'],
    ['kb-workflow', 'gateway_data:/app/.kb/data'],
  ];

  for (const [svc, mount] of expectedMounts) {
    const [volumeName] = mount.split(':');
    assert.ok(volumes.has(volumeName), `top-level volume "${volumeName}" must be declared`);
    assert.match(volumes.get(volumeName), /^    name:\s*\$\{/m, `volume "${volumeName}" name must be overridable`);
    const mounts = extractVolumeLines(services.get(svc));
    assert.ok(mounts.includes(mount), `${svc} must mount ${mount}`);
  }

  const stateEnv = extractEnvLines(services.get('kb-state-daemon'));
  assert.ok(
    stateEnv.some((entry) => entry === 'KB_STATE_DAEMON_DATA_ROOT=${KB_STATE_DAEMON_DATA_ROOT:-/app/.kb/data/state}'),
    'kb-state-daemon must point KB_STATE_DAEMON_DATA_ROOT at the persistent mount',
  );
});

test('secured-mode defaults, fail-closed env pass-through, and zero hardcoded secrets', () => {
  const services = parseTopLevelSection(composeRaw, 'services');

  const gatewayEnv = extractEnvLines(services.get('kb-gateway'));
  assert.ok(
    gatewayEnv.includes('KB_GATEWAY_AUTH_MODE=${KB_GATEWAY_AUTH_MODE:-secured}'),
    'kb-gateway must default KB_GATEWAY_AUTH_MODE to secured',
  );

  const registryEnv = extractEnvLines(services.get('kb-marketplace-registry'));
  assert.ok(
    registryEnv.includes('KB_REGISTRY_OFFICIAL_PUBLISHER_NAMESPACES=${KB_REGISTRY_OFFICIAL_PUBLISHER_NAMESPACES:-}'),
    'kb-marketplace-registry must default KB_REGISTRY_OFFICIAL_PUBLISHER_NAMESPACES to empty (fail closed)',
  );

  const secretKeyRe = /(SECRET|PASSWORD|TOKEN|API_KEY|PRIVATE_KEY|SIGNING_KEY)/i;
  for (const [svc, block] of services) {
    for (const entry of extractEnvLines(block)) {
      const eqIdx = entry.indexOf('=');
      if (eqIdx === -1) continue;
      const key = entry.slice(0, eqIdx).trim();
      const val = entry.slice(eqIdx + 1).trim();
      if (secretKeyRe.test(key)) {
        assert.match(
          val,
          /^\$\{[A-Z0-9_]+(?::\?[^}]+)?\}$/,
          `${svc} secret env ${key} must be passed via \${VAR} or \${VAR:?...}, got: ${val}`,
        );
      }
    }
  }

  assert.doesNotMatch(
    composeRaw,
    /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|glpat-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|xoxb-[A-Za-z0-9-]+)\b/,
    'compose template must not contain hardcoded token patterns',
  );
});

test('kb-workflow stays pinned to replicas: 1 (ADR-0037)', () => {
  const services = parseTopLevelSection(composeRaw, 'services');
  const deployBlock = extractIndentedSubBlock(services.get('kb-workflow'), 'deploy');
  assert.ok(deployBlock, 'kb-workflow must define deploy block');
  assert.match(deployBlock, /^      replicas:\s*1\s*$/m, 'kb-workflow deploy.replicas must be 1');
});
