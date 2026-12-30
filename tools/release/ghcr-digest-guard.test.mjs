import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IMAGE_NAMES } from './create-image-manifest.mjs';
import {
  DigestConflictError,
  assertValidDigest,
  checkBatchTagDigestGuard,
  checkTagDigestGuard,
  parseImageReference,
  renderPinnedComposeOverride,
  validatePinnedComposeYaml,
} from './ghcr-digest-guard.mjs';

const scriptPath = fileURLToPath(new URL('./ghcr-digest-guard.mjs', import.meta.url));
const digestA = `sha256:${'a'.repeat(64)}`;
const digestB = `sha256:${'b'.repeat(64)}`;
const commitA = '1'.repeat(40);
const commitB = '2'.repeat(40);

function makeDigestMap(prefix = '0') {
  return Object.fromEntries(
    IMAGE_NAMES.map((name, idx) => [name, `sha256:${prefix}${String(idx).padStart(63, '0')}`]),
  );
}

function makeImageRefMap(prefix = '0') {
  const digests = makeDigestMap(prefix);
  return Object.fromEntries(
    IMAGE_NAMES.map((name) => [name, `ghcr.io/kb-labs-team/${name}@${digests[name]}`]),
  );
}

// case: S-467.1
test('allows absent immutable version tag in GHCR', async () => {
  const result = await checkTagDigestGuard({
    image: 'ghcr.io/kb-labs-team/kb-gateway',
    tag: '1.8.0',
    expectedDigest: digestA,
    resolveExistingDigest: async () => null,
  });
  assert.deepEqual(result, {
    status: 'absent',
    ref: 'ghcr.io/kb-labs-team/kb-gateway:1.8.0',
    expectedDigest: digestA,
    existingDigest: null,
    existingRevision: null,
    conflict: false,
  });
});

// case: S-467.1
test('passes idempotently when existing GHCR tag points to identical digest', async () => {
  const result = await checkTagDigestGuard({
    image: 'ghcr.io/kb-labs-team/kb-gateway',
    tag: '1.8.0',
    expectedDigest: digestA,
    resolveExistingDigest: async () => digestA,
  });
  assert.deepEqual(result, {
    status: 'match',
    ref: 'ghcr.io/kb-labs-team/kb-gateway:1.8.0',
    expectedDigest: digestA,
    existingDigest: digestA,
    existingRevision: null,
    conflict: false,
  });
});

// case: S-467.1
test('requireExists rejects absent immutable tag with GHCR_TAG_MISSING', async () => {
  await assert.rejects(
    () =>
      checkTagDigestGuard({
        image: 'ghcr.io/kb-labs-team/kb-gateway',
        tag: '1.8.0',
        expectedDigest: digestA,
        requireExists: true,
        resolveExistingDigest: async () => null,
      }),
    (error) => {
      assert.ok(error instanceof DigestConflictError);
      assert.equal(error.code, 'GHCR_TAG_MISSING');
      return true;
    },
  );
});

// case: S-467.1
test('expectedRevision allows idempotent rerun for same commit and rejects differing revision', async () => {
  const rerun = await checkTagDigestGuard({
    image: 'ghcr.io/kb-labs-team/kb-gateway',
    tag: '1.8.0',
    expectedRevision: commitA,
    resolveExistingDigest: async () => digestA,
    resolveExistingRevision: async () => commitA,
  });
  assert.equal(rerun.status, 'match-revision');
  assert.equal(rerun.existingDigest, digestA);

  await assert.rejects(
    () =>
      checkTagDigestGuard({
        image: 'ghcr.io/kb-labs-team/kb-gateway',
        tag: '1.8.0',
        expectedRevision: commitA,
        resolveExistingDigest: async () => digestA,
        resolveExistingRevision: async () => commitB,
      }),
    (error) => {
      assert.ok(error instanceof DigestConflictError);
      assert.equal(error.code, 'GHCR_DIGEST_CONFLICT');
      return true;
    },
  );
});

