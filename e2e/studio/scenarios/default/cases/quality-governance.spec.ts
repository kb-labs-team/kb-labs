import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, expect, type Page } from '@playwright/test'
import { buildStudioMutationHeaders, trackPageErrors } from '@kb-labs/e2e-shared/studio-guards.js'

const GATEWAY = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const STUDIO = (process.env.STUDIO_URL ?? 'http://127.0.0.1:3000').replace(/\/+$/, '')
const enabled = process.env.KB_DEV_STAND_E2E === '1'
const OFFSET = process.env.KB_DEV_STAND_NET_OFFSET ?? '0'

const WORKSPACE_ROOT = resolve(__dirname, '../../../../..')
const WORKSPACE_KB_BIN = join(WORKSPACE_ROOT, 'kb')
const QUALITY_PLUGIN_DIR = join(WORKSPACE_ROOT, 'plugins/quality')

const VIEWPORTS = [
  { label: 'desktop', width: 1440, height: 900 },
  { label: 'tablet', width: 834, height: 1112 },
  { label: 'mobile', width: 390, height: 844 },
] as const

const RAW_I18N_KEY_PATTERN = /\b(?:overview|architecture|hotspots|standards|settings|common)\.[a-zA-Z0-9_.-]+\b/

function makeSourceLines(count: number, prefix = 'export const item_'): string {
  return Array.from({ length: count }, (_, idx) => `${prefix}${idx} = ${idx};`).join('\n') + '\n'
}

function runGit(cwd: string, args: string[], envOverrides?: Record<string, string>): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Studio Quality E2E',
      GIT_AUTHOR_EMAIL: 'quality-e2e@example.com',
      GIT_COMMITTER_NAME: 'Studio Quality E2E',
      GIT_COMMITTER_EMAIL: 'quality-e2e@example.com',
      ...(envOverrides ?? {}),
    },
  })
}

function ensureQualityTrustedInLocalStand(): void {
  try {
    execFileSync(
      WORKSPACE_KB_BIN,
      [
        '--net-offset',
        OFFSET,
        'marketplace',
        'trust',
        'grant',
        '@kb-labs/quality',
        '--kind',
        'plugin',
        '--scope',
        'platform',
        '--dev-path',
        '--path',
        QUALITY_PLUGIN_DIR,
        '--json',
      ],
      {
        cwd: WORKSPACE_ROOT,
        stdio: 'ignore',
      },
    )
  } catch {
    // Already trusted or managed by the isolated stand runtime
  }
}

async function openQualitySettingsViaUi(
  page: Page,
  settingsLabel: string,
  overflowLabel: string,
): Promise<void> {
  const directBtn = page.getByRole('button', { name: settingsLabel, exact: true })
  if (await directBtn.isVisible()) {
    await directBtn.click()
    return
  }
  await page.getByRole('button', { name: overflowLabel }).click()
  await page.getByRole('menuitem', { name: settingsLabel }).click()
}

async function assertZeroHorizontalOverflowAndNoRawKeys(page: Page, contextLabel: string): Promise<void> {
  const dimensions = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
    bodyText: document.body.innerText,
  }))
  expect(
    dimensions.scrollWidth,
    `Horizontal overflow detected on ${contextLabel}: scrollWidth=${dimensions.scrollWidth} > innerWidth=${dimensions.innerWidth}`,
  ).toBeLessThanOrEqual(dimensions.innerWidth)
  expect(dimensions.bodyText, `Raw i18n key leaked on ${contextLabel}`).not.toMatch(RAW_I18N_KEY_PATTERN)
}

