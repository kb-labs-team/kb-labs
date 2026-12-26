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
  assert.ok(
    gatewayEnv.includes('GATEWAY_PROJECT_SCOPE=${GATEWAY_PROJECT_SCOPE:-platform}'),
    'kb-gateway must default GATEWAY_PROJECT_SCOPE to platform',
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

function parseProxyHeaders(block) {
  const map = new Map();
  for (const line of block.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = /^proxy_set_header\s+(\S+)\s+(.+);$/.exec(trimmed);
    if (match) {
      map.set(match[1], match[2].trim());
    }
  }
  return map;
}

/**
 * Emulates nginx ngx_http_proxy_module inheritance:
 * if a location defines ANY proxy_set_header directive, ALL server-level
 * proxy_set_header directives are discarded for that location (`P1-10`).
 */
function evaluateEffectiveNginxLocationHeaders(nginxSource) {
  const results = [];
  const serverRegex = /server\s*\{/g;
  let match;
  while ((match = serverRegex.exec(nginxSource)) !== null) {
    let depth = 1;
    let idx = match.index + match[0].length;
    const start = idx;
    while (idx < nginxSource.length && depth > 0) {
      const ch = nginxSource[idx];
      if (ch === '{') depth += 1;
      else if (ch === '}') depth -= 1;
      idx += 1;
    }
    const serverBody = nginxSource.slice(start, idx - 1);
    const serverNameMatch = /server_name\s+([^;]+);/.exec(serverBody);
    const serverName = serverNameMatch ? serverNameMatch[1].trim() : 'unknown';

    const locations = [];
    let strippedServerBody = '';
    const locRegex = /location\s+(\S+)\s*\{/g;
    let lastEnd = 0;
    let locMatch;
    while ((locMatch = locRegex.exec(serverBody)) !== null) {
      strippedServerBody += serverBody.slice(lastEnd, locMatch.index);
      let lDepth = 1;
      let lIdx = locMatch.index + locMatch[0].length;
      const lStart = lIdx;
      while (lIdx < serverBody.length && lDepth > 0) {
        const ch = serverBody[lIdx];
        if (ch === '{') lDepth += 1;
        else if (ch === '}') lDepth -= 1;
        lIdx += 1;
      }
      locations.push({ path: locMatch[1], body: serverBody.slice(lStart, lIdx - 1) });
      lastEnd = lIdx;
      locRegex.lastIndex = lIdx;
    }
    strippedServerBody += serverBody.slice(lastEnd);
    const serverHeaders = parseProxyHeaders(strippedServerBody);
    for (const loc of locations) {
      const locHeaders = parseProxyHeaders(loc.body);
      results.push({
        serverName,
        path: loc.path,
        effective: locHeaders.size > 0 ? locHeaders : serverHeaders,
      });
    }
  }
  return results;
}

// case: S-425.4
test('kb-studio cloud container is hardened, same-origin, and paired with single-origin nginx template', () => {
  const services = parseTopLevelSection(composeRaw, 'services');
  const studioBlock = services.get('kb-studio');
  assert.ok(studioBlock, 'missing service kb-studio');

  const studioEnv = extractEnvLines(studioBlock);
  assert.ok(
    studioEnv.includes('KB_API_BASE_URL=${KB_STUDIO_API_BASE_URL:-/api/v1}'),
    'kb-studio must default KB_API_BASE_URL to same-origin /api/v1',
  );
  assert.ok(
    !studioEnv.some((entry) => entry === 'KB_API_BASE_URL=http://kb-gateway:4000/api/v1'),
    'kb-studio must never leak internal http://kb-gateway:4000 into browser runtime config',
  );
  assert.match(studioBlock, /^    read_only:\s*true\s*$/m);
  assert.match(studioBlock, /^      - ALL\s*$/m);
  assert.match(studioBlock, /^      - no-new-privileges:true\s*$/m);

  const dockerfileRaw = readFileSync(new URL('../../studio/app/Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfileRaw, /^ENV KB_API_BASE_URL=\/api\/v1\s*$/m);
  assert.match(dockerfileRaw, /^USER kb\s*$/m);

  // Verify the evaluator itself catches broken nginx header inheritance.
  const brokenSample = `
    server {
      server_name broken.example;
      proxy_set_header X-Internal-Secret "";
      location /api/ {
        proxy_set_header Upgrade $http_upgrade;
        proxy_pass http://kb-gateway:4000;
      }
    }
  `;
  const [brokenLoc] = evaluateEffectiveNginxLocationHeaders(brokenSample);
  assert.equal(brokenLoc.effective.has('X-Internal-Secret'), false);

  const nginxRaw = readFileSync(
    new URL('../../infra/nginx/cloud-gateway-studio.conf.tmpl', import.meta.url),
    'utf8',
  );
  const effectiveLocations = evaluateEffectiveNginxLocationHeaders(nginxRaw);
  assert.equal(effectiveLocations.length, 6, 'expected 6 explicit location blocks across primary + preview servers');
  for (const loc of effectiveLocations) {
    const label = `${loc.serverName} ${loc.path}`;
    assert.equal(loc.effective.get('Host'), '$host', `${label} must preserve Host`);
    assert.equal(loc.effective.get('X-Forwarded-Host'), '$host', `${label} must forward Host`);
    assert.equal(loc.effective.get('X-Forwarded-Proto'), '$scheme', `${label} must forward scheme`);
    assert.equal(loc.effective.get('X-Internal-Secret'), '""', `${label} must strip X-Internal-Secret`);
    assert.equal(loc.effective.get('X-KB-Auth-User-Id'), '""', `${label} must strip X-KB-Auth-User-Id`);
    assert.equal(loc.effective.get('X-KB-Auth-Permissions'), '""', `${label} must strip X-KB-Auth-Permissions`);
    if (
      loc.path === '/hosts/' ||
      loc.path === '/api/' ||
      loc.serverName.includes('KB_PREVIEW_DOMAIN')
    ) {
      assert.equal(loc.effective.get('Upgrade'), '$http_upgrade', `${label} must forward Upgrade`);
      assert.equal(loc.effective.get('Connection'), '$connection_upgrade', `${label} must forward Connection`);
    }
  }
  assert.match(nginxRaw, /location \/hosts\/ \{[\s\S]*?client_max_body_size 55m;[\s\S]*?proxy_pass http:\/\/kb-gateway:4000;/);
  assert.match(nginxRaw, /location \/api\/ \{[\s\S]*?proxy_buffering off;[\s\S]*?proxy_pass http:\/\/kb-gateway:4000;/);
  assert.match(nginxRaw, /location \/auth\/ \{[\s\S]*?proxy_pass http:\/\/kb-gateway:4000;/);
  assert.match(nginxRaw, /location \/plugins\/ \{[\s\S]*?proxy_pass http:\/\/kb-gateway:4000;/);
  assert.match(nginxRaw, /server_name \*\.\$\{KB_PREVIEW_DOMAIN\};[\s\S]*?location \/ \{[\s\S]*?proxy_pass http:\/\/kb-gateway:4000;/);
});