// case: S-467.1
test('fails closed with DigestConflictError when immutable tag already points to a different digest', async () => {
  await assert.rejects(
    () =>
      checkTagDigestGuard({
        image: 'ghcr.io/kb-labs-team/kb-gateway',
        tag: '1.8.0',
        expectedDigest: digestA,
        resolveExistingDigest: async () => digestB,
      }),
    (error) => {
      assert.ok(error instanceof DigestConflictError);
      assert.equal(error.code, 'GHCR_DIGEST_CONFLICT');
      assert.equal(error.ref, 'ghcr.io/kb-labs-team/kb-gateway:1.8.0');
      assert.equal(error.expectedDigest, digestA);
      assert.equal(error.existingDigest, digestB);
      return true;
    },
  );
});

// case: S-467.1
test('rejects :latest, unpinned refs, malformed digests, and non-404 inspection errors', async () => {
  await assert.rejects(
    () =>
      checkTagDigestGuard({
        image: 'ghcr.io/kb-labs-team/kb-gateway',
        tag: 'latest',
        expectedDigest: digestA,
        resolveExistingDigest: async () => null,
      }),
    /immutable/i,
  );
  assert.throws(() => assertValidDigest('sha256:short'), /sha256/i);
  assert.throws(() => assertValidDigest(`sha256:${'A'.repeat(64)}`), /sha256/i);
  assert.throws(() => parseImageReference('ghcr.io/kb-labs-team/kb-gateway:latest', { requireDigest: true }));
  assert.throws(() => parseImageReference('ghcr.io/kb-labs-team/kb-gateway:1.8.0', { requireDigest: true }));
  assert.throws(() => parseImageReference('ghcr.io/kb-labs-team/kb-gateway', { requireDigest: true }));
  await assert.rejects(
    () =>
      checkTagDigestGuard({
        image: 'ghcr.io/kb-labs-team/kb-gateway',
        tag: '1.8.0',
        expectedDigest: digestA,
        resolveExistingDigest: async () => {
          throw new Error('HTTP 401 unauthorized');
        },
      }),
    /401 unauthorized/i,
  );
});

// case: S-467.1
test('checkBatchTagDigestGuard enforces requireExists and reports all missing or conflicting tags', async () => {
  const refs = makeImageRefMap('1');
  const existing = {
    'ghcr.io/kb-labs-team/kb-state-daemon:1.8.0': refs['kb-state-daemon'].split('@')[1],
    'ghcr.io/kb-labs-team/kb-gateway:1.8.0': digestA,
  };
  await assert.rejects(
    () =>
      checkBatchTagDigestGuard({
        images: refs,
        tag: '1.8.0',
        requireExists: true,
        resolveExistingDigest: async (ref) => existing[ref] ?? null,
      }),
    (error) => {
      assert.equal(error.code, 'GHCR_DIGEST_CONFLICT');
      assert.equal(error.conflicts.length, 7);
      assert.ok(error.conflicts.some((c) => c.code === 'GHCR_TAG_MISSING'));
      assert.ok(error.conflicts.some((c) => c.code === 'GHCR_DIGEST_CONFLICT'));
      return true;
    },
  );
});

