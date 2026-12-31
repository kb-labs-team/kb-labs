#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { verifyKeyPairMatches } from './sign-and-seal-candidate-index.mjs';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const SHA256_HEX = /^[a-f0-9]{64}$/;
const COMMIT_SHA_HEX = /^[a-f0-9]{40}$/;
const ZERO_SHA = '0'.repeat(40);
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function decodeStrictBase64(encoded, expectedLength, label) {
  if (typeof encoded !== 'string') {
    throw new Error(`${label} must be a strict standard-base64 string`);
  }
  const trimmed = encoded.trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) {
    throw new Error(`${label} must be valid standard base64`);
  }
  const bytes = Buffer.from(trimmed, 'base64');
  if (bytes.toString('base64') !== trimmed) {
    throw new Error(`${label} must use canonical standard base64 encoding`);
  }
  if (bytes.length !== expectedLength) {
    throw new Error(`${label} must decode to ${expectedLength} bytes, got ${bytes.length}`);
  }
  return bytes;
}

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
}

function signBytes(bytes, encodedPrivateKey, expectedPublicKey) {
  const keyCheck = verifyKeyPairMatches(encodedPrivateKey, expectedPublicKey);
  if (!keyCheck.configured) {
    throw new Error('Cannot sign v3 channel pointer without both RELEASE_INDEX_SIGNING_KEY and KB_CREATE_RELEASE_INDEX_PUBLIC_KEY');
  }
  const privateKey = createPrivateKey({
    key: Buffer.from(encodedPrivateKey.trim(), 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const signature = sign(null, Buffer.from(bytes), privateKey).toString('base64');
  verifyBytesSignature(bytes, signature, keyCheck.publicKey, 'signature');
  return { signature, publicKey: keyCheck.publicKey };
}

function verifyBytesSignature(bytes, encodedSignature, expectedRawPublicKey, label) {
  const rawPublicKey = decodeStrictBase64(expectedRawPublicKey, 32, 'KB_CREATE_RELEASE_INDEX_PUBLIC_KEY');
  const signatureBytes = decodeStrictBase64(encodedSignature, 64, label);
  const publicKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawPublicKey]),
    format: 'der',
    type: 'spki',
  });
  if (!verify(null, Buffer.from(bytes), publicKey, signatureBytes)) {
    throw new Error(`invalid ${label} Ed25519 signature`);
  }
  return true;
}

function parseSemver(version) {
  if (typeof version !== 'string') {
    throw new Error(`Invalid SemVer version: ${String(version)}`);
  }
  const match = SEMVER_RE.exec(version);
  if (!match) {
    throw new Error(`Invalid SemVer version: ${version}`);
  }
  return {
    major: Number.parseInt(match[1], 10),
    minor: Number.parseInt(match[2], 10),
    patch: Number.parseInt(match[3], 10),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (const field of ['major', 'minor', 'patch']) {
    if (pa[field] !== pb[field]) {
      return pa[field] > pb[field] ? 1 : -1;
    }
  }
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (ia === ib) continue;
    const na = /^\d+$/.test(ia);
    const nb = /^\d+$/.test(ib);
    if (na && nb) {
      return Number.parseInt(ia, 10) > Number.parseInt(ib, 10) ? 1 : -1;
    }
    if (na) return -1;
    if (nb) return 1;
    return ia > ib ? 1 : -1;
  }
  return 0;
}

export function validateChannelV3Payload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('channel.v3.json payload must be an object');
  }
  if (payload.schema !== 3) {
    throw new Error(`Unsupported channel.v3.json schema: ${String(payload.schema)} (expected 3)`);
  }
  if (payload.channel !== 'stable' && payload.channel !== 'canary') {
    throw new Error(`Invalid channel in channel.v3.json: ${String(payload.channel)}`);
  }
  if (typeof payload.tag !== 'string' || payload.tag.trim().length === 0) {
    throw new Error('channel.v3.json tag is required');
  }
  if (typeof payload.candidateId !== 'string' || payload.candidateId.trim().length === 0) {
    throw new Error('channel.v3.json candidateId is required');
  }
  parseSemver(payload.platformVersion);
  parseSemver(payload.launcherVersion);
  if (!Number.isInteger(payload.sequence) || payload.sequence < 1) {
    throw new Error(`channel.v3.json sequence must be a positive integer, got ${String(payload.sequence)}`);
  }
  if (typeof payload.releaseIndexSha256 !== 'string' || !SHA256_HEX.test(payload.releaseIndexSha256)) {
    throw new Error('channel.v3.json releaseIndexSha256 must be 64 lowercase hex characters');
  }
  if (typeof payload.launcherBootstrapSha256 !== 'string' || !SHA256_HEX.test(payload.launcherBootstrapSha256)) {
    throw new Error('channel.v3.json launcherBootstrapSha256 must be 64 lowercase hex characters');
  }
  if (
    payload.previousPointerCommit !== '' &&
    payload.previousPointerCommit !== null &&
    (typeof payload.previousPointerCommit !== 'string' || !COMMIT_SHA_HEX.test(payload.previousPointerCommit))
  ) {
    throw new Error('channel.v3.json previousPointerCommit must be a 40-char lowercase hex SHA or empty string');
  }
  return payload;
}

