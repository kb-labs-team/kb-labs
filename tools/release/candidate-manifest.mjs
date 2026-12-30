#!/usr/bin/env node
import { createHash, createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  FROZEN_V2_COMPAT_WARNING,
  verifyKeyPairMatches,
} from './sign-and-seal-candidate-index.mjs';

export const CANDIDATE_MANIFEST_SCHEMA_VERSION = 1;

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const SHA256_HEX = /^[a-f0-9]{64}$/;
const COMMIT_SHA_HEX = /^[a-f0-9]{40}$/;
const DIGITS = /^[0-9]+$/;
const RUN_ID_PATTERN = /^[A-Za-z0-9._-]+$/;
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

const REQUIRED_FIELDS = [
  'schemaVersion',
  'candidateId',
  'commitSha',
  'version',
  'channel',
  'repository',
  'workflowRunId',
  'workflowRunAttempt',
  'artifactId',
  'artifactSize',
  'bundleDigest',
  'extractedManifestDigest',
  'planSha256',
];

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

function assertNonEmptyString(value, label) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

export function validateCandidateManifest(manifest) {
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('candidate manifest must be a JSON object');
  }
  const keys = Object.keys(manifest);
  for (const field of REQUIRED_FIELDS) {
    if (!(field in manifest)) {
      throw new Error(`candidate manifest is missing required field: ${field}`);
    }
  }
  for (const key of keys) {
    if (!REQUIRED_FIELDS.includes(key)) {
      throw new Error(`candidate manifest contains unexpected field: ${key}`);
    }
  }

  if (manifest.schemaVersion !== CANDIDATE_MANIFEST_SCHEMA_VERSION) {
    throw new Error(
      `unsupported candidate manifest schemaVersion: ${String(manifest.schemaVersion)} (expected ${CANDIDATE_MANIFEST_SCHEMA_VERSION})`,
    );
  }
  assertNonEmptyString(manifest.candidateId, 'candidateId');
  if (typeof manifest.commitSha !== 'string' || !COMMIT_SHA_HEX.test(manifest.commitSha)) {
    throw new Error(`commitSha must be a 40-character lowercase hex SHA, got ${String(manifest.commitSha)}`);
  }
  if (typeof manifest.version !== 'string' || !SEMVER_PATTERN.test(manifest.version)) {
    throw new Error(`version must be an exact SemVer string, got ${String(manifest.version)}`);
  }
  if (manifest.channel !== 'stable' && manifest.channel !== 'canary') {
    throw new Error(`channel must be "stable" or "canary", got ${String(manifest.channel)}`);
  }
  if (typeof manifest.repository !== 'string' || !REPOSITORY_PATTERN.test(manifest.repository)) {
    throw new Error(`repository must match owner/repo, got ${String(manifest.repository)}`);
  }
  if (typeof manifest.workflowRunId !== 'string' || !RUN_ID_PATTERN.test(manifest.workflowRunId)) {
    throw new Error(`workflowRunId must match /^[A-Za-z0-9._-]+$/, got ${String(manifest.workflowRunId)}`);
  }
  if (!Number.isInteger(manifest.workflowRunAttempt) || manifest.workflowRunAttempt < 1) {
    throw new Error(`workflowRunAttempt must be a positive integer, got ${String(manifest.workflowRunAttempt)}`);
  }
  if (typeof manifest.artifactId !== 'string' || !DIGITS.test(manifest.artifactId)) {
    throw new Error(`artifactId must be a numeric string, got ${String(manifest.artifactId)}`);
  }
  if (!Number.isInteger(manifest.artifactSize) || manifest.artifactSize < 0) {
    throw new Error(`artifactSize must be a non-negative integer, got ${String(manifest.artifactSize)}`);
  }
  for (const digestField of ['bundleDigest', 'extractedManifestDigest', 'planSha256']) {
    if (typeof manifest[digestField] !== 'string' || !SHA256_HEX.test(manifest[digestField])) {
      throw new Error(`${digestField} must be a 64-character lowercase hex SHA-256 digest`);
    }
  }
  return manifest;
}

