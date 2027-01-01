import { randomUUID } from 'node:crypto'
import { test, expect, type Page, type Response } from '@playwright/test'
import { GATEWAY } from '@kb-labs/e2e-shared/urls.js'
import { buildStudioMutationHeaders } from '@kb-labs/e2e-shared/studio-guards.js'
import { projectServicePath } from '@kb-labs/plugin-contracts/project-service-path'
import { connectToInstalledStudio, openInstalledStudio } from '../../installed-studio'

type ActivityEnvelope<T> = {
  ok?: boolean
  data?: T
  error?: { code?: string; message?: string }
}

type ActivityReference =
  | { label: string; entityRef: { kind: string; id: string } }
  | { label: string; artifactId: string }

type ActivityProgress = {
  message?: string
  completed?: number
  total?: number
  unit?: string
}

type ActivityAction = 'pause' | 'resume' | 'cancel' | 'retry'

type ActivityRecord = {
  recordType: 'activity'
  id: string
  parentId?: string
  source: string
  title: string
  status: 'queued' | 'running' | 'paused' | 'waiting' | 'completed' | 'failed' | 'cancelled'
  version: number
  summary?: string
  outcome?: string
  progress?: ActivityProgress
  references: ActivityReference[]
  supportedActions: ActivityAction[]
}

type ActivityInteraction = {
  recordType: 'interaction'
  id: string
  activityId: string
  kind: 'choice' | 'form' | 'text' | 'acknowledgement'
  prompt: string
  status: 'open' | 'accepted' | 'expired'
  version: number
}

type ActivityReceipt = {
  id: string
  activityId: string
  interactionId?: string
  action?: ActivityAction
  status: 'pending' | 'delivered' | 'uncertain' | 'rejected' | 'acknowledged'
  version: number
  answer?: unknown
}

type ActivityNotification = {
  id: string
  activityId: string
  interactionId?: string
  type: string
  createdAt: string
  readAt?: string
}

type ActivityReadResponse = {
  record: ActivityRecord | ActivityInteraction | { recordType: 'event'; id: string; summary: string }
  actions: Array<{ action: ActivityAction; enabled: boolean; reason?: string }>
  lastControl?: ActivityReceipt
}

type ActivityResolveResponse = {
  available: boolean
  reference: ActivityReference
  href?: string
  reason?: string
}

function nextMarker(prefix = 'e2e-act'): string {
  return `${prefix}-${Date.now()}-${randomUUID().slice(0, 8)}`
}

function snapshot(response: Response, id: string, view: string) {
  return response.request().method() === 'POST'
    && new URL(response.url()).pathname === projectServicePath(id, 'rest', 'activity/activity.snapshot')
    && response.request().postDataJSON().view === view
}

function isActivityOp(response: Response, id: string, operation: string) {
  return response.request().method() === 'POST'
    && new URL(response.url()).pathname === projectServicePath(id, 'rest', `activity/${operation}`)
}

async function postActivityRaw(
  page: Page,
  id: string,
  operation: string,
  data: Record<string, unknown>,
) {
  const headers = await buildStudioMutationHeaders(page, GATEWAY)
  const url = `${GATEWAY.replace(/\/+$/, '')}${projectServicePath(id, 'rest', `activity/${operation}`)}`
  return page.request.post(url, { headers, data })
}

async function callActivity<T>(
  page: Page,
  id: string,
  operation: string,
  data: Record<string, unknown>,
): Promise<T> {
  const response = await postActivityRaw(page, id, operation, data)
  const body = await response.json() as ActivityEnvelope<T>
  expect(
    response.status(),
    `POST activity/${operation} must succeed (got ${response.status()}: ${JSON.stringify(body)})`,
  ).toBe(200)
  expect(body.ok, `activity/${operation} must return ok: true`).toBe(true)
  return body.data as T
}

async function createActivity(
  page: Page,
  id: string,
  input: {
    source: string
    title: string
    parentId?: string
    actions?: ActivityAction[]
    references?: ActivityReference[]
  },
  trackedIds?: string[],
): Promise<ActivityRecord> {
  const record = await callActivity<ActivityRecord>(page, id, 'activity.create', {
    requestKey: randomUUID(),
    ...input,
  })
  trackedIds?.push(record.id)
  return record
}

async function updateActivity(
  page: Page,
  id: string,
  activityId: string,
  expectedVersion: number,
  patch: {
    status?: ActivityRecord['status']
    progress?: ActivityProgress
    summary?: string
    outcome?: string
    references?: ActivityReference[]
    actions?: ActivityAction[]
    title?: string
  },
): Promise<ActivityRecord> {
  return callActivity<ActivityRecord>(page, id, 'activity.update', {
    requestKey: randomUUID(),
    id: activityId,
    expectedVersion,
    patch,
  })
}

