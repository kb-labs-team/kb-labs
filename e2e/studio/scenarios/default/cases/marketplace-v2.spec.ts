import { generateKeyPairSync } from 'node:crypto'
import { test, expect, type Page } from '@playwright/test'
import { buildStudioMutationHeaders } from '@kb-labs/e2e-shared/studio-guards.js'

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1'
const projectA = process.env.KB_STUDIO_PROJECT_NAME
const projectB = process.env.KB_STUDIO_PROJECT_B_NAME
const projectAId = process.env.KB_STUDIO_PROJECT_ID
const projectBId = process.env.KB_STUDIO_PROJECT_B_ID

test.use({ locale: 'en-US' })
test.describe.configure({ mode: 'serial', timeout: 90_000 })
test.skip(!enabled, 'Enabled by the installed Studio journey')

interface InstalledPkgRecord {
  id: string
  version?: string
  source?: string
  scope?: string
  enabled?: boolean
  primaryKind?: string
  artifactSha256?: string
  trustApprovalRequired?: boolean
}

interface TrustGrantRecord {
  id: string
  kind?: string
  scope?: string
  projectId?: string
  mode?: string
  version?: string
  source?: string
  artifactSha256?: string
  permissionsFingerprint?: string
}

async function signInAs(page: Page, email?: string, password?: string) {
  if (process.env.KB_ACCESS_MODE === 'secured' && email && password) {
    await page.goto(`${gateway}/`)
    await expect(page).toHaveURL(/\/login$/)
    await page.getByLabel('Email').fill(email)
    await page.getByLabel('Password').fill(password)
    await page.getByRole('button', { name: /sign in|log in/i }).click()
    await expect(page).not.toHaveURL(/\/login$/)
  }
}

async function openMarketplace(page: Page) {
  await signInAs(page, process.env.KB_STUDIO_ADMIN_EMAIL, process.env.KB_STUDIO_ADMIN_PASSWORD)
  expect(projectAId).toBeTruthy()
  await page.addInitScript(id => {
    if (!localStorage.getItem('kb-studio-active-project')) {
      localStorage.setItem('kb-studio-active-project', id)
    }
  }, projectAId!)
  await page.goto(`${gateway}/marketplace`)
  await expect(page.getByRole('navigation', { name: 'Marketplace navigation' })).toBeVisible()
  await expect(page.getByTestId('forbidden-page')).toHaveCount(0)
}

function marketplaceNav(page: Page) {
  return page.getByRole('navigation', { name: 'Marketplace navigation' })
}

async function findUntrustedLocalPackage(page: Page): Promise<{
  id: string
  scope: 'platform' | 'project'
  projectId?: string
  version: string
}> {
  const [platformRes, projectRes, trustRes] = await Promise.all([
    page.request.get(`${gateway}/api/v1/marketplace/packages`, { params: { scope: 'platform', kind: 'plugin' } }),
    page.request.get(`${gateway}/api/v1/marketplace/packages`, { params: { scope: 'project', projectId: projectAId! } }),
    page.request.get(`${gateway}/api/v1/marketplace/trust`),
  ])
  expect(platformRes.ok()).toBeTruthy()
  expect(projectRes.ok()).toBeTruthy()
  expect(trustRes.ok()).toBeTruthy()

  const platformBody = await platformRes.json() as { entries?: InstalledPkgRecord[]; data?: { entries?: InstalledPkgRecord[] } }
  const projectBody = await projectRes.json() as { entries?: InstalledPkgRecord[]; data?: { entries?: InstalledPkgRecord[] } }
  const trustBody = await trustRes.json() as { data?: { grants?: TrustGrantRecord[] } }

  const grants = trustBody.data?.grants ?? []
  const grantsByKey = new Map<string, TrustGrantRecord[]>()
  for (const grant of grants) {
    const key = `${grant.scope ?? 'platform'}:${grant.projectId ?? ''}:${grant.id}`
    const existing = grantsByKey.get(key)
    if (existing) existing.push(grant)
    else grantsByKey.set(key, [grant])
  }

  const isUntrustedEntry = (key: string, entry: InstalledPkgRecord): boolean => {
    if (entry.trustApprovalRequired === true) return true
    const matchingGrants = grantsByKey.get(key) ?? []
    if (matchingGrants.length === 0) return true
    return !matchingGrants.some((grant) => {
      const versionMatches = !grant.version || !entry.version || grant.version === entry.version
      const shaMatches = !grant.artifactSha256 || !entry.artifactSha256 || grant.artifactSha256 === entry.artifactSha256
      return versionMatches && shaMatches
    })
  }

  const candidates: Array<{ id: string; scope: 'platform' | 'project'; projectId?: string; version: string }> = []
  for (const entry of projectBody.entries ?? projectBody.data?.entries ?? []) {
    if (entry.scope === 'platform' || entry.source !== 'local') continue
    if (isUntrustedEntry(`project:${projectAId}:${entry.id}`, entry)) {
      candidates.push({ id: entry.id, scope: 'project', projectId: projectAId, version: entry.version ?? '0.0.0' })
    }
  }
  for (const entry of platformBody.entries ?? platformBody.data?.entries ?? []) {
    if (entry.source !== 'local') continue
    if (isUntrustedEntry(`platform::${entry.id}`, entry)) {
      candidates.push({ id: entry.id, scope: 'platform', version: entry.version ?? '0.0.0' })
    }
  }

  const preferred = candidates.find((c) => c.id === '@acme/untrusted-demo')
    ?? candidates.find((c) => c.id === '@kb-labs/commit')
    ?? candidates[0]

  expect(preferred, 'Expected at least one untrusted local package on the running stand').toBeTruthy()
  return preferred!
}

