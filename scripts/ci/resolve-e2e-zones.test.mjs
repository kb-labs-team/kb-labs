import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { buildPlan, markdown, matchesGlob, parseNameStatus, resolvePerimeterE2E } from './resolve-e2e-zones.mjs';

const zones = [
  { zone: 'mind', watch: ['plugins/mind/**', 'e2e/mind/**'], suites: ['e2e-mind'] },
  { zone: 'launcher', runner: 'launcher', watch: ['tools/kb-create/**'], suites: ['e2e-kb-create'] },
  { zone: 'auth', watch: ['services/gateway/auth/**'], suites: ['e2e-auth', 'e2e-oauth'] },
  {
    zone: '_global',
    mode: 'global',
    watch: ['core/**', 'pnpm-lock.yaml', 'e2e/scripts/**', 'package.json', 'pnpm-workspace.yaml'],
    ignore: ['docs/**', '**/*.md'],
  },
];

test('glob matching accepts zero or more directories for **', () => {
  assert.equal(matchesGlob('plugins/mind/index.ts', 'plugins/mind/**'), true);
  assert.equal(matchesGlob('plugins/mind/src/index.ts', 'plugins/mind/**'), true);
  assert.equal(matchesGlob('services/workflow/index.ts', 'plugins/mind/**'), false);
});

test('zone runner is carried into the shared E2E plan', () => {
  const plan = buildPlan(parseNameStatus('M\ttools/kb-create/v2/catalog/catalog.go\n'), zones);
  assert.deepEqual(plan.selected.map(({ zone, runner, suites }) => ({ zone, runner, suites })), [
    { zone: 'launcher', runner: 'launcher', suites: ['e2e-kb-create'] },
  ]);
});

test('a rename selects the old zone and warns when the new path loses ownership', () => {
  const changes = parseNameStatus('R100\tplugins/mind/src/search.ts\tplugins/search/src/search.ts\n');
  const plan = buildPlan(changes, zones);
  assert.deepEqual(plan.selected.map((zone) => zone.zone), ['mind']);
  assert.ok(plan.warnings.some((warning) => warning.type === 'rename-uncovered'));
});

test('global changes select every zone and docs are ignored', () => {
  const plan = buildPlan(parseNameStatus('M\tcore/types/src/index.ts\nM\tdocs/ci.md\n'), zones);
  assert.deepEqual(plan.selected.map((zone) => zone.zone), ['mind', 'launcher', 'auth']);
  assert.deepEqual(plan.warnings, []);
});

test('shared install and packaging infrastructure is covered globally', () => {
  const plan = buildPlan(parseNameStatus([
    'M\te2e/scripts/pack-all.sh',
    'M\tpackage.json',
    'M\tpnpm-workspace.yaml',
  ].join('\n')), zones);
  assert.deepEqual(plan.selected.map((zone) => zone.zone), ['mind', 'launcher', 'auth']);
  assert.deepEqual(plan.warnings, []);
});

// case: S-262.24
test('legacy-only changes leave active suites out of the plan', () => {
  const globalZone = JSON.parse(readFileSync(new URL('../../e2e/_global/ci.zone.json', import.meta.url), 'utf8'));
  const activeZones = zones.map(zone => zone.mode === 'global' ? globalZone : zone);
  const legacy = 'D\te2e/tests/specs/platform/plugins.spec.ts';
  const active = 'M\te2e/shared/src/auth.ts';
  const plan = buildPlan(parseNameStatus(legacy), activeZones);
  assert.deepEqual(plan.selected, []);
  assert.deepEqual(plan.warnings, []);
  const activePlan = buildPlan(parseNameStatus(active), activeZones);
  assert.deepEqual(activePlan.selected.map(({ zone }) => zone), ['mind', 'launcher', 'auth']);
  assert.deepEqual(buildPlan(parseNameStatus(`${legacy}\n${active}`), activeZones).selected, activePlan.selected);
});

