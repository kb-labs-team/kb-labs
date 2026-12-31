#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, verify } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// ASN.1 SPKI DER prefix for a raw 32-byte Ed25519 public key (RFC 8410).
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const SIGN_SCRIPT_PATH = resolve(fileURLToPath(new URL('../kb-create/scripts/sign-release-index.mjs', import.meta.url)));

export const FROZEN_V2_COMPAT_WARNING =
  'Unsigned frozen v2 compat mode: both RELEASE_INDEX_SIGNING_KEY and KB_CREATE_RELEASE_INDEX_PUBLIC_KEY are unset; skipping v3 signing, channel.v3.json, and negative tamper smoke.';

const OPTIONAL_DETACHED_ARTIFACTS = [
  'release-index.v3.json',
  'launcher-bootstrap.json',
  'candidate-manifest.json',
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

export function deriveRawPublicKeyFromPrivateKey(encodedPrivateKey) {
  if (typeof encodedPrivateKey !== 'string' || encodedPrivateKey.trim().length === 0) {
    throw new Error('RELEASE_INDEX_SIGNING_KEY is required');
  }
  let privateKey;
  try {
    privateKey = createPrivateKey({
      key: Buffer.from(encodedPrivateKey.trim(), 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
  } catch (error) {
    throw new Error('RELEASE_INDEX_SIGNING_KEY must be standard-base64 PKCS#8 Ed25519 private-key DER', { cause: error });
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error('RELEASE_INDEX_SIGNING_KEY must contain an Ed25519 private key');
  }
  const jwk = createPublicKey(privateKey).export({ format: 'jwk' });
  return Buffer.from(jwk.x, 'base64url').toString('base64');
}

export function verifyKeyPairMatches(encodedPrivateKey, expectedPublicKey, { channel = 'stable' } = {}) {
  const priv = (encodedPrivateKey ?? '').trim();
  const pub = (expectedPublicKey ?? '').trim();
  if (!priv && !pub) {
    // Explicit frozen v2 compat mode on both stable and canary when neither key is set.
    return { configured: false, mode: 'frozen-v2-compat', publicKey: '', channel };
  }
  if (!priv && pub) {
    throw new Error('RELEASE_INDEX_SIGNING_KEY is required when KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is configured');
  }
  if (priv && !pub) {
    throw new Error('KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required when RELEASE_INDEX_SIGNING_KEY is configured');
  }

  // Validate public key format strictly before comparing.
  decodeStrictBase64(pub, 32, 'KB_CREATE_RELEASE_INDEX_PUBLIC_KEY');
  const derivedPublicKey = deriveRawPublicKeyFromPrivateKey(priv);
  if (derivedPublicKey !== pub) {
    throw new Error('RELEASE_INDEX_SIGNING_KEY does not match KB_CREATE_RELEASE_INDEX_PUBLIC_KEY');
  }
  return { configured: true, mode: 'signed-v3', publicKey: derivedPublicKey, channel };
}

export function resolveSigningGate({ signingKey = '', publicKey = '', bundleSigPresent = false } = {}) {
  const priv = (signingKey ?? '').trim();
  const pub = (publicKey ?? '').trim();
  if (!priv && !pub) {
    if (bundleSigPresent) {
      throw new Error('KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required when release-index.json.sig is present');
    }
    return { signed: false, mode: 'frozen-v2-compat', publicKey: '' };
  }
  if (!priv && pub) {
    throw new Error('RELEASE_INDEX_SIGNING_KEY is required when KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is configured');
  }
  if (priv && !pub) {
    throw new Error('KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required when RELEASE_INDEX_SIGNING_KEY is configured');
  }
  const verified = verifyKeyPairMatches(priv, pub);
  return { signed: true, mode: 'signed-v3', publicKey: verified.publicKey };
}

// Separate gate strictly for consumer/verification-only jobs (such as
// release-train.yml verify_scorecard) that receive KB_CREATE_RELEASE_INDEX_PUBLIC_KEY
// without RELEASE_INDEX_SIGNING_KEY. Build/sign jobs must always use resolveSigningGate.
export function resolveConsumerVerificationGate({ publicKey = '', bundleSigPresent = false } = {}) {
  const pub = (publicKey ?? '').trim();
  if (!pub && !bundleSigPresent) {
    return { verify: false, signed: false, mode: 'frozen-v2-compat', publicKey: '' };
  }
  if (!pub && bundleSigPresent) {
    throw new Error('KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required when release-index.json.sig is present');
  }
  if (pub && !bundleSigPresent) {
    throw new Error('release-index.json.sig is required when KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is configured');
  }
  decodeStrictBase64(pub, 32, 'KB_CREATE_RELEASE_INDEX_PUBLIC_KEY');
  return { verify: true, signed: true, mode: 'signed-v3', publicKey: pub };
}

export function verifyArtifactSignature(artifactBytes, encodedSignature, expectedRawPublicKey, label = 'release-index.json.sig') {
  const rawPublicKey = decodeStrictBase64(expectedRawPublicKey, 32, 'KB_CREATE_RELEASE_INDEX_PUBLIC_KEY');
  const signatureBytes = decodeStrictBase64(encodedSignature, 64, label);
  const publicKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawPublicKey]),
    format: 'der',
    type: 'spki',
  });
  if (!verify(null, artifactBytes, publicKey, signatureBytes)) {
    throw new Error(`invalid ${label.replace(/\.sig$/, '')} Ed25519 signature`);
  }
  return true;
}