async function openInteraction(
  page: Page,
  id: string,
  input: {
    activityId: string
    kind: ActivityInteraction['kind']
    prompt: string
    inputSchema?: Record<string, unknown>
    choices?: unknown[]
  },
): Promise<ActivityInteraction> {
  return callActivity<ActivityInteraction>(page, id, 'activity.interaction.open', {
    requestKey: randomUUID(),
    inputSchema: {},
    ...input,
  })
}

async function readActivity(page: Page, id: string, recordId: string): Promise<ActivityReadResponse> {
  return callActivity<ActivityReadResponse>(page, id, 'activity.read', { id: recordId })
}

async function finishActivities(page: Page, id: string, activityIds: string[]): Promise<void> {
  for (const activityId of [...activityIds].reverse()) {
    try {
      const current = await readActivity(page, id, activityId)
      if (current.record.recordType !== 'activity') continue
      if (['completed', 'failed', 'cancelled'].includes(current.record.status)) continue
      await updateActivity(page, id, activityId, current.record.version, { status: 'cancelled' })
    } catch {
      // Best-effort cleanup of disposable test activities.
    }
  }
}

async function prepareStudioProject(page: Page, id: string): Promise<void> {
  await connectToInstalledStudio(page.request)
  await page.addInitScript(activeId => localStorage.setItem('kb-studio-active-project', activeId), id)
}

const projectId = process.env.KB_STUDIO_PROJECT_ID

test('Activity history reads and renders from the live project service @S-354.1', async ({ page }) => {
  test.skip(!projectId, 'Requires a registered Studio project')
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId!)
  const responsePromise = page.waitForResponse(response => snapshot(response, projectId!, 'history'))
  await openInstalledStudio(page, '/p/activity')
  await page.getByRole('tab', { name: 'History' }).click()
  const response = await responsePromise
  expect(response.status()).toBe(200)
  const envelope = await response.json() as { data?: { records?: Array<{ recordType: string; id: string; parentId?: string; summary?: string; title?: string }> } }
  const records = envelope.data?.records
  expect(Array.isArray(records)).toBe(true)
  await expect(page.getByRole('heading', { name: 'Activity', exact: true })).toBeVisible()
  if (records!.length === 0) {
    await expect(page.getByText('No activity to show.', { exact: true })).toBeVisible()
  } else {
    const first = records!.find(item => !item.parentId || !records!.some(parent => parent.id === item.parentId))!
    const visibleLabel = first.recordType === 'activity' ? first.title : first.summary
    expect(visibleLabel).toBeTruthy()
    const history = page.getByLabel('Activity history', { exact: true })
    await history.getByText(visibleLabel!, { exact: true }).first().click()
    await expect(page.getByRole('heading', { name: visibleLabel!, exact: true })).toBeVisible()
  }
})

test('Activity loads the selected project after switching scope @S-354.5', async ({ page }) => {
  const otherId = process.env.KB_STUDIO_PROJECT_B_ID
  const otherName = process.env.KB_STUDIO_PROJECT_B_NAME
  test.skip(!projectId || !otherId || !otherName, 'Requires two registered Studio projects')
  await page.addInitScript(id => localStorage.setItem('kb-studio-active-project', id), projectId!)
  await openInstalledStudio(page, '/p/activity')
  await page.getByRole('tab', { name: 'History' }).click()
  await page.getByRole('button', { name: /Active project:/ }).click()
  const next = page.waitForResponse(response => snapshot(response, otherId!, 'history'))
  await page.getByRole('menuitem', { name: otherName!, exact: true }).click()
  expect((await next).status()).toBe(200)
  await expect(page.getByRole('button', { name: 'Active project: ' + otherName })).toBeVisible()
  await expect(page.getByLabel('Activity history', { exact: true })).toBeVisible()
  await expect(page.getByLabel('Activity details')).toHaveCount(0)
})

