import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, expect, type APIRequestContext, type Page } from '@playwright/test';
import { buildStudioMutationHeaders, trackPageErrors } from '@kb-labs/e2e-shared/studio-guards.js';

const workspaceRoot = existsSync(join(process.cwd(), 'plugins', 'qa', 'package.json'))
  ? process.cwd()
  : resolve(process.cwd(), '..', '..');
const localQaPluginDir = join(workspaceRoot, 'plugins', 'qa');
const devStandScript = join(workspaceRoot, 'scripts', 'dev-stand.sh');
const gatewayBase = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '');
const studioBase = (process.env.STUDIO_URL ?? gatewayBase).replace(/\/+$/, '');
const accessMode = process.env.KB_ACCESS_MODE ?? 'local';
const enabled =
  process.env.KB_STUDIO_QA_LIVE_E2E === '1' ||
  process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1' ||
  process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';

interface Envelope<T> {
  ok?: boolean;
  data?: T;
  error?: { code?: string; message?: string };
}

interface StudioRegistryPlugin {
  pluginId: string;
  panel?: {
    entry?: string;
    attentionEntry?: string;
  };
  pages?: Array<{ path?: string; route?: string }>;
}

function initGitRepo(dir: string): void {
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'qa-e2e@kb-labs.local'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'QA Live E2E'], { cwd: dir, stdio: 'ignore' });
}

function createEmptyFixtureProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-qa-live-empty-'));
  initGitRepo(dir);
  mkdirSync(join(dir, '.kb'), { recursive: true });
  writeFileSync(
    join(dir, '.kb', 'kb.config.jsonc'),
    JSON.stringify({ plugins: { qa: { casesPath: 'docs/qa/scenarios' } } }, null, 2),
  );
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'empty project'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

