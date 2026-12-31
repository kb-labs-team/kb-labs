import { test, expect } from '@playwright/test'

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:4000').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1' &&
  process.env.KB_STUDIO_EMPTY_PROJECT_PHASE !== '1' && (process.env.KB_ACCESS_MODE ?? 'local') === 'local'

for (const theme of ['light', 'dark']) {
  test(`Marketplace action hierarchy and focus in ${theme} @S-352.1`, async ({ page }) => {
    test.skip(!enabled, 'Requires the local Studio journey with a selected project')
    await page.addInitScript(mode => localStorage.setItem('studio-ui-theme', mode), theme)
    await page.goto(`${gateway}/marketplace`)
    await expect(page.getByRole('heading', { name: 'Installed', exact: true })).toHaveCSS('font-size', '22px', { timeout: 20_000 })
    const marketplace = page.getByRole('navigation', { name: 'Marketplace navigation' })
    await expect(marketplace.getByRole('link', { name: 'Installed' })).toHaveAttribute('aria-current', 'page')
    await marketplace.getByRole('link', { name: 'Discover' }).click()
    await expect(marketplace.getByRole('link', { name: 'Discover' })).toHaveAttribute('aria-current', 'page')
    await page.goto(`${gateway}/plugins`)
    await page.locator('#plugin-spec').fill('@kb-labs/commit')
    await page.getByRole('button', { name: 'Review install' }).click()
    const primary = page.getByRole('button', { name: 'Confirm install' })
    const secondary = page.getByRole('button', { name: 'Cancel' })
    await expect(primary).toBeVisible()
    await expect(secondary).toHaveCSS('border-style', 'solid')
    const colors = await primary.evaluate(button => {
      const css = getComputedStyle(button)
      return [css.backgroundColor, css.color]
    })
    expect(colors).toEqual(theme === 'dark'
      ? ['rgb(230, 234, 244)', 'rgb(9, 9, 11)']
      : ['rgb(15, 17, 21)', 'rgb(244, 245, 247)'])
    await secondary.focus()
    await page.keyboard.press('Tab')
    await expect(primary).toBeFocused()
    await expect(primary).not.toHaveCSS('outline-style', 'none')
    await secondary.click()
  })
}

test('Dashboard status and resources remain flat on hover @S-352.2', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey with a selected project')
  await page.addInitScript(() => localStorage.setItem('studio-ui-theme', 'dark'))
  await page.goto(`${gateway}/`)
  const healthStrip = page.getByTestId('dashboard-system-health')
  const projectCard = page.getByTestId('dashboard-active-project')
  const appsCard = page.getByTestId('dashboard-installed-apps')
  const timelineCard = page.locator('.ant-card').filter({ hasText: 'Project REST Request History' }).first()
  await expect(healthStrip).toBeVisible({ timeout: 20_000 })
  await expect(projectCard).toBeVisible()
  await expect(appsCard).toBeVisible()
  await expect(timelineCard).toBeVisible()

  for (const staticSurface of [projectCard, healthStrip]) {
    await staticSurface.hover()
    await expect(staticSurface).toHaveCSS('box-shadow', 'none')
    await expect(staticSurface).toHaveCSS('transform', 'none')
  }

  for (const card of [appsCard, timelineCard]) {
    const beforeShadow = await card.evaluate(el => getComputedStyle(el).boxShadow)
    await card.hover()
    await expect(card).toHaveCSS('transform', 'none')
    await expect(card).toHaveCSS('box-shadow', beforeShadow)
  }

  const statusBadge = projectCard.locator('.ant-badge').first()
  if (await statusBadge.count()) {
    await statusBadge.hover()
    await expect(statusBadge).toHaveCSS('transform', 'none')
  }
})

test('Add project mode selection is a keyboard accessible segment @S-352.5', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey with a selected project')
  await page.goto(`${gateway}/projects`)
  await page.getByRole('button', { name: /Add project/i }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  const group = dialog.getByRole('radiogroup', { name: 'Project setup mode' })
  const create = group.getByRole('radio', { name: 'Create new' })
  const connect = group.getByRole('radio', { name: 'Connect existing' })
  const createLabel = dialog.getByText('Create new', { exact: true })
  const connectLabel = dialog.getByText('Connect existing', { exact: true })
  await expect(createLabel).toBeVisible()
  await expect(connectLabel).toBeVisible()
  await expect(create).toBeChecked()

  await connectLabel.click()
  await expect(connect).toBeChecked()
  await page.keyboard.press('ArrowLeft')
  await expect(create).toBeChecked()
  await expect(dialog.getByLabel('Parent folder')).toBeVisible()

  await page.setViewportSize({ width: 390, height: 844 })
  await expect(createLabel).toBeVisible()
  await expect(connectLabel).toBeVisible()
})