test('Live expands ten children, omits unknown percentage, and keeps inspector pinned on updates @S-354.2', async ({ page }) => {
  test.skip(!projectId, 'Requires a registered Studio project')
  test.setTimeout(90_000)
  const marker = nextMarker('s354-2')
  const createdIds: string[] = []
  await prepareStudioProject(page, projectId!)

  try {
    const parent = await createActivity(page, projectId!, {
      source: marker,
      title: `Batch parent ${marker}`,
    }, createdIds)

    const children: ActivityRecord[] = []
    for (let index = 1; index <= 10; index++) {
      const child = await createActivity(page, projectId!, {
        source: marker,
        title: `Child task ${index} ${marker}`,
        parentId: parent.id,
      }, createdIds)
      const progress = index === 1
        ? { completed: 3, message: `Unknown total ${marker}` }
        : { completed: index, total: 10, message: `Initial step ${index} ${marker}` }
      const updated = await updateActivity(page, projectId!, child.id, child.version, { progress })
      children.push(updated)
    }

    await openInstalledStudio(page, '/p/activity')
    await page.getByRole('tab', { name: 'Live' }).click()

    const expandButton = page.getByRole('button', { name: `Expand ${parent.title}`, exact: true })
    await expect(expandButton).toBeVisible({ timeout: 20_000 })
    await expandButton.click()

    const liveTree = page.getByLabel('Live activity', { exact: true })
    await expect(liveTree.getByText('10 children', { exact: false })).toBeVisible({ timeout: 20_000 })

    for (const child of children) {
      await expect(liveTree.getByRole('button', { name: new RegExp(`^Child task \\d+ ${marker}`) }).filter({ hasText: child.title })).toBeVisible()
    }

    const firstChild = children[0]!
    const firstChildButton = liveTree.getByRole('button', { name: new RegExp(`^${firstChild.title}`) })
    await expect(firstChildButton).toContainText(`Unknown total ${marker}`)
    await expect(firstChildButton).not.toContainText(/\d+%/)
    await firstChildButton.click()

    const inspector = page.getByLabel('Activity details', { exact: true })
    await expect(inspector.getByRole('heading', { name: firstChild.title, exact: true })).toBeVisible()
    await expect(inspector).toContainText(`Unknown total ${marker}`)
    await expect(inspector).toContainText('3 completed')
    await expect(inspector.getByRole('progressbar')).toHaveCount(0)
    await expect(inspector).not.toContainText(/\d+%/)

    const sibling = children[1]!
    const updatedMessage = `Sibling tick ${marker}`
    await updateActivity(page, projectId!, sibling.id, sibling.version, {
      progress: { completed: 8, total: 10, message: updatedMessage },
    })

    const siblingButton = liveTree.getByRole('button', { name: new RegExp(`^${sibling.title}`) })
    await expect(siblingButton).toContainText(updatedMessage, { timeout: 25_000 })
    await expect(inspector.getByRole('heading', { name: firstChild.title, exact: true })).toBeVisible()
  } finally {
    await finishActivities(page, projectId!, createdIds)
  }
})

test('Marking an inbox notification read leaves the pending request and work unchanged @S-354.3', async ({ page }) => {
  test.skip(!projectId, 'Requires a registered Studio project')
  test.setTimeout(60_000)
  const marker = nextMarker('s354-3')
  const createdIds: string[] = []
  await prepareStudioProject(page, projectId!)

  try {
    const activity = await createActivity(page, projectId!, {
      source: marker,
      title: `Approval host ${marker}`,
    }, createdIds)
    await callActivity(page, projectId!, 'activity.subscribe', {
      id: activity.id,
      requestKey: randomUUID(),
    })
    const interaction = await openInteraction(page, projectId!, {
      activityId: activity.id,
      kind: 'choice',
      prompt: `Approve release ${marker}?`,
      choices: ['Approve', 'Reject'],
    })

    const notificationsPromise = page.waitForResponse(response => isActivityOp(response, projectId!, 'activity.notifications'))
    await openInstalledStudio(page, '/p/activity')
    await page.getByRole('tab', { name: 'For you' }).click()
    const notificationsResponse = await notificationsPromise
    expect(notificationsResponse.status()).toBe(200)
    const notificationsEnvelope = await notificationsResponse.json() as ActivityEnvelope<{ records: ActivityNotification[] }>
    const unread = (notificationsEnvelope.data?.records ?? []).filter(entry => !entry.readAt)
    const targetIndex = unread.findIndex(entry => entry.interactionId === interaction.id)
    expect(targetIndex, 'Subscribing before opening a request must produce one unread notification').toBeGreaterThanOrEqual(0)

    const requestsList = page.getByLabel('Requests', { exact: true })
    const requestRow = requestsList.getByRole('button', { name: new RegExp(`^Approve release ${marker}\\?`) })
    await expect(requestRow).toHaveCount(1)
    await requestRow.click()

    const inspector = page.getByLabel('Activity details', { exact: true })
    await expect(inspector.getByRole('heading', { name: interaction.prompt, exact: true })).toBeVisible()

    const markReadPromise = page.waitForResponse(response => isActivityOp(response, projectId!, 'activity.notification.read'))
    await page.getByRole('button', { name: 'Mark notification read', exact: true }).nth(targetIndex).click()
    const markReadResponse = await markReadPromise
    expect(markReadResponse.status()).toBe(200)
    const marked = (await markReadResponse.json() as ActivityEnvelope<ActivityNotification>).data
    expect(marked?.id).toBe(unread[targetIndex]!.id)
    expect(marked?.readAt).toBeTruthy()

    await page.getByRole('tab', { name: 'Live' }).click()
    await page.getByRole('tab', { name: 'For you' }).click()
    await expect(requestsList.getByRole('button', { name: new RegExp(`^Approve release ${marker}\\?`) })).toHaveCount(1)

    const refreshedInteraction = await readActivity(page, projectId!, interaction.id)
    expect(refreshedInteraction.record.recordType).toBe('interaction')
    expect((refreshedInteraction.record as ActivityInteraction).status).toBe('open')

    const refreshedActivity = await readActivity(page, projectId!, activity.id)
    expect(refreshedActivity.record.recordType).toBe('activity')
    expect((refreshedActivity.record as ActivityRecord).status).toBe('running')
  } finally {
    await finishActivities(page, projectId!, createdIds)
  }
})

