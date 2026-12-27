#!/usr/bin/env node
import { createPrivateKey, createPublicKey, sign } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const [indexPath, signaturePath] = process.argv.slice(2);
const encodedKey = process.env.RELEASE_INDEX_SIGNING_KEY;
if (!indexPath || !encodedKey) {
  throw new Error('RELEASE_INDEX_SIGNING_KEY and a release-index.json path are required');
}

let privateKey;
try {
  privateKey = createPrivateKey({
    key: Buffer.from(encodedKey, 'base64'),
    format: 'der',
    type: 'pkcs8',
  });
} catch (error) {
  throw new Error('RELEASE_INDEX_SIGNING_KEY must be standard-base64 PKCS#8 Ed25519 private-key DER', { cause: error });
}
if (privateKey.asymmetricKeyType !== 'ed25519') {
  throw new Error('RELEASE_INDEX_SIGNING_KEY must contain an Ed25519 private key');
}

const publicKey = createPublicKey(privateKey).export({ format: 'jwk' });
const index = readFileSync(indexPath);
const signature = sign(null, index, privateKey);
writeFileSync(signaturePath ?? `${indexPath}.sig`, `${signature.toString('base64')}\n`, { mode: 0o644 });
process.stdout.write(`${Buffer.from(publicKey.x, 'base64url').toString('base64')}\n`);