export function buildCandidateManifest(input) {
  const manifest = {
    schemaVersion: CANDIDATE_MANIFEST_SCHEMA_VERSION,
    candidateId: input.candidateId,
    commitSha: input.commitSha,
    version: input.version,
    channel: input.channel,
    repository: input.repository,
    workflowRunId: String(input.workflowRunId ?? ''),
    workflowRunAttempt: typeof input.workflowRunAttempt === 'string' && DIGITS.test(input.workflowRunAttempt)
      ? Number.parseInt(input.workflowRunAttempt, 10)
      : input.workflowRunAttempt,
    artifactId: String(input.artifactId ?? ''),
    artifactSize: typeof input.artifactSize === 'string' && DIGITS.test(input.artifactSize)
      ? Number.parseInt(input.artifactSize, 10)
      : input.artifactSize,
    bundleDigest: String(input.bundleDigest ?? '').toLowerCase(),
    extractedManifestDigest: String(input.extractedManifestDigest ?? '').toLowerCase(),
    planSha256: String(input.planSha256 ?? '').toLowerCase(),
  };
  return validateCandidateManifest(manifest);
}

export function serializeCandidateManifest(manifest) {
  const validated = validateCandidateManifest(manifest);
  return `${JSON.stringify(validated, null, 2)}\n`;
}

export function signCandidateManifest(manifestBytes, encodedPrivateKey, expectedPublicKey) {
  const keyCheck = verifyKeyPairMatches(encodedPrivateKey, expectedPublicKey);
  if (!keyCheck.configured) {
    return { signed: false, mode: 'frozen-v2-compat', publicKey: '', signature: '' };
  }
  const privateKey = createPrivateKey({
    key: Buffer.from(encodedPrivateKey.trim(), 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
  const signature = sign(null, Buffer.from(manifestBytes), privateKey).toString('base64');
  verifyCandidateManifestSignature(manifestBytes, signature, keyCheck.publicKey);
  return {
    signed: true,
    mode: 'signed-v3',
    publicKey: keyCheck.publicKey,
    signature,
  };
}

export function verifyCandidateManifestSignature(manifestBytes, encodedSignature, expectedRawPublicKey) {
  const rawPublicKey = decodeStrictBase64(expectedRawPublicKey, 32, 'KB_CREATE_RELEASE_INDEX_PUBLIC_KEY');
  const signatureBytes = decodeStrictBase64(encodedSignature, 64, 'candidate-manifest.json.sig');
  const publicKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawPublicKey]),
    format: 'der',
    type: 'spki',
  });
  if (!verify(null, Buffer.from(manifestBytes), publicKey, signatureBytes)) {
    throw new Error('invalid candidate-manifest.json Ed25519 signature');
  }
  return true;
}

function filesUnder(directory, root = directory) {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const fullPath = join(directory, entry.name);
      if (entry.isDirectory()) return filesUnder(fullPath, root);
      if (!entry.isFile()) {
        throw new Error(`Candidate bundle contains non-file entry: ${relative(root, fullPath)}`);
      }
      return [relative(root, fullPath).split(sep).join('/')];
    })
    .sort();
}

export function computeBundleDirectoryStats(bundleDir) {
  const resolvedDir = resolve(bundleDir);
  const files = filesUnder(resolvedDir);
  let totalSize = 0;
  for (const file of files) {
    totalSize += lstatSync(join(resolvedDir, file)).size;
  }
  const shaPath = join(resolvedDir, 'bundle.sha256');
  const extractedManifestDigest = existsSync(shaPath)
    ? sha256Hex(readFileSync(shaPath))
    : sha256Hex(files.map((file) => `${sha256Hex(readFileSync(join(resolvedDir, file)))}  ./${file}\n`).join(''));
  const provenancePath = join(resolvedDir, 'provenance.json');
  const provenanceDigest = existsSync(provenancePath)
    ? String(JSON.parse(readFileSync(provenancePath, 'utf8')).bundleDigest ?? '').toLowerCase()
    : '';
  return {
    artifactSize: totalSize,
    extractedManifestDigest,
    provenanceDigest,
    fileCount: files.length,
  };
}

