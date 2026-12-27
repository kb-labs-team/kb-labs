import { test, expect, type Page } from '@playwright/test'
import { GATEWAY } from '@kb-labs/e2e-shared/urls.js'
import { unwrapGatewaySuccess } from '@kb-labs/e2e-shared/auth.js'
import { buildStudioMutationHeaders } from '@kb-labs/e2e-shared/studio-guards.js'

const gatewayBase = GATEWAY.replace(/\/+$/, '')
const enabled =
  process.env.KB_STUDIO_FRESH_HOST_JOURNEY === '1' ||
  process.env.KB_STUDIO_S421_JOURNEY === '1'
const secured = process.env.KB_ACCESS_MODE === 'secured'

async function signInIfSecured(page: Page) {
  if (!secured) {
    return
  }
  const adminEmail = process.env.KB_STUDIO_ADMIN_EMAIL
  const adminPassword = process.env.KB_STUDIO_ADMIN_PASSWORD
  expect(adminEmail).toBeTruthy()
  expect(adminPassword).toBeTruthy()
  await page.goto(`${gatewayBase}/`)
  await expect(page).toHaveURL(/\/login$/)
  await page.getByLabel('Email').fill(adminEmail!)
  await page.getByLabel('Password').fill(adminPassword!)
  await page.getByRole('button', { name: /sign in|log in/i }).click()
  await expect(page).toHaveURL(`${gatewayBase}/`)
}

test('admin inspects execution nodes, onboarding prompt, CSP, and correlated node logs @S-421.1 @S-421.4 @S-425.3', async ({ page }) => {
  test.skip(!enabled, 'Enabled only against a running installed Studio host')

  await signInIfSecured(page)

  // Enroll a disposable execution node and emit a closed-schema lifecycle log against the live Gateway.
  const mutationHeaders = await buildStudioMutationHeaders(page, gatewayBase)
  const enrollRes = await page.request.post(`${gatewayBase}/hosts/enrollments`, {
    headers: mutationHeaders,
    data: {},
  })
  expect(enrollRes.status()).toBe(201)
  const enrollPayload = unwrapGatewaySuccess<{ token?: string; namespaceId?: string }>(await enrollRes.json())
  const enrollToken = enrollPayload.token
  const namespaceId = enrollPayload.namespaceId ?? 'local'
  expect(enrollToken).toMatch(/^kbl_enroll_/)

  const nodeName = `studio-e2e-node-${Date.now()}`
  const regRes = await page.request.post(`${gatewayBase}/hosts/register`, {
    headers: { Authorization: `Bearer ${enrollToken}` },
    data: {
      name: nodeName,
      namespaceId,
      capabilities: ['execution'],
      workspacePaths: ['/srv/e2e/workspaces'],
    },
  })
  expect(regRes.status()).toBe(201)
  const regPayload = unwrapGatewaySuccess<{ hostId: string; machineToken: string }>(await regRes.json())
  expect(regPayload.hostId).toBeTruthy()

  await page.request.post(`${gatewayBase}/hosts/${encodeURIComponent(regPayload.hostId)}/logs`, {
    headers: { Authorization: `Bearer ${regPayload.machineToken}` },
    data: {
      entries: [
        {
          kind: 'lifecycle',
          clientEventId: `studio_e2e_lc_${Date.now()}`,
          timestamp: Date.now(),
          level: 'info',
          eventCode: 'host-agent.connected',
          params: { connected: true },
        },
      ],
    },
  })

  try {
    const response = await page.goto(`${gatewayBase}/admin/platform/nodes`)
    expect(response?.status()).toBe(200)
    const csp = response?.headers()['content-security-policy'] ?? ''
    expect(csp).toContain("default-src 'self'")
    expect(csp).not.toContain('unsafe-eval')

    // Zero iframe[sandbox] wrappers for platform UI.
    await expect(page.locator('iframe[sandbox]')).toHaveCount(0)

    // Sidebar item label renders cleanly without ellipsis truncation.
    const nodesNav = page.getByRole('menuitem', { name: /^(Nodes|Ноды)$/i })
    await expect(nodesNav).toBeVisible()

    // Enrolled node row appears in the table.
    const nodeRow = page.getByRole('row').filter({ hasText: nodeName })
    await expect(nodeRow).toBeVisible()

    // Onboarding drawer exposes $KB_ENROLL_TOKEN reference without leaking raw enrollment token.
    await page.getByRole('button', { name: /Connect node|Подключить ноду/i }).click()
    await expect(page.getByText(/\$KB_ENROLL_TOKEN/)).toBeVisible()
    const bodyText = await page.locator('body').innerText()
    expect(bodyText).not.toContain(enrollToken!)
    expect(bodyText).not.toContain(regPayload.machineToken)
    await page.keyboard.press('Escape')

    // Open node logs drawer and verify origin tabs (and log row text when log reader is mounted).
    const logsProbe = await page.request.get(`${gatewayBase}/hosts/${encodeURIComponent(regPayload.hostId)}/logs?limit=20`)
    await nodeRow.getByRole('button', { name: /^(Logs|Логи)$/i }).click()
    await expect(page.getByRole('button', { name: /^(All sources|Все источники)$/i })).toBeVisible()
    await expect(page.getByRole('button', { name: /^(Agent|Агент)$/i })).toBeVisible()
    await expect(page.getByRole('button', { name: /^(Gateway|Шлюз)$/i })).toBeVisible()
    if (logsProbe.status() === 200) {
      await expect(page.getByText(/Host agent connected to Gateway/i)).toBeVisible()
    }
  } finally {
    await page.request.delete(`${gatewayBase}/hosts/${encodeURIComponent(regPayload.hostId)}`, {
      headers: await buildStudioMutationHeaders(page, gatewayBase, { json: false }),
    })
  }
})