export function verifyReleaseIndexSignature(indexBytes, encodedSignature, expectedRawPublicKey) {
  return verifyArtifactSignature(indexBytes, encodedSignature, expectedRawPublicKey, 'release-index.json.sig');
}

function filesUnder(directory, root = directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = join(directory, entry.name);
    if (entry.isDirectory()) return filesUnder(fullPath, root);
    if (!entry.isFile()) {
      throw new Error(`Candidate bundle contains a non-file entry: ${relative(root, fullPath)}`);
    }
    return [relative(root, fullPath).split(sep).join('/')];
  }).sort();
}

function payloadDigest(bundleDir, provenance, modes) {
  const payload = filesUnder(bundleDir)
    .filter((file) => file !== 'provenance.json' && file !== 'bundle.sha256' && file !== 'bundle.modes')
    .map((file) => {
      const mode = modes.get(file);
      if (!mode) {
        throw new Error(`Candidate payload digest cannot include unindexed file: ${file}`);
      }
      return `${file}\0${mode}\0${sha256Hex(readFileSync(join(bundleDir, file)))}\n`;
    })
    .join('');
  const policyIdentity = JSON.stringify({
    schema: provenance.schema,
    candidateId: provenance.candidateId,
    commit: provenance.commit,
    flow: provenance.flow,
    version: provenance.version,
    channel: provenance.channel,
    workflowRunId: provenance.workflowRunId,
    gate: provenance.gate,
  });
  return sha256Hex(`${payload}\0${policyIdentity}\0${sha256Hex(readFileSync(join(bundleDir, 'bundle.modes')))}`);
}

// Recomputes bundle.modes, provenance.json (bundleDigest), and bundle.sha256
// using the exact contract enforced by plugins/release/src/shared/candidate-bundle.ts.
export function sealCandidateBundle(bundlePath) {
  const bundleDir = resolve(bundlePath);
  const provenancePath = join(bundleDir, 'provenance.json');
  const provenance = JSON.parse(readFileSync(provenancePath, 'utf8'));
  if (provenance.schema !== 'kb.release-provenance/3') {
    throw new Error(`Unsupported candidate provenance schema: ${provenance.schema}`);
  }

  const modeFiles = filesUnder(bundleDir).filter((file) => file !== 'bundle.sha256' && file !== 'bundle.modes');
  const modeMap = new Map();
  const modeLines = modeFiles.map((file) => {
    const mode = (lstatSync(join(bundleDir, file)).mode & 0o777).toString(8);
    modeMap.set(file, mode);
    return `${mode}  ./${file}\n`;
  }).join('');
  writeFileSync(join(bundleDir, 'bundle.modes'), modeLines);
  chmodSync(join(bundleDir, 'bundle.modes'), 0o644);

  const { bundleDigest: _oldDigest, ...provenanceIdentity } = provenance;
  const bundleDigest = payloadDigest(bundleDir, provenanceIdentity, modeMap);
  const completeProvenance = { ...provenanceIdentity, bundleDigest };
  writeFileSync(provenancePath, `${JSON.stringify(completeProvenance, null, 2)}\n`);
  chmodSync(provenancePath, modeMap.get('provenance.json') ? Number.parseInt(modeMap.get('provenance.json'), 8) : 0o644);

  const checksumFiles = filesUnder(bundleDir).filter((file) => file !== 'bundle.sha256');
  const checksumLines = checksumFiles
    .map((file) => `${sha256Hex(readFileSync(join(bundleDir, file)))}  ./${file}\n`)
    .join('');
  writeFileSync(join(bundleDir, 'bundle.sha256'), checksumLines);
  chmodSync(join(bundleDir, 'bundle.sha256'), 0o644);

  return completeProvenance;
}

function computeDirectoryStatsForManifest(bundleDir) {
  const files = filesUnder(bundleDir);
  let artifactSize = 0;
  for (const file of files) {
    artifactSize += lstatSync(join(bundleDir, file)).size;
  }
  const shaPath = join(bundleDir, 'bundle.sha256');
  const extractedManifestDigest = existsSync(shaPath)
    ? sha256Hex(readFileSync(shaPath))
    : sha256Hex(files.map((file) => `${sha256Hex(readFileSync(join(bundleDir, file)))}  ./${file}\n`).join(''));
  return { artifactSize, extractedManifestDigest };
}