export function verifyCandidateBundleAgainstManifest(manifest, bundlePath, {
  signature,
  expectedPublicKey,
  manifestBytes,
} = {}) {
  const validated = validateCandidateManifest(manifest);

  const pub = (expectedPublicKey ?? '').trim();
  const sig = (signature ?? '').trim();
  if (pub || sig) {
    if (!pub) {
      throw new Error('KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required when candidate-manifest.json.sig is present');
    }
    if (!sig) {
      throw new Error('candidate-manifest.json.sig is required when KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is configured');
    }
    const bytesToVerify = manifestBytes ?? Buffer.from(serializeCandidateManifest(validated), 'utf8');
    verifyCandidateManifestSignature(bytesToVerify, sig, pub);
  }

  const resolvedPath = resolve(bundlePath);
  if (!existsSync(resolvedPath)) {
    throw new Error(`candidate bundle path does not exist: ${resolvedPath}`);
  }
  const stats = statSync(resolvedPath);

  if (stats.isFile()) {
    const bytes = readFileSync(resolvedPath);
    const actualSize = bytes.length;
    const actualDigest = sha256Hex(bytes);
    if (actualSize !== validated.artifactSize) {
      throw new Error(
        `candidate bundle size mismatch: manifest expects ${validated.artifactSize} bytes, got ${actualSize}`,
      );
    }
    if (actualDigest !== validated.bundleDigest) {
      throw new Error(
        `candidate bundle digest mismatch: manifest expects ${validated.bundleDigest}, got ${actualDigest}`,
      );
    }
    return { verified: true, mode: 'archive', actualSize, actualDigest };
  }

  if (stats.isDirectory()) {
    const dirStats = computeBundleDirectoryStats(resolvedPath);
    if (dirStats.artifactSize !== validated.artifactSize) {
      throw new Error(
        `candidate bundle directory size mismatch: manifest expects ${validated.artifactSize} bytes, got ${dirStats.artifactSize}`,
      );
    }
    if (dirStats.extractedManifestDigest !== validated.extractedManifestDigest) {
      throw new Error(
        `candidate bundle extractedManifestDigest mismatch: manifest expects ${validated.extractedManifestDigest}, got ${dirStats.extractedManifestDigest}`,
      );
    }
    const provenancePath = join(resolvedPath, 'provenance.json');
    if (existsSync(provenancePath)) {
      const provenance = JSON.parse(readFileSync(provenancePath, 'utf8'));
      const checks = [
        ['bundleDigest', provenance.bundleDigest, validated.bundleDigest],
        ['candidateId', provenance.candidateId, validated.candidateId],
        ['commit', provenance.commit, validated.commitSha],
        ['version', provenance.version, validated.version],
        ['channel', provenance.channel, validated.channel],
        ['workflowRunId', String(provenance.workflowRunId ?? ''), validated.workflowRunId],
      ];
      for (const [label, actual, expected] of checks) {
        if (actual !== expected) {
          throw new Error(`candidate provenance mismatch for ${label}: expected ${expected}, got ${String(actual)}`);
        }
      }
    } else if (dirStats.extractedManifestDigest !== validated.bundleDigest) {
      throw new Error(
        `candidate bundle digest mismatch: manifest expects ${validated.bundleDigest}, got ${dirStats.extractedManifestDigest}`,
      );
    }
    return {
      verified: true,
      mode: 'directory',
      actualSize: dirStats.artifactSize,
      actualDigest: dirStats.provenanceDigest || dirStats.extractedManifestDigest,
    };
  }

  throw new Error(`candidate bundle path must be a regular file or directory: ${resolvedPath}`);
}

export function resolveCandidateChannelAndVersion(manifest) {
  const validated = validateCandidateManifest(manifest);
  return {
    channel: validated.channel,
    version: validated.version,
  };
}

export function writeCandidateManifest({
  outputPath,
  manifest,
  signingKey = '',
  expectedPublicKey = '',
  allowUnsigned = false,
}) {
  const validated = validateCandidateManifest(manifest);
  const bytes = Buffer.from(serializeCandidateManifest(validated), 'utf8');
  const resolvedOut = resolve(outputPath);
  if (allowUnsigned) {
    // Explicit unsigned pre-sign mode (e.g. post-build before the trusted
    // signing step runs, where RELEASE_INDEX_SIGNING_KEY is intentionally absent).
    writeFileSync(resolvedOut, bytes);
    chmodSync(resolvedOut, 0o644);
    return {
      signed: false,
      mode: 'unsigned-pre-sign',
      manifestPath: resolvedOut,
      signaturePath: null,
      publicKey: '',
    };
  }
  const sigResult = signCandidateManifest(bytes, signingKey, expectedPublicKey);
  writeFileSync(resolvedOut, bytes);
  chmodSync(resolvedOut, 0o644);
  if (sigResult.signed) {
    const sigPath = `${resolvedOut}.sig`;
    writeFileSync(sigPath, `${sigResult.signature}\n`);
    chmodSync(sigPath, 0o644);
    return {
      signed: true,
      mode: 'signed-v3',
      manifestPath: resolvedOut,
      signaturePath: sigPath,
      publicKey: sigResult.publicKey,
    };
  }
  return {
    signed: false,
    mode: 'frozen-v2-compat',
    manifestPath: resolvedOut,
    signaturePath: null,
    publicKey: '',
  };
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token?.startsWith('--')) {
      throw new Error(`Expected --option argument, got ${String(token)}`);
    }
    if (token === '--allow-unsigned') {
      args['allow-unsigned'] = true;
      continue;
    }
    if (argv[i + 1] === undefined) {
      throw new Error(`Missing value for option ${token}`);
    }
    args[token.slice(2)] = argv[++i];
  }
  return args;
}

