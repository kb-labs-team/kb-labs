import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, expect, type Page } from '@playwright/test'
import { GATEWAY } from '@kb-labs/e2e-shared/urls.js'
import { openInstalledStudio, readStudioRegistry } from '../../installed-studio'

const enabled = process.env.KB_STUDIO_S393_JOURNEY === '1' || process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1'
const accessMode = (process.env.KB_ACCESS_MODE ?? 'local') as 'local' | 'secured'
const gatewayBase = GATEWAY.replace(/\/+$/, '')

const CORE_ROUTES = [
  '/',
  '/projects',
  '/p/workflows/runs',
  '/marketplace',
  '/p/activity',
  '/settings',
] as const

const VIEWPORTS = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'narrow', width: 390, height: 844 },
] as const

interface StudioRegistryPlugin {
  pluginId: string
  remoteEntryUrl: string
  pages?: Array<{ path?: string; route?: string }>
  navigation?: { section?: string }
}

interface HostLogRecord {
  level?: string | number
  event?: string
  msg?: string
  message?: string
  err?: unknown
  error?: unknown
}

function resolveHostLogPath(): string | undefined {
  if (process.env.KB_HOST_LOG_PATH) {
    return process.env.KB_HOST_LOG_PATH
  }
  const root = process.env.KB_PLATFORM_ROOT
  if (!root) {
    return undefined
  }
  for (const candidate of [
    join(root, 'state', 'logs', 'host.jsonl'),
    join(root, 'logs', 'host.jsonl'),
    join(root, 'host.jsonl'),
  ]) {
    if (existsSync(candidate)) {
      return candidate
    }
  }
  return undefined
}

function isUncaughtRuntimeError(record: HostLogRecord): boolean {
  const level = typeof record.level === 'string' ? record.level.toLowerCase() : ''
  const isErrorLevel = level === 'error' || level === 'fatal' || (typeof record.level === 'number' && record.level >= 50)
  if (!isErrorLevel) {
    return false
  }
  const text = `${record.event ?? ''} ${record.msg ?? ''} ${record.message ?? ''} ${JSON.stringify(record.err ?? record.error ?? '')}`
  return /uncaught|unhandled|TypeError|ReferenceError|SyntaxError|RangeError|ERR_CONNECTION_REFUSED|fatal/i.test(text)
}

function collectHostLogErrors(logPath: string): string[] {
  const content = readFileSync(logPath, 'utf8')
  const errors: string[] = []
  for (const [index, rawLine] of content.split(/\r?\n/).entries()) {
    const line = rawLine.trim()
    if (!line) {
      continue
    }
    try {
      const parsed = JSON.parse(line) as HostLogRecord
      if (isUncaughtRuntimeError(parsed)) {
        errors.push(`line ${index + 1}: ${line}`)
      }
    } catch {
      // Ignore partial/non-JSON trailing lines written concurrently.
    }
  }
  return errors
}

function extractPluginRoutes(plugins: StudioRegistryPlugin[]): string[] {
  const routes = new Set<string>()
  for (const plugin of plugins) {
    for (const entry of plugin.pages ?? []) {
      const candidate = entry.path ?? entry.route
      if (candidate && candidate.startsWith('/') && !/\/:[^/]+/.test(candidate)) {
        routes.add(candidate)
      }
    }
  }
  return [...routes]
}

async function signInViaBrowserIfSecured(page: Page): Promise<void> {
  if (accessMode !== 'secured') {
    return
  }
  const email = process.env.KB_STUDIO_ADMIN_EMAIL
  const password = process.env.KB_STUDIO_ADMIN_PASSWORD
  expect(email, 'KB_STUDIO_ADMIN_EMAIL is required in secured mode').toBeTruthy()
  expect(password, 'KB_STUDIO_ADMIN_PASSWORD is required in secured mode').toBeTruthy()

  await page.goto(`${gatewayBase}/`)
  await expect(page).toHaveURL(/\/login$/)
  await page.getByLabel('Email').fill(email!)
  await page.getByLabel('Password').fill(password!)
  await page.getByRole('button', { name: /sign in|log in/i }).click()
  await expect(page).not.toHaveURL(/\/login$/)
}

