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
  if (channel === 'stable') {
    if (!priv) {
      throw new Error('RELEASE_INDEX_SIGNING_KEY is required for stable candidates');
    }
    if (!pub) {
      throw new Error('KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required for stable candidates');
    }
  } else if (!priv) {
    if (pub) {
      throw new Error('RELEASE_INDEX_SIGNING_KEY is required when KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is configured');
    }
    return { configured: false, publicKey: '' };
  } else if (!pub) {
    throw new Error('KB_CREATE_RELEASE_INDEX_PUBLIC_KEY is required when RELEASE_INDEX_SIGNING_KEY is configured');
  }

  // Validate public key format strictly before comparing.
  if (pub) {
    decodeStrictBase64(pub, 32, 'KB_CREATE_RELEASE_INDEX_PUBLIC_KEY');
  }
  const derivedPublicKey = deriveRawPublicKeyFromPrivateKey(priv);
  if (pub && derivedPublicKey !== pub) {
    throw new Error('RELEASE_INDEX_SIGNING_KEY does not match KB_CREATE_RELEASE_INDEX_PUBLIC_KEY');
  }
  return { configured: true, publicKey: derivedPublicKey };
}

export function verifyReleaseIndexSignature(indexBytes, encodedSignature, expectedRawPublicKey) {
  const rawPublicKey = decodeStrictBase64(expectedRawPublicKey, 32, 'KB_CREATE_RELEASE_INDEX_PUBLIC_KEY');
  const signatureBytes = decodeStrictBase64(encodedSignature, 64, 'release-index.json.sig');
  const publicKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawPublicKey]),
    format: 'der',
    type: 'spki',
  });
  if (!verify(null, indexBytes, publicKey, signatureBytes)) {
    throw new Error('invalid release-index.json Ed25519 signature');
  }
  return true;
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

export function signAndSealCandidateBundle({
  bundleDir,
  signingKey,
  expectedPublicKey,
  channel,
  signScriptPath = SIGN_SCRIPT_PATH,
}) {
  if (channel !== 'stable' && channel !== 'canary') {
    throw new Error(`Invalid channel: ${String(channel)}`);
  }
  const keyCheck = verifyKeyPairMatches(signingKey, expectedPublicKey, { channel });
  if (!keyCheck.configured) {
    return { signed: false, publicKey: '' };
  }

  const resolvedBundleDir = resolve(bundleDir);
  const indexPath = join(resolvedBundleDir, 'release-index.json');
  const signaturePath = join(resolvedBundleDir, 'release-index.json.sig');
  if (!existsSync(indexPath)) {
    throw new Error(`Candidate bundle is missing release-index.json: ${indexPath}`);
  }

  const signResult = spawnSync(process.execPath, [signScriptPath, indexPath, signaturePath], {
    encoding: 'utf8',
    env: { ...process.env, RELEASE_INDEX_SIGNING_KEY: signingKey.trim() },
  });
  if (signResult.status !== 0) {
    throw new Error(`sign-release-index.mjs failed: ${(signResult.stderr || signResult.stdout || '').trim()}`);
  }
  chmodSync(signaturePath, 0o644);

  const emittedPublicKey = signResult.stdout.trim();
  if (emittedPublicKey !== keyCheck.publicKey) {
    throw new Error('Emitted signing public key does not match verified key pair');
  }

  const indexBytes = readFileSync(indexPath);
  const signatureText = readFileSync(signaturePath, 'utf8');
  verifyReleaseIndexSignature(indexBytes, signatureText, emittedPublicKey);

  const completeProvenance = sealCandidateBundle(resolvedBundleDir);
  return {
    signed: true,
    publicKey: emittedPublicKey,
    bundleDigest: completeProvenance.bundleDigest,
    signaturePath,
    signatureSha256: sha256Hex(readFileSync(signaturePath)),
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
    } else {
      process.stdout.write(`Ed25519 signing key pair is unset for ${channel} channel\n`);
    }
    return;
  }

  if (command === 'verify-sig') {
    const indexPath = resolve(args.index ?? '');
    const sigPath = resolve(args.sig ?? '');
    const publicKey = process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY ?? '';
    if (!args.index || !args.sig) {
      throw new Error('--index and --sig are required');
    }
    if (!existsSync(indexPath)) throw new Error(`Missing release index: ${indexPath}`);
    if (!existsSync(sigPath)) throw new Error(`Missing release index signature: ${sigPath}`);
    verifyReleaseIndexSignature(readFileSync(indexPath), readFileSync(sigPath, 'utf8'), publicKey);
    process.stdout.write(`Verified Ed25519 signature for ${indexPath}\n`);
    return;
  }

  if (command === 'sign-and-seal') {
    const bundleDir = args['bundle-dir'];
    const channel = args.channel ?? 'stable';
    if (!bundleDir) throw new Error('--bundle-dir is required');
    const result = signAndSealCandidateBundle({
      bundleDir,
      signingKey: process.env.RELEASE_INDEX_SIGNING_KEY ?? '',
      expectedPublicKey: process.env.KB_CREATE_RELEASE_INDEX_PUBLIC_KEY ?? '',
      channel,
    });
    if (!result.signed) {
      process.stdout.write(`RELEASE_INDEX_SIGNING_KEY unset for ${channel}; leaving candidate bundle unsigned.\n`);
      return;
    }
    process.stdout.write(`Signed release-index.json and re-sealed candidate bundle.\n`);
    process.stdout.write(`Trusted candidate bundle digest: ${result.bundleDigest}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        [
          '## Signed candidate bundle trust values (post-signing)',
          '',
          `- **bundleDigest:** \`${result.bundleDigest}\``,
          `- **releaseIndexSignatureSha256:** \`${result.signatureSha256}\``,
          '',
        ].join('\n'),
      );
    }
    return;
  }

  throw new Error('Usage: sign-and-seal-candidate-index.mjs <verify-keypair|verify-sig|sign-and-seal> [options]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
