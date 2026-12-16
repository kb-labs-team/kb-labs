#!/usr/bin/env node
import { writeCheckResult } from './lib/check-result.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseFlowRoots } from '../../tools/kb-create/scripts/release-flow-roots.mjs';

async function main() {
  const input = JSON.parse(await readStdin());
  const root = input.workspaceRoot;
  const issues = [];
  if (typeof root !== 'string' || !Array.isArray(input.workspace?.packages)) {
    issues.push({ check: 'release-build-graph', severity: 'error', message: 'kb-devkit did not provide the resolved workspace package and build-task graph', file: '.' });
  } else {
    const releaseConfigPath = path.join(root, 'tools/kb-create/config/platform-release.jsonc');
    try {
      const names = new Set([
        ...releaseFlowRoots({ configPath: releaseConfigPath, flow: 'platform' }),
        ...releaseFlowRoots({ configPath: releaseConfigPath, flow: 'marketplace' }),
      ]);
      for (const issue of releaseBuildGraphIssues(names, input.workspace.packages)) {
        issues.push({ check: 'release-build-graph', severity: 'error', message: issue.message, file: releaseConfigPath });
      }
    } catch (error) {
      issues.push({ check: 'release-build-graph', severity: 'error', message: `could not validate release packages against the devkit build graph: ${error.message}`, file: releaseConfigPath });
    }
  }
  writeCheckResult(issues);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

export function releaseBuildGraphIssues(releasePackages, packages) {
  const byName = new Map(packages.map((pkg) => [pkg.name, pkg]));
  const issues = [];
  for (const name of releasePackages) {
    const pkg = byName.get(name);
    if (!pkg) {
      issues.push({ message: `${name} is selected by a release flow but is absent from devkit workspace discovery; add its package category to devkit.yaml, then rerun \`kb-devkit check\`.` });
    } else if (!pkg.buildTarget) {
      issues.push({ message: `${name} is selected by a release flow but category ${pkg.category} has no build task; add a build task variant in devkit.yaml, then rerun \`kb-devkit check\`.` });
    }
  }
  return issues;
}

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', () => resolve(chunks.join('')));
    process.stdin.on('error', reject);
  });
}
