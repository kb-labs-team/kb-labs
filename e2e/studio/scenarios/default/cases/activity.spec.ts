import { test, expect, type Page } from '@playwright/test'

const gateway = (process.env.GATEWAY_URL ?? 'http://127.0.0.1:3020').replace(/\/+$/, '')
const enabled = process.env.KB_STUDIO_FIRST_TIER_JOURNEY === '1' &&
  process.env.KB_STUDIO_EMPTY_PROJECT_PHASE !== '1' && (process.env.KB_ACCESS_MODE ?? 'local') === 'local'

const stamp = '2026-12-15T10:00:00Z'
const base = { schemaVersion: 1, source: 'test-publisher', updatedAt: stamp, startedAt: stamp, version: 1, references: [] }
const campaign = { ...base, recordType: 'activity', id: 'campaign', rootId: 'campaign', title: 'Telegram campaign', status: 'failed',
  endedAt: stamp, outcome: 'failed', summary: '12 failed deliveries',
  references: [{ entityRef: { kind: 'report', id: 'report-1' }, label: 'Delivery report' }] }
const event = { recordType: 'event', id: 'event-1', schemaVersion: 1, source: 'scheduler', type: 'schedule.changed',
  occurredAt: stamp, summary: 'Cron schedule changed', references: [] }
const parent = { ...base, recordType: 'activity', id: 'parent', rootId: 'parent', title: 'Process campaign', status: 'running', references: [{ entityRef: { kind: 'workflow-step', id: 'step-1' }, label: 'Workflow step' }] }
const children = Array.from({ length: 10 }, (_, i) => ({ ...base, recordType: 'activity', id: 'child-' + i,
  rootId: 'parent', parentId: 'parent', title: 'Delivery task ' + i, status: 'running',
  references: i === 3 ? [{ entityRef: { kind: 'session', id: 'session-1' }, label: 'Session' }] : [],
  progress: { completed: i, message: 'Delivering' } }))
const request = { recordType: 'interaction', id: 'request-1', schemaVersion: 1, activityId: 'parent',
  owner: 'test-publisher', kind: 'choice', prompt: 'Approve campaign?', inputSchema: {}, choices: ['Approve', 'Reject'],
  status: 'open', version: 1, expiresAt: '2027-01-01T00:00:00Z' }
const formRequest = { ...request, id: 'request-form', kind: 'form', prompt: 'Enter delivery details',
  inputSchema: { type: 'object', properties: { reason: { type: 'string', title: 'Reason' }, action: { type: 'string', title: 'Action', enum: ['approve', 'reject'] } }, required: ['reason', 'action'] } }
const ackRequest = { ...request, id: 'request-ack', kind: 'acknowledgement', prompt: 'Confirm review', inputSchema: { type: 'boolean' } }