function emitCompatWarning() {
  process.stdout.write(`::warning::${FROZEN_V2_COMPAT_WARNING}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `> **Warning:** ${FROZEN_V2_COMPAT_WARNING}\n\n`);
  }
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  if (command === 'emit') {
    const bundleDir = args['bundle-dir'];
    const outputPath = args.output;
    if (!bundleDir || !outputPath) {
      throw new Error('--bundle-dir and --output are required');
    }
    const dirStats = computeBundleDirectoryStats(bundleDir);
    const provenancePath = join(resolve(bundleDir), 'provenance.json');
    const provenance = existsSync(provenancePath) ? JSON.parse(readFileSync(provenancePath, 'utf8')) : {};
    const planSha256 = args['plan-sha256']
      ?? (args['plan-path'] && existsSync(args['plan-path'])
        ? sha256Hex(readFileSync(args['plan-path']))
        : dirStats.extractedManifestDigest);
    const manifest = buildCandidateManifest({
      candidateId: args['candidate-id'] ?? provenance.candidateId,
      commitSha: args['commit-sha'] ?? provenance.commit,
      version: args.version ?? provenance.version,
      channel: args.channel ?? provenance.channel,
      repository: args.repository ?? process.env.GITHUB_REPOSITORY ?? 'kb-labs-team/kb-labs',
      workflowRunId: args['workflow-run-id'] ?? provenance.workflowRunId ?? process.env.GITHUB_RUN_ID,
      workflowRunAttempt: args['workflow-run-attempt'] ?? process.env.GITHUB_RUN_ATTEMPT ?? 1,
      artifactId: args['artifact-id'] ?? '0',
      artifactSize: args['artifact-size'] ?? dirStats.artifactSize,
      bundleDigest: args['bundle-digest'] ?? provenance.bundleDigest ?? dirStats.extractedManifestDigest,
      extractedManifestDigest: args['extracted-manifest-digest'] ?? dirStats.extractedManifestDigest,
      planSha256,
    });
    const allowUnsigned = Boolean(args['allow-unsigned']);
    const result = writeCandidateManifest({
      outputPath,
      manifest,
      allowUnsigned,
      signingKey: process.env.RELEASE_INDEX_SIGNING_KEY ?? '',
      expectedPublicKey: process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY ?? '',
    });
    if (!result.signed && !allowUnsigned) {
      emitCompatWarning();
    }
    process.stdout.write(`${JSON.stringify({ manifestPath: result.manifestPath, signed: result.signed, mode: result.mode })}\n`);
    return;
  }

  if (command === 'verify') {
    const manifestPath = args.manifest;
    const bundlePath = args['bundle-path'];
    if (!manifestPath || !bundlePath) {
      throw new Error('--manifest and --bundle-path are required');
    }
    const manifestBytes = readFileSync(resolve(manifestPath));
    const manifest = JSON.parse(manifestBytes.toString('utf8'));
    const sigPath = args.sig ? resolve(args.sig) : `${resolve(manifestPath)}.sig`;
    const signature = existsSync(sigPath) ? readFileSync(sigPath, 'utf8') : '';
    const publicKey = process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY ?? '';
    const result = verifyCandidateBundleAgainstManifest(manifest, bundlePath, {
      signature,
      expectedPublicKey: publicKey,
      manifestBytes,
    });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }

  if (command === 'resolve') {
    const manifestPath = args.manifest;
    if (!manifestPath) {
      throw new Error('--manifest is required');
    }
    const manifestBytes = readFileSync(resolve(manifestPath));
    const manifest = JSON.parse(manifestBytes.toString('utf8'));
    const sigPath = args.sig ? resolve(args.sig) : `${resolve(manifestPath)}.sig`;
    const publicKey = (process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY ?? '').trim();
    const sig = existsSync(sigPath) ? readFileSync(sigPath, 'utf8').trim() : '';
    if (publicKey || sig) {
      if (!publicKey) throw new Error('KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required when candidate-manifest.json.sig is present');
      if (!sig) throw new Error('candidate-manifest.json.sig is required when KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is configured');
      verifyCandidateManifestSignature(manifestBytes, sig, publicKey);
    }
    process.stdout.write(`${JSON.stringify(resolveCandidateChannelAndVersion(manifest))}\n`);
    return;
  }

  throw new Error('Usage: candidate-manifest.mjs <emit|verify|resolve> [options]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