test('Run Workflow dialog keeps one aligned, scrollable surface @S-352.4', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey with a selected project and workflows')
  await page.goto(`${gateway}/p/workflows/runs`)
  await expect(page.getByRole('heading', { name: 'Workflow Runs', exact: true })).toBeVisible({ timeout: 20_000 })
  const triageRadio = page.getByRole('radio', { name: 'Triage' })
  await expect(triageRadio).toBeChecked()
  const selectedTriage = page.locator('.ant-segmented-item').filter({ has: triageRadio })
  const selectedTriageBackground = await selectedTriage.evaluate(element => getComputedStyle(element).backgroundColor)
  expect(selectedTriageBackground).not.toBe('rgb(12, 102, 255)')
  const boardRadio = page.getByRole('radio', { name: 'Board' })
  await page.getByText('Board', { exact: true }).click()
  await expect(boardRadio).toBeChecked()
  await page.keyboard.press('ArrowLeft')
  await expect(triageRadio).toBeChecked()
  await page.getByRole('button', { name: /Run Workflow/i }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveCSS('transform', 'none')
  await expect(dialog.locator('.ant-modal-title')).toContainText('Run Workflow')

  const surface = dialog.locator('.ant-modal-content')
  const header = dialog.locator('.ant-modal-header')
  const title = dialog.locator('.ant-modal-title')
  const close = dialog.getByRole('button', { name: 'Close' })
  const body = dialog.locator('.ant-modal-body')
  const footer = dialog.locator('.ant-modal-footer')
  await expect(surface).toHaveCSS('border-radius', '12px')
  await expect(surface).toHaveCSS('border-top-width', '1px')
  await expect(surface).toHaveCSS('padding', '0px')
  await expect(header).toHaveCSS('padding-top', '20px')
  await expect(header).toHaveCSS('padding-left', '20px')
  await expect(title).toHaveCSS('font-size', '15px')
  await expect(title).toHaveCSS('line-height', '22px')
  await expect(title).toHaveCSS('font-weight', '600')
  await expect(body).toHaveCSS('padding-left', '20px')
  await expect(footer).toHaveCSS('padding-left', '20px')
  const [bodyBackground, footerBackground] = await Promise.all([body, footer].map(element =>
    element.evaluate(node => getComputedStyle(node).backgroundColor),
  ))
  expect(footerBackground).toBe(bodyBackground)
  const titleAndCloseCenters = await Promise.all([title, close].map(locator => locator.evaluate(element => {
    const rect = element.getBoundingClientRect()
    return rect.top + rect.height / 2
  })))
  expect(Math.abs(titleAndCloseCenters[0] - titleAndCloseCenters[1])).toBeLessThanOrEqual(1)

  const pickerLabel = dialog.getByText('Select Workflow', { exact: true })
  await expect(pickerLabel).toBeVisible()
  const picker = dialog.locator('.ant-select-selector')
  const pickerBackground = await picker.evaluate(element => getComputedStyle(element).backgroundColor)
  expect(pickerBackground).not.toBe('rgb(12, 102, 255)')
  await expect.poll(async () => {
    const [titleBottom, pickerLabelTop, pickerBottom, cancelTop] = await Promise.all([
      title.evaluate(element => element.getBoundingClientRect().bottom),
      pickerLabel.evaluate(element => element.getBoundingClientRect().top),
      picker.evaluate(element => element.getBoundingClientRect().bottom),
      dialog.getByRole('button', { name: 'Cancel' }).evaluate(element => element.getBoundingClientRect().top),
    ])
    return Math.max(
      Math.abs(pickerLabelTop - titleBottom - 16),
      Math.abs(cancelTop - pickerBottom - 20),
    )
  }).toBeLessThanOrEqual(1)

  await page.setViewportSize({ width: 390, height: 180 })
  await expect(body).toHaveCSS('overflow-y', 'auto')
  await expect(body).toHaveCSS('padding-left', '16px')
  await expect(body).toHaveCSS('padding-bottom', '0px')
  await expect(footer).toBeVisible()
  await expect(close).toBeVisible()
  const scrollState = await body.evaluate(element => ({
    scrollHeight: element.scrollHeight,
    clientHeight: element.clientHeight,
  }))
  expect(scrollState.scrollHeight).toBeGreaterThan(scrollState.clientHeight)
  await body.evaluate(element => { element.scrollTop = element.scrollHeight })
  await expect(footer.getByRole('button', { name: 'Cancel' })).toBeVisible()
})