test('History filters persist across report navigation and unavailable references explain why @S-354.4', async ({ page }) => {
  test.skip(!projectId, 'Requires a registered Studio project')
  test.setTimeout(60_000)
  const marker = nextMarker('s354-4')
  const campaignSource = `campaign-${marker}`
  const otherSource = `other-${marker}`
  const createdIds: string[] = []
  await prepareStudioProject(page, projectId!)

  try {
    const report = await createActivity(page, projectId!, {
      source: otherSource,
      title: `Campaign report ${marker}`,
    }, createdIds)
    await updateActivity(page, projectId!, report.id, report.version, {
      status: 'completed',
      outcome: 'completed',
      summary: `Report payload ${marker}`,
    })

    const campaign = await createActivity(page, projectId!, {
      source: campaignSource,
      title: `Telegram campaign ${marker}`,
      references: [
        { label: `Open report ${marker}`, entityRef: { kind: 'activity', id: report.id } },
        { label: `Removed report ${marker}`, entityRef: { kind: 'unavailable-report', id: `missing-${marker}` } },
      ],
    }, createdIds)
    await updateActivity(page, projectId!, campaign.id, campaign.version, {
      status: 'failed',
      outcome: 'failed',
      summary: `12 failed deliveries ${marker}`,
    })

    await openInstalledStudio(page, '/p/activity')
    await page.getByRole('tab', { name: 'History' }).click()

    await page.getByRole('textbox', { name: 'Source' }).fill(campaignSource)
    await page.getByRole('combobox', { name: 'Time range' }).click()
    await page.getByRole('option', { name: 'Last 24 hours', exact: true }).click()
    await page.getByRole('combobox', { name: 'Outcome' }).click()
    await page.getByRole('option', { name: 'failed', exact: true }).click()

    await expect(page).toHaveURL(new RegExp(`source=${encodeURIComponent(campaignSource)}`))
    await expect(page).toHaveURL(/time=24/)
    await expect(page).toHaveURL(/outcome=failed/)

    const history = page.getByLabel('Activity history', { exact: true })
    const campaignRow = history.getByRole('button', { name: new RegExp(`^${campaign.title}`) })
    await expect(campaignRow).toHaveCount(1)
    await expect(history.getByText(report.title, { exact: true })).toHaveCount(0)

    await campaignRow.click()
    const inspector = page.getByLabel('Activity details', { exact: true })
    await expect(inspector).toContainText(`12 failed deliveries ${marker}`)

    await inspector.getByRole('button', { name: `Open report ${marker}`, exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`activityId=${encodeURIComponent(report.id)}`))
    await expect(inspector.getByRole('heading', { name: report.title, exact: true })).toBeVisible()
    await expect(inspector).toContainText(`Report payload ${marker}`)

    await page.goBack()
    await expect(page).toHaveURL(new RegExp(`source=${encodeURIComponent(campaignSource)}`))
    await expect(page).toHaveURL(/time=24/)
    await expect(page).toHaveURL(/outcome=failed/)
    await expect(page.getByRole('textbox', { name: 'Source' })).toHaveValue(campaignSource)

    await history.getByRole('button', { name: new RegExp(`^${campaign.title}`) }).click()
    const urlBeforeUnavailable = page.url()
    await inspector.getByRole('button', { name: `Removed report ${marker}`, exact: true }).click()
    await expect(inspector.getByRole('status')).toContainText('No authorized reference handler is available.')
    expect(page.url()).toBe(urlBeforeUnavailable)
  } finally {
    await finishActivities(page, projectId!, createdIds)
  }
})