export function signAndSealCandidateBundle({
  bundleDir,
  signingKey,
  expectedPublicKey,
  channel,
  manifestPath,
  v3IndexPath,
  signScriptPath = SIGN_SCRIPT_PATH,
}) {
  if (channel !== 'stable' && channel !== 'canary') {
    throw new Error(`Invalid channel: ${String(channel)}`);
  }
  const keyCheck = verifyKeyPairMatches(signingKey, expectedPublicKey, { channel });
  if (!keyCheck.configured) {
    return { signed: false, mode: 'frozen-v2-compat', publicKey: '', signedArtifacts: [] };
  }

  const resolvedBundleDir = resolve(bundleDir);
  const indexPath = join(resolvedBundleDir, 'release-index.json');
  const signaturePath = join(resolvedBundleDir, 'release-index.json.sig');
  if (!existsSync(indexPath)) {
    throw new Error(`Candidate bundle is missing release-index.json: ${indexPath}`);
  }

  const signFile = (targetPath, label) => {
    const sigPath = `${targetPath}.sig`;
    const signResult = spawnSync(process.execPath, [signScriptPath, targetPath, sigPath], {
      encoding: 'utf8',
      env: { ...process.env, RELEASE_INDEX_SIGNING_KEY: signingKey.trim() },
    });
    if (signResult.status !== 0) {
      throw new Error(`sign-release-index.mjs failed for ${label}: ${(signResult.stderr || signResult.stdout || '').trim()}`);
    }
    chmodSync(sigPath, 0o644);
    const emittedPublicKey = signResult.stdout.trim();
    if (emittedPublicKey !== keyCheck.publicKey) {
      throw new Error(`Emitted signing public key for ${label} does not match verified key pair`);
    }
    verifyArtifactSignature(
      readFileSync(targetPath),
      readFileSync(sigPath, 'utf8'),
      emittedPublicKey,
      `${label}.sig`,
    );
    return { label, sigPath, emittedPublicKey };
  };

  const primary = signFile(indexPath, 'release-index.json');
  const signedArtifacts = ['release-index.json'];
  for (const optionalArtifact of OPTIONAL_DETACHED_ARTIFACTS) {
    const optionalPath = join(resolvedBundleDir, optionalArtifact);
    if (existsSync(optionalPath)) {
      signFile(optionalPath, optionalArtifact);
      signedArtifacts.push(optionalArtifact);
    }
  }

  const completeProvenance = sealCandidateBundle(resolvedBundleDir);

  // If release-index.v3.json was emitted as a sibling outside bundleDir (so the
  // sealed v2 bundle stays untouched), sign and verify its detached .sig here.
  let signedV3IndexPath = null;
  if (v3IndexPath && existsSync(resolve(v3IndexPath))) {
    const resolvedV3IndexPath = resolve(v3IndexPath);
    if (!signedArtifacts.includes('release-index.v3.json') || resolvedV3IndexPath !== join(resolvedBundleDir, 'release-index.v3.json')) {
      signFile(resolvedV3IndexPath, 'release-index.v3.json');
      if (!signedArtifacts.includes('release-index.v3.json')) {
        signedArtifacts.push('release-index.v3.json');
      }
    }
    signedV3IndexPath = resolvedV3IndexPath;
  }

  // After final bundle sealing, refresh and sign any sibling candidate-manifest.json
  // so its bundleDigest, artifactSize, and extractedManifestDigest match the final sealed bytes.
  let signedManifestPath = null;
  if (manifestPath && existsSync(resolve(manifestPath))) {
    const resolvedManifestPath = resolve(manifestPath);
    const manifestObj = JSON.parse(readFileSync(resolvedManifestPath, 'utf8'));
    const stats = computeDirectoryStatsForManifest(resolvedBundleDir);
    const updatedManifest = {
      ...manifestObj,
      bundleDigest: completeProvenance.bundleDigest,
      artifactSize: stats.artifactSize,
      extractedManifestDigest: stats.extractedManifestDigest,
    };
    writeFileSync(resolvedManifestPath, `${JSON.stringify(updatedManifest, null, 2)}\n`);
    chmodSync(resolvedManifestPath, 0o644);
    signFile(resolvedManifestPath, 'candidate-manifest.json');
    signedArtifacts.push('candidate-manifest.json');
    signedManifestPath = resolvedManifestPath;
  }

  return {
    signed: true,
    mode: 'signed-v3',
    publicKey: primary.emittedPublicKey,
    bundleDigest: completeProvenance.bundleDigest,
    signaturePath,
    signatureSha256: sha256Hex(readFileSync(signaturePath)),
    signedArtifacts,
    signedManifestPath,
    signedV3IndexPath,
    provenance: completeProvenance,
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

function writeCompatNotice(channel) {
  process.stdout.write(`::warning::${FROZEN_V2_COMPAT_WARNING} (channel=${channel})\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      [
        '## Signing Gate: Frozen v2 Compat Mode',
        '',
        `> **Warning:** ${FROZEN_V2_COMPAT_WARNING}`,
        '',
        `- **channel:** \`${channel}\``,
        '- **mode:** `frozen-v2-compat`',
        '',
      ].join('\n'),
    );
  }
}