function validateLauncherBinaryEntry(entry, expectedLauncherVersion, index) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new Error(`launcher-bootstrap.json binaries[${index}] must be an object`);
  }
  for (const requiredStr of ['os', 'arch', 'filename']) {
    if (typeof entry[requiredStr] !== 'string' || entry[requiredStr].trim().length === 0) {
      throw new Error(`launcher-bootstrap.json binaries[${index}].${requiredStr} must be a non-empty string`);
    }
  }
  const binaryVersion = entry.launcherVersion ?? entry.version;
  if (typeof binaryVersion !== 'string' || binaryVersion.trim().length === 0) {
    throw new Error(`launcher-bootstrap.json binaries[${index}].launcherVersion is required`);
  }
  if (binaryVersion !== expectedLauncherVersion) {
    throw new Error(
      `launcher-bootstrap.json binaries[${index}] version ${binaryVersion} does not match launcherVersion ${expectedLauncherVersion}`,
    );
  }
  if (!Number.isInteger(entry.sizeBytes) || entry.sizeBytes <= 0) {
    throw new Error(`launcher-bootstrap.json binaries[${index}].sizeBytes must be a positive integer`);
  }
  const normalizedSha = typeof entry.sha256 === 'string' ? entry.sha256.trim().toLowerCase() : '';
  if (!SHA256_HEX.test(normalizedSha)) {
    throw new Error(`launcher-bootstrap.json binaries[${index}].sha256 must be 64 lowercase hex characters`);
  }
  return {
    id: typeof entry.id === 'string' && entry.id.trim().length > 0 ? entry.id : 'kb-create',
    version: binaryVersion,
    launcherVersion: binaryVersion,
    os: entry.os,
    arch: entry.arch,
    url: typeof entry.url === 'string' ? entry.url : '',
    filename: entry.filename,
    sha256: normalizedSha,
    sizeBytes: entry.sizeBytes,
  };
}

export function buildLauncherBootstrap({
  channel,
  tag,
  candidateId,
  platformVersion,
  launcherVersion,
  sequence,
  releaseIndexSha256,
  binaries,
  signingKey,
  expectedPublicKey,
}) {
  if (channel !== 'stable' && channel !== 'canary') {
    throw new Error(`Invalid channel: ${String(channel)}`);
  }
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new Error(`sequence must be a positive integer, got ${String(sequence)}`);
  }
  if (!SHA256_HEX.test(releaseIndexSha256)) {
    throw new Error('releaseIndexSha256 must be 64 lowercase hex characters');
  }
  parseSemver(platformVersion);
  parseSemver(launcherVersion);

  if (!Array.isArray(binaries) || binaries.length === 0) {
    throw new Error('launcher-bootstrap.json binaries must be a non-empty array');
  }
  const seenTargets = new Set();
  const validatedBinaries = binaries.map((entry, idx) => {
    const normalized = validateLauncherBinaryEntry(entry, launcherVersion, idx);
    const key = `${normalized.os}/${normalized.arch}`;
    if (seenTargets.has(key)) {
      throw new Error(`launcher-bootstrap.json contains duplicate binary target: ${key}`);
    }
    seenTargets.add(key);
    return normalized;
  }).sort((a, b) => a.filename.localeCompare(b.filename));

  const bootstrap = {
    schema: 'kb.create.launcher-bootstrap/v3',
    channel,
    tag,
    candidateId,
    platformVersion,
    launcherVersion,
    sequence,
    releaseIndexSha256,
    binaries: validatedBinaries,
  };
  const bootstrapBytes = Buffer.from(`${JSON.stringify(bootstrap, null, 2)}\n`, 'utf8');
  const { signature, publicKey } = signBytes(bootstrapBytes, signingKey, expectedPublicKey);
  const launcherBootstrapSha256 = sha256Hex(bootstrapBytes);
  return {
    bootstrap,
    bootstrapBytes,
    bootstrapSig: `${signature}\n`,
    launcherBootstrapSha256,
    publicKey,
  };
}

// Alias matching WP 4 / review naming.
export const buildLauncherBootstrapV3 = buildLauncherBootstrap;