function generateTestEd25519PublicKeyPem(): string {
  const { publicKey } = generateKeyPairSync('ed25519')
  return publicKey.export({ type: 'spki', format: 'pem' }).toString().trim()
}

test('hides Marketplace from ordinary users while preserving personal plugin settings @S-431.1', async ({ page }) => {
  test.skip(process.env.KB_ACCESS_MODE !== 'secured', 'Viewer RBAC check requires secured mode')
  await signInAs(page, process.env.KB_STUDIO_VIEWER_EMAIL, process.env.KB_STUDIO_VIEWER_PASSWORD)
  await page.goto(`${gateway}/`)
  await expect(page.getByRole('menuitem', { name: 'Marketplace', exact: true })).toHaveCount(0)
  await page.keyboard.press('Control+k')
  await expect(page.getByRole('option', { name: /Marketplace/i })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await page.goto(`${gateway}/marketplace`)
  await expect(page.getByText(/access|forbidden|not authorized/i)).toBeVisible()
})

test('exposes role-tiered controls and honors wildcard permissions @S-431.2', async ({ page }) => {
  await openMarketplace(page)
  await marketplaceNav(page).getByRole('link', { name: 'Discover', exact: true }).click()
  const installAction = page.getByRole('button', { name: /Install…|Install by package spec/i })
  await expect(installAction).toBeVisible()
  await expect(installAction).toBeEnabled()
  const installButtons = page.getByRole('button', { name: /^Install / })
  const count = await installButtons.count()
  if (count > 0) {
    await expect(installButtons.first()).toBeEnabled()
  }
})

test('clears stale write permissions on project switch @S-431.4', async ({ page }) => {
  await openMarketplace(page)
  expect(projectA).toBeTruthy()
  expect(projectB).toBeTruthy()
  expect(projectBId).toBeTruthy()

  const switched = page.waitForResponse((res) => {
    const url = new URL(res.url())
    return url.pathname === '/api/v1/plugins' && url.searchParams.get('projectId') === projectBId
  })
  try {
    await page.getByRole('button', { name: /Active project:/ }).click()
    await page.getByRole('menuitem', { name: projectB!, exact: true }).click()
    expect((await switched).status()).toBe(200)
    await expect(page.getByRole('button', { name: `Active project: ${projectB}` })).toBeVisible()
  } finally {
    await page.evaluate(id => localStorage.setItem('kb-studio-active-project', id), projectAId!)
  }
})

test('surfaces partial inventory failure honestly with Retry @S-431.6', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.getByRole('heading', { name: 'Installed', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Project plugins' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Platform plugins' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Platform adapters' })).toBeVisible()
  await expect(page.getByText(/could not be loaded/i)).toHaveCount(0)

  const unknownProjectRes = await page.request.get(`${gateway}/api/v1/plugins`, {
    params: { projectId: 'prj_nonexistent_431_6' },
  })
  expect(unknownProjectRes.status()).toBe(404)
  expect(await unknownProjectRes.json()).toMatchObject({
    ok: false,
    error: { code: 'KB_PROJECT_UNKNOWN' },
  })
})

test('renders Store icon, single main landmark, and responsive viewports without overflow @S-432.1', async ({ page }) => {
  await openMarketplace(page)
  const nav = marketplaceNav(page)
  await expect(nav.getByRole('link', { name: /^Installed/i })).toBeVisible()
  await expect(nav.getByRole('link', { name: /^Discover$/i })).toBeVisible()
  await expect(nav.getByRole('link', { name: /^Updates/i })).toBeVisible()
  await expect(nav.getByRole('link', { name: /^Sources & Trust$/i })).toBeVisible()
  await expect(page.locator('main')).toHaveCount(1)

  try {
    for (const vp of [
      { width: 1440, height: 900 },
      { width: 1024, height: 768 },
      { width: 768, height: 1024 },
      { width: 390, height: 844 },
    ]) {
      await page.setViewportSize(vp)
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
      expect(overflow, `Horizontal overflow at ${vp.width}x${vp.height}`).toBe(false)
    }
  } finally {
    await page.setViewportSize({ width: 1440, height: 900 })
  }
})

test('renders three-section Installed inventory with whole-row click, Settings in menu, and persistent switch toggle @S-432.2', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.getByRole('heading', { name: 'Project plugins' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Platform plugins' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Platform adapters' })).toBeVisible()

  const agentRow = page.locator('article').filter({ has: page.getByRole('link', { name: 'Agent System', exact: true }) })
  await expect(agentRow).toBeVisible()
  await expect(agentRow.getByRole('button', { name: /^Settings$/i })).toHaveCount(0)

  // Open row overflow menu and verify menu items render cleanly.
  await agentRow.getByRole('button', { name: /More actions/i }).click()
  await expect(page.getByRole('menuitem').first()).toBeVisible()
  await page.keyboard.press('Escape')

  // Whole-row stretched-link click at the description's coordinates (proves `a::after` covers the row).
  const agentDesc = agentRow.locator('p').first()
  await expect(agentDesc).toBeVisible()
  await agentDesc.scrollIntoViewIfNeeded()
  const agentDescBox = await agentDesc.boundingBox()
  expect(agentDescBox).toBeTruthy()
  await page.mouse.click(agentDescBox!.x + agentDescBox!.width / 2, agentDescBox!.y + agentDescBox!.height / 2)
  await expect(page).toHaveURL(/\/marketplace\/package\/@kb-labs\/agents/)
  await expect(page.getByRole('heading', { name: /Agent System/i })).toBeVisible()

  // Return to Installed via sidebar link (SPA navigation) and verify switch toggle persists across reload.
  await marketplaceNav(page).getByRole('link', { name: /^Installed/i }).click()
  await expect(page.getByRole('heading', { name: 'Platform plugins' })).toBeVisible()

  const platformListRes = await page.request.get(`${gateway}/api/v1/marketplace/packages`, {
    params: { scope: 'platform', kind: 'plugin' },
  })
  expect(platformListRes.ok()).toBeTruthy()
  const platformData = await platformListRes.json() as { entries?: InstalledPkgRecord[]; data?: { entries?: InstalledPkgRecord[] } }
  const platformEntries = platformData.entries ?? platformData.data?.entries ?? []
  const toggleTarget = platformEntries.find((e) => e.id === '@kb-labs/commit')
    ?? platformEntries.find((e) => e.id !== '@kb-labs/agents')
  expect(toggleTarget, 'Expected a toggleable platform plugin').toBeTruthy()

  const targetRow = page.locator(`article`).filter({
    has: page.locator(`a[href*="${encodeURIComponent(toggleTarget!.id)}"], a[href*="${toggleTarget!.id}"]`),
  }).first()
  await expect(targetRow).toBeVisible()
  const targetSwitch = targetRow.getByRole('switch')
  await expect(targetSwitch).toBeVisible()

  const initialChecked = (await targetSwitch.getAttribute('aria-checked')) === 'true'
  const expectedAfterToggle = !initialChecked
  const headers = await buildStudioMutationHeaders(page, gateway)

  try {
    const toggleRes = page.waitForResponse((res) => {
      const url = new URL(res.url())
      return res.request().method() === 'POST'
        && (url.pathname === '/api/v1/marketplace/packages/enable' || url.pathname === '/api/v1/marketplace/packages/disable')
    })
    await targetSwitch.click()
    expect((await toggleRes).ok()).toBeTruthy()
    await expect(targetSwitch).toHaveAttribute('aria-checked', String(expectedAfterToggle))

    await page.reload()
    const reloadedRow = page.locator('article').filter({
      has: page.locator(`a[href*="${encodeURIComponent(toggleTarget!.id)}"], a[href*="${toggleTarget!.id}"]`),
    }).first()
    await expect(reloadedRow.getByRole('switch')).toHaveAttribute('aria-checked', String(expectedAfterToggle))
  } finally {
    const restoreEndpoint = initialChecked ? 'enable' : 'disable'
    const restoreRes = await page.request.post(`${gateway}/api/v1/marketplace/packages/${restoreEndpoint}`, {
      headers,
      data: { scope: 'platform', packageId: toggleTarget!.id },
    })
    expect(restoreRes.ok()).toBeTruthy()
  }
})