async function openActivity(page: Page, agent = false) {
  const state = { changed: false, removed: false, unsafeReference: false, external: false, read: false, failed: false, multi: false,
    controls: false, subscribed: false, noticeMode: false, notified: false, ownerStatus: 'running',
    resolved: [] as string[], answers: [] as unknown[], commands: [] as unknown[] }
  await page.addInitScript(() => localStorage.setItem('kb-studio-active-project', 'project-a'))
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url())
    if (url.pathname === '/api/auth/me') {
      return route.fulfill({ json: { ok: true, data: { userId: 'test-user', email: 'test@example.test', tenantId: 'test-tenant' } } })
    }
    if (url.pathname === '/api/auth/permissions') {
      return route.fulfill({ json: { ok: true, data: { permissions: [] } } })
    }
    if (url.pathname === '/api/v1/projects') {
      return route.fulfill({ json: { ok: true, data: ['a', 'b'].map(id => ({
        id: 'project-' + id, name: 'Project ' + id.toUpperCase(), status: 'active', declaration: 'present',
        pathExists: true, addedAt: stamp, lastUsedAt: null, path: '/workspace/' + id, stateDir: '/state/' + id,
        runtime: { state: 'ready', restarts: 0, keptRunningSchedules: 0 },
      })) } })
    }
    const match = url.pathname.match(/\/activity\/(activity\.[^/]+)$/)
    if (!match) { return route.continue() }
    const input = route.request().postDataJSON() as { view?: string; id?: string }
    const operation = match[1]
    let data: unknown = {}
    if (operation === 'activity.snapshot') {
      const records = input.view === 'live' ? [{ ...parent, status: state.ownerStatus }, ...children]
        : input.view === 'inbox' ? (state.multi ? [request, formRequest, ackRequest] : [request]).filter(item => !state.resolved.includes(item.id))
          : [event, campaign]
      data = { records: url.pathname.includes('project-b') ? [] : records, cursor: 'cursor-1' }
    } else if (operation === 'activity.children') {
      data = { records: children, count: children.length }
    } else if (agent && operation === 'activity.read' && input.id === 'parent') {
      data = { record: { ...parent, references: [{ label: 'Open agent session', entityRef: { kind: 'agent-session', id: 'chat-one' } }] }, actions: [] }
    } else if (operation === 'activity.read') {
      const record = [parent, campaign, event, request, formRequest, ackRequest, ...children].find(item => item.id === input.id)
      data = { ...(record?.id === 'parent' && state.ownerStatus === 'paused' ? { lastControl: { id: 'command-1', action: 'pause', status: 'acknowledged' } } : {}), record: record?.recordType === 'interaction' && state.resolved.includes(record.id) ? { ...record, status: 'accepted', version: 2 }
        : record && state.failed && ['parent', 'child-3'].includes(record.id) ? { ...record, status: 'failed' }
        : record && state.changed && record.id === 'child-3' ? { ...record, progress: { message: 'Delivery updated', completed: 4 } } : record?.id === 'parent' ? { ...record, status: state.ownerStatus } : record,
        actions: state.controls && record?.id === 'parent' ? [
          { action: state.ownerStatus === 'paused' ? 'resume' : 'pause', enabled: true },
          { action: 'cancel', enabled: true },
        ] : [], interactionAction: record && state.resolved.includes(record.id)
          ? { enabled: false, reason: 'Request has been resolved or expired.' } : { enabled: true } }
    } else if (operation === 'activity.changes') {
      data = { transitions: state.changed ? [{ sequence: 2, recordId: 'child-3' }] : [], cursor: 'cursor-1', more: false }
    } else if (operation === 'activity.interaction.answer') {
      const answer = route.request().postDataJSON() as { id: string; answer: unknown }
      state.answers.push(answer.answer)
      state.resolved.push(answer.id)
      data = { id: 'receipt-' + answer.id, status: 'pending' }
    } else if (operation === 'activity.control') {
      state.commands.push(route.request().postDataJSON())
      data = { id: 'command-1', status: 'pending' }
    } else if (operation === 'activity.subscribe' || operation === 'activity.unsubscribe') {
      state.subscribed = operation === 'activity.subscribe'
      data = { id: 'parent', subscribed: state.subscribed }
    } else if (operation === 'activity.subscriptions') {
      data = { records: state.subscribed ? [{ id: 'parent', subscribed: true }] : [] }
    } else if (operation === 'activity.notifications') {
      if (state.noticeMode && !state.notified) { return route.fulfill({ json: { ok: true, data: { records: [] } } }) }
      data = { records: [{ id: 'notice-1', activityId: 'parent', interactionId: 'request-1', type: 'interaction.opened', createdAt: stamp, ...(state.read ? { readAt: stamp } : {}) }] }
    } else if (operation === 'activity.notification.read') {
      state.read = true
      data = { id: 'notice-1', readAt: stamp }
    } else if (operation === 'activity.reference.resolve') {
      const ref = route.request().postDataJSON() as { reference: { label: string } }
      data = state.external ? { available: true, href: 'https://REPORTS.example.test:8443/folder/../report?item=one%20two#details' }
        : ref.reference.label === 'Open agent session'
        ? state.removed ? { available: false, reason: 'Session unavailable' } : { available: true, href: '/p/agent?session=chat-one' }
        : ref.reference.label === 'Workflow step' ? { available: true, href: '/p/workflows/runs/run-1?stepId=step-1' }
        : ref.reference.label === 'Session' ? { available: true, href: '/sessions/session-1' }
        : state.unsafeReference ? { available: true, href: 'https://user@example.test/reports/report-1' }
        : state.removed ? { available: false, reason: 'Report unavailable after publisher removal' } : { available: true, href: '/reports/report-1' }
    }
    return route.fulfill({ json: { ok: true, data } })
  })
  await page.route('**/sessions/session-1', route => route.fulfill({ contentType: 'text/html', body: '<h1>Session 1</h1>' }))
  await page.route('**/reports/report-1', route => route.fulfill({ contentType: 'text/html', body: '<h1>Delivery report</h1>' }))
  await page.goto(gateway + '/p/activity')
  await expect(page.getByRole('heading', { name: 'Activity', exact: true })).toBeVisible({ timeout: 20_000 })
  return state
}