export function buildChannelV3Envelope({
  channel,
  tag,
  candidateId,
  platformVersion,
  launcherVersion,
  sequence,
  releaseIndexSha256,
  launcherBootstrapSha256,
  previousPointerCommit = '',
  signingKey,
  expectedPublicKey,
}) {
  const payload = validateChannelV3Payload({
    schema: 3,
    channel,
    tag,
    candidateId,
    platformVersion,
    launcherVersion,
    sequence,
    releaseIndexSha256,
    launcherBootstrapSha256,
    previousPointerCommit: previousPointerCommit ?? '',
  });
  const payloadJson = canonicalJson(payload);
  const payloadBytes = Buffer.from(payloadJson, 'utf8');
  const { signature, publicKey } = signBytes(payloadBytes, signingKey, expectedPublicKey);
  const envelope = { payload, signature };
  // Embed the EXACT canonical signed payload bytes verbatim so Go's
  // json.RawMessage verifies the exact same byte slice without re-formatting.
  const envelopeBytes = Buffer.from(
    `{"payload":${payloadJson},"signature":${JSON.stringify(signature)}}\n`,
    'utf8',
  );
  return { envelope, envelopeBytes, publicKey };
}

export function verifyChannelV3Envelope(envelope, expectedRawPublicKey) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) {
    throw new Error('channel.v3.json must be a JSON object');
  }
  const payload = validateChannelV3Payload(envelope.payload);
  const payloadBytes = Buffer.from(canonicalJson(payload), 'utf8');
  verifyBytesSignature(payloadBytes, envelope.signature, expectedRawPublicKey, 'channel.v3.json');
  return payload;
}

export function verifyLauncherBootstrapSignature(bootstrapBytes, encodedSignature, expectedRawPublicKey) {
  return verifyBytesSignature(bootstrapBytes, encodedSignature, expectedRawPublicKey, 'launcher-bootstrap.json.sig');
}

export function assertMonotonicPromotion({ nextPayload, previousPayload, allowRollback = false }) {
  const next = validateChannelV3Payload(nextPayload);
  if (!previousPayload) {
    return next;
  }
  const prev = validateChannelV3Payload(previousPayload);
  if (next.channel !== prev.channel) {
    throw new Error(`channel mismatch: cannot promote ${next.channel} onto ${prev.channel}`);
  }
  if (next.sequence <= prev.sequence) {
    throw new Error(
      `stale or replayed promotion sequence: next sequence ${next.sequence} must be strictly greater than previous sequence ${prev.sequence}`,
    );
  }
  if (!allowRollback) {
    const semverCmp = compareSemver(next.platformVersion, prev.platformVersion);
    if (semverCmp <= 0) {
      throw new Error(
        `stale or downgraded promotion version: ${next.platformVersion} must be greater than ${prev.platformVersion}`,
      );
    }
  }
  return next;
}

export function buildSignedV3PointerArtifacts({
  channel,
  tag,
  candidateId,
  platformVersion,
  launcherVersion,
  sequence,
  releaseIndexSha256,
  binaries = [],
  previousPointerCommit = '',
  previousPayload = null,
  signingKey,
  expectedPublicKey,
  allowRollback = false,
}) {
  const bootstrapResult = buildLauncherBootstrap({
    channel,
    tag,
    candidateId,
    platformVersion,
    launcherVersion,
    sequence,
    releaseIndexSha256,
    binaries,
    signingKey,
    expectedPublicKey,
  });
  const channelResult = buildChannelV3Envelope({
    channel,
    tag,
    candidateId,
    platformVersion,
    launcherVersion,
    sequence,
    releaseIndexSha256,
    launcherBootstrapSha256: bootstrapResult.launcherBootstrapSha256,
    previousPointerCommit,
    signingKey,
    expectedPublicKey,
  });
  assertMonotonicPromotion({
    nextPayload: channelResult.envelope.payload,
    previousPayload,
    allowRollback,
  });
  return {
    bootstrap: bootstrapResult.bootstrap,
    launcherBootstrapBytes: bootstrapResult.bootstrapBytes,
    launcherBootstrapSig: bootstrapResult.bootstrapSig,
    launcherBootstrapSha256: bootstrapResult.launcherBootstrapSha256,
    channelV3: channelResult.envelope,
    channelV3Bytes: channelResult.envelopeBytes,
    publicKey: channelResult.publicKey,
  };
}