function createPopulatedFixtureProject(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb-qa-live-populated-'));
  initGitRepo(dir);

  mkdirSync(join(dir, '.kb', 'qa', 'snapshots'), { recursive: true });
  mkdirSync(join(dir, 'docs', 'qa', 'scenarios'), { recursive: true });
  mkdirSync(join(dir, 'plugins', 'auth', 'src'), { recursive: true });
  mkdirSync(join(dir, 'tools', 'kb-journey', 'suites', 'installer'), { recursive: true });

  writeFileSync(
    join(dir, '.kb', 'kb.config.jsonc'),
    JSON.stringify(
      {
        plugins: {
          qa: {
            casesPath: 'docs/qa/scenarios',
            gates: {
              requireCaseForNewSurfaces: true,
              requireFailureProofForNewE2e: true,
              autoAllowTestAdditions: true,
            },
          },
        },
      },
      null,
      2,
    ),
  );

  writeFileSync(
    join(dir, 'plugins', 'auth', 'package.json'),
    JSON.stringify({ name: '@acme/auth', description: 'Authentication plugin' }),
  );
  writeFileSync(
    join(dir, 'plugins', 'auth', 'src', 'manifest.ts'),
    `export const manifest = { id: '@acme/auth', cli: { commands: [{ path: 'auth password change' }, { path: 'auth token revoke' }] } };\n`,
  );

  // Release case with 'password' in filename and inline '|' pipes
  writeFileSync(
    join(dir, 'docs', 'qa', 'scenarios', 'S-101-change-own-password.md'),
    [
      '---',
      'id: S-101',
      'title: Change own password safely',
      'persona: developer',
      'area: auth',
      'priority: P0',
      'status: active',
      'release: true',
      'modes: [local, secured]',
      'surfaces: [cli, studio]',
      'covers:',
      '  - plugin:@acme/auth',
      '  - cli:kb auth password change',
      '---',
      '',
      '## Steps',
      '| # | Action | Expected |',
      '|---|---|---|',
      '| S-101.1 | Run `kb auth password change | head -n 1` | Output prints `updated \\| active` |',
      '',
    ].join('\n'),
  );

  // Outside-release backlog case with 'credentials' in filename
  writeFileSync(
    join(dir, 'docs', 'qa', 'scenarios', 'S-102-credentials-rotation.md'),
    [
      '---',
      'id: S-102',
      'title: Rotate stored credentials',
      'persona: admin',
      'area: auth',
      'priority: P1',
      'status: active',
      'release: false',
      'scope: post-r1',
      'modes: [secured]',
      'surfaces: [cli]',
      '---',
      '',
      '## Steps',
      '| # | Action | Expected |',
      '|---|---|---|',
      '| S-102.1 | Rotate credentials | Previous token invalidated |',
      '',
    ].join('\n'),
  );

  // Outside-release internal case
  writeFileSync(
    join(dir, 'docs', 'qa', 'scenarios', 'S-103-internal-fixture.md'),
    [
      '---',
      'id: S-103',
      'title: Internal auth fixture check',
      'persona: platform-engineer',
      'area: auth',
      'priority: P2',
      'status: active',
      'release: false',
      'scope: internal',
      'modes: [local]',
      'surfaces: [cli]',
      '---',
      '',
      '## Steps',
      '| # | Action | Expected |',
      '|---|---|---|',
      '| S-103.1 | Run internal check | Fixture passes |',
      '',
    ].join('\n'),
  );

  // Historical / archived case
  writeFileSync(
    join(dir, 'docs', 'qa', 'scenarios', 'S-104-legacy-session.md'),
    [
      '---',
      'id: S-104',
      'title: Legacy session command',
      'persona: developer',
      'area: auth',
      'priority: P2',
      'status: historical',
      'superseded_by: S-101',
      'release: false',
      'modes: [local]',
      'surfaces: [cli]',
      '---',
      '',
      '## Steps',
      '| # | Action | Expected |',
      '|---|---|---|',
      '| S-104.1 | Old command | Superseded by S-101 |',
      '',
    ].join('\n'),
  );

  // Quarantined journey claim in p0_core_suite.go (must NOT count as verified)
  writeFileSync(
    join(dir, 'tools', 'kb-journey', 'suites', 'installer', 'p0_core_suite.go'),
    `package installer\nfunc reg(s *Suite) { s.Step("quarantined", []string{"S-101.1"}, nil) }\n`,
  );

  // Seed flaky history snapshot for Runs -> Flaky inspection
  writeFileSync(
    join(dir, '.kb', 'qa', 'snapshots', 'e2e-flaky.json'),
    JSON.stringify(
      [
        {
          kind: 'e2e-flaky',
          id: 'snap-1',
          timestamp: '2026-12-29T15:00:00.000Z',
          durationMs: 1200,
          cases: [
            {
              suite: 'studio',
              spec: 'auth-session.spec.ts',
              testId: 'AUTH-1',
              title: 'rotates session cookie',
              outcome: 'passed',
              attempts: [{ status: 'passed', retry: 0, durationMs: 420 }],
            },
          ],
        },
        {
          kind: 'e2e-flaky',
          id: 'snap-2',
          timestamp: '2026-12-29T16:00:00.000Z',
          durationMs: 3800,
          cases: [
            {
              suite: 'studio',
              spec: 'auth-session.spec.ts',
              testId: 'AUTH-1',
              title: 'rotates session cookie',
              outcome: 'flaky',
              attempts: [
                {
                  status: 'failed',
                  retry: 0,
                  durationMs: 3100,
                  errorCategory: 'infra-timeout',
                  errorMessage: 'Timeout waiting for gateway socket',
                },
                { status: 'passed', retry: 1, durationMs: 430 },
              ],
            },
          ],
        },
      ],
      null,
      2,
    ),
  );

  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'seed populated QA fixture'], { cwd: dir, stdio: 'ignore' });
  return dir;
}

async function signInIfSecured(page: Page): Promise<void> {
  if (accessMode !== 'secured') {
    return;
  }
  const email = process.env.KB_STUDIO_ADMIN_EMAIL;
  const password = process.env.KB_STUDIO_ADMIN_PASSWORD;
  expect(email, 'KB_STUDIO_ADMIN_EMAIL is required in secured mode').toBeTruthy();
  expect(password, 'KB_STUDIO_ADMIN_PASSWORD is required in secured mode').toBeTruthy();
  await page.goto(`${studioBase}/`, { waitUntil: 'domcontentloaded' });
  await expect(page).toHaveURL(/\/login$/);
  await page.getByLabel('Email').fill(email!);
  await page.getByLabel('Password').fill(password!);
  await page.getByRole('button', { name: /sign in|log in/i }).click();
  await expect(page).not.toHaveURL(/\/login$/);
}