test('Child activity links resolve, return to parent, ignore arbitrary text, and survive reload after failure @S-354.7', async ({ page }) => {
  test.skip(!projectId, 'Requires a registered Studio project')
  test.setTimeout(60_000)
  const marker = nextMarker('s354-7')
  const createdIds: string[] = []
  await prepareStudioProject(page, projectId!)

  try {
    const target = await createActivity(page, projectId!, {
      source: marker,
      title: `Session target ${marker}`,
    }, createdIds)
    const parent = await createActivity(page, projectId!, {
      source: marker,
      title: `Workflow step ${marker}`,
      actions: ['pause', 'resume', 'cancel'],
    }, createdIds)
    const child = await createActivity(page, projectId!, {
      source: marker,
      title: `Step child ${marker}`,
      parentId: parent.id,
      references: [
        { label: `Authorized target ${marker}`, entityRef: { kind: 'activity', id: target.id } },
      ],
    }, createdIds)
    const childWithText = await updateActivity(page, projectId!, child.id, child.version, {
      summary: `Plain output href=https://evil.example/${marker} sessionId=fake-${marker}`,
    })

    await openInstalledStudio(page, '/p/activity')
    await page.getByRole('tab', { name: 'Live' }).click()
    await page.getByRole('button', { name: `Expand ${parent.title}`, exact: true }).click()

    const liveTree = page.getByLabel('Live activity', { exact: true })
    const childRow = liveTree.getByRole('button', { name: new RegExp(`^${child.title}`) })
    await expect(childRow).toHaveCount(1)
    await childRow.click()

    const inspector = page.getByLabel('Activity details', { exact: true })
    await expect(inspector.getByRole('heading', { name: child.title, exact: true })).toBeVisible()
    await expect(inspector).toContainText(`https://evil.example/${marker}`)
    await expect(inspector.locator('a[href*="evil.example"]')).toHaveCount(0)

    await inspector.getByRole('button', { name: `Authorized target ${marker}`, exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`activityId=${encodeURIComponent(target.id)}`))
    await expect(inspector.getByRole('heading', { name: target.title, exact: true })).toBeVisible()

    await page.goBack()
    await expect(liveTree).toBeVisible()
    await page.getByRole('button', { name: `Expand ${parent.title}`, exact: true }).click()
    await liveTree.getByRole('button', { name: new RegExp(`^${child.title}`) }).click()
    await expect(inspector.getByRole('heading', { name: child.title, exact: true })).toBeVisible()
    await inspector.getByRole('button', { name: 'Parent activity', exact: true }).click()
    await expect(page).toHaveURL(new RegExp(`record=${encodeURIComponent(parent.id)}`))
    await expect(inspector.getByRole('heading', { name: parent.title, exact: true })).toBeVisible()

    const pausedParent = await updateActivity(page, projectId!, parent.id, parent.version, { status: 'paused' })
    await updateActivity(page, projectId!, childWithText.id, childWithText.version, {
      status: 'failed',
      outcome: 'failed',
    })
    await updateActivity(page, projectId!, pausedParent.id, pausedParent.version, {
      status: 'failed',
      outcome: 'failed',
    })

    await page.goto(`${GATEWAY.replace(/\/+$/, '')}/p/activity?record=${encodeURIComponent(child.id)}`)
    await expect(inspector.getByRole('heading', { name: child.title, exact: true })).toBeVisible()
    await expect(inspector).toContainText('failed')
    await expect(inspector.getByRole('button', { name: `Authorized target ${marker}`, exact: true })).toBeVisible()
    await inspector.getByRole('button', { name: 'Parent activity', exact: true }).click()
    await expect(inspector.getByRole('heading', { name: parent.title, exact: true })).toBeVisible()
    await expect(inspector).toContainText('failed')
  } finally {
    await finishActivities(page, projectId!, createdIds)
  }
})