// Forward-only rollback: never resets the pointer branch backwards.
// Emits a new pointer commit with sequence = failedSequence + 1 and
// previousPointerCommit = failedHeadSha, recomputes launcherBootstrapSha256,
// and signs fresh launcher-bootstrap.json + channel.v3.json.
export function buildForwardRollbackPointer({
  channel,
  failedHeadSha,
  failedPointer,
  targetTag,
  targetCandidateId,
  targetPlatformVersion,
  targetLauncherVersion,
  targetReleaseIndexSha256,
  targetBinaries = [],
  signingKey,
  expectedPublicKey,
}) {
  if (typeof failedHeadSha !== 'string' || !COMMIT_SHA_HEX.test(failedHeadSha)) {
    throw new Error(`failedHeadSha must be a 40-char lowercase hex commit SHA, got ${String(failedHeadSha)}`);
  }
  const failedPayload = verifyChannelV3Envelope(failedPointer, expectedPublicKey);
  if (failedPayload.channel !== channel) {
    throw new Error(`failed pointer channel ${failedPayload.channel} does not match ${channel}`);
  }
  const nextSequence = failedPayload.sequence + 1;
  return buildSignedV3PointerArtifacts({
    channel,
    tag: targetTag,
    candidateId: targetCandidateId,
    platformVersion: targetPlatformVersion,
    launcherVersion: targetLauncherVersion,
    sequence: nextSequence,
    releaseIndexSha256: targetReleaseIndexSha256,
    binaries: targetBinaries,
    previousPointerCommit: failedHeadSha,
    previousPayload: failedPayload,
    signingKey,
    expectedPublicKey,
    allowRollback: true,
  });
}

function runGit(repoDir, args, { input, env } = {}) {
  const result = spawnSync('git', args, {
    cwd: repoDir,
    input,
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || '').trim();
    const error = new Error(`git ${args.join(' ')} failed (exit ${result.status}): ${detail}`);
    error.exitCode = result.status;
    error.stderr = detail;
    throw error;
  }
  return result.stdout.trim();
}