// case: S-467.2
test('renders deterministic digest-pinned Compose override in canonical 8-service order', () => {
  const refs = makeImageRefMap('2');
  const reversed = Object.fromEntries(Object.entries(refs).reverse());
  const yaml1 = renderPinnedComposeOverride(refs);
  const yaml2 = renderPinnedComposeOverride(reversed);
  assert.equal(yaml1, yaml2);

  const validated = validatePinnedComposeYaml(yaml1);
  assert.equal(validated.valid, true);
  assert.deepEqual(validated.services, [...IMAGE_NAMES]);
  assert.deepEqual(validated.images, refs);
  assert.doesNotMatch(yaml1, /:latest/);
  assert.doesNotMatch(yaml1, /\$\{/);
});

// case: S-467.2
test('rejects unpinned tags, :latest, placeholders, missing/extra services, and malformed digests in Compose YAML', () => {
  const refs = makeImageRefMap('3');
  assert.throws(() => renderPinnedComposeOverride({ ...refs, 'kb-gateway': 'ghcr.io/kb-labs-team/kb-gateway:1.8.0' }));
  assert.throws(() => renderPinnedComposeOverride({ ...refs, 'kb-gateway': 'ghcr.io/kb-labs-team/kb-gateway:latest' }));
  assert.throws(() => renderPinnedComposeOverride({ ...refs, 'kb-gateway': `ghcr.io/kb-labs-team/kb-gateway@sha256:bad` }));
  assert.throws(() => renderPinnedComposeOverride({ ...refs, 'kb-extra': `ghcr.io/kb-labs-team/kb-extra@${digestA}` }));
  const missingOne = { ...refs };
  delete missingOne['kb-studio'];
  assert.throws(() => renderPinnedComposeOverride(missingOne));

  const validYaml = renderPinnedComposeOverride(refs);
  const withLatest = validYaml.replace(refs['kb-gateway'], 'ghcr.io/kb-labs-team/kb-gateway:latest');
  assert.throws(() => validatePinnedComposeYaml(withLatest), /latest|digest/i);
  const withPlaceholder = validYaml.replace(refs['kb-studio'], '${KB_IMAGE_REGISTRY:-ghcr.io/kb-labs-team}/kb-studio:1.8.0');
  assert.throws(() => validatePinnedComposeYaml(withPlaceholder), /placeholder|digest/i);
  const withWrongRegistry = validYaml.replace(refs['kb-mcp'], `docker.io/evil/kb-mcp@${digestA}`);
  assert.throws(() => validatePinnedComposeYaml(withWrongRegistry), /registry|prefix|service/i);
});

// case: S-467.2
test('CLI render-compose supports --digests-dir for release events and validates deterministically', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-ghcr-guard-'));
  try {
    const digestsDir = join(dir, 'digests');
    execFileSync('mkdir', ['-p', digestsDir]);
    const map = makeDigestMap('4');
    for (const name of IMAGE_NAMES) {
      writeFileSync(join(digestsDir, `${name}.json`), JSON.stringify({ image: name, digest: map[name] }));
    }
    const outPath = join(dir, 'docker-compose.pinned.yml');
    execFileSync(process.execPath, [scriptPath, 'render-compose', '--digests-dir', digestsDir, '--out', outPath]);
    const yaml = readFileSync(outPath, 'utf8');
    for (const name of IMAGE_NAMES) {
      assert.ok(yaml.includes(`image: ghcr.io/kb-labs-team/${name}@${map[name]}`), `missing pinned ref for ${name}`);
    }
    const checkOut = execFileSync(process.execPath, [scriptPath, 'validate-compose', '--file', outPath], {
      encoding: 'utf8',
    });
    const parsed = JSON.parse(checkOut);
    assert.equal(parsed.valid, true);
    assert.deepEqual(parsed.services, [...IMAGE_NAMES]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// case: S-467.1
// case: S-467.2
test('publish-platform-images.yml enforces idempotent revision guard, --require-exists, tag_latest:false, and release pinned compose upload', () => {
  const wf = readFileSync(new URL('../../.github/workflows/publish-platform-images.yml', import.meta.url), 'utf8');
  assert.match(wf, /ghcr-digest-guard\.mjs check-tag/);
  assert.match(wf, /--expected-revision "\$SOURCE_COMMIT"/);
  assert.doesNotMatch(wf, /--fail-if-exists/);
  assert.match(wf, /--require-exists/);
  assert.match(wf, /--digests-dir \.kb\/image-digests/);
  assert.match(wf, /docker-compose\.pinned\.yml/);
  assert.match(wf, /packages:\s*read/);
  assert.match(wf, /tag_latest[\s\S]*default: false/);
  assert.match(wf, /pinned_compose_artifact:/);
  assert.match(wf, /github\.event_name == 'release'/);
  assert.doesNotMatch(wf, /secrets\.(?!GITHUB_TOKEN\b)[A-Z0-9_]+/);
  const guardIdx = wf.indexOf('Guard immutable version tag against conflicting revision');
  const buildIdx = wf.indexOf('- name: Build image once with OCI labels (load for smoke check)');
  const smokeIdx = wf.indexOf('- name: Smoke-test container module resolution');
  const pushIdx = wf.indexOf('- name: Push smoke-verified image');
  assert.ok(guardIdx > 0 && buildIdx > guardIdx && smokeIdx > buildIdx && pushIdx > smokeIdx,
    'digest guard must run before single build, smoke check, and push');
});