function writeGitHubOutputs(values) {
  if (!process.env.GITHUB_OUTPUT) return;
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n');
  appendFileSync(process.env.GITHUB_OUTPUT, `${lines}\n`);
}

function main() {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  if (command === 'verify-keypair') {
    const channel = args.channel ?? 'stable';
    const result = verifyKeyPairMatches(
      process.env.RELEASE_INDEX_SIGNING_KEY,
      process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY,
      { channel },
    );
    if (result.configured) {
      process.stdout.write(`Verified Ed25519 signing key pair matches public key ${result.publicKey}\n`);
      writeGitHubOutputs({ signed: 'true', mode: 'signed-v3' });
    } else {
      writeCompatNotice(channel);
      writeGitHubOutputs({ signed: 'false', mode: 'frozen-v2-compat' });
    }
    return;
  }

  if (command === 'verify-sig') {
    const indexPath = resolve(args.index ?? '');
    const sigPath = resolve(args.sig ?? '');
    const label = args.label ?? 'release-index.json.sig';
    const publicKey = process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY ?? '';
    if (!args.index || !args.sig) {
      throw new Error('--index and --sig are required');
    }
    if (!existsSync(indexPath)) throw new Error(`Missing release index: ${indexPath}`);
    if (!existsSync(sigPath)) throw new Error(`Missing release index signature: ${sigPath}`);
    verifyArtifactSignature(readFileSync(indexPath), readFileSync(sigPath, 'utf8'), publicKey, label);
    process.stdout.write(`Verified Ed25519 signature for ${indexPath}\n`);
    return;
  }

  if (command === 'verify-consumer-gate') {
    const indexPath = args.index ? resolve(args.index) : '';
    const sigPath = args.sig ? resolve(args.sig) : '';
    const channel = args.channel ?? 'stable';
    const sigPresent = Boolean(sigPath && existsSync(sigPath));
    const result = resolveConsumerVerificationGate({
      publicKey: process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY ?? '',
      bundleSigPresent: sigPresent,
    });
    if (result.verify) {
      if (!indexPath || !existsSync(indexPath)) {
        throw new Error(`Missing release index: ${indexPath}`);
      }
      verifyArtifactSignature(readFileSync(indexPath), readFileSync(sigPath, 'utf8'), result.publicKey, args.label ?? 'release-index.json.sig');
      process.stdout.write(`Verified Ed25519 signature for ${indexPath}\n`);
      writeGitHubOutputs({ signed: 'true', mode: 'signed-v3' });
    } else {
      writeCompatNotice(channel);
      writeGitHubOutputs({ signed: 'false', mode: 'frozen-v2-compat' });
    }
    return;
  }

  if (command === 'sign-and-seal') {
    const bundleDir = args['bundle-dir'];
    const channel = args.channel ?? 'stable';
    const manifestPath = args.manifest;
    const v3IndexPath = args['v3-index'];
    if (!bundleDir) throw new Error('--bundle-dir is required');
    const result = signAndSealCandidateBundle({
      bundleDir,
      signingKey: process.env.RELEASE_INDEX_SIGNING_KEY ?? '',
      expectedPublicKey: process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY ?? '',
      channel,
      manifestPath,
      v3IndexPath,
    });
    if (!result.signed) {
      writeCompatNotice(channel);
      writeGitHubOutputs({ signed: 'false', mode: 'frozen-v2-compat' });
      return;
    }
    process.stdout.write(`Signed ${result.signedArtifacts.join(', ')} and re-sealed candidate bundle.\n`);
    process.stdout.write(`Trusted candidate bundle digest: ${result.bundleDigest}\n`);
    writeGitHubOutputs({ signed: 'true', mode: 'signed-v3' });
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        [
          '## Signed candidate bundle trust values (post-signing)',
          '',
          `- **mode:** \`signed-v3\``,
          `- **bundleDigest:** \`${result.bundleDigest}\``,
          `- **releaseIndexSignatureSha256:** \`${result.signatureSha256}\``,
          `- **signedArtifacts:** \`${result.signedArtifacts.join(', ')}\``,
          '',
        ].join('\n'),
      );
    }
    return;
  }

  throw new Error('Usage: sign-and-seal-candidate-index.mjs <verify-keypair|verify-sig|verify-consumer-gate|sign-and-seal> [options]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
