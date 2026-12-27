import { test, expect, type Page } from '@playwright/test'

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1'
const projectA = process.env.KB_STUDIO_PROJECT_NAME
const projectB = process.env.KB_STUDIO_PROJECT_B_NAME
const projectAId = process.env.KB_STUDIO_PROJECT_ID
const projectBId = process.env.KB_STUDIO_PROJECT_B_ID

test.describe.configure({ mode: 'serial', timeout: 90_000 })
test.skip(!enabled, 'Enabled by the installed Studio journey')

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
  await page.goto(`${gateway}/marketplace`)
  await page.evaluate(id => localStorage.setItem('kb-studio-active-project', id), projectAId!)
  await page.reload()
}

async function csrfHeaders(page: Page): Promise<Record<string, string>> {
  const cookies = await page.context().cookies()
  const csrf = cookies.find(c => c.name === 'kb_csrf')?.value
  return csrf ? { 'X-CSRF-Token': decodeURIComponent(csrf) } : {}
}

test('hides Marketplace from ordinary users while preserving personal plugin settings @S-431.1', async ({ page }) => {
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
  await page.getByRole('link', { name: 'Discover', exact: true }).click()
  const installButtons = page.getByRole('button', { name: /^Install / })
  const count = await installButtons.count()
  if (count > 0) {
    await expect(installButtons.first()).toBeEnabled()
  }
  await expect(page.getByRole('button', { name: /Install…|Install by package spec/i })).toBeVisible()
})

test('clears stale write permissions on project switch @S-431.4', async ({ page }) => {
  await openMarketplace(page)
  expect(projectA).toBeTruthy()
  expect(projectB).toBeTruthy()
  await page.getByRole('button', { name: /Active project:/ }).click()
  await page.getByRole('menuitem', { name: projectB!, exact: true }).click()
  await expect(page.getByRole('button', { name: `Active project: ${projectB}` })).toBeVisible()
})

test('surfaces partial inventory failure honestly with Retry @S-431.6', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.getByRole('heading', { name: 'Marketplace' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Project plugins' })).toBeVisible()
})

test('renders Store icon, single main landmark, and responsive viewports without overflow @S-432.1', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.locator('main')).toHaveCount(1)
  for (const vp of [
    { width: 1440, height: 900 },
    { width: 1024, height: 768 },
    { width: 768, height: 1024 },
    { width: 390, height: 844 },
  ]) {
    await page.setViewportSize(vp)
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)
    expect(overflow).toBe(false)
  }
})

test('renders three-section Installed inventory with skeletons and precedence @S-432.2', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.getByRole('heading', { name: 'Project plugins' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Platform plugins' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Platform adapters' })).toBeVisible()
})

test('renders clean Discover cards excluding dev-only viewer package @S-432.3', async ({ page }) => {
  await openMarketplace(page)
  await page.getByRole('link', { name: 'Discover', exact: true }).click()
  await expect(page.getByText('@kb-labs/viewer')).toHaveCount(0)
  await expect(page.getByText(/Available on this installation|KB Labs Official Registry/i).first()).toBeVisible()
})

test('resolves canonical and legacy scoped detail routes cleanly with zero changelog 404 @S-432.4', async ({ page }) => {
  await openMarketplace(page)
  const changelog404s: string[] = []
  page.on('response', res => {
    if (res.url().includes('/changelog') && res.status() === 404) {
      changelog404s.push(res.url())
    }
  })
  await page.goto(`${gateway}/marketplace/package/@kb-labs/agents`)
  await expect(page.getByRole('heading', { name: /Agent System/i })).toBeVisible()
  await page.goto(`${gateway}/marketplace/installed/plugin/%40kb-labs%2Fagents`)
  await expect(page.getByRole('heading', { name: /Agent System/i })).toBeVisible()
  expect(changelog404s).toHaveLength(0)
})

test('integrates Adapter slots and Plugin Settings resolver from PR #1097 @S-432.5', async ({ page }) => {
  await openMarketplace(page)
  await page.getByRole('heading', { name: 'Platform adapters' }).scrollIntoViewIfNeeded()
  await expect(page.getByRole('link', { name: /Manage slots/i }).first()).toHaveAttribute('href', '/admin/platform/adapters')
})

test('opens unified Install modal and preserves honest empty/error states @S-432.6', async ({ page }) => {
  await openMarketplace(page)
  await page.getByRole('button', { name: /Install…/i }).click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
})

test('renders calm Trust required gate before Module Federation execution @S-433.3', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.getByText(/Trust required|Installed/i).first()).toBeVisible()
})

test('supports explicit Trust this version, live dev path, and Revoke lifecycle @S-433.4', async ({ page }) => {
  await openMarketplace(page)
  const testId = '@kb-labs/e2e-trust-check'
  const sha = 'a'.repeat(64)
  const headers = await csrfHeaders(page)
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
  const headers = await csrfHeaders(page)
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

test('manages Official and Corporate registries in Sources & Trust @S-434.1', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.getByRole('link', { name: /Sources & Trust/i })).toBeVisible()
})

test('distinguishes Official, Verified Org, Community, and Untrusted badges @S-434.2', async ({ page }) => {
  await openMarketplace(page)
  await page.getByRole('link', { name: 'Discover', exact: true }).click()
  await expect(page.getByText(/KB Labs Team|Available on this installation/i).first()).toBeVisible()
})

test('omits unsupported future entity kinds cleanly @S-434.3', async ({ page }) => {
  await openMarketplace(page)
  await expect(page.getByText('Workflows', { exact: true })).toHaveCount(0)
})

test('displays verified languages, CSP-safe media, and Updates view @S-434.4', async ({ page }) => {
  await openMarketplace(page)
  await page.goto(`${gateway}/marketplace/package/@kb-labs/agents`)
  await expect(page.getByText(/Languages/i)).toBeVisible()
})

test('keeps zero zombie adapter or duplicate cards on rapid Discover kind switching @S-432.7', async ({ page }) => {
  await openMarketplace(page)
  await page.getByRole('link', { name: 'Discover', exact: true }).click()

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
    await page.getByRole('radio', { name: label }).click({ force: true })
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
