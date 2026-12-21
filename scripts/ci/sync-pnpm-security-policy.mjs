import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const policyRelPath = 'scripts/ci/pnpm-security-policy.json';
const installerRelPath = 'core/extension-store/src/pnpm-installer.ts';
const kbCreatePnpmRelPath = 'tools/kb-create/v2/artifacts/pnpm.go';
const workspaceRelPath = 'pnpm-workspace.yaml';

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function loadPnpmSecurityPolicy(text) {
  const policy = JSON.parse(text);
  if (!isRecord(policy)) {
    throw new Error(`${policyRelPath} must contain a JSON object`);
  }
  if (!Number.isSafeInteger(policy.minimumReleaseAge) || policy.minimumReleaseAge < 0) {
    throw new Error(`${policyRelPath}: minimumReleaseAge must be a non-negative integer`);
  }
  for (const key of ['strictDepBuilds', 'blockExoticSubdeps', 'syntheticIgnoreScripts']) {
    if (typeof policy[key] !== 'boolean') {
      throw new Error(`${policyRelPath}: ${key} must be a boolean`);
    }
  }
  if (typeof policy.syntheticAutoInstallPeers !== 'boolean') {
    throw new Error(`${policyRelPath}: syntheticAutoInstallPeers must be a boolean`);
  }
  if (typeof policy.syntheticTrustPolicy !== 'string' || policy.syntheticTrustPolicy.trim().length === 0) {
    throw new Error(`${policyRelPath}: syntheticTrustPolicy must be a non-empty string`);
  }
  if (!Array.isArray(policy.requiredAllowBuildsKeys) ||
      !policy.requiredAllowBuildsKeys.every((entry) => typeof entry === 'string' && entry.trim().length > 0)) {
    throw new Error(`${policyRelPath}: requiredAllowBuildsKeys must be an array of non-empty strings`);
  }
  return policy;
}

export async function verifyPnpmSecurityPolicy({ cwd = process.cwd(), policy } = {}) {
  const resolvedPolicy = policy ?? loadPnpmSecurityPolicy(readFileSync(join(cwd, policyRelPath), 'utf8'));
  const yaml = await import('js-yaml');
  const errors = [];

  const workspaceText = readFileSync(join(cwd, workspaceRelPath), 'utf8');
  const workspace = yaml.load(workspaceText);
  if (!isRecord(workspace)) {
    errors.push(`${workspaceRelPath}: must contain a YAML mapping`);
  } else {
    if (workspace.minimumReleaseAge !== resolvedPolicy.minimumReleaseAge) {
      errors.push(
        `${workspaceRelPath}: expected minimumReleaseAge=${resolvedPolicy.minimumReleaseAge}, got ${String(workspace.minimumReleaseAge)}`,
      );
    }
    if (workspace.strictDepBuilds !== resolvedPolicy.strictDepBuilds) {
      errors.push(
        `${workspaceRelPath}: expected strictDepBuilds=${resolvedPolicy.strictDepBuilds}, got ${String(workspace.strictDepBuilds)}`,
      );
    }
    if (workspace.blockExoticSubdeps !== resolvedPolicy.blockExoticSubdeps) {
      errors.push(
        `${workspaceRelPath}: expected blockExoticSubdeps=${resolvedPolicy.blockExoticSubdeps}, got ${String(workspace.blockExoticSubdeps)}`,
      );
    }
    if (!isRecord(workspace.allowBuilds)) {
      errors.push(`${workspaceRelPath}: allowBuilds must be a mapping`);
    } else {
      for (const key of resolvedPolicy.requiredAllowBuildsKeys) {
        if (typeof workspace.allowBuilds[key] !== 'boolean') {
          errors.push(`${workspaceRelPath}: allowBuilds missing boolean entry for ${key}`);
        }
      }
    }
  }

  const installerText = readFileSync(join(cwd, installerRelPath), 'utf8');
  const installerChecks = [
    `minimumReleaseAge: ${resolvedPolicy.minimumReleaseAge}`,
    `strictDepBuilds: ${resolvedPolicy.strictDepBuilds}`,
    `blockExoticSubdeps: ${resolvedPolicy.blockExoticSubdeps}`,
    `trustPolicy: ${resolvedPolicy.syntheticTrustPolicy}`,
    `autoInstallPeers: ${resolvedPolicy.syntheticAutoInstallPeers}`,
  ];
  for (const snippet of installerChecks) {
    if (!installerText.includes(snippet)) {
      errors.push(`${installerRelPath}: missing "${snippet}"`);
    }
  }
  if (resolvedPolicy.syntheticIgnoreScripts && !installerText.includes("'--ignore-scripts'")) {
    errors.push(`${installerRelPath}: missing "'--ignore-scripts'" in installArgs`);
  }

  const goText = readFileSync(join(cwd, kbCreatePnpmRelPath), 'utf8');
  const goChecks = [
    `minimumReleaseAge: ${resolvedPolicy.minimumReleaseAge}`,
    `strictDepBuilds: ${resolvedPolicy.strictDepBuilds}`,
    `blockExoticSubdeps: ${resolvedPolicy.blockExoticSubdeps}`,
  ];
  for (const snippet of goChecks) {
    if (!goText.includes(snippet)) {
      errors.push(`${kbCreatePnpmRelPath}: missing "${snippet}"`);
    }
  }

  return { ok: errors.length === 0, errors };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] !== '--check') {
    throw new Error('Usage: sync-pnpm-security-policy.mjs --check');
  }
  const { ok, errors } = await verifyPnpmSecurityPolicy({ cwd: process.cwd() });
  if (!ok) {
    for (const error of errors) console.error(error);
    process.exitCode = 1;
    return;
  }
  console.log('pnpm security policy is synchronized.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`pnpm security policy check failed. ${error.message}`);
    process.exitCode = 1;
  });
}
