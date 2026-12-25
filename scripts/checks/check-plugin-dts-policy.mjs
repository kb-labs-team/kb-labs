#!/usr/bin/env node
import { writeCheckResult } from './lib/check-result.mjs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const input = JSON.parse(await readStdin());
const packageRoot = path.resolve(input.package.Dir);
const packageJsonPath = path.join(packageRoot, 'package.json');
const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8'));
const configPath = path.join(packageRoot, 'tsup.config.ts');
const issues = [];

function issue(message) {
  issues.push({
    check: input.check ?? 'plugin-dts-policy',
    severity: 'error',
    message: `${packageJson.name}: ${message}`,
    file: path.relative(input.workspaceRoot ?? packageRoot, configPath),
  });
}

function nextBuildCommand() {
  return `corepack pnpm --filter ${packageJson.name} build`;
}

function matchesExternal(externalList, specifier) {
  if (!Array.isArray(externalList)) return false;
  return externalList.some((entry) => {
    if (entry instanceof RegExp) return entry.test(specifier);
    if (typeof entry === 'string') {
      return entry === specifier || specifier.startsWith(`${entry}/`);
    }
    return false;
  });
}

try {
  process.chdir(packageRoot);
  const configModule = await import(pathToFileURL(configPath).href);
  const config = configModule.default;
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    issue(
      `tsup config must resolve to an object for plugin DTS policy validation; `
      + `use createPluginConfig from '@kb-labs/devkit/tsup/plugin' and run ${nextBuildCommand()}.`,
    );
  } else {
    if (typeof config.dts !== 'object' || config.dts === null || config.dts.resolve !== false) {
      issue(
        `tsup config must retain the node preset DTS policy (dts.resolve: false); `
        + `use createPluginConfig from '@kb-labs/devkit/tsup/plugin' and run ${nextBuildCommand()}.`,
      );
    }
    if (typeof config.dts === 'object' && config.dts !== null && Object.hasOwn(config.dts, 'skipLibCheck')) {
      issue(
        `tsup config sets unsupported top-level dts.skipLibCheck (ignored by tsup); `
        + `remove it and rely on tsconfig.json or createPluginConfig from '@kb-labs/devkit/tsup/plugin'.`,
      );
    }
    if (!matchesExternal(config.external, '@kb-labs/sdk') || !matchesExternal(config.external, '@kb-labs/sdk/adapters')) {
      issue(
        `tsup config must externalize @kb-labs/sdk and @kb-labs/sdk/* (shallow { ...nodePreset, external: [...] } overwrites defaults); `
        + `switch to createPluginConfig from '@kb-labs/devkit/tsup/plugin' and run ${nextBuildCommand()}.`,
      );
    }
    if (typeof config.onSuccess !== 'function') {
      issue(
        `tsup config must preserve the preset onSuccess hook for declarative dist/manifest.json emission; `
        + `switch to createPluginConfig from '@kb-labs/devkit/tsup/plugin' and run ${nextBuildCommand()}.`,
      );
    }
  }
} catch (error) {
  issue(`cannot resolve tsup config: ${error.message}; correct the config and run ${nextBuildCommand()}.`);
}

writeCheckResult(issues);

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(chunks.join('')));
    process.stdin.on('error', reject);
  });
}