function runGitBuffer(repoDir, args, { input, env } = {}) {
  const result = spawnSync('git', args, {
    cwd: repoDir,
    input,
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) {
    const detail = ((result.stderr?.toString('utf8') || result.stdout?.toString('utf8') || '')).trim();
    const error = new Error(`git ${args.join(' ')} failed (exit ${result.status}): ${detail}`);
    error.exitCode = result.status;
    error.stderr = detail;
    throw error;
  }
  return result.stdout;
}

export function readPointerBranchHead({ repoDir, remote = 'origin', channel }) {
  const ref = `refs/heads/release-pointers/${channel}`;
  const out = runGit(repoDir, ['ls-remote', remote, ref]);
  if (!out) {
    return '';
  }
  const [sha] = out.split(/\s+/);
  if (!COMMIT_SHA_HEX.test(sha)) {
    throw new Error(`Unexpected remote SHA for ${ref}: ${sha}`);
  }
  return sha;
}

export function readPointerFilesAtCommit({ repoDir, remote = 'origin', channel, commitSha }) {
  const ref = `refs/heads/release-pointers/${channel}`;
  runGit(repoDir, ['fetch', '--no-tags', remote, `${ref}:refs/remotes/${remote}/release-pointers/${channel}`]);
  const headSha = commitSha || runGit(repoDir, ['rev-parse', `refs/remotes/${remote}/release-pointers/${channel}`]);
  // Preserve exact committed bytes without trimming or appending newlines so
  // Ed25519 signature verification and SHA-256 checks validate the true blob.
  const channelV3Bytes = runGitBuffer(repoDir, ['show', `${headSha}:channel.v3.json`]);
  const launcherBootstrapBytes = runGitBuffer(repoDir, ['show', `${headSha}:launcher-bootstrap.json`]);
  const launcherBootstrapSig = runGitBuffer(repoDir, ['show', `${headSha}:launcher-bootstrap.json.sig`]).toString('utf8');
  return {
    headSha,
    channelV3: JSON.parse(channelV3Bytes.toString('utf8')),
    channelV3Bytes,
    launcherBootstrapBytes,
    launcherBootstrapSig,
  };
}

// Atomic Git CAS push against refs/heads/release-pointers/<channel>.
// Uses `git push --force-with-lease=refs/heads/release-pointers/<channel>:<expectedParentSha>`
// and fails closed whenever the remote HEAD has moved concurrently.
export function pushPointerBranchCas({
  repoDir,
  remote = 'origin',
  channel,
  expectedParentSha = '',
  commitMessage,
  files,
  authorName = 'KB Labs Release Bot',
  authorEmail = 'release-bot@kblabs.ru',
}) {
  if (channel !== 'stable' && channel !== 'canary') {
    throw new Error(`Invalid channel: ${String(channel)}`);
  }
  const normalizedExpected = expectedParentSha === ZERO_SHA ? '' : (expectedParentSha ?? '').trim();
  if (normalizedExpected && !COMMIT_SHA_HEX.test(normalizedExpected)) {
    throw new Error(`expectedParentSha must be a 40-char lowercase hex SHA or empty, got ${expectedParentSha}`);
  }
  const ref = `refs/heads/release-pointers/${channel}`;
  const tempDir = mkdtempSync(join(tmpdir(), 'kb-pointer-cas-'));
  try {
    const entries = Object.entries(files).sort(([a], [b]) => a.localeCompare(b));
    const treeLines = entries.map(([name, content]) => {
      if (name.includes('/') || name.includes('..') || !name) {
        throw new Error(`Invalid pointer file name: ${name}`);
      }
      const filePath = join(tempDir, name);
      const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      writeFileSync(filePath, buf);
      const blobSha = runGit(repoDir, ['hash-object', '-w', filePath]);
      return `100644 blob ${blobSha}\t${name}`;
    });
    const treeSha = runGit(repoDir, ['mktree'], { input: `${treeLines.join('\n')}\n` });
    const commitArgs = ['commit-tree', treeSha];
    if (normalizedExpected) {
      // Ensure parent commit is available locally when constructing the child commit.
      const hasParent = spawnSync('git', ['cat-file', '-e', `${normalizedExpected}^{commit}`], { cwd: repoDir }).status === 0;
      if (!hasParent) {
        runGit(repoDir, ['fetch', '--no-tags', remote, ref]);
      }
      commitArgs.push('-p', normalizedExpected);
    }
    commitArgs.push('-m', commitMessage);
    const newCommitSha = runGit(repoDir, commitArgs, {
      env: {
        GIT_AUTHOR_NAME: authorName,
        GIT_AUTHOR_EMAIL: authorEmail,
        GIT_COMMITTER_NAME: authorName,
        GIT_COMMITTER_EMAIL: authorEmail,
      },
    });
    const lease = normalizedExpected ? `${ref}:${normalizedExpected}` : `${ref}:`;
    runGit(repoDir, ['push', `--force-with-lease=${lease}`, remote, `${newCommitSha}:${ref}`]);
    return { commitSha: newCommitSha, ref, parentSha: normalizedExpected };
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
}

// Serialized legacy binaries-<channel>/channel.json reconciler reading exclusively
// from HEAD of refs/heads/release-pointers/<channel>. Explicitly marks the output
// as a non-authoritative compatibility mirror.
export function reconcileLegacyChannelMirror({
  repoDir,
  remote = 'origin',
  channel,
  expectedPublicKey,
  previousHistory = [],
}) {
  const { headSha, channelV3, launcherBootstrapBytes, launcherBootstrapSig } = readPointerFilesAtCommit({
    repoDir,
    remote,
    channel,
  });
  const payload = verifyChannelV3Envelope(channelV3, expectedPublicKey);
  if (payload.channel !== channel) {
    throw new Error(`HEAD pointer channel ${payload.channel} does not match ${channel}`);
  }
  verifyLauncherBootstrapSignature(launcherBootstrapBytes, launcherBootstrapSig, expectedPublicKey);
  const actualBootstrapSha = sha256Hex(launcherBootstrapBytes);
  if (actualBootstrapSha !== payload.launcherBootstrapSha256) {
    throw new Error(
      `launcher-bootstrap.json SHA-256 mismatch at ${headSha}: channel.v3.json expects ${payload.launcherBootstrapSha256}, got ${actualBootstrapSha}`,
    );
  }
  const history = [...new Set([payload.tag, ...previousHistory])].slice(0, 3);
  return {
    schema: 2,
    channel: payload.channel,
    tag: payload.tag,
    candidateId: payload.candidateId,
    indexDigest: payload.releaseIndexSha256,
    history,
    authoritative: false,
    compatMirror: true,
    sourceRef: `refs/heads/release-pointers/${channel}`,
    sourceCommit: headSha,
    sequence: payload.sequence,
  };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i]?.startsWith('--') || argv[i + 1] === undefined) {
      throw new Error('Expected paired --option value arguments');
    }
    args[argv[i].slice(2)] = argv[i + 1];
  }
  return args;
}

function loadBinariesFromArgs(args, launcherVersion) {
  if (args['binaries-json']) {
    return JSON.parse(args['binaries-json']);
  }
  if (args['binary-manifest']) {
    const manifest = JSON.parse(readFileSync(args['binary-manifest'], 'utf8'));
    const baseUrl = (args['binaries-base-url'] ?? '').replace(/\/+$/, '');
    const assetsDir = args['assets-dir'] ?? '';
    return (manifest.binaries ?? []).map((b) => {
      const sizeBytes = Number.isInteger(b.sizeBytes) && b.sizeBytes > 0
        ? b.sizeBytes
        : (assetsDir ? readFileSync(join(assetsDir, b.filename)).length : 0);
      return {
        id: b.id ?? 'kb-create',
        os: b.os,
        arch: b.arch,
        version: launcherVersion,
        launcherVersion,
        filename: b.filename,
        sha256: b.sha256,
        sizeBytes,
        url: b.url ?? (baseUrl ? `${baseUrl}/${b.filename}` : ''),
      };
    });
  }
  throw new Error('Either --binaries-json or --binary-manifest is required');
}