async function registerProject(
  page: Page,
  request: APIRequestContext,
  projectDir: string,
  name: string,
): Promise<{ projectId: string; qaEntry: StudioRegistryPlugin }> {
  const headers = await buildStudioMutationHeaders(page, gatewayBase);
  const res = await request.post(`${gatewayBase}/api/v1/projects`, {
    headers,
    data: { path: projectDir, name },
    timeout: 60_000,
  });
  expect([200, 201]).toContain(res.status());
  const body = (await res.json()) as Envelope<{ id: string }>;
  expect(body.ok).toBe(true);
  expect(body.data?.id).toBeTruthy();
  const projectId = body.data!.id;

  const projectRegistryUrl = `${gatewayBase}/api/v1/projects/${encodeURIComponent(projectId)}/rest/studio/registry`;
  let regRes = await request.get(projectRegistryUrl, { timeout: 60_000 });
  expect(regRes.status()).toBe(200);
  let regBody = (await regRes.json()) as Envelope<{ plugins: StudioRegistryPlugin[] }>;
  let qaEntry = regBody.data?.plugins.find((p) => p.pluginId === '@kb-labs/qa');

  if (!qaEntry && existsSync(join(localQaPluginDir, 'dist', 'manifest.js')) && existsSync(devStandScript)) {
    execFileSync(
      devStandScript,
      [
        'kb',
        'marketplace',
        'link',
        localQaPluginDir,
        '--external',
        '--scope',
        'project',
        '--json',
      ],
      { cwd: projectDir, stdio: 'ignore' },
    );
    execFileSync(
      devStandScript,
      ['kb', 'marketplace', 'trust', 'grant', '@kb-labs/qa', '--dev-path', '--json'],
      { cwd: projectDir, stdio: 'ignore' },
    );

    const restartRes = await request.post(
      `${gatewayBase}/api/v1/project-management/${encodeURIComponent(projectId)}/restart`,
      {
        headers: await buildStudioMutationHeaders(page, gatewayBase, { json: false }),
        timeout: 60_000,
      },
    );
    expect(restartRes.status()).toBe(200);

    regRes = await request.get(projectRegistryUrl, { timeout: 60_000 });
    expect(regRes.status()).toBe(200);
    regBody = (await regRes.json()) as Envelope<{ plugins: StudioRegistryPlugin[] }>;
    qaEntry = regBody.data?.plugins.find((p) => p.pluginId === '@kb-labs/qa');
  }

  expect(qaEntry, 'Expected @kb-labs/qa in project-scoped live Studio registry').toBeDefined();
  return { projectId, qaEntry: qaEntry! };
}

async function unregisterProject(
  page: Page,
  request: APIRequestContext,
  projectId: string | undefined,
): Promise<void> {
  if (!projectId) {
    return;
  }
  const headers = await buildStudioMutationHeaders(page, gatewayBase, { json: false });
  await request.delete(`${gatewayBase}/api/v1/projects/${encodeURIComponent(projectId)}`, {
    headers,
  }).catch(() => undefined);
}

async function configureBrowserWorkspace(
  page: Page,
  projectId: string,
  options: { locale?: 'en' | 'ru'; theme?: 'light' | 'dark' } = {},
): Promise<void> {
  const locale = options.locale ?? 'en';
  const theme = options.theme ?? 'light';
  await page.addInitScript(
    ({ id, nextLocale, nextTheme }: { id: string; nextLocale: string; nextTheme: string }) => {
      localStorage.setItem('kb-studio-active-project', id);
      localStorage.setItem('studio-ui-theme', nextTheme);
      localStorage.setItem(
        'kb-studio-settings',
        JSON.stringify({
          appearance: {
            theme: nextTheme,
            locale: nextLocale,
          },
        }),
      );
    },
    { id: projectId, nextLocale: locale, nextTheme: theme },
  );
}

