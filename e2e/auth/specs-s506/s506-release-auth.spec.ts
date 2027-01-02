import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

interface FixtureReady {
  gw1Url: string;
  gw2Url: string;
  controlUrl: string;
  cliRoot: string;
  idpIssuer: string;
  caCertPem: string;
  idpClientId: string;
  idpClientSecret: string;
}

const WORKTREE = resolve(process.cwd(), '../..');
const TSX_BIN = join(WORKTREE, 'services/gateway/app/node_modules/.bin/tsx');
const FIXTURE_SCRIPT = join(WORKTREE, 'e2e/auth/specs-s506/s506-fixture-server.mts');
const CLI_BIN = join(WORKTREE, 'cli/bin/dist/bin.js');

let fixtureProc: ChildProcess;
let fx: FixtureReady;

async function startFixture(): Promise<FixtureReady> {
  return new Promise<FixtureReady>((resolveReady, rejectReady) => {
    const proc = spawn(TSX_BIN, [FIXTURE_SCRIPT], {
      cwd: WORKTREE,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    fixtureProc = proc;
    let buf = '';
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGTERM');
      rejectReady(new Error(`S-506 fixture timed out. stderr:\n${stderr}`));
    }, 30_000);

    proc.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      const line = buf.split('\n').find((l) => l.startsWith('READY '));
      if (line) {
        clearTimeout(timer);
        resolveReady(JSON.parse(line.slice(6)) as FixtureReady);
      }
    });
    proc.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    proc.on('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`S-506 fixture exited early (code=${code}). stderr:\n${stderr}`));
    });
  });
}

async function uiLogin(page: Page, baseUrl: string, email: string, password: string): Promise<void> {
  await page.goto(`${baseUrl}/login`, { waitUntil: 'domcontentloaded' });
  await page.fill('input[type="email"]', email);
  await page.fill('input[type="password"]', password);
  await page.click('button[type="submit"]');
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 10_000 });
}

async function apiOwnerHeaders(
  api: APIRequestContext,
  baseUrl: string,
): Promise<Record<string, string>> {
  const loginRes = await api.post(`${baseUrl}/auth/login`, {
    headers: { origin: baseUrl, 'sec-fetch-site': 'same-origin' },
    data: { email: 'owner@acme.test', password: 'OwnerPass123!' },
  });
  expect(loginRes.status()).toBe(200);
  const setCookies = loginRes
    .headersArray()
    .filter((h) => h.name.toLowerCase() === 'set-cookie')
    .map((h) => h.value.split(';')[0] ?? '');
  const cookieHeader = setCookies.join('; ');
  const csrfPair = setCookies.find((c) => c.startsWith('kb_csrf='));
  const csrf = csrfPair ? decodeURIComponent(csrfPair.slice('kb_csrf='.length)) : '';

  const stepUp = await api.post(`${baseUrl}/auth/reauthenticate`, {
    headers: {
      origin: baseUrl,
      'sec-fetch-site': 'same-origin',
      cookie: cookieHeader,
      'x-csrf-token': csrf,
    },
    data: { password: 'OwnerPass123!' },
  });
  expect(stepUp.status()).toBe(200);
  const stepCookies = stepUp
    .headersArray()
    .filter((h) => h.name.toLowerCase() === 'set-cookie')
    .map((h) => h.value.split(';')[0] ?? '');
  const merged = new Map<string, string>();
  for (const pair of [...setCookies, ...stepCookies]) {
    const eq = pair.indexOf('=');
    if (eq > 0) merged.set(pair.slice(0, eq), pair.slice(eq + 1));
  }
  return {
    origin: baseUrl,
    'sec-fetch-site': 'same-origin',
    cookie: [...merged.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    'x-csrf-token': merged.get('kb_csrf') ? decodeURIComponent(merged.get('kb_csrf')!) : csrf,
  };
}

async function rawWsUpgradeStatus(httpUrl: string): Promise<number> {
  const parsed = new URL(httpUrl);
  return new Promise<number>((resolveStatus, rejectStatus) => {
    const req = httpRequest({
      hostname: parsed.hostname,
      port: Number(parsed.port),
      path: '/ws',
      method: 'GET',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': Buffer.from('0123456789abcdef').toString('base64'),
      },
    });
    req.on('response', (res) => {
      res.resume();
      resolveStatus(res.statusCode ?? 0);
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolveStatus(101);
    });
    req.on('error', rejectStatus);
    req.end();
  });
}