function writeStagedArtifacts(outputDir, artifacts, legacyMirror) {
  if (!outputDir) return;
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(join(outputDir, 'channel.v3.json'), artifacts.channelV3Bytes);
  writeFileSync(join(outputDir, 'launcher-bootstrap.json'), artifacts.launcherBootstrapBytes);
  writeFileSync(join(outputDir, 'launcher-bootstrap.json.sig'), artifacts.launcherBootstrapSig);
  writeFileSync(join(outputDir, 'channel.legacy.json'), `${JSON.stringify(legacyMirror, null, 2)}\n`);
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  if (command === 'prepare-bootstrap') {
    const channel = args.channel;
    const repoDir = args['repo-dir'] ?? process.cwd();
    const remote = args.remote ?? 'origin';
    const tag = args.tag;
    const candidateId = args['candidate-id'];
    const platformVersion = args['platform-version'];
    const launcherVersion = args['launcher-version'] ?? platformVersion;
    const releaseIndexSha256 = args['release-index-sha256']
      ?? (args['release-index'] ? sha256Hex(readFileSync(args['release-index'])) : '');
    const outputDir = args['output-dir'];
    if (!outputDir) throw new Error('prepare-bootstrap requires --output-dir');
    const signingKey = process.env.RELEASE_INDEX_SIGNING_KEY ?? '';
    const expectedPublicKey = process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY ?? '';
    const binaries = loadBinariesFromArgs(args, launcherVersion);
    const currentHeadSha = readPointerBranchHead({ repoDir, remote, channel });
    let previousPayload = null;
    if (currentHeadSha) {
      const current = readPointerFilesAtCommit({ repoDir, remote, channel, commitSha: currentHeadSha });
      previousPayload = verifyChannelV3Envelope(current.channelV3, expectedPublicKey);
    }
    const sequence = previousPayload ? previousPayload.sequence + 1 : 1;
    const bootstrapResult = buildLauncherBootstrap({
      channel,
      tag,
      candidateId,
      platformVersion,
      launcherVersion,
      sequence,
      releaseIndexSha256,
      binaries,
      signingKey,
      expectedPublicKey,
    });
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(outputDir, 'launcher-bootstrap.json'), bootstrapResult.bootstrapBytes);
    writeFileSync(join(outputDir, 'launcher-bootstrap.json.sig'), bootstrapResult.bootstrapSig);
    process.stdout.write(`${JSON.stringify({
      sequence,
      tag,
      candidateId,
      platformVersion,
      launcherVersion,
      releaseIndexSha256,
      launcherBootstrapSha256: bootstrapResult.launcherBootstrapSha256,
      previousPointerCommit: currentHeadSha,
    }, null, 2)}\n`);
    return;
  }

  if (command === 'promote') {
    const channel = args.channel;
    const repoDir = args['repo-dir'] ?? process.cwd();
    const remote = args.remote ?? 'origin';
    const tag = args.tag;
    const candidateId = args['candidate-id'];
    const platformVersion = args['platform-version'];
    const launcherVersion = args['launcher-version'] ?? platformVersion;
    const releaseIndexSha256 = args['release-index-sha256']
      ?? (args['release-index'] ? sha256Hex(readFileSync(args['release-index'])) : '');
    const signingKey = process.env.RELEASE_INDEX_SIGNING_KEY ?? '';
    const expectedPublicKey = process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY ?? '';
    const bootstrapPath = args['bootstrap-path'];
    const bootstrapSigPath = args['bootstrap-sig-path'];
    if (Boolean(bootstrapPath) !== Boolean(bootstrapSigPath)) {
      throw new Error('promote requires both --bootstrap-path and --bootstrap-sig-path when supplying pre-built bootstrap artifacts');
    }
    const currentHeadSha = readPointerBranchHead({ repoDir, remote, channel });
    let previousPayload = null;
    let previousHistory = [];
    if (currentHeadSha) {
      const current = readPointerFilesAtCommit({ repoDir, remote, channel, commitSha: currentHeadSha });
      previousPayload = verifyChannelV3Envelope(current.channelV3, expectedPublicKey);
      previousHistory = [previousPayload.tag];
    }
    const sequence = previousPayload ? previousPayload.sequence + 1 : 1;
    let artifacts;
    if (bootstrapPath && bootstrapSigPath) {
      const bootstrapBytes = readFileSync(bootstrapPath);
      const bootstrapSig = readFileSync(bootstrapSigPath, 'utf8');
      verifyLauncherBootstrapSignature(bootstrapBytes, bootstrapSig, expectedPublicKey);
      const bootstrap = JSON.parse(bootstrapBytes.toString('utf8'));
      if (bootstrap.schema !== 'kb.create.launcher-bootstrap/v3') {
        throw new Error(`unexpected pre-built launcher-bootstrap.json schema: ${bootstrap.schema}`);
      }
      if (bootstrap.sequence !== sequence) {
        throw new Error(`pre-built launcher-bootstrap.json sequence ${bootstrap.sequence} does not match expected next sequence ${sequence} (concurrent promotion detected)`);
      }
      if (
        bootstrap.channel !== channel
        || bootstrap.tag !== tag
        || bootstrap.candidateId !== candidateId
        || bootstrap.platformVersion !== platformVersion
        || bootstrap.launcherVersion !== launcherVersion
        || bootstrap.releaseIndexSha256 !== releaseIndexSha256
      ) {
        throw new Error('pre-built launcher-bootstrap.json metadata does not match promote arguments');
      }
      const launcherBootstrapSha256 = sha256Hex(bootstrapBytes);
      const channelResult = buildChannelV3Envelope({
        channel,
        tag,
        candidateId,
        platformVersion,
        launcherVersion,
        sequence,
        releaseIndexSha256,
        launcherBootstrapSha256,
        previousPointerCommit: currentHeadSha,
        signingKey,
        expectedPublicKey,
      });
      assertMonotonicPromotion({
        nextPayload: channelResult.envelope.payload,
        previousPayload,
      });
      artifacts = {
        bootstrap,
        launcherBootstrapBytes: bootstrapBytes,
        launcherBootstrapSig: bootstrapSig,
        launcherBootstrapSha256,
        channelV3: channelResult.envelope,
        channelV3Bytes: channelResult.envelopeBytes,
        publicKey: channelResult.publicKey,
      };
    } else {
      const binaries = loadBinariesFromArgs(args, launcherVersion);
      artifacts = buildSignedV3PointerArtifacts({
        channel,
        tag,
        candidateId,
        platformVersion,
        launcherVersion,
        sequence,
        releaseIndexSha256,
        binaries,
        previousPointerCommit: currentHeadSha,
        previousPayload,
        signingKey,
        expectedPublicKey,
      });
    }
    const pushed = pushPointerBranchCas({
      repoDir,
      remote,
      channel,
      expectedParentSha: currentHeadSha,
      commitMessage: `promote ${channel} ${tag} (seq ${sequence})`,
      files: {
        'channel.v3.json': artifacts.channelV3Bytes,
        'launcher-bootstrap.json': artifacts.launcherBootstrapBytes,
        'launcher-bootstrap.json.sig': artifacts.launcherBootstrapSig,
      },
    });
    const legacyMirror = reconcileLegacyChannelMirror({
      repoDir,
      remote,
      channel,
      expectedPublicKey,
      previousHistory,
    });
    writeStagedArtifacts(args['output-dir'], artifacts, legacyMirror);
    process.stdout.write(`${JSON.stringify({
      ...pushed,
      sequence,
      tag,
      candidateId,
      platformVersion,
      launcherVersion,
      releaseIndexSha256,
      launcherBootstrapSha256: artifacts.launcherBootstrapSha256,
      legacyMirror,
    }, null, 2)}\n`);
    return;
  }

  if (command === 'rollback') {
    const channel = args.channel;
    const repoDir = args['repo-dir'] ?? process.cwd();
    const remote = args.remote ?? 'origin';
    const failedHeadSha = args['failed-head-sha'];
    const signingKey = process.env.RELEASE_INDEX_SIGNING_KEY ?? '';
    const expectedPublicKey = process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY ?? '';
    const currentHeadSha = readPointerBranchHead({ repoDir, remote, channel });
    if (failedHeadSha && currentHeadSha !== failedHeadSha) {
      throw new Error(`rollback CAS precondition failed: remote HEAD is ${currentHeadSha}, expected ${failedHeadSha}`);
    }
    const effectiveFailedSha = failedHeadSha || currentHeadSha;
    const failedState = readPointerFilesAtCommit({ repoDir, remote, channel, commitSha: effectiveFailedSha });
    const failedPayload = verifyChannelV3Envelope(failedState.channelV3, expectedPublicKey);

    const hasAnyTargetFlag = Boolean(
      args['target-tag']
      || args['target-candidate-id']
      || args['target-platform-version']
      || args['target-launcher-version']
      || args['target-release-index-sha256']
      || args['target-release-index']
      || args['binaries-json']
      || args['binary-manifest'],
    );
    const hasAllRequiredTargetFlags = Boolean(
      args['target-tag']
      && args['target-candidate-id']
      && args['target-platform-version']
      && (args['target-release-index-sha256'] || args['target-release-index'])
      && (args['binaries-json'] || args['binary-manifest']),
    );
    if (hasAnyTargetFlag && !hasAllRequiredTargetFlags) {
      throw new Error('rollback accepts either all explicit --target-* / binaries flags or none (auto-resolving previousPointerCommit)');
    }

    let targetTag;
    let targetCandidateId;
    let targetPlatformVersion;
    let targetLauncherVersion;
    let targetReleaseIndexSha256;
    let targetBinaries;
    if (hasAnyTargetFlag) {
      targetTag = args['target-tag'];
      targetCandidateId = args['target-candidate-id'];
      targetPlatformVersion = args['target-platform-version'];
      targetLauncherVersion = args['target-launcher-version'] ?? targetPlatformVersion;
      targetReleaseIndexSha256 = args['target-release-index-sha256']
        ?? (args['target-release-index'] ? sha256Hex(readFileSync(args['target-release-index'])) : '');
      targetBinaries = loadBinariesFromArgs(args, targetLauncherVersion);
    } else {
      const prevCommit = failedPayload.previousPointerCommit;
      if (!prevCommit || !COMMIT_SHA_HEX.test(prevCommit) || prevCommit === effectiveFailedSha) {
        throw new Error(`rollback cannot auto-resolve target: failed pointer ${effectiveFailedSha} has no valid distinct previousPointerCommit`);
      }
      const prevState = readPointerFilesAtCommit({ repoDir, remote, channel, commitSha: prevCommit });
      const prevPayload = verifyChannelV3Envelope(prevState.channelV3, expectedPublicKey);
      if (prevPayload.channel !== channel) {
        throw new Error(`previous pointer channel ${prevPayload.channel} does not match ${channel}`);
      }
      verifyLauncherBootstrapSignature(prevState.launcherBootstrapBytes, prevState.launcherBootstrapSig, expectedPublicKey);
      const prevBootstrapSha = sha256Hex(prevState.launcherBootstrapBytes);
      if (prevBootstrapSha !== prevPayload.launcherBootstrapSha256) {
        throw new Error(`previous launcher-bootstrap.json SHA-256 mismatch at ${prevCommit}: expected ${prevPayload.launcherBootstrapSha256}, got ${prevBootstrapSha}`);
      }
      const prevBootstrap = JSON.parse(prevState.launcherBootstrapBytes.toString('utf8'));
      targetTag = prevPayload.tag;
      targetCandidateId = prevPayload.candidateId;
      targetPlatformVersion = prevPayload.platformVersion;
      targetLauncherVersion = prevPayload.launcherVersion;
      targetReleaseIndexSha256 = prevPayload.releaseIndexSha256;
      targetBinaries = prevBootstrap.binaries;
    }

    const artifacts = buildForwardRollbackPointer({
      channel,
      failedHeadSha: effectiveFailedSha,
      failedPointer: failedState.channelV3,
      targetTag,
      targetCandidateId,
      targetPlatformVersion,
      targetLauncherVersion,
      targetReleaseIndexSha256,
      targetBinaries,
      signingKey,
      expectedPublicKey,
    });
    const pushed = pushPointerBranchCas({
      repoDir,
      remote,
      channel,
      expectedParentSha: effectiveFailedSha,
      commitMessage: `forward rollback ${channel} to ${targetTag} (seq ${artifacts.channelV3.payload.sequence})`,
      files: {
        'channel.v3.json': artifacts.channelV3Bytes,
        'launcher-bootstrap.json': artifacts.launcherBootstrapBytes,
        'launcher-bootstrap.json.sig': artifacts.launcherBootstrapSig,
      },
    });
    const legacyMirror = reconcileLegacyChannelMirror({
      repoDir,
      remote,
      channel,
      expectedPublicKey,
      previousHistory: [failedState.channelV3.payload.tag],
    });
    writeStagedArtifacts(args['output-dir'], artifacts, legacyMirror);
    process.stdout.write(`${JSON.stringify({
      ...pushed,
      sequence: artifacts.channelV3.payload.sequence,
      tag: targetTag,
      candidateId: targetCandidateId,
      platformVersion: targetPlatformVersion,
      launcherVersion: targetLauncherVersion,
      releaseIndexSha256: targetReleaseIndexSha256,
      launcherBootstrapSha256: artifacts.launcherBootstrapSha256,
      legacyMirror,
    }, null, 2)}\n`);
    return;
  }

  if (command === 'reconcile-legacy') {
    const channel = args.channel;
    const repoDir = args['repo-dir'] ?? process.cwd();
    const remote = args.remote ?? 'origin';
    const expectedPublicKey = process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY ?? '';
    const mirror = reconcileLegacyChannelMirror({ repoDir, remote, channel, expectedPublicKey });
    process.stdout.write(`${JSON.stringify(mirror, null, 2)}\n`);
    return;
  }

  throw new Error('Usage: promote-channel-pointer.mjs <prepare-bootstrap|promote|rollback|reconcile-legacy> [options]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
