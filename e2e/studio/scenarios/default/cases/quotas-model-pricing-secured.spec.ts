import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, expect, request as pwRequest, type APIRequestContext, type Page } from '@playwright/test';

const repoRoot = resolve(__dirname, '../../../../..');
const cliBinPath = join(repoRoot, 'cli/bin/dist/bin.js');

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4120').replace(/\/+$/, '');
const studio = (process.env.STUDIO_URL ?? gateway).replace(/\/+$/, '');
const enabled =
  process.env.KB_QUOTAS_SECURED_JOURNEY === '1' ||
  process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1';
const configuredProjectId = process.env.KB_PROJECT_ID ?? 'prj_55cdc6cdb078135b';
const ownerEmail =
  process.env.KB_SECURED_OWNER_EMAIL ??
  process.env.KB_STUDIO_ADMIN_EMAIL ??
  'admin@kb-labs.local';
const ownerPassword =
  process.env.KB_SECURED_OWNER_PASSWORD ??
  process.env.KB_STUDIO_ADMIN_PASSWORD ??
  process.env.ADMIN_PASSWORD ??
  '';

test.skip(!enabled, 'Enabled in secured Quotas Model Pricing live journey (KB_QUOTAS_SECURED_JOURNEY=1)');
test.beforeAll(() => {
  expect(ownerPassword, 'Secured Quotas journey requires owner password env var').toBeTruthy();
});

interface GatewaySession {
  api: APIRequestContext;
  headers: Record<string, string>;
  dispose: () => Promise<void>;
}

async function openGatewaySession(email: string, password: string): Promise<GatewaySession> {
  const api = await pwRequest.newContext({ baseURL: gateway });
  const loginRes = await api.post('/auth/login', { data: { email, password } });
  expect(loginRes.status(), `POST /auth/login failed for ${email}`).toBe(200);
  const state = await api.storageState();
  const access = state.cookies.find((c) => c.name === 'kb_access')?.value;
  const csrf = state.cookies.find((c) => c.name === 'kb_csrf')?.value;
  const headers: Record<string, string> = {
    Origin: gateway,
    ...(csrf ? { 'x-csrf-token': csrf } : {}),
    cookie: [access ? `kb_access=${access}` : '', csrf ? `kb_csrf=${csrf}` : '']
      .filter(Boolean)
      .join('; '),
  };
  return { api, headers, dispose: () => api.dispose() };
}

async function loginInBrowser(page: Page, email: string, password: string) {
  await page.goto(`${studio}/login`);
  await page.getByLabel(/email|эл\.? почта/i).fill(email);
  await page.getByLabel(/password|пароль/i).fill(password);
  await page.getByRole('button', { name: /sign in|войти/i }).click();
  await page.waitForURL((u) => !u.pathname.startsWith('/login'), { timeout: 15_000 });
}