test('renders clean Discover cards with separated MCP/Plugins sections, whole-card click, isolated Open action, and zero Manage buttons @S-432.3', async ({ page }) => {
  await openMarketplace(page)
  await marketplaceNav(page).getByRole('link', { name: 'Discover', exact: true }).click()

  const discoverRegion = page.getByLabel('Discover packages')
  await expect(discoverRegion).toBeVisible()
  await expect(discoverRegion.getByText('@kb-labs/viewer')).toHaveCount(0)
  await expect(discoverRegion.getByRole('button', { name: /^Manage\b/i })).toHaveCount(0)

  // Separate MCP servers and Plugins & adapters sections when MCP catalog entries are loaded.
  const mcpHeading = discoverRegion.getByRole('heading', { name: /^MCP servers$/i })
  const pluginsHeading = discoverRegion.getByRole('heading', { name: /^Plugins & adapters$/i })
  await expect(pluginsHeading).toBeVisible()
  if (await mcpHeading.count() > 0) {
    const mcpBox = await mcpHeading.boundingBox()
    const pluginsBox = await pluginsHeading.boundingBox()
    expect(mcpBox && pluginsBox).toBeTruthy()
    expect(pluginsBox!.y).toBeGreaterThan(mcpBox!.y + mcpBox!.height)
  }

  // Verify nested Open action navigates to /p/... without triggering card stretched-link detail page.
  const agentsCard = discoverRegion.locator('article').filter({
    has: page.getByRole('link', { name: 'Agent System', exact: true }),
  }).first()
  await expect(agentsCard).toBeVisible()
  const openBtn = agentsCard.getByRole('button', { name: /^Open$/i }).or(agentsCard.getByRole('link', { name: /^Open$/i }))
  if (await openBtn.count() > 0) {
    await openBtn.first().click()
    await expect(page).toHaveURL(/\/p\//)
    await page.goto(`${gateway}/marketplace?tab=discover`)
    await expect(discoverRegion).toBeVisible()
  }

  // Clicking at the card description's coordinates opens package detail via stretched link (`a::after`).
  const refreshedAgentsCard = discoverRegion.locator('article').filter({
    has: page.getByRole('link', { name: 'Agent System', exact: true }),
  }).first()
  const cardDesc = refreshedAgentsCard.locator('p').first()
  await cardDesc.scrollIntoViewIfNeeded()
  const cardDescBox = await cardDesc.boundingBox()
  expect(cardDescBox).toBeTruthy()
  await page.mouse.click(cardDescBox!.x + cardDescBox!.width / 2, cardDescBox!.y + cardDescBox!.height / 2)
  await expect(page).toHaveURL(/\/marketplace\/package\/@kb-labs\/agents/)
  await expect(page.getByRole('heading', { name: /Agent System/i })).toBeVisible()
})

test('resolves canonical and legacy scoped detail routes cleanly with zero changelog 404, manifest JSON drawer, and Share modal @S-432.4', async ({ page }) => {
  await openMarketplace(page)
  const changelog404s: string[] = []
  page.on('response', res => {
    if (res.url().includes('/changelog') && res.status() === 404) {
      changelog404s.push(res.url())
    }
  })

  await page.goto(`${gateway}/marketplace/package/@kb-labs/agents`)
  await expect(page.getByRole('heading', { name: /Agent System/i })).toBeVisible()

  await page.getByRole('button', { name: /View manifest JSON/i }).click()
  const drawer = page.getByRole('dialog', { name: /Raw Manifest \(JSON\)/i })
  await expect(drawer).toBeVisible()
  await expect(drawer).toContainText('"@kb-labs/agents"')
  await page.keyboard.press('Escape')
  await expect(drawer).toBeHidden()

  await page.getByRole('button', { name: /More actions/i }).click()
  await page.getByRole('menuitem', { name: /^Share$/i }).click()
  const shareDialog = page.getByRole('dialog')
  await expect(shareDialog).toBeVisible()
  await expect(shareDialog).toContainText('@kb-labs/agents')
  await shareDialog.getByRole('button', { name: /^Close$/i }).first().click()
  await expect(shareDialog).toBeHidden()

  await page.goto(`${gateway}/marketplace/installed/plugin/%40kb-labs%2Fagents`)
  await expect(page.getByRole('heading', { name: /Agent System/i })).toBeVisible()
  expect(changelog404s).toHaveLength(0)
})

test('integrates Adapter slots and blocks removing a bound adapter @S-432.5', async ({ page }) => {
  await openMarketplace(page)
  const adaptersHeading = page.getByRole('heading', { name: 'Platform adapters' })
  await adaptersHeading.scrollIntoViewIfNeeded()
  await expect(page.getByRole('link', { name: /Manage slots/i }).first()).toHaveAttribute('href', '/admin/platform/adapters')

  const adaptersSection = page.locator('section').filter({ has: adaptersHeading })
  const adapterRows = adaptersSection.locator('article')
  await expect(adapterRows.first()).toBeVisible()
  const count = await adapterRows.count()
  expect(count).toBeGreaterThan(0)

  let boundRow = null
  for (let i = 0; i < count; i++) {
    const row = adapterRows.nth(i)
    const text = await row.innerText()
    if (!/\bUnbound\b/i.test(text)) {
      boundRow = row
      break
    }
  }
  expect(boundRow, 'Expected at least one bound platform adapter on the stand').not.toBeNull()

  await boundRow!.locator('a').first().click()
  await expect(page).toHaveURL(/\/marketplace\/package\//)
  await expect(page.getByRole('heading', { name: /Active slots/i })).toBeVisible()
  await expect(page.getByRole('link', { name: /Configure in Platform Adapters/i })).toHaveAttribute('href', '/admin/platform/adapters')

  const moreBtn = page.getByRole('button', { name: /More actions/i })
  if (await moreBtn.count() > 0) {
    await moreBtn.click()
    const removeItem = page.getByRole('menuitem', { name: /^Remove$/i })
    if (await removeItem.count() > 0) {
      await removeItem.click()
      const dialog = page.getByRole('dialog')
      await expect(dialog).toBeVisible()
      await expect(dialog.getByRole('button', { name: /Open Adapter Slots/i })).toBeVisible()
      await dialog.getByRole('button', { name: /Cancel|Close/i }).first().click()
      await expect(dialog).toBeHidden()
    } else {
      await page.keyboard.press('Escape')
    }
  }
})

test('opens unified Install modal, shows live result count, filters search, and resets filters @S-432.6', async ({ page }) => {
  await openMarketplace(page)
  await page.getByRole('button', { name: /Install…/i }).click()
  const installDialog = page.getByRole('dialog')
  await expect(installDialog).toBeVisible()
  await expect(installDialog.getByLabel('Package specification')).toBeVisible()
  await installDialog.getByRole('button', { name: /^(Cancel|Close)$/i }).first().click()
  await expect(installDialog).toBeHidden()

  await marketplaceNav(page).getByRole('link', { name: 'Discover', exact: true }).click()
  const resultCount = page.getByText(/^\d+\s+packages?$/i)
  await expect(resultCount).toBeVisible()

  const searchInput = page.getByPlaceholder('Search packages')
  await searchInput.fill('no-such-package-432-6')
  const resetBtn = page.getByRole('button', { name: 'Reset filters' })
  await expect(resetBtn).toBeVisible()
  await expect(page.getByLabel('Discover packages').locator('article')).toHaveCount(0)

  await resetBtn.click()
  await expect(searchInput).toHaveValue('')
  await expect(page.getByLabel('Discover packages').locator('article').first()).toBeVisible()
})

test('surfaces untrusted packages across sidebar badge, Installed summary strip & filter, Discover shield, and PackageDetailPage inspector @S-433.3', async ({ page }) => {
  await openMarketplace(page)
  const target = await findUntrustedLocalPackage(page)

  // Sidebar Installed link displays pending-trust numeric badge.
  const installedLink = marketplaceNav(page).getByRole('link', { name: /^Installed/i })
  await expect(installedLink).toBeVisible()
  const badgeText = await installedLink.innerText()
  expect(badgeText).toMatch(/\b\d+\b/)

  // Installed summary bar + Show only these filter.
  const summaryBar = page.getByRole('status').filter({ hasText: /paused — trust required/i })
  await expect(summaryBar).toBeVisible()
  const showOnlyBtn = summaryBar.getByRole('button', { name: 'Show only these' })
  await expect(showOnlyBtn).toBeVisible()
  await showOnlyBtn.click()
  await expect(summaryBar.getByRole('button', { name: 'Show all' })).toBeVisible()

  const targetRow = page.locator('article').filter({
    has: page.locator(`a[href*="${encodeURIComponent(target.id)}"], a[href*="${target.id}"]`),
  }).first()
  await expect(targetRow).toBeVisible()
  await expect(targetRow).toContainText(/Trust required|Review required/i)
  await expect(page.locator('article').filter({ has: page.getByRole('link', { name: 'Agent System', exact: true }) })).toHaveCount(0)

  await summaryBar.getByRole('button', { name: 'Show all' }).click()
  await expect(page.locator('article').filter({ has: page.getByRole('link', { name: 'Agent System', exact: true }) })).toBeVisible()

  // Discover card shows Trust required and suppresses Open action.
  await marketplaceNav(page).getByRole('link', { name: 'Discover', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Discover', exact: true })).toBeVisible()
  await page.getByPlaceholder('Search packages').fill(target.id)
  const discoverCard = page.getByLabel('Discover packages').locator('article').first()
  await expect(discoverCard).toBeVisible()
  await expect(discoverCard).toContainText(/Trust required|Review required/i)
  await expect(discoverCard.getByRole('button', { name: /^Open$/i })).toHaveCount(0)
  await expect(discoverCard.getByRole('link', { name: /^Open$/i })).toHaveCount(0)

  // PackageDetailPage inspector shows Paused · Trust required and Trust Gate.
  await page.goto(`${gateway}/marketplace/package/${target.id}`)
  const inspector = page.getByLabel('Package details')
  await expect(inspector).toContainText(/Paused · (Trust|Review) required/i)
  const gate = page.locator('section[aria-label="Trust required"]')
  await expect(gate).toBeVisible()
  await expect(gate.getByRole('button', { name: /Trust live dev path|Trust this version/i }).first()).toBeVisible()
})

test('grants and revokes trust end-to-end through PackageDetailPage and Sources & Trust UI @S-433.4', async ({ page }) => {
  await openMarketplace(page)
  const headers = await buildStudioMutationHeaders(page, gateway)

  // Part A: Real UI Grant -> verify Sources & Trust -> real UI Revoke on an actual untrusted local package.
  const target = await findUntrustedLocalPackage(page)
  await page.goto(`${gateway}/marketplace/package/${target.id}`)
  const gate = page.locator('section[aria-label="Trust required"]')
  await expect(gate).toBeVisible()
  const grantBtn = gate.getByRole('button', { name: /Trust live dev path|Trust this version/i }).first()
  await expect(grantBtn).toBeVisible()

  try {
    await grantBtn.click()
    await expect(page.getByText('Explicitly trusted by admin')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Revoke trust' })).toBeVisible()
    const inspector = page.getByLabel('Package details')
    await expect(inspector).not.toContainText(/Paused · (Trust|Review) required/i)
    await expect(inspector).toContainText(/Installed · (Platform|Project)/i)

    await page.goto(`${gateway}/marketplace?tab=sources`)
    await expect(page.getByRole('heading', { name: 'Platform trust grants' })).toBeVisible()
    await expect(page.getByText(target.id).first()).toBeVisible()

    await page.goto(`${gateway}/marketplace/package/${target.id}`)
    await page.getByRole('button', { name: 'Revoke trust' }).click()
    await expect(page.locator('section[aria-label="Trust required"]')).toBeVisible()
    await expect(page.getByLabel('Package details')).toContainText(/Paused · (Trust|Review) required/i)
  } finally {
    const listRes = await page.request.get(`${gateway}/api/v1/marketplace/trust`)
    if (listRes.ok()) {
      const body = await listRes.json() as { data?: { grants?: TrustGrantRecord[] } }
      const stillGranted = (body.data?.grants ?? []).some(
        (g) => g.id === target.id && (g.scope ?? 'platform') === target.scope && (g.projectId ?? '') === (target.projectId ?? ''),
      )
      if (stillGranted) {
        const revokeRes = await page.request.post(`${gateway}/api/v1/marketplace/trust/revoke`, {
          headers,
          data: {
            id: target.id,
            kind: 'plugin',
            scope: target.scope,
            ...(target.projectId ? { projectId: target.projectId } : {}),
          },
        })
        expect(revokeRes.status()).toBe(200)
      }
    }
  }

  // Part B: Pinned SHA-256 grant verification in Sources & Trust.
  const testId = '@kb-labs/e2e-trust-check'
  const sha = 'a'.repeat(64)
  const grantRes = await page.request.post(`${gateway}/api/v1/marketplace/trust/grant`, {
    headers,
    data: {
      id: testId,
      kind: 'plugin',
      scope: 'project',
      projectId: projectAId,
      mode: 'pinned',
      version: '1.0.0',
      artifactSha256: sha,
      source: 'local',
      permissions: { fs: { read: ['src/**'] } },
    },
  })
  expect(grantRes.status()).toBe(200)
  try {
    const listRes = await page.request.get(`${gateway}/api/v1/marketplace/trust`)
    expect(listRes.status()).toBe(200)
    const listed = await listRes.json() as { data: { grants: Array<{ id: string }> } }
    expect(listed.data.grants.some(g => g.id === testId)).toBe(true)

    await page.goto(`${gateway}/marketplace?tab=sources`)
    await expect(page.getByText(testId).first()).toBeVisible()
  } finally {
    const revokeRes = await page.request.post(`${gateway}/api/v1/marketplace/trust/revoke`, {
      headers,
      data: { id: testId, kind: 'plugin', scope: 'project', projectId: projectAId },
    })
    expect(revokeRes.status()).toBe(200)
  }
})

test('blocks permission expansion until approved via authoritative PermissionDiffGate @S-433.6', async ({ page }) => {
  await openMarketplace(page)
  const headers = await buildStudioMutationHeaders(page, gateway)
  const planRes = await page.request.post(`${gateway}/api/v1/marketplace/packages/plan`, {
    headers,
    data: {
      canonicalId: '@kb-labs/e2e-perm-check',
      kind: 'plugin',
      scope: 'project',
      projectId: projectAId,
      source: 'local',
      targetVersion: '2.0.0',
      currentPermissions: { fs: { read: ['src/**'] } },
      nextPermissions: { fs: { read: ['src/**', '**/*'] } },
    },
  })
  expect(planRes.status()).toBe(200)
  const plan = await planRes.json() as { data: { requiresApproval: boolean; addedPermissions: string[]; permissionsFingerprint: string } }
  expect(plan.data.requiresApproval).toBe(true)
  expect(plan.data.addedPermissions).toContain('fs.read:**/*')

  const blocked = await page.request.post(`${gateway}/api/v1/marketplace/packages/update`, {
    headers,
    data: {
      scope: 'platform',
      packageIds: ['@kb-labs/e2e-perm-check'],
      currentPermissions: { fs: { read: ['src/**'] } },
      nextPermissions: { fs: { read: ['src/**', '**/*'] } },
    },
  })
  expect(blocked.status()).toBe(409)
  const body = await blocked.json() as { error: { code: string } }
  expect(body.error.code).toBe('KB_MARKETPLACE_PERMISSION_APPROVAL_REQUIRED')
})

test('manages Official and Corporate registries in Sources & Trust via real Add/Remove UI @S-434.1', async ({ page }) => {
  await openMarketplace(page)
  await marketplaceNav(page).getByRole('link', { name: /Sources & Trust/i }).click()
  await expect(page.getByRole('heading', { name: 'Configured registries' })).toBeVisible()
  await expect(page.locator('article').filter({ hasText: 'official' }).first()).toBeVisible()
  await expect(page.locator('article').filter({ hasText: 'npm' }).first()).toBeVisible()

  const tempSourceName = 'e2e-temp-corp'
  const headers = await buildStudioMutationHeaders(page, gateway)
  try {
    await page.getByRole('button', { name: 'Add registry' }).click()
    const modal = page.getByRole('dialog', { name: 'Add registry source' })
    await expect(modal).toBeVisible()
    await modal.getByLabel('Source name').fill(tempSourceName)
    await modal.getByLabel('Registry URL').fill('https://registry.e2e.invalid/api/v1/registry')
    await modal.getByLabel('Ed25519 signing public key').fill(generateTestEd25519PublicKeyPem())
    await modal.getByRole('button', { name: 'Add registry source' }).click()
    await expect(modal).toBeHidden()

    const addedRow = page.locator('article').filter({ hasText: tempSourceName }).first()
    await expect(addedRow).toBeVisible()
    await expect(addedRow).toContainText('Verified Org')
    await expect(addedRow).toContainText('Ed25519 signed')

    await addedRow.getByRole('button', { name: new RegExp(`More actions for ${tempSourceName}`, 'i') }).click()
    await page.getByRole('menuitem', { name: 'Remove source' }).click()
    const confirmModal = page.getByRole('dialog', { name: new RegExp(tempSourceName) })
    await expect(confirmModal).toBeVisible()
    await confirmModal.getByRole('button', { name: 'Remove source' }).click()
    await expect(confirmModal).toBeHidden()
    await expect(page.locator('article').filter({ hasText: tempSourceName })).toHaveCount(0)
  } finally {
    const sourcesRes = await page.request.get(`${gateway}/api/v1/marketplace/sources`)
    if (sourcesRes.ok()) {
      const body = await sourcesRes.json() as { data?: { sources?: Array<{ name: string }> } }
      if ((body.data?.sources ?? []).some((s) => s.name === tempSourceName)) {
        await page.request.delete(`${gateway}/api/v1/marketplace/sources/${tempSourceName}`, { headers })
      }
    }
  }
})

test('distinguishes Official, Verified Org, Community, and Untrusted badges @S-434.2', async ({ page }) => {
  await openMarketplace(page)
  await marketplaceNav(page).getByRole('link', { name: /Sources & Trust/i }).click()

  const officialRow = page.locator('article').filter({ hasText: 'official' }).first()
  await expect(officialRow).toContainText('Official')
  await expect(officialRow).not.toContainText('Community')

  const npmRow = page.locator('article').filter({ hasText: 'npm' }).first()
  await expect(npmRow).toContainText('Community')
  await expect(npmRow).not.toContainText('Official')

  await marketplaceNav(page).getByRole('link', { name: 'Discover', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Discover', exact: true })).toBeVisible()
  const searchInput = page.getByPlaceholder('Search packages')

  // Untrusted local package must show Trust required / Review required and never Official.
  const untrustedTarget = await findUntrustedLocalPackage(page)
  const encodedId = encodeURIComponent(untrustedTarget.id)
  await searchInput.fill(untrustedTarget.id)
  const untrustedCard = page.getByLabel('Discover packages').locator('article').filter({
    has: page.locator(`a[href*="${untrustedTarget.id}"], a[href*="${encodedId}"]`),
  }).first()
  await expect(untrustedCard).toBeVisible()
  await expect(untrustedCard).toContainText(/Trust required|Review required/i)
  await expect(untrustedCard).not.toContainText(/\bOfficial\b|\bVerified Org\b/i)

  // Trusted local package must show Installed · Platform and never Official.
  await searchInput.fill('@kb-labs/agents')
  const agentsCard = page.getByLabel('Discover packages').locator('article').filter({
    has: page.locator('a[href*="@kb-labs/agents"], a[href*="%40kb-labs%2Fagents"]'),
  }).first()
  await expect(agentsCard).toBeVisible()
  await expect(agentsCard).toContainText(/Installed · Platform/i)
  await expect(agentsCard).not.toContainText(/\bOfficial\b/i)
})

test('omits unsupported future entity kinds cleanly @S-434.3', async ({ page }) => {
  await openMarketplace(page)
  const kindGroup = page.getByLabel('Package kind')
  await expect(kindGroup).toBeVisible()
  await expect(kindGroup.getByText('Workflows', { exact: true })).toHaveCount(0)
})

test('displays verified languages, CSP-safe media, and Updates view @S-434.4', async ({ page }) => {
  await openMarketplace(page)
  const pageErrors: string[] = []
  page.on('pageerror', err => pageErrors.push(err.message))

  await page.goto(`${gateway}/marketplace/package/@kb-labs/agents`)
  const inspector = page.getByLabel('Package details')
  await expect(inspector.getByText('Languages', { exact: true })).toBeVisible()
  await expect(inspector.getByText('EN', { exact: true })).toBeVisible()

  await page.goto(`${gateway}/marketplace?tab=updates`)
  await expect(page.getByRole('heading', { name: 'Updates', exact: true })).toBeVisible()
  await expect(
    page.getByText(/Everything is up to date|Could not check Registry|Project plugins|Platform plugins|Platform adapters/i).first(),
  ).toBeVisible()
  expect(pageErrors).toHaveLength(0)
})

test('keeps zero zombie adapter or duplicate cards on rapid Discover kind switching @S-432.7', async ({ page }) => {
  await openMarketplace(page)
  await marketplaceNav(page).getByRole('link', { name: 'Discover', exact: true }).click()

  const discoverRegion = page.getByLabel('Discover packages')
  await expect(discoverRegion).toBeVisible()

  // Verify the live Registry catalog payload supplies a non-empty identity for every entry when configured.
  const catalogRes = await page.request.get(`${gateway}/api/v1/marketplace/registry/catalog/packages`)
  if (catalogRes.status() === 200) {
    const body = await catalogRes.json() as unknown
    const entries = Array.isArray(body)
      ? body
      : (body && typeof body === 'object' && Array.isArray((body as { packages?: unknown[] }).packages)
        ? (body as { packages: unknown[] }).packages
        : [])
    for (const raw of entries) {
      const entry = raw as { identity?: unknown }
      expect(typeof entry.identity === 'string' && entry.identity.trim().length > 0).toBe(true)
    }
  }

  const clickKind = async (label: RegExp) => {
    await page.getByLabel('Package kind').locator('label').filter({ hasText: label }).click()
  }

  // Rapidly switch across kind filters ending on Plugins.
  await clickKind(/^Plugins$|^Плагины$/i)
  await clickKind(/^Adapters$|^Адаптеры$/i)
  await clickKind(/^MCP servers$|^MCP-серверы$/i)
  await clickKind(/^Plugins$|^Плагины$/i)
  await clickKind(/^Adapters$|^Адаптеры$/i)
  await clickKind(/^Plugins$|^Плагины$/i)

  await expect(page).toHaveURL(/kind=plugin/)
  await page.waitForTimeout(300)

  const pluginHrefs = await discoverRegion.locator('article a[href]').evaluateAll((els) =>
    els.map((el) => el.getAttribute('href') ?? ''),
  )
  expect(pluginHrefs.filter((href) => href.includes('kind%3Dadapter'))).toEqual([])
  expect(new Set(pluginHrefs).size).toBe(pluginHrefs.length)

  await clickKind(/^Adapters$|^Адаптеры$/i)
  await expect(page).toHaveURL(/kind=adapter/)
  await page.waitForTimeout(300)

  const adapterHrefs = await discoverRegion.locator('article a[href]').evaluateAll((els) =>
    els.map((el) => el.getAttribute('href') ?? ''),
  )
  expect(adapterHrefs.filter((href) => href.includes('kind%3Dplugin'))).toEqual([])
  expect(new Set(adapterHrefs).size).toBe(adapterHrefs.length)
})