test.describe.serial('Live QA Product Truth, Review Queue, Settings & Responsive UX', () => {
  test('renders neutral 0-case verdict and honest empty Runs/Review states without Invalid Date @S-477.5', async ({
    page,
    request,
  }) => {
    test.skip(!enabled, 'Enabled only against a running installed Studio host');
    test.setTimeout(150_000);

    const pageErrors = trackPageErrors(page);
    let emptyDir: string | undefined;
    let emptyProjectId: string | undefined;

    try {
      await signInIfSecured(page);

      emptyDir = createEmptyFixtureProject();
      const registered = await registerProject(
        page,
        request,
        emptyDir,
        `qa-empty-${Date.now().toString(36)}`,
      );
      emptyProjectId = registered.projectId;
      expect(registered.qaEntry.panel?.attentionEntry).toBe('./Attention');
      expect(registered.qaEntry.panel?.entry).toBeUndefined();

      await page.setViewportSize({ width: 1440, height: 900 });
      await configureBrowserWorkspace(page, emptyProjectId, { locale: 'en', theme: 'light' });
      await page.goto(`${studioBase}/p/qa`, { waitUntil: 'domcontentloaded' });

      await expect(page.getByRole('heading', { name: 'QA', exact: true })).toBeVisible({
        timeout: 25_000,
      });
      await expect(page.getByText('Plugin unavailable', { exact: false })).toHaveCount(0);

      // Verify single-page layout keeps collapsed 50px shell rail (no 260px secondary plugin sidebar)
      const mainBox = await page.locator('main').first().boundingBox();
      expect(mainBox).not.toBeNull();
      expect(mainBox!.width).toBeGreaterThanOrEqual(1280);

      // Neutral 0-case verdict — never green "Ready for release"
      await expect(page.getByText('No product cases configured', { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByText('Ready for release', { exact: true })).toHaveCount(0);
      await expect(page.getByText('No product cases found', { exact: true })).toBeVisible();

      // Runs tab shows honest empty state with zero Invalid Date
      await page.getByRole('tab', { name: 'Runs', exact: true }).click();
      await expect(page.getByText('No test runs recorded yet', { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.locator('body')).not.toContainText('Invalid Date');

      // Review tab shows honest empty queue
      await page.getByRole('tab', { name: 'Review', exact: true }).click();
      await expect(page.getByText('No proposals awaiting review', { exact: true })).toBeVisible({
        timeout: 15_000,
      });

      pageErrors.assertNone();
    } finally {
      await unregisterProject(page, request, emptyProjectId);
      if (emptyDir) {
        rmSync(emptyDir, { recursive: true, force: true });
      }
    }
  });

  test('exercises real catalog slices, inline pipes, unmapped surfaces, Runs flaky state, exact 403 agent/PAT rejection, and bidirectional Activity Center <-> QA Review sync @S-477.1 @S-477.2 @S-477.3 @S-477.6', async ({
    page,
    request,
  }) => {
    test.skip(!enabled, 'Enabled only against a running installed Studio host');
    test.setTimeout(210_000);

    const pageErrors = trackPageErrors(page);
    let fixtureDir: string | undefined;
    let projectId: string | undefined;

    try {
      await signInIfSecured(page);
      fixtureDir = createPopulatedFixtureProject();
      const registered = await registerProject(
        page,
        request,
        fixtureDir,
        `qa-populated-${Date.now().toString(36)}`,
      );
      projectId = registered.projectId;

      await page.setViewportSize({ width: 1440, height: 900 });
      await configureBrowserWorkspace(page, projectId, { locale: 'en', theme: 'light' });
      await page.goto(`${studioBase}/p/qa`, { waitUntil: 'domcontentloaded' });

      await expect(page.getByRole('heading', { name: 'QA', exact: true })).toBeVisible({
        timeout: 25_000,
      });

      // 1. Overview: S-101 is blocked because p0_core_suite.go is quarantined; 2 outside-release + 1 unmapped surface
      await expect(
        page.getByText('Not ready for release · 1 blocker', { exact: true }),
      ).toBeVisible({ timeout: 20_000 });
      await expect(page.getByText('0 / 1', { exact: true }).first()).toBeVisible();

      // Switch header scope [Release | All cases] -> shows 3 active cases (S-101, S-102, S-103; S-104 archived)
      await page.getByText('All cases', { exact: true }).first().click();
      await expect(page.getByText('0 / 3', { exact: true })).toBeVisible();
      await page.getByText('Release', { exact: true }).first().click();
      await expect(page.getByText('0 / 1', { exact: true }).first()).toBeVisible();

      // 2. Cases tab: inspect No run badge, Unmapped Surfaces slice, and Case Inspector with inline '|' pipes
      await page.getByRole('tab', { name: 'Cases', exact: true }).click();
      await expect(page.getByText('S-101', { exact: true })).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText('Change own password safely', { exact: true })).toBeVisible();
      await expect(page.getByText('No run', { exact: true }).first()).toBeVisible();
      await expect(page.locator('body')).not.toContainText('Untrusted');

      // Switch to Unmapped slice -> swaps cleanly to Unmapped Surfaces table showing kb auth token revoke
      await page.getByText('Unmapped', { exact: true }).click();
      await expect(page.getByText('kb auth token revoke', { exact: false })).toBeVisible({
        timeout: 15_000,
      });

      // Switch back to All cases slice, verify clickable row hover cursor & highlight, and open S-101 Case Inspector drawer
      await page.locator('[class*="filter"], main').getByText('All cases', { exact: true }).last().click();
      const s101Row = page.locator('tr', { hasText: 'Change own password safely' }).first();
      await expect(s101Row).toHaveAttribute('data-clickable', 'true');
      const s101FirstCell = s101Row.locator('td').first();
      const idleRowBg = await s101FirstCell.evaluate((el) => getComputedStyle(el).backgroundColor);
      await s101Row.hover();
      const hoveredStyle = await s101FirstCell.evaluate((el) => ({
        cursor: getComputedStyle(el).cursor,
        bg: getComputedStyle(el).backgroundColor,
      }));
      expect(hoveredStyle.cursor).toBe('pointer');
      expect(hoveredStyle.bg).not.toBe(idleRowBg);
      await page.getByText('Change own password safely', { exact: true }).click();

      const drawer = page.getByRole('dialog');
      await expect(drawer).toBeVisible({ timeout: 15_000 });
      await expect(drawer).toContainText('| head -n 1');
      await expect(drawer).toContainText('| active');
      await expect(drawer).not.toContainText('\\|');

      // 3. Submit a real change proposal from the Case Inspector UI
      await drawer.getByRole('button', { name: 'Propose change…', exact: true }).click();
      await drawer
        .getByLabel('Rationale')
        .fill('Split password change into interactive and non-interactive steps');
      await drawer.getByRole('button', { name: 'Submit proposal', exact: true }).click();

      // Automatically navigates to Review (1) with Pending (1) and Decided (0)
      await expect(page).toHaveURL(/tab=review/, { timeout: 20_000 });
      await expect(page.getByText('Pending (1)', { exact: true })).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText('Decided (0)', { exact: true })).toBeVisible();

      // Extract proposal ID and verify authenticated agent/PAT caller is rejected with exact 403 KB_AUTH_FORBIDDEN and leaves proposal pending
      const currentUrl = new URL(page.url());
      const proposalId = currentUrl.searchParams.get('proposal');
      expect(proposalId, 'Expected proposal query param after creation').toBeTruthy();

      const authHeaders = await buildStudioMutationHeaders(page, gatewayBase);
      const agentDecideRes = await request.post(
        `${gatewayBase}/api/v1/projects/${encodeURIComponent(projectId)}/rest/plugins/qa/proposals/${encodeURIComponent(proposalId!)}/decide`,
        {
          headers: {
            ...authHeaders,
            'x-kb-agent-client': 'codex-cli',
          },
          data: { action: 'accept' },
        },
      );
      expect(agentDecideRes.status()).toBe(403);
      const agentErr = (await agentDecideRes.json()) as Envelope<unknown>;
      expect(agentErr.ok).toBe(false);
      expect(agentErr.error?.code).toBe('KB_AUTH_FORBIDDEN');

      // Verify proposal remains pending with zero approval receipt after rejected agent decision attempt
      const checkPendingRes = await request.get(
        `${gatewayBase}/api/v1/projects/${encodeURIComponent(projectId)}/rest/plugins/qa/proposals/${encodeURIComponent(proposalId!)}`,
        { headers: authHeaders },
      );
      expect(checkPendingRes.status()).toBe(200);
      const checkPendingBody = (await checkPendingRes.json()) as Envelope<{
        proposal: { status: string; approvalReceipt?: unknown };
      }>;
      expect(checkPendingBody.data?.proposal.status).toBe('pending');
      expect(checkPendingBody.data?.proposal.approvalReceipt).toBeUndefined();

      // 3b. Open Studio Activity Center ("For you" inbox) and resolve the S-101 proposal directly from Activity!
      await page.goto(`${studioBase}/p/activity`, { waitUntil: 'domcontentloaded' });
      await expect(
        page.getByText('Split password change into interactive and non-interactive steps', { exact: false }),
      ).toBeVisible({ timeout: 20_000 });
      await page
        .getByText('Split password change into interactive and non-interactive steps', { exact: false })
        .first()
        .click();
      await expect(page.getByRole('button', { name: 'Open in QA Review', exact: true })).toBeVisible({
        timeout: 15_000,
      });
      await page.getByRole('button', { name: 'Accept', exact: true }).click();
      await expect(page.getByText('Answer accepted', { exact: false })).toBeVisible({
        timeout: 15_000,
      });

      // Return to QA Review -> proposal reconciled as Accepted with kb.qa-approval/v1 receipt!
      await page.goto(`${studioBase}/p/qa?tab=review`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText('Pending (0)', { exact: true })).toBeVisible({ timeout: 20_000 });
      await expect(page.getByText('Decided (1)', { exact: true })).toBeVisible();

      // Reload browser and confirm persisted decision + approval receipt
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByText('Decided (1)', { exact: true })).toBeVisible({ timeout: 20_000 });
      await page.getByText('Decided (1)', { exact: true }).click();
      await page.getByRole('option').first().click();
      await expect(page.getByText('Accepted', { exact: true }).first()).toBeVisible();
      await expect(page.getByText('Approval receipt:', { exact: false })).toBeVisible();

      // 3c. Reverse direction: propose unmapped surface in Cases -> Unmapped, Defer in QA Review, confirm Activity For You inbox clears!
      await page.getByRole('tab', { name: 'Cases', exact: true }).click();
      await page.getByText('Unmapped', { exact: true }).click();
      await page.getByRole('button', { name: 'Propose case →', exact: true }).first().click();
      const surfaceDrawer = page.getByRole('dialog');
      await expect(surfaceDrawer).toBeVisible({ timeout: 15_000 });
      await surfaceDrawer
        .getByLabel('Rationale')
        .fill('Add product case covering auth token revoke audit and error envelope');
      await surfaceDrawer.getByRole('button', { name: 'Submit proposal', exact: true }).click();
      await expect(page).toHaveURL(/tab=review/, { timeout: 20_000 });
      await expect(page.getByText('Pending (1)', { exact: true })).toBeVisible({ timeout: 15_000 });
      await page.getByLabel('Decision note').fill('Defer token revoke case to next sprint');
      await page.getByRole('button', { name: 'Defer', exact: true }).click();
      await expect(page.getByText('Pending (0)', { exact: true })).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText('Decided (2)', { exact: true })).toBeVisible();

      await page.goto(`${studioBase}/p/activity`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByText('No pending requests.', { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      await page.goto(`${studioBase}/p/qa`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'QA', exact: true })).toBeVisible({
        timeout: 20_000,
      });

      // 4. Runs -> Flaky sub-view displays flaky spec without Invalid Date
      await page.getByRole('tab', { name: 'Runs', exact: true }).click();
      await page.getByText('Flaky', { exact: true }).click();
      await expect(
        page.getByText('studio/auth-session.spec.ts#AUTH-1', { exact: true }),
      ).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText('Infrastructure timeout', { exact: true })).toBeVisible();
      await expect(page.locator('body')).not.toContainText('Invalid Date');

      pageErrors.assertNone();
    } finally {
      await unregisterProject(page, request, projectId);
      if (fixtureDir) {
        rmSync(fixtureDir, { recursive: true, force: true });
      }
    }
  });

  test('persists kb.config.jsonc QA settings across reload and renders RU Dark Tablet/Mobile layouts without overflow @S-477.4 @S-477.5', async ({
    page,
    request,
  }) => {
    test.skip(!enabled, 'Enabled only against a running installed Studio host');
    test.setTimeout(180_000);

    const pageErrors = trackPageErrors(page);
    let fixtureDir: string | undefined;
    let projectId: string | undefined;

    try {
      await signInIfSecured(page);
      fixtureDir = createPopulatedFixtureProject();
      const registered = await registerProject(
        page,
        request,
        fixtureDir,
        `qa-settings-ux-${Date.now().toString(36)}`,
      );
      projectId = registered.projectId;

      await page.setViewportSize({ width: 1440, height: 900 });
      await configureBrowserWorkspace(page, projectId, { locale: 'en', theme: 'light' });
      await page.goto(`${studioBase}/p/qa`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'QA', exact: true })).toBeVisible({
        timeout: 25_000,
      });

      // 1. ?view=settings narrow view saves via Host /api/v1/plugins/settings and persists selection across reload
      await page.getByRole('button', { name: 'Settings', exact: true }).click();
      await expect(page).toHaveURL(/view=settings/);
      await expect(page.getByRole('heading', { name: 'QA settings', exact: true })).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.getByText('kb.config.jsonc (plugins.qa)', { exact: true }).first()).toBeVisible();
      await expect(page.getByText('failOnSkipped: true', { exact: false })).toBeVisible();

      await page.getByText('All cases', { exact: true }).click();
      await expect(page.getByText('Unsaved changes', { exact: true })).toBeVisible();
      await page.getByRole('button', { name: 'Save changes', exact: true }).click();
      await expect(page.getByText('Unsaved changes', { exact: true })).toHaveCount(0, {
        timeout: 15_000,
      });

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('heading', { name: 'QA settings', exact: true })).toBeVisible({
        timeout: 20_000,
      });
      // Clicking already-persisted "All cases" produces zero dirty state, while Host GET confirms defaultScope === "all"
      await page.getByText('All cases', { exact: true }).click();
      await expect(page.getByText('Unsaved changes', { exact: true })).toHaveCount(0);
      const savedUserSettingsRes = await request.get(
        `${gatewayBase}/api/v1/plugins/settings?projectId=${encodeURIComponent(projectId)}&pluginId=${encodeURIComponent('@kb-labs/qa')}&scope=user`,
        { headers: await buildStudioMutationHeaders(page, gatewayBase, { json: false }) },
      );
      expect(savedUserSettingsRes.status()).toBe(200);
      const savedUserSettings = (await savedUserSettingsRes.json()) as Envelope<{
        effective?: { defaultScope?: string };
      }>;
      expect(savedUserSettings.data?.effective?.defaultScope).toBe('all');

      // 2. Russian locale + Dark theme across Tablet (834x1024) and Mobile (390x844)
      await configureBrowserWorkspace(page, projectId, { locale: 'ru', theme: 'dark' });
      await page.evaluate(() => {
        localStorage.setItem('studio-ui-theme', 'dark');
        localStorage.setItem(
          'kb-studio-settings',
          JSON.stringify({ appearance: { theme: 'dark', locale: 'ru' } }),
        );
      });

      await page.setViewportSize({ width: 834, height: 1024 });
      await page.goto(`${studioBase}/p/qa`, { waitUntil: 'domcontentloaded' });
      await expect(page.getByRole('tab', { name: 'Обзор', exact: true })).toBeVisible({
        timeout: 20_000,
      });
      await expect(page.getByRole('tab', { name: 'Кейсы', exact: true })).toBeVisible();
      await expect(page.getByRole('tab', { name: 'Прогоны', exact: true })).toBeVisible();
      await expect(page.getByRole('tab', { name: /Ревью/ })).toBeVisible();
      await expect(page.getByText('Подтверждено', { exact: true })).toBeVisible();

      // Mobile 390x844: verify all 4 Russian tabs stay on a single horizontal row without wrapping or clipping
      await page.setViewportSize({ width: 390, height: 844 });
      const overviewTabBox = await page.getByRole('tab', { name: 'Обзор', exact: true }).boundingBox();
      const reviewTabBox = await page.getByRole('tab', { name: /Ревью/ }).boundingBox();
      expect(overviewTabBox).not.toBeNull();
      expect(reviewTabBox).not.toBeNull();
      expect(Math.abs(overviewTabBox!.y - reviewTabBox!.y)).toBeLessThanOrEqual(4);

      const mobileOverflowPx = await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      );
      expect(mobileOverflowPx).toBeLessThanOrEqual(2);

      // Zero banned slang / calqued copy in Russian DOM
      const bodyRu = (await page.locator('body').innerText()).toLowerCase();
      expect(bodyRu).not.toContain('поручить защиту агенту');
      expect(bodyRu).not.toContain('пробелы');
      expect(bodyRu).not.toContain('скип');
      expect(bodyRu).not.toContain('флейк');
      expect(bodyRu).not.toContain('недоверен');

      pageErrors.assertNone();
    } finally {
      await unregisterProject(page, request, projectId);
      if (fixtureDir) {
        rmSync(fixtureDir, { recursive: true, force: true });
      }
    }
  });
});