test('S-488 Model Pricing Catalog full lifecycle, CAS 412, validation, RBAC & Studio UX @S-488.1 @S-488.2 @S-488.3 @S-488.4 @S-488.5 @S-488.10 @S-488.11 @S-488.12 @S-488.13 @S-488.14 @S-488.15', async ({ page }) => {
  test.setTimeout(120_000);
  const session = await openGatewaySession(ownerEmail, ownerPassword);
  const suffix = randomUUID().slice(0, 8);
  const customLlm = `e2e-custom-llm-${suffix}`;
  const customEmb = `e2e-custom-emb-${suffix}`;
  const unpricedModel = `e2e-unpriced-${suffix}`;
  const freePattern = `e2e-free-${suffix}/*`;
  let createdAppId: string | null = null;
  let patId: string | null = null;
  let tempKbHome: string | null = null;
  let originalTenantCostPolicy: Record<string, unknown> | null = null;
  let createdTempTenantPolicyId: string | null = null;

  try {
    // ── Snapshot existing tenant ai.cost_nano_usd policy for clean restore ──
    const adminQuotasInitRes = await session.api.get('/api/v1/admin/quotas', {
      headers: session.headers,
    });
    expect(adminQuotasInitRes.status()).toBe(200);
    const adminQuotasInit = (await adminQuotasInitRes.json()) as {
      data?: {
        policies?: Array<Record<string, unknown>>;
      };
    };
    const existingTenantCost = (adminQuotasInit.data?.policies ?? []).find(
      (p) =>
        p.scopeType === 'tenant' &&
        p.resource === 'llm' &&
        p.metric === 'ai.cost_nano_usd' &&
        p.archivedAtMs === undefined,
    );
    if (existingTenantCost) {
      originalTenantCostPolicy = { ...existingTenantCost };
    }

    // ── S-488.1: Catalog lists builtins with version & revision ─────────────
    const initialRes = await session.api.get('/api/v1/admin/quotas/pricing', {
      headers: session.headers,
    });
    expect(initialRes.status()).toBe(200);
    const initialJson = (await initialRes.json()) as {
      data: {
        catalogRevision: string;
        builtinCatalogVersion: string;
        canWritePricing: boolean;
        entries: Array<{ modelPattern: string; source: string }>;
      };
    };
    expect(initialJson.data.builtinCatalogVersion).toBeTruthy();
    expect(initialJson.data.canWritePricing).toBe(true);
    expect(initialJson.data.entries.some((e) => e.modelPattern === 'gpt-4o-mini')).toBe(true);

    // ── S-488.11: Validation boundary matrix & minimum positive rate ────────
    const invalidCases = [
      { resource: 'llm', pattern: '*', isFree: true },
      { resource: 'llm', pattern: 'a*', isFree: true },
      { resource: 'llm', pattern: 'gpt-*-mini', isFree: true },
      { resource: 'llm', model: customLlm, ratesPer1MUsd: { input: '-0.1', output: '1' } },
      { resource: 'llm', model: customLlm, ratesPer1MUsd: { input: '1e-5', output: '1' } },
      { resource: 'llm', model: customLlm, ratesPer1MUsd: { input: '0.0000000001', output: '1' } },
      { resource: 'llm', model: customLlm, ratesPer1MUsd: { input: '15000', output: '1' } },
    ];
    for (const payload of invalidCases) {
      const badRes = await session.api.put('/api/v1/admin/quotas/pricing', {
        headers: session.headers,
        data: payload,
      });
      expect(badRes.status(), `Expected 400 for ${JSON.stringify(payload)}`).toBe(400);
      expect((await badRes.json()).error.code).toBe('KB_QUOTA_INVALID_PRICING_RATE');
    }

    // Valid minimum positive rate (1 femto_usd / token) distinct from free
    const tinyModel = `e2e-tiny-${suffix}`;
    const tinyRes = await session.api.put('/api/v1/admin/quotas/pricing', {
      headers: session.headers,
      data: {
        resource: 'embeddings',
        providerKey: 'e2e-tiny',
        model: tinyModel,
        ratesPer1MUsd: { input: '0.000000001' },
      },
    });
    expect(tinyRes.status()).toBe(200);
    const tinyEff = await session.api.get(
      `/api/v1/quotas/pricing/effective?resource=embeddings&provider=e2e-tiny&model=${encodeURIComponent(tinyModel)}`,
      { headers: session.headers },
    );
    expect(tinyEff.status()).toBe(200);
    const tinyDec = (await tinyEff.json()).data.decision;
    expect(tinyDec.isFree).toBe(false);
    expect(tinyDec.ratesFemto.uncachedInputFemtoPerToken).toBe('1');
    await session.api.delete('/api/v1/admin/quotas/pricing', {
      headers: session.headers,
      data: { resource: 'embeddings', providerKey: 'e2e-tiny', model: tinyModel, mode: 'delete' },
    });

    // ── S-488.3: Real built CLI binary set/explain/list round-trip ──────────
    const cliLoginRes = await session.api.post('/auth/login/cli', {
      data: {
        providerId: 'email-password',
        credentials: { email: ownerEmail, password: ownerPassword },
        email: ownerEmail,
        password: ownerPassword,
      },
    });
    expect(cliLoginRes.status(), 'POST /auth/login/cli failed for owner').toBe(200);
    const cliLoginJson = (await cliLoginRes.json()) as {
      data?: { accessToken?: string; refreshToken?: string; expiresIn?: number };
      accessToken?: string;
      refreshToken?: string;
      expiresIn?: number;
    };
    const cliAccess = cliLoginJson.data?.accessToken ?? cliLoginJson.accessToken;
    const cliRefresh = cliLoginJson.data?.refreshToken ?? cliLoginJson.refreshToken;
    const cliExpiresIn = cliLoginJson.data?.expiresIn ?? cliLoginJson.expiresIn ?? 900;
    expect(cliAccess, 'Missing accessToken from /auth/login/cli').toBeTruthy();

    tempKbHome = mkdtempSync(join(tmpdir(), 'kb-s488-cli-'));
    writeFileSync(
      join(tempKbHome, 'session.json'),
      JSON.stringify({
        version: 1,
        sessions: [
          {
            gatewayUrl: gateway,
            accessToken: cliAccess,
            refreshToken: cliRefresh ?? '',
            expiresAt: Date.now() + cliExpiresIn * 1000,
          },
        ],
      }),
      { mode: 0o600 },
    );

    const parsedGateway = new URL(gateway);
    const cliEnv: NodeJS.ProcessEnv = {
      ...process.env,
      KB_HOME: tempKbHome,
      KB_PLATFORM_ROOT: repoRoot,
      GATEWAY_HOST: parsedGateway.hostname,
      GATEWAY_PORT: parsedGateway.port || (parsedGateway.protocol === 'https:' ? '443' : '80'),
    };
    const runCli = (args: string[]) =>
      JSON.parse(
        execFileSync(process.execPath, [cliBinPath, ...args], {
          cwd: repoRoot,
          encoding: 'utf8',
          env: cliEnv,
        }),
      ) as Record<string, unknown>;

    const cliSetJson = runCli([
      'quotas',
      'pricing',
      'set',
      '--resource',
      'embeddings',
      '--provider',
      'openai',
      '--model',
      customEmb,
      '--input',
      '0.05',
      '--json',
    ]);
    const cliSetData = (cliSetJson.data ?? cliSetJson) as { catalogRevision?: string };
    expect(cliSetData.catalogRevision).toBeTruthy();

    const cliExplainJson = runCli([
      'quotas',
      'pricing',
      'explain',
      '--resource',
      'embeddings',
      '--provider',
      'openai',
      '--model',
      customEmb,
      '--json',
    ]);
    const cliExplainData = (cliExplainJson.data ?? cliExplainJson) as {
      decision?: {
        isPriced?: boolean;
        source?: string;
        ratesFemto?: { uncachedInputFemtoPerToken?: string };
      };
    };
    expect(cliExplainData.decision?.isPriced).toBe(true);
    expect(cliExplainData.decision?.source).toBe('override');
    expect(cliExplainData.decision?.ratesFemto?.uncachedInputFemtoPerToken).toBe('50000000');

    const cliListJson = runCli(['quotas', 'pricing', 'list', '--resource', 'embeddings', '--json']);
    const cliListData = (cliListJson.data ?? cliListJson) as {
      entries?: Array<{ modelPattern?: string; providerKey?: string; source?: string }>;
    };
    expect(
      (cliListData.entries ?? []).some(
        (e) => e.modelPattern === customEmb && e.providerKey === 'openai' && e.source === 'override',
      ),
    ).toBe(true);

    // ── S-488.2 & S-488.12: Create custom tariff & enforce CAS 412 ──────────
    const preCreateList = await session.api.get('/api/v1/admin/quotas/pricing', {
      headers: session.headers,
    });
    const revBeforeCreate = (await preCreateList.json()).data.catalogRevision as string;

    const createRes = await session.api.put('/api/v1/admin/quotas/pricing', {
      headers: {
        ...session.headers,
        'if-match': `"pricing-${revBeforeCreate}"`,
      },
      data: {
        resource: 'llm',
        providerKey: 'e2e-provider',
        model: customLlm,
        ratesPer1MUsd: { input: '2.00', output: '8.00' },
      },
    });
    expect(createRes.status()).toBe(200);
    const createdRev = (await createRes.json()).data.catalogRevision as string;

    const staleRes = await session.api.put('/api/v1/admin/quotas/pricing', {
      headers: {
        ...session.headers,
        'if-match': `"pricing-${revBeforeCreate}"`,
      },
      data: {
        resource: 'llm',
        providerKey: 'e2e-provider',
        model: customLlm,
        ratesPer1MUsd: { input: '5.00', output: '10.00' },
      },
    });
    expect(staleRes.status()).toBe(412);
    expect((await staleRes.json()).error.code).toBe('KB_QUOTA_PRICING_PRECONDITION_FAILED');

    // ── S-488.4: Explicit free prefix rule ──────────────────────────────────
    const freeRes = await session.api.put('/api/v1/admin/quotas/pricing', {
      headers: {
        ...session.headers,
        'if-match': `"pricing-${createdRev}"`,
      },
      data: {
        resource: 'llm',
        providerKey: 'ollama',
        pattern: freePattern,
        isFree: true,
      },
    });
    expect(freeRes.status()).toBe(200);
    const freeEff = await session.api.get(
      `/api/v1/quotas/pricing/effective?resource=llm&provider=ollama&model=${encodeURIComponent(freePattern.replace('*', 'llama3'))}`,
      { headers: session.headers },
    );
    expect(freeEff.status()).toBe(200);
    expect((await freeEff.json()).data.decision.isFree).toBe(true);

    // ── S-488.14: RBAC denials (PAT & Platform App cannot mutate pricing) ────
    const patRes = await session.api.post('/auth/tokens', {
      headers: session.headers,
      data: { name: `s488-pat-${suffix}`, scopes: ['*'] },
    });
    if (patRes.status() === 201 || patRes.status() === 200) {
      const patJson = (await patRes.json()) as { token?: string; id?: string; tokenId?: string };
      patId = patJson.tokenId ?? patJson.id ?? null;
      if (patJson.token) {
        const denyPat = await session.api.put('/api/v1/admin/quotas/pricing', {
          headers: { authorization: `Bearer ${patJson.token}` },
          data: { resource: 'llm', model: customLlm, isFree: true },
        });
        expect(denyPat.status()).toBe(403);
      }
    }

    // ── S-488.5 & S-488.14: Platform App exhausted $0 budget + denied write ─
    const appCreate = await session.api.post('/auth/apps', {
      headers: session.headers,
      data: {
        name: `s488-app-${suffix}`,
        manifestPermissions: { platform: { llm: { models: ['*'] } } },
        initialQuotas: [
          {
            resource: 'llm',
            metric: 'ai.cost_nano_usd',
            window: 'calendar_month',
            mode: 'hard',
            limitCanonical: '0',
          },
        ],
      },
    });
    if (appCreate.status() === 200 || appCreate.status() === 201) {
      const appJson = (await appCreate.json()) as {
        appId?: string;
        app?: { appId?: string };
        token?: string;
        appToken?: string;
      };
      createdAppId = appJson.appId ?? appJson.app?.appId ?? null;
      const appToken = appJson.token ?? appJson.appToken;
      if (appToken) {
        const denyAppWrite = await session.api.put('/api/v1/admin/quotas/pricing', {
          headers: { authorization: `Bearer ${appToken}` },
          data: { resource: 'llm', model: customLlm, isFree: true },
        });
        expect(denyAppWrite.status()).toBe(403);

        // S-488.14: Effective read stays accessible
        const appEff = await session.api.get(
          '/api/v1/quotas/pricing/effective?resource=llm&model=gpt-4o-mini',
          { headers: { authorization: `Bearer ${appToken}` } },
        );
        expect(appEff.status()).toBe(200);

        // S-488.5: Paid call against $0 budget fails closed with 429 KB_QUOTA_EXCEEDED
        const paidBlocked = await session.api.post('/api/v1/llm/chat/completions', {
          headers: { authorization: `Bearer ${appToken}` },
          data: {
            model: 'small',
            max_tokens: 16,
            messages: [{ role: 'user', content: 'ping' }],
          },
        });
        expect(paidBlocked.status()).toBe(429);
        const blockedJson = (await paidBlocked.json()) as { error?: { code?: string }; kbErrorEnvelope?: { code?: string } };
        expect(blockedJson.kbErrorEnvelope?.code ?? blockedJson.error?.code).toBe('KB_QUOTA_EXCEEDED');
      }
    }

    // ── Ensure hard tenant ai.cost_nano_usd policy before metered SSE & S-488.2 ─
    const tempPolicyPayload = {
      scopeType: 'tenant',
      resource: 'llm',
      metric: 'ai.cost_nano_usd',
      window: 'calendar_month',
      mode: 'hard',
      limitCanonical: '50000000000',
      unpricedModelPolicy: 'deny',
    };
    const ensurePolicyRes = originalTenantCostPolicy?.policyId
      ? await session.api.put(
          `/api/v1/admin/quotas/${encodeURIComponent(String(originalTenantCostPolicy.policyId))}`,
          { headers: session.headers, data: tempPolicyPayload },
        )
      : await session.api.post('/api/v1/admin/quotas', {
          headers: session.headers,
          data: tempPolicyPayload,
        });
    expect([200, 201]).toContain(ensurePolicyRes.status());
    if (!originalTenantCostPolicy) {
      const ensureJson = (await ensurePolicyRes.json()) as { data?: { policy?: { policyId?: string } } };
      createdTempTenantPolicyId = ensureJson.data?.policy?.policyId ?? null;
    }

    // ── S-488.10: Strict live SSE streaming call (include_usage) & receipt ──
    const beforeQuotasRes = await session.api.get('/api/v1/admin/quotas', {
      headers: session.headers,
    });
    expect(beforeQuotasRes.status()).toBe(200);
    const beforeReceipts = ((await beforeQuotasRes.json()) as {
      data?: { recentReceipts?: Array<{ receiptId: string }> };
    }).data?.recentReceipts ?? [];
    const beforeReceiptIds = new Set(beforeReceipts.map((r) => r.receiptId));

    const sseRes = await session.api.post('/api/v1/llm/chat/completions', {
      headers: { ...session.headers, 'x-kb-project-id': configuredProjectId },
      data: {
        model: 'small',
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: 16,
        messages: [{ role: 'user', content: 'Reply with OK' }],
      },
    });
    expect(sseRes.status(), 'Live SSE streaming call must return HTTP 200').toBe(200);
    const sseText = await sseRes.text();
    expect(sseText).toContain('[DONE]');
    expect(sseText).not.toContain('Upstream LLM stream error');

    // Verify new LLM receipt settled as verified with > 0 femto and zero lingering hold
    await expect.poll(async () => {
      const afterRes = await session.api.get('/api/v1/admin/quotas', {
        headers: session.headers,
      });
      if (!afterRes.ok()) return null;
      const afterJson = (await afterRes.json()) as {
        data?: {
          recentReceipts?: Array<{
            receiptId: string;
            resource: string;
            usageStatus?: string;
            settledFemto?: string;
            inputTokens?: number;
            outputTokens?: number;
          }>;
          balances?: Array<{ resource: string; metric: string; heldNano?: string; heldFemto?: string }>;
        };
      };
      const newReceipt = (afterJson.data?.recentReceipts ?? []).find(
        (r) => !beforeReceiptIds.has(r.receiptId) && r.resource === 'llm',
      );
      if (!newReceipt) return null;
      if (newReceipt.usageStatus !== 'verified') return null;
      if (BigInt(newReceipt.settledFemto ?? '0') <= 0n) return null;
      const llmHeld = (afterJson.data?.balances ?? [])
        .filter((b) => b.resource === 'llm' && b.metric === 'ai.cost_nano_usd')
        .every((b) => (b.heldFemto ?? b.heldNano ?? '0') === '0');
      return llmHeld ? newReceipt : null;
    }, { timeout: 10_000 }).not.toBeNull();

    // ── S-488.2: Trigger live 429 KB_QUOTA_UNPRICED_MODEL on /platform/v1 ──

    const unpricedCallRes = await session.api.post('/platform/v1/llm/complete', {
      headers: { ...session.headers, 'x-kb-project-id': configuredProjectId },
      data: {
        args: ['Should fail closed as unpriced', { model: unpricedModel, maxTokens: 16 }],
      },
    });
    expect(unpricedCallRes.status(), 'Unknown model must fail closed with 429').toBe(429);
    const unpricedCallJson = (await unpricedCallRes.json()) as {
      error?: { code?: string };
      kbErrorEnvelope?: { code?: string };
    };
    expect(unpricedCallJson.kbErrorEnvelope?.code ?? unpricedCallJson.error?.code).toBe(
      'KB_QUOTA_UNPRICED_MODEL',
    );

    // ── S-488.13: Effective read & audit trail check for pricing mutation ───
    const logsRes = await session.api.get(
      '/api/v1/admin/logs?origin=platform&event=quota.pricing.updated&limit=10',
      { headers: session.headers },
    );
    expect(logsRes.status()).toBe(200);
    const logsBody = await logsRes.text();
    expect(logsBody).toContain('quota.pricing.updated');

    // ── S-488.2 / S-488.13 / S-488.15: Real Studio UI clicks & remediation ──
    await loginInBrowser(page, ownerEmail, ownerPassword);
    await page.goto(`${studio}/admin/platform/quotas?tab=pricing`);
    await expect(page.getByTestId('model-pricing-panel')).toBeVisible({ timeout: 15_000 });
    const unpricedCard = page.getByTestId('pricing-unpriced-card');
    await expect(unpricedCard).toBeVisible({ timeout: 10_000 });
    await expect(unpricedCard).toContainText(unpricedModel);

    // Click "Set tariff" / "Задать тариф" on the unpriced observation row
    const unpricedRow = unpricedCard
      .locator('div')
      .filter({ hasText: unpricedModel })
      .filter({ has: page.getByRole('button', { name: /set tariff|задать тариф/i }) })
      .last();
    await unpricedRow.getByRole('button', { name: /set tariff|задать тариф/i }).click();

    await expect(page.locator('#pricing-input-rate')).toBeVisible({ timeout: 10_000 });
    await page.locator('#pricing-input-rate').fill('1.25');
    await page.locator('#pricing-output-rate').fill('5.00');
    await expect(page.getByTestId('pricing-sample-preview')).toContainText('$0.0225');
    await page.getByRole('button', { name: /^save$|^сохранить$/i }).click();

    const remediatedRow = page.getByTestId(`pricing-row-${unpricedModel}`);
    await expect(remediatedRow).toBeVisible({ timeout: 10_000 });
    await expect(remediatedRow).toContainText('$1.25');
    await expect(remediatedRow).toContainText('$5');
    await expect(page.getByTestId('pricing-unpriced-card')).not.toContainText(unpricedModel);

    // Deep-link verification on customLlm
    await page.goto(
      `${studio}/admin/platform/quotas?tab=pricing&pricingResource=llm&pricingModel=${encodeURIComponent(customLlm)}&pricingProvider=e2e-provider`,
    );
    await expect(page.getByTestId('model-pricing-panel')).toBeVisible({ timeout: 15_000 });
    await expect(page.getByTestId('pricing-sample-preview')).toContainText('$0.036');

    const desktopOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(desktopOverflow.scrollWidth).toBeLessThanOrEqual(desktopOverflow.clientWidth + 1);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(300);
    const mobileOverflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
    }));
    expect(mobileOverflow.scrollWidth).toBeLessThanOrEqual(mobileOverflow.clientWidth + 1);

    // Adapter drawer pricing spoke -> navigates back to /admin/platform/quotas?tab=pricing
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(`${studio}/admin/platform/adapters`);
    await page.getByRole('button', { name: /language model|языковая модель/i }).first().click();
    const adapterSpoke = page.getByTestId('adapter-pricing-spoke');
    await expect(adapterSpoke).toBeVisible({ timeout: 10_000 });
    await adapterSpoke.getByRole('link', { name: /edit|set|изменить|задать/i }).click();
    await expect(page).toHaveURL(/\/admin\/platform\/quotas.*tab=pricing/, { timeout: 10_000 });
    await expect(page.getByTestId('model-pricing-panel')).toBeVisible({ timeout: 10_000 });
  } finally {
    // Clean up all temporary test rules, policy, temp KB_HOME, PAT, and Platform App
    await session.api.delete('/api/v1/admin/quotas/pricing', {
      headers: session.headers,
      data: { resource: 'llm', providerKey: 'ollama', pattern: freePattern, mode: 'delete' },
    }).catch(() => {});
    await session.api.delete('/api/v1/admin/quotas/pricing', {
      headers: session.headers,
      data: { resource: 'llm', providerKey: 'e2e-provider', model: customLlm, mode: 'delete' },
    }).catch(() => {});
    await session.api.delete('/api/v1/admin/quotas/pricing', {
      headers: session.headers,
      data: { resource: 'llm', providerKey: '*', model: unpricedModel, mode: 'delete' },
    }).catch(() => {});
    await session.api.delete('/api/v1/admin/quotas/pricing', {
      headers: session.headers,
      data: { resource: 'llm', providerKey: 'vibeproxy', model: unpricedModel, mode: 'delete' },
    }).catch(() => {});
    await session.api.delete('/api/v1/admin/quotas/pricing', {
      headers: session.headers,
      data: { resource: 'embeddings', providerKey: 'openai', model: customEmb, mode: 'delete' },
    }).catch(() => {});
    if (originalTenantCostPolicy?.policyId) {
      await session.api.put(
        `/api/v1/admin/quotas/${encodeURIComponent(String(originalTenantCostPolicy.policyId))}`,
        {
          headers: session.headers,
          data: {
            resource: originalTenantCostPolicy.resource,
            metric: originalTenantCostPolicy.metric,
            window: originalTenantCostPolicy.window,
            mode: originalTenantCostPolicy.mode,
            limitCanonical: originalTenantCostPolicy.limitCanonical,
            thresholdsPct: originalTenantCostPolicy.thresholdsPct,
            unpricedModelPolicy: originalTenantCostPolicy.unpricedModelPolicy,
            ...(originalTenantCostPolicy.maxFallbackRatePer1MUsd
              ? { maxFallbackRatePer1MUsd: originalTenantCostPolicy.maxFallbackRatePer1MUsd }
              : {}),
          },
        },
      ).catch(() => {});
    } else if (createdTempTenantPolicyId) {
      await session.api.delete(
        `/api/v1/admin/quotas/${encodeURIComponent(createdTempTenantPolicyId)}`,
        { headers: session.headers },
      ).catch(() => {});
    }
    if (tempKbHome) {
      rmSync(tempKbHome, { recursive: true, force: true });
    }
    if (patId) {
      await session.api.delete(`/auth/tokens/${encodeURIComponent(patId)}`, {
        headers: session.headers,
      }).catch(() => {});
    }
    if (createdAppId) {
      await session.api.delete(`/auth/apps/${encodeURIComponent(createdAppId)}`, {
        headers: session.headers,
      }).catch(() => {});
    }
    await session.dispose();
  }
});