test('Same-origin references open directly while unavailable and unsafe references never navigate @S-354.8', async ({ page }) => {
  test.skip(!projectId, 'Requires a registered Studio project')
  test.setTimeout(60_000)
  const marker = nextMarker('s354-8')
  const createdIds: string[] = []
  await prepareStudioProject(page, projectId!)

  try {
    const target = await createActivity(page, projectId!, {
      source: marker,
      title: `Safe target ${marker}`,
    }, createdIds)

    const authorizedRef: ActivityReference = {
      label: `Safe target ref ${marker}`,
      entityRef: { kind: 'activity', id: target.id },
    }
    const deniedRef: ActivityReference = {
      label: `Denied report ${marker}`,
      entityRef: { kind: 'report', id: `denied-${marker}` },
    }
    const credentialedRef: ActivityReference = {
      label: `Credentialed URL ${marker}`,
      entityRef: { kind: 'external', id: `https://user:pass@evil.example/${marker}` },
    }
    const unsafeSchemeRef: ActivityReference = {
      label: `Unsafe scheme ${marker}`,
      entityRef: { kind: 'javascript', id: `alert-${marker}` },
    }

    const authorizedResolved = await callActivity<ActivityResolveResponse>(page, projectId!, 'activity.reference.resolve', {
      reference: authorizedRef,
    })
    expect(authorizedResolved.available).toBe(true)
    expect(authorizedResolved.href).toBe(`/p/activity?activityId=${encodeURIComponent(target.id)}`)

    for (const badRef of [deniedRef, credentialedRef, unsafeSchemeRef]) {
      const resolved = await callActivity<ActivityResolveResponse>(page, projectId!, 'activity.reference.resolve', {
        reference: badRef,
      })
      expect(resolved.available, `${badRef.label} must not resolve`).toBe(false)
      expect(resolved.href, `${badRef.label} must not return href`).toBeUndefined()
    }

    const holder = await createActivity(page, projectId!, {
      source: marker,
      title: `Reference holder ${marker}`,
      references: [authorizedRef, deniedRef, credentialedRef, unsafeSchemeRef],
    }, createdIds)

    await openInstalledStudio(page, `/p/activity?record=${encodeURIComponent(holder.id)}`)
    const inspector = page.getByLabel('Activity details', { exact: true })
    await expect(inspector.getByRole('heading', { name: holder.title, exact: true })).toBeVisible()

    const stayedUrl = page.url()
    for (const badRef of [deniedRef, credentialedRef, unsafeSchemeRef]) {
      await inspector.getByRole('button', { name: badRef.label, exact: true }).click()
      await expect(inspector.getByRole('status')).toContainText('No authorized reference handler is available.')
      await expect(page.getByRole('dialog', { name: 'Open external link?' })).toHaveCount(0)
      expect(page.url()).toBe(stayedUrl)
    }

    await inspector.getByRole('button', { name: authorizedRef.label, exact: true }).click()
    await expect(page.getByRole('dialog', { name: 'Open external link?' })).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`activityId=${encodeURIComponent(target.id)}`))
    await expect(inspector.getByRole('heading', { name: target.title, exact: true })).toBeVisible()

    // Verify bell PendingRequests opens an authorized same-origin link directly.
    const bellActivity = await createActivity(page, projectId!, {
      source: marker,
      title: `Bell safe activity ${marker}`,
      references: [authorizedRef],
    }, createdIds)
    const bellInteraction = await openInteraction(page, projectId!, {
      activityId: bellActivity.id,
      kind: 'acknowledgement',
      prompt: `Bell safe prompt ${marker}`,
    })

    await page.getByRole('button', { name: /^Notifications,/ }).click()
    const pendingSection = page.getByLabel('Pending requests', { exact: true })
    await expect(pendingSection).toContainText(bellInteraction.prompt, { timeout: 15_000 })
    const safeCard = pendingSection.locator('div').filter({ hasText: bellInteraction.prompt }).first()
    await safeCard.getByRole('button', { name: 'Open in context', exact: true }).click()
    await expect(page.getByRole('dialog', { name: 'Open external link?' })).toHaveCount(0)
    await expect(page).toHaveURL(new RegExp(`activityId=${encodeURIComponent(target.id)}`))
  } finally {
    await finishActivities(page, projectId!, createdIds)
  }
})

test('Control commands stay pending until owner acknowledgement and reject unsupported actions @S-358.1', async ({ page }) => {
  test.skip(!projectId, 'Requires a registered Studio project')
  test.setTimeout(90_000)
  const marker = nextMarker('s358-1')
  const createdIds: string[] = []
  await prepareStudioProject(page, projectId!)

  try {
    const activity = await createActivity(page, projectId!, {
      source: marker,
      title: `Controlled work ${marker}`,
      actions: ['pause', 'resume', 'cancel'],
    }, createdIds)

    await openInstalledStudio(page, `/p/activity?record=${encodeURIComponent(activity.id)}`)
    const inspector = page.getByLabel('Activity details', { exact: true })
    await expect(inspector.getByRole('heading', { name: activity.title, exact: true })).toBeVisible()

    const pauseButton = inspector.getByRole('button', { name: 'Pause', exact: true })
    const resumeButton = inspector.getByRole('button', { name: 'Resume', exact: true })
    const cancelButton = inspector.getByRole('button', { name: 'Cancel', exact: true })
    await expect(pauseButton).toBeEnabled()
    await expect(cancelButton).toBeEnabled()
    await expect(resumeButton).toBeDisabled()

    // Direct submission of an unsupported command (resume while running) has no effect.
    const rejectedResume = await postActivityRaw(page, projectId!, 'activity.control', {
      id: activity.id,
      action: 'resume',
      expectedVersion: activity.version,
      requestKey: randomUUID(),
    })
    expect(rejectedResume.status()).toBe(409)
    expect(((await rejectedResume.json()) as ActivityEnvelope<unknown>).ok).toBe(false)
    const unchanged = await readActivity(page, projectId!, activity.id)
    expect((unchanged.record as ActivityRecord).status).toBe('running')
    expect((unchanged.record as ActivityRecord).version).toBe(activity.version)

    // Pause in Studio and verify it stays pending until the owner acknowledges.
    const controlPromise = page.waitForResponse(response => isActivityOp(response, projectId!, 'activity.control'))
    await pauseButton.click()
    const controlResponse = await controlPromise
    expect(controlResponse.status()).toBe(200)
    const pauseReceipt = ((await controlResponse.json()) as ActivityEnvelope<ActivityReceipt>).data!
    expect(pauseReceipt.action).toBe('pause')
    expect(pauseReceipt.status).toBe('pending')

    await expect(inspector.getByRole('status')).toContainText('Pause accepted. Waiting for the owner.')
    await expect(inspector).toContainText('running')
    await expect(pauseButton).toBeDisabled()
    await expect(resumeButton).toBeDisabled()
    await expect(cancelButton).toBeDisabled()

    const pulledPause = await callActivity<{ records: ActivityReceipt[] }>(page, projectId!, 'activity.control.pull', {
      id: pauseReceipt.id,
    })
    expect(pulledPause.records).toHaveLength(1)
    expect(pulledPause.records[0]!.action).toBe('pause')

    await callActivity<ActivityReceipt>(page, projectId!, 'activity.control.acknowledge', {
      id: pauseReceipt.id,
      outcome: 'acknowledged',
      requestKey: randomUUID(),
    })

    await expect(inspector).toContainText('paused', { timeout: 15_000 })
    await expect(resumeButton).toBeEnabled({ timeout: 15_000 })
    await expect(pauseButton).toBeDisabled()

    // Resume via API and wait for owner acknowledgement.
    const pausedState = (await readActivity(page, projectId!, activity.id)).record as ActivityRecord
    const resumeReceipt = await callActivity<ActivityReceipt>(page, projectId!, 'activity.control', {
      id: activity.id,
      action: 'resume',
      expectedVersion: pausedState.version,
      requestKey: randomUUID(),
    })
    await callActivity<ActivityReceipt>(page, projectId!, 'activity.control.acknowledge', {
      id: resumeReceipt.id,
      outcome: 'acknowledged',
      requestKey: randomUUID(),
    })

    const resumedState = (await readActivity(page, projectId!, activity.id)).record as ActivityRecord
    expect(resumedState.status).toBe('running')

    // Cancel via API and wait for owner acknowledgement.
    const cancelReceipt = await callActivity<ActivityReceipt>(page, projectId!, 'activity.control', {
      id: activity.id,
      action: 'cancel',
      expectedVersion: resumedState.version,
      requestKey: randomUUID(),
    })
    await callActivity<ActivityReceipt>(page, projectId!, 'activity.control.acknowledge', {
      id: cancelReceipt.id,
      outcome: 'acknowledged',
      requestKey: randomUUID(),
    })

    const cancelledState = await readActivity(page, projectId!, activity.id)
    expect((cancelledState.record as ActivityRecord).status).toBe('cancelled')
    expect(cancelledState.actions.every(action => !action.enabled)).toBe(true)
  } finally {
    await finishActivities(page, projectId!, createdIds)
  }
})