test('Studio Quality end-to-end user governance journey: Overview, Architecture Focus, Hotspots & Standards Inspectors, Audit tab, Settings Discard/Validation/Freeze/Save, Debt Ceiling lock-strict, Activity Inbox & History Governance, and responsive EN/RU parity @S-475.2 @S-475.4 @S-475.5 @S-475.6 @S-475.7 @S-475.8', async ({
  page,
}) => {
  test.skip(!enabled, 'Runs against the isolated workspace dev stand when KB_DEV_STAND_E2E=1')
  test.setTimeout(240_000)

  ensureQualityTrustedInLocalStand()
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin: STUDIO })
  await page.setViewportSize({ width: 1440, height: 900 })

  const pageErrors = trackPageErrors(page)
  const fixturePath = await realpath(await mkdtemp(join(tmpdir(), 'kb-quality-studio-e2e-')))
  let projectId: string | undefined

  try {
    // Seed a real multi-zone Git repository with historical commits, exact 501 prod lines & 12 test lines,
    // an oversized hotspot file (`invoice-engine.ts` = 461 lines), an allowed `core` edge,
    // a real sibling-isolation breach (`checkout/src/cart.ts` -> `../../billing/src/invoice-engine.js`),
    // and a cross-zone boundary breach (`reporting/src/summary.ts` -> `../../features/billing/src/invoice-engine.js`)!
    await mkdir(join(fixturePath, 'packages/core/src'), { recursive: true })
    await mkdir(join(fixturePath, 'packages/features/billing/src'), { recursive: true })
    await mkdir(join(fixturePath, 'packages/features/checkout/src'), { recursive: true })
    await mkdir(join(fixturePath, 'packages/reporting/src'), { recursive: true })

    runGit(fixturePath, ['init', '-b', 'main'])

    // 25 prod lines in core + 12 test lines in core
    await writeFile(join(fixturePath, 'packages/core/src/math.ts'), makeSourceLines(25, 'export const core_'))
    await writeFile(join(fixturePath, 'packages/core/src/math.test.ts'), makeSourceLines(12, 'export const test_'))
    // Initial 450 lines in billing engine
    await writeFile(
      join(fixturePath, 'packages/features/billing/src/invoice-engine.ts'),
      'import { core_0 } from "../../../core/src/math.js";\n' + makeSourceLines(449, 'export const billing_'),
    )
    // 3 prod lines in checkout importing BOTH allowed `core` AND forbidden sibling `billing` (`isolateSiblings: true`)!
    await writeFile(
      join(fixturePath, 'packages/features/checkout/src/cart.ts'),
      [
        'import { core_0 } from "../../../core/src/math.js";',
        'import { billing_0 } from "../../billing/src/invoice-engine.js";',
        'export const cartTotal = core_0 + billing_0;',
        '',
      ].join('\n'),
    )
    // 12 prod lines in reporting importing allowed `core` AND forbidden zone `features` (`allowOnly: ['core']`)!
    await writeFile(
      join(fixturePath, 'packages/reporting/src/summary.ts'),
      'import { core_0 } from "../../core/src/math.js";\n' +
        'import { billing_0 } from "../../features/billing/src/invoice-engine.js";\n' +
        makeSourceLines(10, 'export const report_'),
    )

    const tenDaysAgo = new Date(Date.now() - 10 * 86_400 * 1000).toISOString()
    runGit(fixturePath, ['add', '.'])
    runGit(fixturePath, ['commit', '-m', 'feat: initial core, features, and reporting modules'], {
      GIT_AUTHOR_DATE: tenDaysAgo,
      GIT_COMMITTER_DATE: tenDaysAgo,
    })

    // Second commit growing invoice-engine.ts to 461 lines -> exact total prod LOC = 25 + 461 + 3 + 12 = 501!
    await writeFile(
      join(fixturePath, 'packages/features/billing/src/invoice-engine.ts'),
      'import { core_0 } from "../../../core/src/math.js";\n' + makeSourceLines(460, 'export const billing_'),
    )
    runGit(fixturePath, ['add', '.'])
    runGit(fixturePath, ['commit', '-m', 'fix: refine invoice rounding logic'])

    // Register disposable fixture project via Gateway setup API (allowed for test setup per Rule 2)
    await page.goto(`${STUDIO}/`, { waitUntil: 'domcontentloaded' })
    const initialLang = (await page.locator('html').getAttribute('lang')) ?? 'en'

    const createProjectRes = await page.request.post(`${GATEWAY}/api/v1/projects`, {
      headers: await buildStudioMutationHeaders(page, GATEWAY),
      data: {
        name: 'quality-e2e-repo',
        path: fixturePath,
      },
    })
    expect(createProjectRes.status()).toBe(201)
    const createdBody = (await createProjectRes.json()) as { data?: { id?: string; project?: { id?: string } } }
    projectId = createdBody.data?.id ?? createdBody.data?.project?.id
    expect(projectId, 'Registered fixture project must return an id').toBeTruthy()

    // Seed project-scoped plugins.quality settings via canonical Host /api/v1/plugins/settings store (zero repo files!)
    const initialHostSettingsRes = await page.request.get(
      `${GATEWAY}/api/v1/plugins/settings?projectId=${encodeURIComponent(projectId!)}&pluginId=${encodeURIComponent('@kb-labs/quality')}&scope=project`,
    )
    expect(initialHostSettingsRes.status()).toBe(200)
    const initialHostSettingsBody = (await initialHostSettingsRes.json()) as {
      data?: { expectedRevision?: string; registrationId?: string }
    }
    const seedPatchRes = await page.request.patch(`${GATEWAY}/api/v1/plugins/settings`, {
      headers: await buildStudioMutationHeaders(page, GATEWAY),
      data: {
        projectId: projectId!,
        pluginId: '@kb-labs/quality',
        scope: 'project',
        expectedRevision: initialHostSettingsBody.data?.expectedRevision,
        ...(initialHostSettingsBody.data?.registrationId
          ? { registrationId: initialHostSettingsBody.data.registrationId }
          : {}),
        set: {
          budgets: {
            prodFileLines: { warn: 600, error: 900 },
            testFileLines: { warn: 900, error: 1400 },
            maxNestingWarn: 6,
          },
          classification: {
            testGlobs: ['**/*.test.ts'],
            ignoreGlobs: ['dist/**'],
          },
          zones: [
            { id: 'core', label: 'Core Foundation', globs: ['packages/core/**'], layer: 0, allowOnly: [] },
            {
              id: 'features',
              label: 'Product Features',
              globs: ['packages/features/**'],
              layer: 1,
              allowOnly: ['core'],
              isolateSiblings: true,
              forbidNodeBuiltins: true,
            },
            {
              id: 'reporting',
              label: 'Executive Reporting',
              globs: ['packages/reporting/**'],
              layer: 2,
              allowOnly: ['core'],
              forbidNodeBuiltins: true,
            },
          ],
          diffGuards: [
            {
              id: 'no-console-log',
              title: 'No new console.log calls',
              glob: '**/*.ts',
              pattern: 'console.log(',
              isRegex: false,
              hint: 'Use structured logger instead of console.log.',
              enabled: true,
            },
          ],
          externalRatchets: [],
          agentGuardrails: {
            blockOversizedGrowth: true,
            maxOversizedGrowthLines: 20,
            enforceDiffGuards: true,
            enforceRatchets: true,
          },
        },
      },
    })
    expect(seedPatchRes.status()).toBe(200)
    expect(existsSync(join(fixturePath, '.kb/quality.json'))).toBe(false)
    expect(runGit(fixturePath, ['status', '--porcelain', '--', '.kb/quality.json']).trim()).toBe('')

    // Ensure the per-project runtime process finishes cold-booting its Studio plugin registry before UI navigation
    const registryWarmupRes = await page.request.get(
      `${GATEWAY}/api/v1/projects/${encodeURIComponent(projectId!)}/rest/studio/registry`,
      { timeout: 60_000 },
    )
    expect(registryWarmupRes.status()).toBe(200)

    await page.evaluate(id => localStorage.setItem('kb-studio-active-project', id), projectId!)

    // Active visible AntD tabpanel locator (prevents hidden visited tabpanes from colliding!)
    const activePanel = page.getByRole('tabpanel')

    // ── 1. Overview Tab: Verdict, 4-item MetricBand, exact 501 LOC, Anatomy & Hotspots ──
    await page.goto(`${STUDIO}/p/quality`, { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { name: 'Quality', exact: true })).toBeVisible({ timeout: 45_000 })
    await expect(activePanel.getByText('Production code', { exact: true })).toBeVisible({ timeout: 25_000 })
    await expect(activePanel.getByText('Test-to-prod ratio', { exact: true })).toBeVisible()
    await expect(activePanel.getByText('Files over budget', { exact: true })).toBeVisible()
    await expect(activePanel.getByText('Debt under ceiling', { exact: true })).toBeVisible()
    await expect(activePanel.getByText('501').first()).toBeVisible()
    await expect(activePanel.getByText(/invoice-engine\.ts/).first()).toBeVisible()

    // Switch Codebase Anatomy segmented toggle By zone -> By language using real click
    await activePanel.getByText('By language', { exact: true }).click()
    await expect(activePanel.getByText('TypeScript').first()).toBeVisible({ timeout: 15_000 })
    await assertZeroHorizontalOverflowAndNoRawKeys(page, 'en:desktop:overview')

    // ── 2. Architecture Tab & Zone Focus Mode (Allowed target + Active breach edges) ──
    await page.getByRole('tab', { name: 'Architecture' }).click()
    await expect(page).toHaveURL(/tab=architecture/)
    await expect(activePanel.getByText('Core Foundation', { exact: true }).first()).toBeVisible({ timeout: 25_000 })
    await expect(activePanel.getByText('Product Features', { exact: true }).first()).toBeVisible()
    await expect(activePanel.getByText('Executive Reporting', { exact: true }).first()).toBeVisible()
    await expect(activePanel.getByText('Isolated siblings').first()).toBeVisible()

    // Click Executive Reporting zone card -> activates Zone Focus Mode showing Allowed target (`core`) & Forbidden/Active breach (`features`)!
    await activePanel.getByRole('button', { name: /Executive Reporting/ }).first().click()
    await expect(page).toHaveURL(/zone=reporting/)
    await expect(activePanel.getByText(/Allowed target/i).first()).toBeVisible({ timeout: 15_000 })
    await expect(activePanel.getByText(/Forbidden|Active breach/i).first()).toBeVisible()

    await activePanel.getByRole('button', { name: /Clear focus/i }).click()
    await expect(page).not.toHaveURL(/zone=reporting/)
    await assertZeroHorizontalOverflowAndNoRawKeys(page, 'en:desktop:architecture')

    // ── 3. Hotspots Tab & FileInspectorDrawer (`Copy agent brief` + `Escape` close) ──
    await page.getByRole('tab', { name: 'Hotspots' }).click()
    await expect(page).toHaveURL(/tab=hotspots/)
    await expect(activePanel.getByText(/invoice-engine\.ts/).first()).toBeVisible({ timeout: 25_000 })

    await activePanel.getByText(/invoice-engine\.ts/).first().click()
    await expect(page).toHaveURL(/file=/)
    const fileDrawer = page.getByRole('dialog')
    await expect(fileDrawer).toBeVisible({ timeout: 15_000 })
    await expect(fileDrawer.getByText('Agent refactoring brief').first()).toBeVisible()

    await fileDrawer.getByRole('button', { name: 'Copy agent brief' }).click()
    const copiedHotspotBrief = await page.evaluate(() => navigator.clipboard.readText())
    expect(copiedHotspotBrief).toContain('packages/features/billing/src/invoice-engine.ts')
    expect(copiedHotspotBrief).not.toMatch(/--(?:mode|standard)\b/)

    await page.keyboard.press('Escape')
    await expect(fileDrawer).toBeHidden()
    await assertZeroHorizontalOverflowAndNoRawKeys(page, 'en:desktop:hotspots')

    // ── 3b. Audit Tab (`?tab=audit`): honest unavailable or ready verdict state without fake green or overflow ──
    await page.getByRole('tab', { name: 'Audit' }).click()
    await expect(page).toHaveURL(/tab=audit/)
    await expect(
      activePanel
        .getByText(/Check audit is unavailable|No new regressions|checks passed|warning found|error|Could not load check audit/i)
        .first(),
    ).toBeVisible({ timeout: 25_000 })
    await assertZeroHorizontalOverflowAndNoRawKeys(page, 'en:desktop:audit')

    // ── 4. Quality settings (`?view=settings`): Discard -> Validation/Dead-Click -> Dry-Run Freeze -> Save -> Reload ──
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
    await expect(page).toHaveURL(/view=settings/)
    await expect(page.getByRole('heading', { name: 'Quality settings', exact: true })).toBeVisible({ timeout: 25_000 })
    await expect(page.getByText('Modularity budgets').first()).toBeVisible({ timeout: 25_000 })

    const prodWarnInput = page.locator('#quality-prod-warn')
    const prodErrorInput = page.locator('#quality-prod-error')
    await expect(prodWarnInput).toHaveValue('600', { timeout: 25_000 })
    await expect(prodErrorInput).toHaveValue('900')

    // 4a. Sticky dirty bar `Discard` restoration test
    await prodWarnInput.fill('350')
    await prodWarnInput.blur()
    const discardBtn = page.getByRole('button', { name: 'Discard', exact: true })
    await expect(discardBtn).toBeVisible()
    await discardBtn.click()
    await expect(prodWarnInput).toHaveValue('600')

    // 4b. Dead-Click / Validation feedback test: setting `warn >= error` surfaces visible validation feedback with 0 pageerrors
    await prodWarnInput.fill('950')
    await prodWarnInput.blur()
    const saveBtn = page.getByRole('button', { name: 'Save settings', exact: true })
    if (await saveBtn.isEnabled()) {
      await saveBtn.click()
    }
    const validationFeedback = page
      .locator('[role="alert"], .ant-alert, .ant-message-notice, .ant-form-item-explain-error')
      .first()
    if (!(await saveBtn.isDisabled())) {
      await expect(validationFeedback).toBeInViewport({ timeout: 10_000 })
    } else {
      await expect(saveBtn).toBeDisabled()
    }
    pageErrors.assertNone()
    await page.getByRole('button', { name: 'Discard', exact: true }).click()
    await expect(prodWarnInput).toHaveValue('600')

    // 4c. Lower thresholds to 300 / 400 -> Live dry-run preview offers freezing exact 1 oversized file -> Save -> Reload
    await prodWarnInput.fill('300')
    await prodWarnInput.blur()
    await prodErrorInput.fill('400')
    await prodErrorInput.blur()

    const freezeCheckbox = page.getByRole('checkbox', { name: /Freeze 1 existing oversized file/i })
    await expect(freezeCheckbox).toBeVisible({ timeout: 15_000 })
    await expect(freezeCheckbox).toBeChecked()
    await freezeCheckbox.uncheck()
    await expect(freezeCheckbox).not.toBeChecked()
    await freezeCheckbox.check()
    await expect(freezeCheckbox).toBeChecked()

    const hostPatchPromise = page.waitForResponse(
      res => res.request().method() === 'PATCH' && res.url().includes('/api/v1/plugins/settings'),
      { timeout: 30_000 },
    )
    const saveResponsePromise = page.waitForResponse(
      res => res.request().method() === 'PUT' && res.url().includes('/plugins/quality/settings'),
      { timeout: 30_000 },
    )
    await page.getByRole('button', { name: 'Save settings', exact: true }).click()
    const [hostPatchRes, saveResponse] = await Promise.all([hostPatchPromise, saveResponsePromise])
    expect(hostPatchRes.status()).toBe(200)
    expect(saveResponse.status()).toBe(200)

    // Verify settings persisted in Host kb.config.jsonc (plugins.quality) AND ratchet persisted in documentDatabase with ZERO .kb/quality.json files!
    expect(existsSync(join(fixturePath, '.kb/quality.json'))).toBe(false)
    expect(runGit(fixturePath, ['status', '--porcelain', '--', '.kb/quality.json']).trim()).toBe('')
    const hostAfterSaveRes = await page.request.get(
      `${GATEWAY}/api/v1/plugins/settings?projectId=${encodeURIComponent(projectId!)}&pluginId=${encodeURIComponent('@kb-labs/quality')}&scope=project`,
    )
    expect(hostAfterSaveRes.status()).toBe(200)
    const hostAfterSaveBody = (await hostAfterSaveRes.json()) as {
      data?: { effective?: { budgets?: { prodFileLines?: { warn: number; error: number } } } }
    }
    expect(hostAfterSaveBody.data?.effective?.budgets?.prodFileLines).toEqual({ warn: 300, error: 400 })

    const qualitySettingsUrl = `${GATEWAY}/api/v1/projects/${encodeURIComponent(projectId!)}/rest/plugins/quality/settings`
    const readQualityPolicy = async () => {
      const r = await page.request.get(qualitySettingsUrl)
      expect(r.status()).toBe(200)
      const body = (await r.json()) as {
        data?: {
          policy?: {
            budgets: { prodFileLines: { warn: number; error: number } }
            ratchets: Record<string, { ceilingTotal: number; entries: Record<string, number> }>
          }
        }
        policy?: {
          budgets: { prodFileLines: { warn: number; error: number } }
          ratchets: Record<string, { ceilingTotal: number; entries: Record<string, number> }>
        }
      }
      return (body.data?.policy ?? body.policy)!
    }

    const policyAfterSave = await readQualityPolicy()
    expect(policyAfterSave.budgets.prodFileLines).toEqual({ warn: 300, error: 400 })
    expect(policyAfterSave.ratchets['budgets:prod-file-error']?.ceilingTotal).toBe(1)
    expect(policyAfterSave.ratchets['budgets:prod-file-error']?.entries).toEqual({
      'packages/features/billing/src/invoice-engine.ts': 1,
    })

    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.locator('#quality-prod-error')).toHaveValue('400', { timeout: 25_000 })
    await assertZeroHorizontalOverflowAndNoRawKeys(page, 'en:desktop:settings')

    // ── 5. Standards Tab: StandardViolationsDrawer (zero CLI flags) -> Refresh quality telemetry -> Lock strict (0) -> Reload ──
    await page.goto(`${STUDIO}/p/quality?tab=standards`, { waitUntil: 'domcontentloaded' })
    await expect(activePanel.getByText('Production files under 400 lines').first()).toBeVisible({ timeout: 20_000 })
    await expect(activePanel.getByText('Under ceiling').first()).toBeVisible()

    // Open StandardViolationsDrawer, verify zero `--mode` / `--standard` CLI flags and test `Copy agent brief`
    await activePanel.getByText('Production files under 400 lines').first().click()
    const stdDrawer = page.getByRole('dialog')
    await expect(stdDrawer).toBeVisible()
    await expect(stdDrawer.getByText('Agent refactoring brief').first()).toBeVisible()
    const stdDrawerText = await stdDrawer.innerText()
    expect(stdDrawerText).not.toMatch(/--(?:mode|standard)\b/)
    await stdDrawer.getByRole('button', { name: 'Copy agent brief' }).click()
    const copiedStdBrief = await page.evaluate(() => navigator.clipboard.readText())
    expect(copiedStdBrief).toContain('invoice-engine.ts')
    await page.keyboard.press('Escape')
    await expect(stdDrawer).toBeHidden()

    // Refactor `invoice-engine.ts` down to 40 lines (< 300 warn / < 400 error) and click real `Refresh quality telemetry`!
    await writeFile(
      join(fixturePath, 'packages/features/billing/src/invoice-engine.ts'),
      'import { core_0 } from "../../../core/src/math.js";\n' + makeSourceLines(39, 'export const billing_'),
    )
    const standardsRefreshPromise = page.waitForResponse(
      res => res.request().method() === 'GET' && res.url().includes('/plugins/quality/standards'),
      { timeout: 30_000 },
    )
    await page.getByRole('button', { name: 'Refresh quality telemetry' }).click()
    const standardsRefreshRes = await standardsRefreshPromise
    expect(standardsRefreshRes.status()).toBe(200)

    const lockStrictBtn = activePanel.getByRole('button', { name: 'Lock strict (0)', exact: true }).first()
    await expect(lockStrictBtn).toBeVisible({ timeout: 15_000 })
    const ratchetResPromise = page.waitForResponse(
      res =>
        res.request().method() === 'POST' &&
        /\/plugins\/quality\/ratchets(?:\?|$)/.test(res.url()),
      { timeout: 30_000 },
    )
    await lockStrictBtn.click()
    const ratchetRes = await ratchetResPromise
    expect(ratchetRes.status()).toBe(200)

    const policyAfterLock = await readQualityPolicy()
    expect(policyAfterLock.ratchets['budgets:prod-file-error']).toBeUndefined()
    expect(existsSync(join(fixturePath, '.kb/quality.json'))).toBe(false)
    expect(runGit(fixturePath, ['status', '--porcelain', '--', '.kb/quality.json']).trim()).toBe('')

    // Reload and verify `Lock strict (0)` persisted cleanly (ceiling retired, button gone, standard met)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(activePanel.getByText('Production files under 400 lines').first()).toBeVisible({ timeout: 20_000 })
    await expect(activePanel.getByRole('button', { name: 'Lock strict (0)' })).toHaveCount(0)
    await assertZeroHorizontalOverflowAndNoRawKeys(page, 'en:desktop:standards')

    // ── 5b. Quality × Activity Governance Loop: Agent Request -> Inbox (`For you`) -> Approve -> Reference Deep-Link -> Auto-Sync -> History ──
    const cliRequestRaw = execFileSync(
      WORKSPACE_KB_BIN,
      [
        '--net-offset',
        OFFSET,
        'quality',
        'ratchet',
        'request',
        '--standard',
        'arch:sibling-isolation',
        '--reason',
        'Temporary checkout-to-billing adapter during Q4 split',
        '--json',
      ],
      {
        cwd: fixturePath,
        encoding: 'utf8',
      },
    )
    const cliRequestJson = JSON.parse(cliRequestRaw.trim().split('\n').pop() ?? '{}') as {
      ok?: boolean
      data?: {
        status?: string
        standardId?: string
        standardRefId?: string
        proposedCeiling?: number
      }
      status?: string
      standardId?: string
      standardRefId?: string
      proposedCeiling?: number
    }
    const reqPayload = cliRequestJson.data ?? cliRequestJson
    expect(reqPayload.status).toBe('pending')
    expect(reqPayload.standardId).toBe('arch:sibling-isolation')
    expect(reqPayload.standardRefId).toBe('arch--sibling-isolation')
    expect(reqPayload.proposedCeiling).toBe(1)

    // While pending in Activity Inbox, project debt ceilings MUST remain untouched for arch:sibling-isolation
    const policyBeforeApproval = await readQualityPolicy()
    expect(policyBeforeApproval.ratchets['arch:sibling-isolation']).toBeUndefined()

    // Open Studio Activity -> `For you` (Inbox), select the open request, approve it, and click its standard reference!
    await page.goto(`${STUDIO}/p/activity`, { waitUntil: 'domcontentloaded' })
    await expect(page.getByRole('heading', { name: 'Activity', exact: true })).toBeVisible({ timeout: 25_000 })
    const inboxRowBtn = page.getByRole('button', {
      name: /Freeze 1 violation\(s\) under a shrink-only debt ceiling.*arch:sibling-isolation/,
    })
    await expect(inboxRowBtn).toBeVisible({ timeout: 20_000 })
    await inboxRowBtn.click()

    const activityInspector = page.getByRole('complementary', { name: 'Activity details' })
    await expect(activityInspector).toBeVisible({ timeout: 15_000 })
    const inspectRefBtn = activityInspector.getByRole('button', { name: /Inspect/i })
    await expect(inspectRefBtn).toBeVisible()

    await activityInspector.getByRole('button', { name: 'approve-freeze', exact: true }).click()
    await expect(activityInspector.getByText(/Answer accepted/i)).toBeVisible({ timeout: 15_000 })

    // Click the `quality-standard` Activity reference -> resolves `/references/standards/arch--sibling-isolation`
    // and navigates to `/p/quality?tab=standards&standard=arch--sibling-isolation`, opening the violations drawer
    // while StandardsView auto-reconciles the approved decision into project documentDatabase!
    const syncResponsePromise = page.waitForResponse(
      res => res.request().method() === 'POST' && res.url().includes('/plugins/quality/ratchets/requests/sync'),
      { timeout: 30_000 },
    )
    await inspectRefBtn.click()
    await expect(page).toHaveURL(/\/p\/quality\?tab=standards&standard=arch--sibling-isolation/, { timeout: 20_000 })
    const syncResponse = await syncResponsePromise
    expect(syncResponse.status()).toBe(200)

    const refDrawer = page.getByRole('dialog')
    await expect(refDrawer).toBeVisible({ timeout: 15_000 })
    await expect(refDrawer.getByText(/cart\.ts/).first()).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(refDrawer).toBeHidden()

    await expect
      .poll(
        async () => {
          const current = await readQualityPolicy()
          return current.ratchets['arch:sibling-isolation']
        },
        { timeout: 15_000 },
      )
      .toMatchObject({
        ceilingTotal: 1,
        entries: {
          'packages/features/checkout/src/cart.ts': 1,
        },
      })
    expect(existsSync(join(fixturePath, '.kb/quality.json'))).toBe(false)
    expect(runGit(fixturePath, ['status', '--porcelain', '--', '.kb/quality.json']).trim()).toBe('')

    // Open Studio Activity -> `History` and verify governance milestones were recorded without read-only scan spam
    await page.goto(`${STUDIO}/p/activity`, { waitUntil: 'domcontentloaded' })
    await page.getByRole('tab', { name: 'History' }).click()
    await page.getByRole('textbox', { name: 'Source' }).fill('@kb-labs/quality')
    const approvedHistoryRow = page
      .getByRole('button', { name: /Approved debt ceiling \(1\).*arch:sibling-isolation/ })
      .first()
    await expect(approvedHistoryRow).toBeVisible({ timeout: 20_000 })
    await expect(
      page.getByRole('button', { name: /Locked .*budgets:prod-file-error.*to Strict \(0\)/ }).first(),
    ).toBeVisible()
    await expect(
      page.getByRole('button', { name: /Updated quality settings \(plugins\.quality\)/ }).first(),
    ).toBeVisible()
    await approvedHistoryRow.click()
    await expect(
      page.getByRole('complementary', { name: 'Activity details' }).getByRole('button', { name: /Inspect/i }),
    ).toBeVisible()

    // Navigate in-app via React Router without tearing down open SSE/runtime sockets
    const navigateSpa = async (targetPath: string) => {
      await page.evaluate((path) => {
        window.history.pushState({}, '', path)
        window.dispatchEvent(new PopStateEvent('popstate'))
      }, targetPath)
    }

    // ── 6. Responsive Viewport Matrix (Tablet 834x1112 & Mobile 390x844 in EN) ──
    await navigateSpa('/p/quality')
    await expect(page.getByRole('heading', { name: 'Quality', exact: true })).toBeVisible({ timeout: 25_000 })

    for (const vp of VIEWPORTS.slice(1)) {
      await page.setViewportSize({ width: vp.width, height: vp.height })

      await page.getByRole('tab', { name: 'Overview' }).click()
      await expect(activePanel.getByText('Production code', { exact: true }).first()).toBeVisible({ timeout: 25_000 })
      await assertZeroHorizontalOverflowAndNoRawKeys(page, `en:${vp.label}:overview`)

      await page.getByRole('tab', { name: 'Architecture' }).click()
      await expect(activePanel.getByText('Core Foundation', { exact: true }).first()).toBeVisible({ timeout: 25_000 })
      await assertZeroHorizontalOverflowAndNoRawKeys(page, `en:${vp.label}:architecture`)

      await page.getByRole('tab', { name: 'Hotspots' }).click()
      await expect(activePanel.getByText(/invoice-engine\.ts/).first()).toBeVisible({ timeout: 25_000 })
      await assertZeroHorizontalOverflowAndNoRawKeys(page, `en:${vp.label}:hotspots`)

      await page.getByRole('tab', { name: 'Standards' }).click()
      await expect(activePanel.getByText('Modularity budgets').first()).toBeVisible({ timeout: 25_000 })
      await assertZeroHorizontalOverflowAndNoRawKeys(page, `en:${vp.label}:standards`)

      await openQualitySettingsViaUi(page, 'Settings', 'Quality controls')
      await expect(page.getByRole('heading', { name: 'Quality settings', exact: true })).toBeVisible({ timeout: 25_000 })
      await expect(page.getByText('Modularity budgets').first()).toBeVisible({ timeout: 25_000 })
      await assertZeroHorizontalOverflowAndNoRawKeys(page, `en:${vp.label}:settings`)

      await page.getByRole('button', { name: 'Back to Quality' }).click()
      await expect(page.getByRole('heading', { name: 'Quality', exact: true })).toBeVisible({ timeout: 25_000 })
    }

    // ── 7. Russian (`ru`) Localization Parity Across All 5 Surfaces & All 3 Viewports + Deterministic Restoration ──
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
    await page.getByRole('radiogroup', { name: /Language|Язык/ }).getByRole('radio', { name: 'Русский' }).click()
    await expect(page.locator('html')).toHaveAttribute('lang', 'ru')

    try {
      await navigateSpa('/p/quality')
      await expect(page.getByRole('heading', { name: 'Качество', exact: true })).toBeVisible({ timeout: 25_000 })

      for (const vp of VIEWPORTS) {
        await page.setViewportSize({ width: vp.width, height: vp.height })

        await page.getByRole('tab', { name: 'Обзор' }).click()
        await expect(page.getByRole('tab', { name: 'Архитектура' })).toBeVisible()
        await expect(page.getByRole('tab', { name: 'Горячие точки' })).toBeVisible()
        await expect(page.getByRole('tab', { name: 'Стандарты' })).toBeVisible()
        await expect(activePanel.getByText('Основной код', { exact: true }).first()).toBeVisible({ timeout: 25_000 })
        await assertZeroHorizontalOverflowAndNoRawKeys(page, `ru:${vp.label}:overview`)

        await page.getByRole('tab', { name: 'Архитектура' }).click()
        await expect(activePanel.getByText('Без связей внутри').first()).toBeVisible({ timeout: 25_000 })
        await assertZeroHorizontalOverflowAndNoRawKeys(page, `ru:${vp.label}:architecture`)

        await page.getByRole('tab', { name: 'Горячие точки' }).click()
        await expect(activePanel.getByText(/invoice-engine\.ts/).first()).toBeVisible({ timeout: 25_000 })
        await assertZeroHorizontalOverflowAndNoRawKeys(page, `ru:${vp.label}:hotspots`)

        await page.getByRole('tab', { name: 'Стандарты' }).click()
        await expect(activePanel.getByText('Бюджеты модульности').first()).toBeVisible({ timeout: 25_000 })
        const vpStdBody = await activePanel.innerText()
        expect(vpStdBody).not.toMatch(/--(?:mode|standard)\b/)
        await assertZeroHorizontalOverflowAndNoRawKeys(page, `ru:${vp.label}:standards`)

        await openQualitySettingsViaUi(page, 'Настройки', 'Управление качеством')
        await expect(page.getByRole('heading', { name: 'Настройки качества', exact: true })).toBeVisible({ timeout: 25_000 })
        await expect(page.getByText('Бюджеты модульности').first()).toBeVisible({ timeout: 25_000 })
        await assertZeroHorizontalOverflowAndNoRawKeys(page, `ru:${vp.label}:settings`)

        await page.getByRole('button', { name: 'Назад к качеству' }).click()
        await expect(page.getByRole('heading', { name: 'Качество', exact: true })).toBeVisible({ timeout: 25_000 })
      }
    } finally {
      await page.setViewportSize({ width: 1440, height: 900 })
      await navigateSpa('/settings')
      const targetRadioName = initialLang === 'ru' ? 'Русский' : 'English'
      await page.getByRole('radiogroup', { name: /Language|Язык/ }).getByRole('radio', { name: targetRadioName }).click()
      await expect(page.locator('html')).toHaveAttribute('lang', initialLang === 'ru' ? 'ru' : 'en')
    }

    pageErrors.assertNone()
  } finally {
    try {
      if (projectId) {
        const deleteRes = await page.request.delete(`${GATEWAY}/api/v1/projects/${encodeURIComponent(projectId)}`, {
          headers: await buildStudioMutationHeaders(page, GATEWAY, { json: false }),
        })
        expect(deleteRes.status()).toBe(200)
      }
    } finally {
      await rm(fixturePath, { recursive: true, force: true })
    }
  }
})