// case: S-262.23
test('resolvePerimeterE2E escalates shared runtime/security prefixes to gateway, services, and auth (plus overlapping domain suites)', () => {
  for (const file of [
    'services/host/src/index.ts',
    'services/gateway/src/server.ts',
    'services/state/src/store.ts',
  ]) {
    assert.deepEqual(resolvePerimeterE2E([{ status: 'M', path: file, paths: [file] }]), {
      perimeter_auto_e2e: true,
      perimeter_generic: ['gateway', 'services'],
      perimeter_has_auth: true,
      perimeter_has_oauth: false,
    }, `${file} must auto-run the perimeter trio`);
  }
  assert.deepEqual(resolvePerimeterE2E([{ status: 'M', path: 'services/marketplace/core/src/install.ts', paths: ['services/marketplace/core/src/install.ts'] }]), {
    perimeter_auto_e2e: true,
    perimeter_generic: ['gateway', 'services', 'marketplace'],
    perimeter_has_auth: true,
    perimeter_has_oauth: false,
  });
  assert.deepEqual(resolvePerimeterE2E([{ status: 'M', path: 'core/plugin-execution/src/runtime.ts', paths: ['core/plugin-execution/src/runtime.ts'] }]), {
    perimeter_auto_e2e: true,
    perimeter_generic: ['gateway', 'services', 'plugins'],
    perimeter_has_auth: true,
    perimeter_has_oauth: false,
  });
  assert.deepEqual(resolvePerimeterE2E([{ status: 'M', path: 'services/gateway/auth/src/oauth.ts', paths: ['services/gateway/auth/src/oauth.ts'] }]), {
    perimeter_auto_e2e: true,
    perimeter_generic: ['gateway', 'services'],
    perimeter_has_auth: true,
    perimeter_has_oauth: true,
  });
});

