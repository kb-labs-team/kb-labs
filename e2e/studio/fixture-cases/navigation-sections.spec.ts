import { test, expect } from '@playwright/test'
import { marketplaceFixture } from '../fixtures/marketplace'

const gateway = (process.env.GATEWAY_URL ?? 'http://localhost:3020').replace(/\/+$/, '')

const mockPlugins = [
  {
    pluginId: 'agents',
    displayName: 'Agent',
    remoteName: 'agentPlugin',
    remoteEntryUrl: '/missing-remote.js',
    navigation: { section: 'work' },
    pages: [{ id: 'agent.overview', title: 'Agent', route: '/p/agent', entry: './Page' }],
    menus: [{ id: 'agent', label: 'Agent', icon: 'RobotOutlined', target: 'agent.overview' }],
  },
  {
    pluginId: 'analytics',
    displayName: 'Analytics',
    remoteName: 'analyticsPlugin',
    remoteEntryUrl: '/missing-remote.js',
    navigation: { section: 'insights' },
    pages: [
      { id: 'analytics.overview', title: 'Overview', route: '/p/analytics/overview', entry: './Page' },
      { id: 'analytics.events', title: 'Events', route: '/p/analytics/events', entry: './Page' },
      { id: 'analytics.llm', title: 'AI spend', route: '/p/analytics/llm', entry: './Page' },
    ],
    menus: [
      { id: 'analytics', label: 'Analytics', icon: 'BarChartOutlined', target: 'analytics.overview' },
      { id: 'analytics.overview', label: 'Overview', parentId: 'analytics', target: 'analytics.overview', order: 1 },
      { id: 'analytics.events', label: 'Events', parentId: 'analytics', target: 'analytics.events', order: 2 },
      { id: 'analytics.llm', label: 'AI spend', parentId: 'analytics', target: 'analytics.llm', order: 3 },
    ],
  },
  {
    pluginId: 'commit',
    displayName: 'Commit',
    remoteName: 'commitPlugin',
    remoteEntryUrl: '/missing-remote.js',
    navigation: { section: 'delivery' },
    pages: [{ id: 'commit.overview', title: 'Commit', route: '/p/commit', entry: './Page' }],
    menus: [{ id: 'commit', label: 'Commit', icon: 'GitlabOutlined', target: 'commit.overview' }],
  },
  {
    pluginId: 'qa',
    displayName: 'QA',
    remoteName: 'qaPlugin',
    remoteEntryUrl: '/missing-remote.js',
    navigation: { section: 'delivery' },
    pages: [{ id: 'qa.overview', title: 'QA', route: '/p/qa', entry: './Page' }],
    menus: [{ id: 'qa', label: 'QA', icon: 'ExperimentOutlined', target: 'qa.overview' }],
  },
  {
    pluginId: 'quality',
    displayName: 'Quality',
    remoteName: 'qualityPlugin',
    remoteEntryUrl: '/missing-remote.js',
    navigation: { section: 'delivery' },
    pages: [{ id: 'quality.overview', title: 'Quality', route: '/p/quality', entry: './Page' }],
    menus: [{ id: 'quality', label: 'Quality', icon: 'CheckCircleOutlined', target: 'quality.overview' }],
  },
  {
    pluginId: 'release',
    displayName: 'Release',
    remoteName: 'releasePlugin',
    remoteEntryUrl: '/missing-remote.js',
    navigation: { section: 'delivery' },
    pages: [{ id: 'release.overview', title: 'Release', route: '/p/release', entry: './Page' }],
    menus: [{ id: 'release', label: 'Release', icon: 'RocketOutlined', target: 'release.overview' }],
  },
  {
    pluginId: 'viewer',
    displayName: 'Docs & architecture',
    remoteName: 'viewerPlugin',
    remoteEntryUrl: '/missing-remote.js',
    navigation: { section: 'knowledge' },
    pages: [{ id: 'viewer.overview', title: 'Docs & architecture', route: '/p/viewer', entry: './Page' }],
    menus: [{ id: 'viewer', label: 'Docs & architecture', icon: 'FileSearchOutlined', target: 'viewer.overview' }],
  },
  {
    pluginId: 'github',
    displayName: 'GitHub',
    remoteName: 'githubPlugin',
    remoteEntryUrl: '/missing-remote.js',
    navigation: { section: 'integrations' },
    pages: [{ id: 'github.overview', title: 'GitHub', route: '/p/github', entry: './Page' }],
    menus: [{ id: 'github', label: 'GitHub', icon: 'GithubOutlined', target: 'github.overview' }],
  },
  {
    pluginId: 'sandbox',
    displayName: 'Sandbox',
    remoteName: 'sandboxPlugin',
    remoteEntryUrl: '/missing-remote.js',
    // No navigation.section and no icon — should appear under Other with a letter monogram.
    pages: [{ id: 'sandbox.overview', title: 'Sandbox', route: '/p/sandbox', entry: './Page' }],
    menus: [{ id: 'sandbox', label: 'Sandbox', target: 'sandbox.overview' }],
  },
]