test('Inbox validates required form input and records one receipt per valid response @S-358.3', async ({ page }) => {
  test.skip(!projectId, 'Requires a registered Studio project')
  test.setTimeout(60_000)
  const marker = nextMarker('s358-3')
  const createdIds: string[] = []
  await prepareStudioProject(page, projectId!)

  try {
    const activity = await createActivity(page, projectId!, {
      source: marker,
      title: `Inbox host ${marker}`,
    }, createdIds)

    const choiceReq = await openInteraction(page, projectId!, {
      activityId: activity.id,
      kind: 'choice',
      prompt: `Pick channel ${marker}`,
      choices: ['Email', 'Webhook'],
    })
    const formReq = await openInteraction(page, projectId!, {
      activityId: activity.id,
      kind: 'form',
      prompt: `Provide reason ${marker}`,
      inputSchema: {
        type: 'object',
        properties: {
          reason: { type: 'string', title: 'Reason' },
        },
        required: ['reason'],
      },
    })
    const ackReq = await openInteraction(page, projectId!, {
      activityId: activity.id,
      kind: 'acknowledgement',
      prompt: `Acknowledge notice ${marker}`,
    })

    await openInstalledStudio(page, '/p/activity')
    await page.getByRole('tab', { name: 'For you' }).click()
    const requestsList = page.getByLabel('Requests', { exact: true })
    const inspector = page.getByLabel('Activity details', { exact: true })

    // Choice: only permitted options are selectable and produce one receipt.
    await requestsList.getByRole('button', { name: new RegExp(`^${choiceReq.prompt}`) }).click()
    await expect(inspector.getByRole('heading', { name: choiceReq.prompt, exact: true })).toBeVisible()
    await expect(inspector.getByRole('button', { name: 'Email', exact: true })).toBeVisible()
    await expect(inspector.getByRole('button', { name: 'Webhook', exact: true })).toBeVisible()
    await inspector.getByRole('button', { name: 'Email', exact: true }).click()
    await expect(inspector).toContainText('accepted')

    const choiceReceipts = await callActivity<{ records: ActivityReceipt[] }>(page, projectId!, 'activity.interaction.pull', {
      id: choiceReq.id,
    })
    expect(choiceReceipts.records).toHaveLength(1)
    expect(choiceReceipts.records[0]!.answer).toBe('Email')

    // Form: incomplete submission keeps form open with a field error and zero receipts.
    await requestsList.getByRole('button', { name: new RegExp(`^${formReq.prompt}`) }).click()
    await expect(inspector.getByRole('heading', { name: formReq.prompt, exact: true })).toBeVisible()
    await inspector.getByRole('button', { name: 'Submit answer', exact: true }).click()
    await expect(inspector.getByRole('alert')).toContainText('Required field: reason')

    const emptyFormPull = await callActivity<{ records: ActivityReceipt[] }>(page, projectId!, 'activity.interaction.pull', {
      id: formReq.id,
    })
    expect(emptyFormPull.records).toHaveLength(0)

    await inspector.getByRole('textbox', { name: /Reason/ }).fill(`Verified ${marker}`)
    await inspector.getByRole('button', { name: 'Submit answer', exact: true }).click()
    await expect(inspector).toContainText('accepted')

    const formReceipts = await callActivity<{ records: ActivityReceipt[] }>(page, projectId!, 'activity.interaction.pull', {
      id: formReq.id,
    })
    expect(formReceipts.records).toHaveLength(1)
    expect(formReceipts.records[0]!.answer).toEqual({ reason: `Verified ${marker}` })

    // Acknowledgement: produces one boolean receipt.
    await requestsList.getByRole('button', { name: new RegExp(`^${ackReq.prompt}`) }).click()
    await expect(inspector.getByRole('heading', { name: ackReq.prompt, exact: true })).toBeVisible()
    await inspector.getByRole('button', { name: 'Acknowledge', exact: true }).click()
    await expect(inspector).toContainText('accepted')

    const ackReceipts = await callActivity<{ records: ActivityReceipt[] }>(page, projectId!, 'activity.interaction.pull', {
      id: ackReq.id,
    })
    expect(ackReceipts.records).toHaveLength(1)
    expect(ackReceipts.records[0]!.answer).toBe(true)

    for (const receipt of [...choiceReceipts.records, ...formReceipts.records, ...ackReceipts.records]) {
      await callActivity(page, projectId!, 'activity.interaction.acknowledge', {
        id: receipt.id,
        outcome: 'acknowledged',
        requestKey: randomUUID(),
      })
    }
  } finally {
    await finishActivities(page, projectId!, createdIds)
  }
})