test('core Studio routes and enabled plugin widgets load cleanly at desktop and narrow viewports @S-393.4', async ({ page, request }) => {
  test.skip(!enabled, 'Enabled against a live local or secured Studio host when KB_STUDIO_S393_JOURNEY=1 or KB_STUDIO_FIRST_TIER_JOURNEY=1')
  test.setTimeout(180_000)

  const authOrServerErrors: string[] = []
  const refusedRequests: string[] = []
  const consoleErrors: string[] = []
  const pageErrors: string[] = []

  page.on('response', (response) => {
    const status = response.status()
    if (status === 401 || status >= 500) {
      authOrServerErrors.push(`HTTP ${status} ${response.request().method()} ${response.url()}`)
    }
  })

  page.on('requestfailed', (req) => {
    const reason = req.failure()?.errorText ?? ''
    if (reason.includes('ERR_CONNECTION_REFUSED')) {
      refusedRequests.push(`${req.method()} ${req.url()} (${reason})`)
    }
  })

  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const text = msg.text()
      if (text.includes('ERR_CONNECTION_REFUSED') || /\b(?:401|5\d\d)\b|Plugin unavailable/i.test(text)) {
        consoleErrors.push(text)
      }
    }
  })

  page.on('pageerror', (err) => {
    pageErrors.push(err.message)
  })

  if (accessMode === 'secured') {
    await signInViaBrowserIfSecured(page)
  } else {
    await openInstalledStudio(page, '/')
  }

  const registryPlugins = (await readStudioRegistry(request)) as StudioRegistryPlugin[]
  const pluginRoutes = extractPluginRoutes(registryPlugins)
  const routesToVisit = [...new Set<string>([...CORE_ROUTES, ...pluginRoutes])]

  const overflowFailures: string[] = []
  const pluginUnavailableFailures: string[] = []

  for (const viewport of VIEWPORTS) {
    await page.setViewportSize({ width: viewport.width, height: viewport.height })

    for (const route of routesToVisit) {
      await page.goto(`${gatewayBase}${route}`, { waitUntil: 'domcontentloaded' })
      // Allow non-streaming pages to settle without hanging on persistent SSE connections.
      await page.waitForLoadState('networkidle', { timeout: 5_000 }).catch(() => {})
      await expect(page.locator('body'), `${viewport.name} ${route} should render a body`).toBeVisible()

      const unavailableCount = await page.getByText('Plugin unavailable', { exact: false }).count()
      if (unavailableCount > 0) {
        pluginUnavailableFailures.push(`${viewport.name} ${route}: found ${unavailableCount} "Plugin unavailable" fallback card(s)`)
      }

      const overflow = await page.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }))
      if (overflow.scrollWidth > overflow.clientWidth) {
        overflowFailures.push(
          `${viewport.name} ${route}: horizontal overflow (${overflow.scrollWidth}px > ${overflow.clientWidth}px)`,
        )
      }
    }
  }

  expect(authOrServerErrors, `Unexpected HTTP 401/5xx responses:\n${authOrServerErrors.join('\n')}`).toEqual([])
  expect(refusedRequests, `Connection refused failures:\n${refusedRequests.join('\n')}`).toEqual([])
  expect(pluginUnavailableFailures, `Plugin unavailable fallback cards:\n${pluginUnavailableFailures.join('\n')}`).toEqual([])
  expect(overflowFailures, `Horizontal overflow detected:\n${overflowFailures.join('\n')}`).toEqual([])
  expect(pageErrors, `Uncaught page errors:\n${pageErrors.join('\n')}`).toEqual([])
  expect(consoleErrors, `Critical console errors:\n${consoleErrors.join('\n')}`).toEqual([])

  const hostLogPath = resolveHostLogPath()
  if (process.env.KB_HOST_LOG_PATH) {
    expect(existsSync(process.env.KB_HOST_LOG_PATH), `KB_HOST_LOG_PATH must exist: ${process.env.KB_HOST_LOG_PATH}`).toBe(true)
  }
  if (hostLogPath && existsSync(hostLogPath)) {
    const hostErrors = collectHostLogErrors(hostLogPath)
    expect(hostErrors, `Uncaught runtime error records in ${hostLogPath}:\n${hostErrors.join('\n')}`).toEqual([])
  }
})
