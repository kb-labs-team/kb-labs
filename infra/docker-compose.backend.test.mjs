// case: S-381.8
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const composePath = path.join(here, 'docker-compose.backend.yml');

function renderComposeConfig() {
  const env = {
    ...process.env,
    BASE_IMAGE_TAG: '1.0.0',
    GATEWAY_INTERNAL_SECRET: 'test-internal-secret',
    GATEWAY_JWT_SECRET: 'test-jwt-secret',
    GATEWAY_BOOTSTRAP_ADMIN_PASSWORD: 'test-bootstrap-password',
    KB_REGISTRY_SIGNING_KEY: 'test-signing-key',
    MINIO_ROOT_USER: 'minioadmin',
    MINIO_ROOT_PASSWORD: 'minioadmin-password',
    OPENAI_API_KEY: 'test-openai-key',
  };
  const stdout = execFileSync(
    'docker',
    ['compose', '--env-file', '/dev/null', '--profile', 'registry', '-f', composePath, 'config', '--format', 'json'],
    { env, encoding: 'utf8' },
  );
  return JSON.parse(stdout);
}

test('docker-compose.backend.yml passes GATEWAY_BOOTSTRAP_ADMIN_PASSWORD to kb-gateway and not kb-marketplace-registry', () => {
  const config = renderComposeConfig();
  assert.equal(
    config.services['kb-gateway']?.environment?.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD,
    'test-bootstrap-password',
    'kb-gateway must receive GATEWAY_BOOTSTRAP_ADMIN_PASSWORD',
  );
  assert.equal(
    config.services['kb-marketplace-registry']?.environment?.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD,
    undefined,
    'kb-marketplace-registry must not require or receive unused GATEWAY_BOOTSTRAP_ADMIN_PASSWORD',
  );
});

test('docker-compose.backend.yml defaults GATEWAY_BOOTSTRAP_ADMIN_PASSWORD to empty string on kb-gateway when unset', () => {
  const env = {
    ...process.env,
    BASE_IMAGE_TAG: '1.0.0',
    GATEWAY_INTERNAL_SECRET: 'test-internal-secret',
    GATEWAY_JWT_SECRET: 'test-jwt-secret',
    KB_REGISTRY_SIGNING_KEY: 'test-signing-key',
    MINIO_ROOT_USER: 'minioadmin',
    MINIO_ROOT_PASSWORD: 'minioadmin-password',
    OPENAI_API_KEY: 'test-openai-key',
  };
  delete env.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD;
  const stdout = execFileSync(
    'docker',
    ['compose', '--env-file', '/dev/null', '--profile', 'registry', '-f', composePath, 'config', '--format', 'json'],
    { env, encoding: 'utf8' },
  );
  const config = JSON.parse(stdout);
  assert.equal(
    config.services['kb-gateway']?.environment?.GATEWAY_BOOTSTRAP_ADMIN_PASSWORD,
    '',
    'kb-gateway GATEWAY_BOOTSTRAP_ADMIN_PASSWORD should default to empty string when unset',
  );
  const raw = readFileSync(composePath, 'utf8');
  assert.match(raw, /GATEWAY_BOOTSTRAP_ADMIN_PASSWORD=\$\{GATEWAY_BOOTSTRAP_ADMIN_PASSWORD:-\}/);
});