test('Activity history shows standalone events and campaign outcomes @S-354.1', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey')
  await openActivity(page)
  await page.getByRole('tab', { name: 'History' }).click()
  await expect(page.getByText('Cron schedule changed', { exact: true })).toHaveCount(1)
  await page.getByRole('button', { name: /^Telegram campaign/ }).click()
  await expect(page.getByText('12 failed deliveries', { exact: true }).last()).toBeVisible()
  await expect(page.getByRole('button', { name: 'Delivery report' })).toBeVisible()
})

test('Activity live tree keeps selected child and unknown progress @S-354.2', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey')
  const state = await openActivity(page)
  await page.getByRole('tab', { name: 'Live' }).click()
  await page.getByRole('button', { name: 'Expand Process campaign' }).click()
  await expect(page.getByRole('button', { name: /^Delivery task 3/ })).toHaveCount(1)
  await page.getByRole('button', { name: /^Delivery task 3/ }).click()
  await expect(page.getByRole('heading', { name: 'Delivery task 3' })).toBeVisible()
  await expect(page.getByText('Delivering').last()).toBeVisible()
  await expect(page.getByText(/\d+%/)).toHaveCount(0)
  state.changed = true
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page.getByRole('heading', { name: 'Delivery task 3' })).toBeVisible()
  await expect(page.getByText('Delivery updated')).toBeVisible()
  if (process.env.KB_ACTIVITY_SCREENSHOT) { await page.screenshot({ path: process.env.KB_ACTIVITY_SCREENSHOT, fullPage: true }) }
  const last = page.getByRole('button', { name: /^Delivery task 9/ })
  await last.scrollIntoViewIfNeeded()
  await expect(last).toBeInViewport({ ratio: 1 })
  await last.click({ trial: true })
})

test('Activity inbox keeps unresolved request after returning @S-354.3', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey')
  await openActivity(page)
  await page.getByRole('tab', { name: 'For you' }).click()
  await page.getByRole('button', { name: /Approve campaign/ }).click()
  await expect(page.getByRole('heading', { name: 'Approve campaign?' })).toBeVisible()
  await page.getByRole('button', { name: 'Mark notification read' }).click()
  await page.getByRole('tab', { name: 'Live' }).click()
  await page.getByRole('tab', { name: 'For you' }).click()
  await expect(page.getByRole('button', { name: /Approve campaign/ })).toHaveCount(1)
})

test('Activity history retains filters and explains unavailable references @S-354.4', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey')
  const state = await openActivity(page)
  await page.getByRole('tab', { name: 'History' }).click()
  await page.getByRole('textbox', { name: 'Source' }).fill('test-publisher')
  await page.getByRole('button', { name: /^Telegram campaign/ }).click()
  await page.getByRole('button', { name: 'Delivery report' }).click()
  await expect(page.getByRole('heading', { name: 'Delivery report' })).toBeVisible()
  await page.goBack()
  state.unsafeReference = true
  await page.getByRole('tab', { name: 'History' }).click()
  await page.getByRole('button', { name: /^Telegram campaign/ }).click()
  await page.getByRole('button', { name: 'Delivery report' }).click()
  await expect(page.getByText('This reference is unavailable.')).toBeVisible()
  state.unsafeReference = false
  state.removed = true
  await page.getByRole('tab', { name: 'History' }).click()
  await page.getByRole('textbox', { name: 'Source' }).fill('test-publisher')
  await page.getByRole('button', { name: /^Telegram campaign/ }).click()
  await page.getByRole('button', { name: 'Delivery report' }).click()
  await expect(page.getByText(/unavailable/i).last()).toBeVisible()
  await expect(page.getByRole('textbox', { name: 'Source' })).toHaveValue('test-publisher')
})