test('Subscriptions deduplicate across clients and notify on requests without progress noise @S-358.4', async ({ page }) => {
  test.skip(!projectId, 'Requires a registered Studio project')
  test.setTimeout(60_000)
  const marker = nextMarker('s358-4')
  const createdIds: string[] = []
  await prepareStudioProject(page, projectId!)

  try {
    const activity = await createActivity(page, projectId!, {
      source: marker,
      title: `Subscribed work ${marker}`,
    }, createdIds)

    await openInstalledStudio(page, `/p/activity?record=${encodeURIComponent(activity.id)}`)
    const inspector = page.getByLabel('Activity details', { exact: true })
    await expect(inspector.getByRole('heading', { name: activity.title, exact: true })).toBeVisible()

    const subscribeButton = inspector.getByRole('button', { name: 'Subscribe', exact: true })
    await expect(subscribeButton).toBeVisible()
    await subscribeButton.click()
    await expect(inspector.getByRole('button', { name: 'Unsubscribe', exact: true })).toBeVisible()
    await expect(inspector.getByRole('status')).toContainText('Subscribed.')

    // Repeat subscription via API under the same identity.
    await callActivity(page, projectId!, 'activity.subscribe', {
      id: activity.id,
      requestKey: randomUUID(),
    })

    const subscriptions = await callActivity<{ records: Array<{ id: string; subscribed: boolean }> }>(
      page,
      projectId!,
      'activity.subscriptions',
      {},
    )
    expect(subscriptions.records.filter(entry => entry.id === activity.id && entry.subscribed)).toHaveLength(1)

    // Progress tick must not create any notification.
    await updateActivity(page, projectId!, activity.id, activity.version, {
      progress: { completed: 1, total: 5, message: `Progress tick ${marker}` },
    })
    const afterTick = await callActivity<{ records: ActivityNotification[] }>(
      page,
      projectId!,
      'activity.notifications',
      {},
    )
    expect(afterTick.records.filter(entry => entry.activityId === activity.id)).toHaveLength(0)

    // Opening a request creates exactly one notification linking to the request.
    const interaction = await openInteraction(page, projectId!, {
      activityId: activity.id,
      kind: 'acknowledgement',
      prompt: `Needs input ${marker}`,
    })
    const afterRequest = await callActivity<{ records: ActivityNotification[] }>(
      page,
      projectId!,
      'activity.notifications',
      {},
    )
    const matching = afterRequest.records.filter(entry => entry.activityId === activity.id)
    expect(matching).toHaveLength(1)
    expect(matching[0]!.interactionId).toBe(interaction.id)
    expect(matching[0]!.type).toBe('interaction.opened')

    await page.goto(`${GATEWAY.replace(/\/+$/, '')}/p/activity`)
    await page.getByRole('tab', { name: 'For you' }).click()
    await expect(page.getByLabel('Requests', { exact: true }).getByRole('button', { name: new RegExp(`^${interaction.prompt}`) })).toHaveCount(1)
  } finally {
    await finishActivities(page, projectId!, createdIds)
  }
})
