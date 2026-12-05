'use strict';

const relevantPatterns = [
  /^tools\/(?:kb-create|kb-dev|clikit|kb-devkit)\//,
  /^core\/platform\//,
  /^core\/config\//,
  /^adapters\/(?:openai|vibeproxy)\//,
  /^services\/gateway\/app\/kb-create\.requirements\.json$/,
  /^(?:go\.work(?:\.sum)?|\.go-version|\.tool-versions)$/,
  /^(?:devkit\.yaml|package\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml)$/,
  /^\.github\/(?:workflows\/|actions\/kb-create-install\/)/,
  /^\.goreleaser(?:[.-].*|\/.*)?$/,
  /^scripts\/ci\//,
  /^\.kb\/(?:compatibility\.json|release\/)/,
  /^e2e\/(?:kb-create|install-flow|_global|shared|scripts|platform|journey|publisher|delivery|deploy)\//,
  /^e2e\/docker-compose(?:\.[^/]+)?\.yml$/,
];

const unrelatedPackageRoots = new Set([
  'core', 'shared', 'sdk', 'cli', 'adapters', 'plugins', 'services', 'studio', 'sites',
]);
const unrelatedE2ERoots = new Set([
  'auth', 'gateway', 'journey', 'marketplace', 'marketplace-registry', 'mcp', 'mind',
  'oidc-idp', 'packages', 'plugins', 'rest-api', 'services', 'studio', 'testbed',
  'tests', 'verdaccio', 'workflows', 'fixtures',
]);

function isKnownUnrelated(file) {
  if (/^(?:docs\/|\.github\/ISSUE_TEMPLATE\/)/.test(file)) return true;
  const packageRoot = file.match(/^([^/]+)\//)?.[1];
  if (unrelatedPackageRoots.has(packageRoot)) return true;
  const e2eRoot = file.match(/^e2e\/([^/]+)\//)?.[1];
  return unrelatedE2ERoots.has(e2eRoot);
}

function selectLauncherContracts(plan) {
  if (!plan || !Array.isArray(plan.changes) || !Array.isArray(plan.warnings)) {
    throw new Error('Invalid launcher contract selection input');
  }
  const paths = [];
  for (const change of plan.changes) {
    if (!change || !Array.isArray(change.paths) || change.paths.length === 0 ||
        change.paths.some((file) => typeof file !== 'string' || file.length === 0 || file.startsWith('/'))) {
      throw new Error('Invalid launcher contract selection input');
    }
    paths.push(...change.paths);
  }

  if (plan.warnings.length > 0) return true;
  return paths.some((file) => relevantPatterns.some((pattern) => pattern.test(file)) || !isKnownUnrelated(file));
}

exports.selectLauncherContracts = selectLauncherContracts;