// case: S-262.23
test('resolvePerimeterE2E maps domain/suite-specific perimeter paths and unions renames cleanly', () => {
  assert.deepEqual(resolvePerimeterE2E([{ status: 'M', path: 'e2e/auth/specs/login.spec.ts', paths: ['e2e/auth/specs/login.spec.ts'] }]), {
    perimeter_auto_e2e: true,
    perimeter_generic: [],
    perimeter_has_auth: true,
    perimeter_has_oauth: false,
  });
  for (const file of [
    'e2e/auth/specs-oauth/08-oauth.spec.ts',
    'e2e/auth/oauth-nginx.conf',
    'e2e/auth/playwright.oauth.config.ts',
    'e2e/oidc-idp/src/server.ts',
    'e2e/docker-compose.oauth-ci.yml',
  ]) {
    assert.deepEqual(resolvePerimeterE2E([{ status: 'M', path: file, paths: [file] }]), {
      perimeter_auto_e2e: true,
      perimeter_generic: [],
      perimeter_has_auth: file.startsWith('e2e/auth/'),
      perimeter_has_oauth: true,
    }, `${file} must auto-run oauth`);
  }
  assert.deepEqual(resolvePerimeterE2E([{ status: 'M', path: 'services/marketplace-registry/api/src/routes/packages.ts', paths: ['services/marketplace-registry/api/src/routes/packages.ts'] }]), {
    perimeter_auto_e2e: true,
    perimeter_generic: ['marketplace', 'marketplace-registry'],
    perimeter_has_auth: false,
    perimeter_has_oauth: false,
  });
  assert.deepEqual(resolvePerimeterE2E([{ status: 'M', path: 'e2e/marketplace-registry/scenarios/default/cases/registry.spec.ts', paths: ['e2e/marketplace-registry/scenarios/default/cases/registry.spec.ts'] }]), {
    perimeter_auto_e2e: true,
    perimeter_generic: ['marketplace', 'marketplace-registry'],
    perimeter_has_auth: false,
    perimeter_has_oauth: false,
  });
  assert.deepEqual(resolvePerimeterE2E([{ status: 'M', path: 'services/marketplace/api/src/index.ts', paths: ['services/marketplace/api/src/index.ts'] }]), {
    perimeter_auto_e2e: true,
    perimeter_generic: ['marketplace'],
    perimeter_has_auth: false,
    perimeter_has_oauth: false,
  });
  for (const file of [
    'core/plugin-execution-factory/src/factory.ts',
    'plugins/quality/src/rest/handlers/audit-handler.ts',
    'plugins/commit/src/index.ts',
    'plugins/review/src/index.ts',
    'plugins/scaffold/src/index.ts',
    'e2e/plugins/scenarios/default/cases/quality.spec.ts',
  ]) {
    assert.deepEqual(resolvePerimeterE2E([{ status: 'M', path: file, paths: [file] }]), {
      perimeter_auto_e2e: true,
      perimeter_generic: ['plugins'],
      perimeter_has_auth: false,
      perimeter_has_oauth: false,
    }, `${file} must auto-run plugins`);
  }
  assert.deepEqual(resolvePerimeterE2E([{ status: 'M', path: 'e2e/gateway/specs/proxy.spec.ts', paths: ['e2e/gateway/specs/proxy.spec.ts'] }]), {
    perimeter_auto_e2e: true,
    perimeter_generic: ['gateway'],
    perimeter_has_auth: false,
    perimeter_has_oauth: false,
  });
  assert.deepEqual(resolvePerimeterE2E([{ status: 'M', path: 'e2e/services/specs/health.spec.ts', paths: ['e2e/services/specs/health.spec.ts'] }]), {
    perimeter_auto_e2e: true,
    perimeter_generic: ['services'],
    perimeter_has_auth: false,
    perimeter_has_oauth: false,
  });
  assert.deepEqual(resolvePerimeterE2E([{
    status: 'R100',
    oldPath: 'e2e/services/specs/old.spec.ts',
    newPath: 'e2e/auth/specs/new.spec.ts',
    paths: ['e2e/services/specs/old.spec.ts', 'e2e/auth/specs/new.spec.ts'],
  }]), {
    perimeter_auto_e2e: true,
    perimeter_generic: ['services'],
    perimeter_has_auth: true,
    perimeter_has_oauth: false,
  });
  assert.deepEqual(resolvePerimeterE2E([{ status: 'M', path: 'plugins/mind/src/index.ts', paths: ['plugins/mind/src/index.ts'] }]), {
    perimeter_auto_e2e: false,
    perimeter_generic: [],
    perimeter_has_auth: false,
    perimeter_has_oauth: false,
  });
  assert.deepEqual(resolvePerimeterE2E([{ status: 'M', path: 'services/marketplace/ui/src/App.tsx', paths: ['services/marketplace/ui/src/App.tsx'] }]), {
    perimeter_auto_e2e: false,
    perimeter_generic: [],
    perimeter_has_auth: false,
    perimeter_has_oauth: false,
  });
});

// case: S-262.23
test('buildPlan embeds perimeter escalation and markdown renders it including e2e-oauth', () => {
  const plan = buildPlan(parseNameStatus('M\tservices/host/src/auth.ts\n'), zones);
  assert.deepEqual(plan.perimeter, {
    perimeter_auto_e2e: true,
    perimeter_generic: ['gateway', 'services'],
    perimeter_has_auth: true,
    perimeter_has_oauth: false,
  });
  assert.match(markdown(plan, 'origin/master...HEAD'), /### Automatic perimeter E2E \(PR without `full-ci`\)/);

  const oauthPlan = buildPlan(parseNameStatus('M\tservices/gateway/auth/src/oauth.ts\n'), zones);
  assert.equal(oauthPlan.perimeter.perimeter_has_oauth, true);
  assert.match(markdown(oauthPlan, 'origin/master...HEAD'), /`e2e-oauth`/);
});