test('Apps groups plugins into built-in sections with collapsible groups and customization @S-362.11 @S-362.12', async ({ page }) => {
  await marketplaceFixture(page)
  await page.route('**/api/v1/projects/*/rest/studio/registry', route => route.fulfill({
    json: { ok: true, data: {
      schema: 'kb.studio/2', schemaVersion: 2, generatedAt: new Date().toISOString(),
      plugins: mockPlugins,
    } },
  }))
  await page.goto(gateway)

  const rail = page.getByRole('menu', { name: 'Workspace' })
  await rail.getByRole('menuitem', { name: 'Apps', exact: true }).click()

  const panel = page.getByRole('region', { name: 'Apps' })
  for (const label of ['Work', 'Delivery', 'Insights', 'Knowledge', 'Integrations', 'Other']) {
    await expect(panel.getByText(label, { exact: true })).toBeVisible()
  }
  await expect(panel.getByRole('button', { name: 'Manage apps' })).toBeVisible()

  // Multi-page Analytics starts collapsed, expands on click, and survives reload.
  const analyticsToggle = panel.getByRole('menuitem', { name: 'Analytics', exact: true })
  await expect(analyticsToggle).toHaveAttribute('aria-expanded', 'false')
  await analyticsToggle.click()
  await expect(analyticsToggle).toHaveAttribute('aria-expanded', 'true')
  await expect(panel.getByRole('menuitem', { name: 'AI spend', exact: true })).toBeVisible()
  await page.reload()
  await rail.getByRole('menuitem', { name: 'Apps', exact: true }).click()
  await expect(panel.getByRole('menuitem', { name: 'Analytics', exact: true })).toHaveAttribute('aria-expanded', 'true')

  // Automatic filter (>8 Apps): matches child page labels, clears on Escape, shows empty state.
  const filter = panel.getByRole('textbox', { name: 'Filter apps' })
  await expect(filter).toBeVisible()
  await filter.fill('spend')
  await expect(panel.getByRole('menuitem', { name: 'AI spend', exact: true })).toBeVisible()
  await expect(panel.getByRole('menuitem', { name: 'Commit', exact: true })).toHaveCount(0)
  await filter.fill('zzz-no-match')
  await expect(panel.getByText('No matching apps')).toBeVisible()
  await filter.press('Escape')
  await expect(panel.getByRole('menuitem', { name: 'Commit', exact: true })).toBeVisible()

  // In-place move via More actions menu.
  await panel.getByRole('button', { name: 'More actions for Sandbox' }).click({ force: true })
  await page.locator('.ant-dropdown-menu:visible').getByText('Move to section', { exact: true }).hover()
  await page.locator('.ant-dropdown-menu-submenu:visible').getByText('Knowledge', { exact: true }).click()
  await expect(panel.getByText('Other', { exact: true })).toHaveCount(0)

  // Settings → Navigation: hide an App, add personal section, reorder, reload, then reset.
  await page.getByRole('menuitem', { name: 'Settings', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Navigation', exact: true }).click()
  await page.getByRole('checkbox', { name: 'Hide GitHub' }).check()
  await page.getByRole('button', { name: 'Add section' }).click()
  await page.getByRole('textbox', { name: 'Section name' }).fill('Favorites')
  await page.locator('.ant-select').filter({ has: page.getByRole('combobox', { name: 'Section for Commit' }) }).click()
  await page.locator('.ant-select-dropdown:visible').getByText('Favorites', { exact: true }).click()
  await page.getByRole('button', { name: 'Move Delivery up' }).click()
  await page.reload()

  await rail.getByRole('menuitem', { name: 'Apps', exact: true }).click()
  await expect(panel.getByRole('menuitem', { name: 'GitHub', exact: true })).toHaveCount(0)
  await expect(panel.getByRole('button', { name: 'Hidden apps (1)' })).toBeVisible()
  await expect(panel.getByText('Favorites', { exact: true })).toBeVisible()

  await panel.getByRole('button', { name: 'Hidden apps (1)' }).click()
  await page.getByRole('button', { name: 'Reset Navigation' }).click()
  await page.locator('.ant-popconfirm:visible').getByRole('button', { name: 'OK' }).click()
  await rail.getByRole('menuitem', { name: 'Apps', exact: true }).click()
  await expect(panel.getByRole('menuitem', { name: 'GitHub', exact: true })).toBeVisible()
  await expect(panel.getByText('Other', { exact: true })).toBeVisible()
})