test('Activity clears selection on project switch @S-354.5', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey')
  await openActivity(page)
  await page.getByRole('tab', { name: 'Live' }).click()
  await page.getByRole('button', { name: 'Expand Process campaign' }).click()
  await page.getByRole('button', { name: /^Delivery task 3/ }).click()
  await page.getByRole('button', { name: 'Active project: Project A' }).click()
  await page.getByText('Project B', { exact: true }).last().click()
  await expect(page.getByRole('heading', { name: 'Delivery task 3' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: /^Process campaign/ })).toHaveCount(0)
})

test('Workflow step opens its typed activity and session, with return after failure @S-354.7', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey')
  const state = await openActivity(page)
  await page.route('**/workflow/runs/run-1', async route => {
    const run = {
    id: 'run-1', name: 'Workflow fixture', version: '1', status: state.failed ? 'failed' : 'running', createdAt: stamp, queuedAt: stamp,
    trigger: { type: 'manual' }, jobs: [{ id: 'job-1', runId: 'run-1', jobName: 'Job', status: 'failed', steps: [
      { id: 'step-1', jobId: 'job-1', name: 'Owning step', status: state.failed ? 'failed' : 'waiting_child', queuedAt: stamp, activityId: 'parent' },
      { id: 'step-2', jobId: 'job-1', name: 'Unlinked step', status: 'failed', queuedAt: stamp, outputs: { activityId: 'child-3' } },
    ] }],
    }
    await route.fulfill({ json: { ok: true, data: { run } } })
  })
  await page.goto(gateway + '/p/workflows/runs/run-1?stepId=step-1')
  await expect(page.getByRole('dialog', { name: /Owning step/ })).toBeVisible()
  await page.getByRole('link', { name: 'Open activity' }).click()
  await expect(page.getByRole('heading', { name: 'Process campaign' })).toBeVisible()
  await page.getByRole('button', { name: 'Expand Process campaign' }).click()
  await page.getByRole('button', { name: /^Delivery task 3/ }).click()
  await page.getByRole('button', { name: 'Session' }).click()
  await expect(page.getByRole('heading', { name: 'Session 1' })).toBeVisible()
  await page.goBack()
  await expect(page.getByRole('heading', { name: 'Delivery task 3' })).toBeVisible()
  await page.getByRole('button', { name: 'Parent activity' }).click()
  await expect(page.getByRole('heading', { name: 'Process campaign' })).toBeVisible()
  state.failed = true
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Process campaign' })).toBeVisible()
  await expect(page.getByLabel('Activity details').getByText('failed', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Workflow step' }).click()
  await expect(page.getByRole('dialog', { name: /Owning step/ })).toBeVisible()
  await expect(page.getByRole('link', { name: 'Open activity' })).toHaveCount(1)
  await expect(page.getByRole('dialog', { name: /Unlinked step/ })).toHaveCount(0)
})

test('Activity accepts choice, form and acknowledgement with required input @S-358.3', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey')
  const state = await openActivity(page)
  state.multi = true
  await page.getByRole('button', { name: /^Approve campaign/ }).click()
  await page.getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(page.getByRole('button', { name: /^Approve campaign/ })).toHaveCount(0)
  const details = page.getByLabel('Activity details')
  await expect(details.getByText('accepted', { exact: true })).toBeVisible()
  await expect(details.getByText('open', { exact: true })).toHaveCount(0)
  await expect(details.getByText('Request has been resolved or expired.')).toHaveCount(0)
  await page.getByRole('button', { name: /^Enter delivery details/ }).click()
  await page.getByRole('button', { name: 'Submit answer' }).click()
  await expect(page.getByRole('alert')).toContainText('Required field: reason')
  await page.getByRole('textbox', { name: /Reason/ }).fill('Reviewed')
  await page.getByRole('combobox', { name: 'Action' }).click()
  await page.getByRole('combobox', { name: 'Action' }).press('Home')
  await page.getByRole('combobox', { name: 'Action' }).press('Enter')
  await page.getByRole('button', { name: 'Submit answer' }).click()
  await page.getByRole('button', { name: /^Confirm review/ }).click()
  await page.getByRole('button', { name: 'Acknowledge' }).click()
  await expect(page.getByText('No pending requests.')).toBeVisible()
  expect(state.answers).toEqual(['Approve', { reason: 'Reviewed', action: 'approve' }, true])
})

