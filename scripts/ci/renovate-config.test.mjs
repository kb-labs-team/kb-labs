import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { validateBody } from './validate-pr-description.mjs';

const config = readFileSync(new URL('../../.github/renovate.json5', import.meta.url), 'utf8');


function packageRule(description) {
  const section = config.slice(config.indexOf('  packageRules: ['));
  const start = section.indexOf(`description: "${description}"`);
  assert.notEqual(start, -1, `Missing package rule: ${description}`);
  const ruleStart = section.lastIndexOf('    {', start);
  const ruleEnd = section.indexOf('\n    },', start);
  assert.ok(ruleStart >= 0 && ruleEnd > start, `Could not read package rule: ${description}`);
  return section.slice(ruleStart, ruleEnd);
}

// case: S-324.5
test('Renovate uses the npm manager and waits seven days from publication for dependency updates', () => {
  assert.match(config, /enabledManagers: \["npm", "gomod", "github-actions", "dockerfile"\]/);
  assert.match(config, /^  minimumReleaseAge: "7 days",$/m);
  assert.match(config, /^  minimumReleaseAgeBehaviour: "timestamp-required",$/m);
  assert.match(config, /semanticCommits: "enabled"/);
  assert.match(config, /internalChecksFilter: "strict"/);
  assert.doesNotMatch(config, /enabledManagers: \[[^\]]*"pnpm"/);
  assert.doesNotMatch(config, /internalChecksAsSuccess:\s*true/);
});

test('only allowlisted development tooling can automerge, in its own group after generic minor grouping', () => {
  const genericMinor = packageRule('Group runtime dependency minor updates for review');
  const tooling = packageRule('Automerge allowlisted npm development tooling after CI');
  const names = [
    'eslint', 'prettier', 'vitest', '@vitest/coverage-istanbul', '@vitest/coverage-v8',
  ];

  assert.match(genericMinor, /matchDepTypes: \["dependencies"\]/);
  assert.match(genericMinor, /groupName: "non-major dependencies"/);
  assert.match(tooling, /matchManagers: \["npm"\]/);
  assert.match(tooling, /matchDepTypes: \["devDependencies"\]/);
  assert.match(tooling, /matchFileNames: \["package\.json", "infra\/devkit\/package\.json"\]/);
  assert.match(tooling, /matchUpdateTypes: \["patch", "minor"\]/);
  assert.match(tooling, /groupName: "development tooling"/);
  assert.match(tooling, /automerge: true/);
  assert.match(tooling, /platformAutomerge: true/);
  for (const name of names) assert.ok(tooling.includes(`"${name}"`), `Missing allowlisted tool ${name}`);
  assert.ok(config.indexOf('Group runtime dependency minor updates for review')
    < config.indexOf('Automerge allowlisted npm development tooling after CI'));
  assert.equal((config.match(/automerge:\s*true/g) ?? []).length, 1);
});

test('automatic security updates also wait seven days and require review', () => {
  const match = config.match(/vulnerabilityAlerts: \{([\s\S]*?)\n  \},/);
  assert.ok(match, 'Missing vulnerabilityAlerts configuration');
  assert.match(match[1], /enabled: true/);
  assert.match(match[1], /minimumReleaseAge: "7 days"/);
  assert.match(match[1], /internalChecksFilter: "strict"/);
  assert.match(match[1], /automerge: false/);
  assert.match(config, /pnpmMinimumReleaseAgeExcludeSecurityUpdates: false/);
});

test('Renovate PR descriptions preserve update details and pass the repository description check', () => {
  const match = config.match(/^  prBodyTemplate: ("(?:\\.|[^"\\])*")\s*,?$/m);
  assert.ok(match, 'Missing Renovate PR body template');
  const template = JSON.parse(match[1]);
  for (const section of ['header', 'table', 'warnings', 'notes', 'changelogs', 'controls', 'footer']) {
    assert.ok(template.includes(`{{{${section}}}}`), `Template omits Renovate's ${section} section`);
  }
  const rendered = template.replace(/\{\{\{(\w+)\}\}\}/g, (_token, section) => `sample ${section} details`);
  assert.deepEqual(validateBody(rendered), []);
  const withoutOptionalSections = template.replace(/\{\{\{(\w+)\}\}\}/g, '');
  assert.deepEqual(validateBody(withoutOptionalSections), []);
});