async function runCliCommand(
  args: string[],
  stdinText?: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const homeDir = mkdtempSync(join(tmpdir(), 'kb-s506-cli-home-'));
  try {
    return await new Promise((resolveCmd, rejectCmd) => {
      const child = spawn(process.execPath, [CLI_BIN, ...args], {
        cwd: fx.cliRoot,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          HOME: homeDir,
          KB_HOME: join(homeDir, '.kb'),
          KB_PLATFORM_ROOT: fx.cliRoot,
          KB_PROJECT_ROOT: fx.cliRoot,
          KB_GATEWAY_URL: fx.gw1Url,
          KB_AUTH_NO_BROWSER: '1',
          KB_HEADLESS: '1',
          NO_COLOR: '1',
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c: Buffer) => {
        stdout += c.toString('utf8');
      });
      child.stderr.on('data', (c: Buffer) => {
        stderr += c.toString('utf8');
      });
      child.on('error', rejectCmd);
      child.on('close', (code) => {
        resolveCmd({ code: code ?? 1, stdout, stderr });
      });
      if (stdinText !== undefined) {
        child.stdin.write(stdinText);
      }
      child.stdin.end();
    });
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
}

test.describe('Release Auth Experience (S-506 zero-mock full-path over SQLite)', () => {
  test.describe.configure({ mode: 'serial' });

  test.beforeAll(async () => {
    fx = await startFixture();
  });

  test.afterAll(async () => {
    if (fixtureProc && !fixtureProc.killed) {
      fixtureProc.kill('SIGTERM');
      await new Promise<void>((done) => {
        fixtureProc.once('exit', () => done());
        setTimeout(() => done(), 3_000);
      });
    }
  });

  test('Owner configures hardened HTTPS OIDC through real Studio Drawer UI, survives SQLite Gateway restart, completes browser OIDC login, and org-admin stays read-only @S-506.1 @S-506.2 @S-506.3 @S-506.7 @S-506.10 @S-506.11', async ({
    page,
    browser,
  }) => {
    await uiLogin(page, fx.gw1Url, 'owner@acme.test', 'OwnerPass123!');
    await page.goto(`${fx.gw1Url}/admin/authentication`, { waitUntil: 'domcontentloaded' });
    await expect(page.getByText('Email & Password')).toBeVisible();
    await expect(page.getByText('Config Managed SSO')).toBeVisible();

    // 1. Step-up verification through real OwnerStepUpModal UI (`S-506.2`)
    await page.getByRole('button', { name: /verify session/i }).click();
    await expect(page.getByText('Verify owner session')).toBeVisible();
    await page.locator('input[type="password"]').last().fill('OwnerPass123!');
    await page.getByRole('dialog').getByRole('button', { name: /verify session/i }).click();
    await expect(page.getByText(/Verified · \d+m/)).toBeVisible();

    // 2. Open Add OIDC provider drawer, pick Keycloak preset, test connection, and save via UI (`S-506.2`, `S-506.3`)
    await page.getByRole('button', { name: /add oidc provider/i }).first().click();
    await page.getByText('Keycloak', { exact: true }).click();
    await page.locator('#oidc-provider-id').fill('kc-corp');
    await page.locator('#oidc-display-name').fill('Keycloak Corporate SSO');
    await page.locator('#oidc-issuer').fill(fx.idpIssuer);
    await page.locator('#oidc-client-id').fill(fx.idpClientId);
    await page.locator('#oidc-client-secret').fill(fx.idpClientSecret);

    await page.getByText('Internal network & claims').click();
    await page.locator('#oidc-backchannel-url').fill(fx.idpIssuer);
    await page.getByText('Custom Root CA (PEM)', { exact: true }).last().click();
    await page.locator('#oidc-ca-pem').fill(fx.caCertPem);

    const [testConnRes] = await Promise.all([
      page.waitForResponse((r) => r.url().includes('/api/v1/admin/auth/providers/test')),
      page.getByRole('button', { name: /test connection/i }).click(),
    ]);
    expect(testConnRes.status(), await testConnRes.text()).toBe(200);
    await expect(page.getByTestId('oidc-test-checklist')).toContainText('Connection checks passed');

    await page.getByRole('button', { name: /save & activate/i }).click();
    await expect(page.getByText('Keycloak Corporate SSO')).toBeVisible();

    // 3. Real Gateway restart over on-disk SQLite (`S-506.2`)
    const restartRes = await fetch(`${fx.controlUrl}/restart-gw1`, { method: 'POST' });
    expect(restartRes.status).toBe(200);

    await page.reload({ waitUntil: 'domcontentloaded' });
    await expect(page.getByText('Keycloak Corporate SSO')).toBeVisible();
    await expect(page.getByText('Operational', { exact: true })).toBeVisible();

    // 4. Edit drawer renders Issuer URL read-only (`S-506.7`)
    const kcRow = page.locator('tr', { hasText: 'Keycloak Corporate SSO' });
    await kcRow.getByRole('button', { name: /edit/i }).click();
    await expect(page.locator('#oidc-issuer')).toBeDisabled();
    await page.getByRole('button', { name: /cancel/i }).click();

    // 5. Enable JIT provisioning for acme.test through real Provisioning tab UI (`S-506.10`)
    await page.getByRole('tab', { name: /provisioning/i }).click();
    await page.getByText('Just-in-time (JIT)', { exact: true }).click();
    await page.locator('input[placeholder*="company.com"], input[placeholder*="acme"]').first().fill('acme.test');
    await page.getByRole('button', { name: /save provisioning/i }).click();
    await expect(page.getByText(/Provisioning settings saved/i)).toBeVisible();

    // 6. Create IdP group mapping for nested `realm_access.roles` (`platform-eng`) through UI (`S-506.11`)
    await page.getByRole('tab', { name: /group mappings/i }).click();
    await page.getByRole('button', { name: /add mapping/i }).click();
    await page.locator('input[placeholder="engineering"]').fill('platform-eng');
    await page.getByRole('dialog').getByRole('button', { name: /^save$/i }).click();
    await expect(page.getByText('platform-eng')).toBeVisible();

    // 7. Real browser OIDC login redirect -> HTTPS IdP login form -> callback -> Studio (`S-506.3`)
    const ssoCtx = await browser.newContext({ ignoreHTTPSErrors: true });
    const ssoPage = await ssoCtx.newPage();
    await ssoPage.goto(`${fx.gw1Url}/login`, { waitUntil: 'domcontentloaded' });
    await ssoPage.getByRole('link', { name: /continue with keycloak corporate sso/i }).click();
    await ssoPage.locator('#idp-email').waitFor({ state: 'visible' });
    await ssoPage.locator('#idp-email').fill('alice@acme.test');
    await ssoPage.locator('#idp-submit').click();
    await ssoPage.waitForURL((u) => u.origin === fx.gw1Url && !u.pathname.startsWith('/login'), {
      timeout: 15_000,
    });
    const meJson = await (
      await ssoCtx.request.get(`${fx.gw1Url}/api/auth/me`)
    ).json();
    expect(meJson.data?.email ?? meJson.data?.user?.email ?? meJson.email).toBe('alice@acme.test');
    await ssoCtx.close();

    // 8. Secondary org-admin sees read-only providers & provisioning (`S-506.1`)
    const adminCtx = await browser.newContext();
    const adminPage = await adminCtx.newPage();
    await uiLogin(adminPage, fx.gw1Url, 'orgadmin@acme.test', 'AdminPass123!');
    await adminPage.goto(`${fx.gw1Url}/admin/authentication`, { waitUntil: 'domcontentloaded' });
    await expect(adminPage.getByText('Keycloak Corporate SSO')).toBeVisible();
    await expect(
      adminPage.getByRole('button', { name: /add oidc|delete|save provisioning/i }),
    ).toHaveCount(0);
    await adminCtx.close();
  });

  test('Enforces secret allowlist, SSRF guard, config-managed 409, immutable issuer 403, anti-lockout, replica sync, and HTTP/WS 503 fail-closed @S-506.4 @S-506.5 @S-506.6 @S-506.7 @S-506.8 @S-506.9', async ({
    request,
  }) => {
    const hdrs = await apiOwnerHeaders(request, fx.gw1Url);

    const listRes = await request.get(`${fx.gw1Url}/api/v1/admin/auth/providers`, { headers: hdrs });
    expect(listRes.status()).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain(fx.idpClientSecret);
    const rev: number = JSON.parse(listText).data.configRevision;

    // Disallowed env: prefix and UI caCertFile rejected 400 (`S-506.4`)
    const badEnv = await request.post(`${fx.gw1Url}/api/v1/admin/auth/providers`, {
      headers: hdrs,
      data: {
        providerId: 'bad-env',
        displayName: 'Bad Env',
        expectedRevision: rev,
        config: { issuer: fx.idpIssuer, clientId: 'x' },
        secret: { action: 'set_env', envVar: 'GATEWAY_JWT_SECRET' },
      },
    });
    expect(badEnv.status()).toBe(400);

    const badCaFile = await request.post(`${fx.gw1Url}/api/v1/admin/auth/providers`, {
      headers: hdrs,
      data: {
        providerId: 'bad-ca-file',
        displayName: 'Bad CA File',
        expectedRevision: rev,
        config: { issuer: fx.idpIssuer, clientId: 'x', caCertFile: '/etc/passwd' },
        secret: { action: 'none' },
      },
    });
    expect(badCaFile.status()).toBe(400);

    // SSRF metadata IPv4 & IPv4-mapped IPv6 rejected (`S-506.5`)
    for (const badIssuer of [
      'https://169.254.169.254/latest',
      'https://[::ffff:169.254.169.254]/latest',
    ]) {
      const ssrf = await request.post(`${fx.gw1Url}/api/v1/admin/auth/providers/test`, {
        headers: hdrs,
        data: {
          providerId: 'ssrf-probe',
          config: { issuer: badIssuer, clientId: 'x' },
          secret: { action: 'none' },
        },
      });
      expect([200, 400]).toContain(ssrf.status());
      if (ssrf.status() === 200) {
        expect((await ssrf.json()).data.ok).toBe(false);
      }
    }

    // Config-managed provider returns 409 KB_AUTH_CONFIG_MANAGED & legacy bulk PUT is 404 (`S-506.6`)
    const cfgMut = await request.put(`${fx.gw1Url}/api/v1/admin/auth/providers/config-sso`, {
      headers: hdrs,
      data: { expectedRevision: rev, enabled: true },
    });
    expect(cfgMut.status()).toBe(409);
    expect((await cfgMut.json()).error.code).toBe('KB_AUTH_CONFIG_MANAGED');

    const bulkPut = await request.put(`${fx.gw1Url}/api/v1/admin/auth/providers`, {
      headers: hdrs,
      data: { providers: {} },
    });
    expect(bulkPut.status()).toBe(404);

    // Immutable issuer returns 403 KB_AUTH_IDENTITY_CONFLICT (`S-506.7`)
    const issuerMut = await request.put(`${fx.gw1Url}/api/v1/admin/auth/providers/kc-corp`, {
      headers: hdrs,
      data: {
        expectedRevision: rev,
        config: { issuer: 'https://different-issuer.example.test', clientId: fx.idpClientId },
      },
    });
    expect(issuerMut.status()).toBe(403);
    expect((await issuerMut.json()).error.code).toBe('KB_AUTH_IDENTITY_CONFLICT');

    // Anti-lockout returns 409 KB_AUTH_OWNER_LOCKOUT_PREVENTED (`S-506.8`)
    const lockout = await request.put(`${fx.gw1Url}/api/v1/admin/auth/providers/email-password`, {
      headers: hdrs,
      data: { expectedRevision: rev, enabled: false },
    });
    expect(lockout.status()).toBe(409);
    expect((await lockout.json()).error.code).toBe('KB_AUTH_OWNER_LOCKOUT_PREVENTED');

    // Stale expectedRevision returns 409 KB_AUTH_CONFIG_CONFLICT (`S-506.9`)
    const stale = await request.put(`${fx.gw1Url}/api/v1/admin/auth/providers/email-password`, {
      headers: hdrs,
      data: { expectedRevision: Math.max(1, rev - 1), enabled: false },
    });
    expect(stale.status()).toBe(409);
    expect((await stale.json()).error.code).toBe('KB_AUTH_CONFIG_CONFLICT');

    // Replica gw2 immediately sees `kc-corp` (`S-506.9`)
    const gw2Pub = await (await request.get(`${fx.gw2Url}/auth/providers`)).json();
    const gw2List = gw2Pub.data?.providers ?? gw2Pub.providers ?? [];
    expect(gw2List.some((p: { id: string }) => p.id === 'kc-corp')).toBe(true);

    // Missing authoritative revision fails closed with 503 on BOTH HTTP and WebSocket (`S-506.9`)
    await fetch(`${fx.controlUrl}/break-revision`, { method: 'POST' });
    try {
      const brokenHttp = await request.get(`${fx.gw1Url}/auth/providers`);
      expect(brokenHttp.status()).toBe(503);
      expect((await brokenHttp.json()).error.code).toBe('KB_AUTH_CONFIG_SYNC_FAILED');

      const brokenWs = await rawWsUpgradeStatus(fx.gw1Url);
      expect(brokenWs).toBe(503);
    } finally {
      await fetch(`${fx.controlUrl}/restore-revision`, { method: 'POST' });
    }
  });

  test('Safe OAuth errors, cookie-bound SSO invites without Referer leak, real UI identity link/unlink & step-up draft safety, and real CLI kb auth login @S-506.12 @S-506.13 @S-506.14 @S-506.15', async ({
    page,
    browser,
    request,
  }) => {
    // 1. Safe localized OAuth error on /login (`S-506.12`)
    await page.goto(`${fx.gw1Url}/login?error=oauth&reason=uninvited`, {
      waitUntil: 'domcontentloaded',
    });
    await expect(
      page.getByText('An invitation is required to join this workspace. Contact your administrator.'),
    ).toBeVisible();

    // 2. Explicit authMode mandatory + cookie-bound SSO invite with zero Referer leak (`S-506.13`)
    const ownerHdrs = await apiOwnerHeaders(request, fx.gw1Url);
    const omittedMode = await request.post(`${fx.gw1Url}/auth/invites`, {
      headers: ownerHdrs,
      data: { email: 'nomode@acme.test', role: 'member' },
    });
    expect(omittedMode.status()).toBe(400);

    const ssoInvite = await request.post(`${fx.gw1Url}/auth/invites`, {
      headers: ownerHdrs,
      data: { email: 'invited-sso@acme.test', role: 'member', authMode: 'sso-only' },
    });
    expect(ssoInvite.status()).toBe(201);
    const activationUrl: string = (await ssoInvite.json()).data.activationUrl;
    const inviteToken = decodeURIComponent(new URL(activationUrl).pathname.split('/').pop()!);

    const anonCtx = await browser.newContext();
    const anonPage = await anonCtx.newPage();
    let activateReferrerPolicy = '';
    const apiReferers: string[] = [];
    anonPage.on('response', (res) => {
      if (res.url().includes('/activate/')) {
        activateReferrerPolicy = res.headers()['referrer-policy'] ?? '';
      }
    });
    anonPage.on('request', (req) => {
      if (req.url().includes('/api/auth/invites/')) {
        apiReferers.push(req.headers()['referer'] ?? '');
      }
    });
    await anonPage.goto(`${fx.gw1Url}/activate/${encodeURIComponent(inviteToken)}`, {
      waitUntil: 'domcontentloaded',
    });
    await expect(anonPage.getByText('Activate with SSO')).toBeVisible();
    expect(activateReferrerPolicy).toBe('no-referrer');
    expect(apiReferers.length).toBeGreaterThan(0);
    expect(apiReferers.every((r) => r === '')).toBe(true);
    await anonCtx.close();

    // 3. /account/identities shows email_collision warning, links Keycloak Corporate SSO via real IdP redirect, and unlinks (`S-506.14`)
    const userCtx = await browser.newContext({ ignoreHTTPSErrors: true });
    const userPage = await userCtx.newPage();
    await uiLogin(userPage, fx.gw1Url, 'original@acme.test', 'ExtPass123!');
    await userPage.goto(`${fx.gw1Url}/account/identities`, { waitUntil: 'domcontentloaded' });
    await expect(userPage.getByRole('heading', { name: 'Sign-in methods' })).toBeVisible();
    await expect(
      userPage.getByText(/An external SSO sign-in matched your email address/i),
    ).toBeVisible();

    await userPage.getByRole('button', { name: /link keycloak corporate sso/i }).click();
    await userPage.locator('#idp-email').waitFor({ state: 'visible' });
    await userPage.locator('#idp-email').fill('original@acme.test');
    await userPage.locator('#idp-submit').click();
    await userPage.waitForURL((u) => u.pathname.startsWith('/account/identities'), {
      timeout: 15_000,
    });
    await expect(userPage.getByText('kc-corp')).toBeVisible();

    // Unlink secondary kc-corp identity via UI confirmation modal (`S-506.14`)
    await userPage.getByRole('button', { name: /^unlink$/i }).first().click();
    await userPage.getByRole('dialog').getByRole('button', { name: /unlink/i }).click();
    await expect(userPage.getByText(/External sign-in method removed/i)).toBeVisible();
    await userCtx.close();

    // 4. Step-up draft persistence strips secrets and restores non-secret fields (`S-506.14`)
    await uiLogin(page, fx.gw1Url, 'owner@acme.test', 'OwnerPass123!');
    await page.goto(`${fx.gw1Url}/admin/authentication`, { waitUntil: 'domcontentloaded' });
    await page.getByRole('button', { name: /add oidc provider/i }).first().click();
    await page.locator('#oidc-provider-id').fill('draft-sso');
    await page.locator('#oidc-display-name').fill('Draft Corporate');
    await page.locator('#oidc-issuer').fill('https://draft.example.test');
    await page.locator('#oidc-client-id').fill('draft-client');
    await page.locator('#oidc-client-secret').fill('TOP-SECRET-NEVER-STORE');
    // Owner session is fresh (not step-up verified) -> clicking Save & activate opens OwnerStepUpModal
    await page.getByRole('button', { name: /save & activate/i }).click();
    await expect(page.getByText('Verify owner session')).toBeVisible();

    // Modal offers both password step-up and SSO step-up with explicit secret-stripping notice
    await expect(
      page.getByRole('button', { name: /verify with keycloak corporate sso/i }),
    ).toBeVisible();
    await expect(page.getByText(/secrets are never saved in the browser/i)).toBeVisible();

    await page.locator('#owner-step-up-password').fill('OwnerPass123!');
    await page
      .getByRole('dialog', { name: /verify owner session/i })
      .getByRole('button', { name: /verify session/i })
      .click();
    await expect(page.locator('#oidc-display-name')).toHaveValue('Draft Corporate');

    // 5. Real built CLI `kb auth login` binary execution (`S-506.15`)
    const nonTtyBare = await runCliCommand(['auth', 'login', '--gateway-url', fx.gw1Url]);
    expect(nonTtyBare.code).not.toBe(0);
    expect(nonTtyBare.stdout + nonTtyBare.stderr).toMatch(/explicit auth flag|--sso|--email/i);

    const realCliLogin = await runCliCommand(
      [
        'auth',
        'login',
        '--gateway-url',
        fx.gw1Url,
        '--email',
        'owner@acme.test',
        '--password-stdin',
      ],
      'OwnerPass123!\n',
    );
    expect(realCliLogin.code, realCliLogin.stdout + realCliLogin.stderr).toBe(0);
    expect(realCliLogin.stdout).toContain('Authenticated with Gateway');
  });
});