test('Activity controls stay pending until owner update and subscriptions follow requests @S-358.1 @S-358.4', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey')
  const state = await openActivity(page)
  state.controls = true
  state.noticeMode = true
  await page.getByRole('tab', { name: 'Live' }).click()
  await page.getByRole('button', { name: /^Process campaign/ }).click()
  await page.getByRole('button', { name: 'pause', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Waiting for the owner')
  await expect(page.getByLabel('Activity details').getByText('running', { exact: true })).toBeVisible()
  expect(state.commands).toHaveLength(1)
  await page.getByRole('button', { name: 'Subscribe', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Unsubscribe', exact: true })).toBeVisible()
  state.ownerStatus = 'paused'
  state.changed = true
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(page.getByRole('button', { name: 'resume', exact: true })).toBeVisible()
  await expect(page.getByLabel('Activity details').getByText('paused', { exact: true })).toBeVisible()
  await page.getByRole('tab', { name: 'For you' }).click()
  await expect(page.getByRole('button', { name: 'Mark notification read' })).toHaveCount(0)
  state.notified = true
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await page.getByRole('tab', { name: 'Live' }).click()
  await page.getByRole('tab', { name: 'For you' }).click()
  await expect(page.getByRole('button', { name: 'Mark notification read' })).toBeVisible()
  await page.getByRole('button', { name: 'Mark notification read' }).click()
  await expect(page.getByRole('button', { name: /^Approve campaign/ })).toBeVisible()
})

test('Activity links a pending and answered request to its project chat @S-369.14', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey')
  const state = await openActivity(page, true)
  await page.route('**/p/agent?session=chat-one', route => route.fulfill({ contentType: 'text/html', body: '<h1>Original chat</h1>' }))
  await page.getByRole('button', { name: /^Notifications,/ }).click()
  await page.getByRole('region', { name: 'Pending requests' }).getByRole('button', { name: 'Open in context' }).click()
  await expect(page).toHaveURL(gateway + '/p/agent?session=chat-one')
  state.resolved.push('request-1')
  await page.goto(gateway + '/p/activity')
  await page.getByRole('button', { name: /interaction.opened/ }).click()
  const details = page.getByRole('complementary', { name: 'Activity details' })
  await expect(details.getByRole('button', { name: 'Approve', exact: true })).toHaveCount(0)
  state.removed = true
  await details.getByRole('button', { name: 'Open agent session' }).click()
  await expect(details.getByText('Session unavailable')).toBeVisible()
  state.removed = false
  await details.getByRole('button', { name: 'Open agent session' }).click()
  await expect(page).toHaveURL(gateway + '/p/agent?session=chat-one')
})

test('Activity confirms the exact external destination from the bell and inspector @S-354.8', async ({ page }) => {
  test.skip(!enabled, 'Requires the local Studio journey')
  const state = await openActivity(page)
  state.external = true
  const target = 'https://reports.example.test:8443/report?item=one%20two#details'
  const visits: string[] = []
  await page.route('https://reports.example.test:8443/**', route => {
    visits.push(route.request().url())
    return route.fulfill({ contentType: 'text/html', body: '<h1>Report</h1>' })
  })
  const bell = page.getByRole('button', { name: /^Notifications,/ })
  await bell.click()
  await page.getByRole('button', { name: 'Open in context' }).click()
  const dialog = page.getByRole('dialog', { name: 'Open external link?' })
  await expect(dialog.getByText('reports.example.test:8443', { exact: true })).toBeVisible()
  await expect(dialog.getByText(target, { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(dialog).toBeHidden()
  await bell.click()
  await page.getByRole('link', { name: 'Review in Activity' }).click()
  await expect(page).toHaveURL(/\/p\/activity\?record=request-1$/)
  const link = page.getByRole('button', { name: 'Workflow step' })
  await link.click()
  await expect(dialog.getByRole('button', { name: 'Cancel' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await link.click()
  await expect(dialog.getByText(target, { exact: true })).toBeVisible()
  expect(visits).toEqual([])
  await dialog.getByRole('button', { name: 'Open external link' }).click()
  await expect(page).toHaveURL(target)
  expect(visits).toHaveLength(1)
})
