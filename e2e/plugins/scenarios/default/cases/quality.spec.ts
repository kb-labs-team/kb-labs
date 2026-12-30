import { test, expect } from '@playwright/test'
import { decodeUxSuccessResult } from '@kb-labs/core-platform/ux-result'
import { projectRest } from '@kb-labs/e2e-shared/project-rest.js'

const BASE = '/plugins/quality'

interface OverviewPayload {
  meta: {
    window: string
    isGitRepo: boolean
    headSha?: string
    branch?: string
    availableCommitsInWindow: number
    skippedProtectedFiles: number
  }
  providers: Array<{ id: string; status: string; available: boolean }>
  verdict: {
    tone: string
    activeStandardsTotal: number
    standardsMet: number
    standardsUnderCeiling: number
    standardsBreached: number
    unavailableProviders: number
  }
  metrics: {
    prodLines: number
    testLines: number
    totalFiles: number
    testToProdRatio: number
    filesOverBudget: number
  }
  trends: Array<{ commitSha: string; prodLines: number; testLines: number }>
  anatomyByZone: Array<{ id: string; label: string; prodLines: number; testLines: number }>
  anatomyByLanguage: Array<{ language: string; prodLines: number; testLines: number }>
  topHotspots: Array<{ path: string; codeLines: number; pressureScore: number }>
  topCeilings: Array<{ standardId: string; currentCount: number; ceilingCount: number }>
}

test('QL-01 @S-475.2: GET /overview enforces monotonic 7d <= 30d <= 90d commit windows, identical current LOC, and exact anatomy sums', async ({
  request,
}) => {
  test.setTimeout(90_000)
  const client = await projectRest(request)

  // Fetch 7d first so on-demand project-runtime cold boot completes before remaining window queries
  const res7 = await client.get(`${BASE}/overview?window=7d`)
  expect(res7.status()).toBe(200)
  const res30 = await client.get(`${BASE}/overview?window=30d`)
  expect(res30.status()).toBe(200)
  const res90 = await client.get(`${BASE}/overview?window=90d`)
  expect(res90.status()).toBe(200)

  const d7 = decodeUxSuccessResult<OverviewPayload>(await res7.json())
  const d30 = decodeUxSuccessResult<OverviewPayload>(await res30.json())
  const d90 = decodeUxSuccessResult<OverviewPayload>(await res90.json())

  expect(d7.meta.window).toBe('7d')
  expect(d30.meta.window).toBe('30d')
  expect(d90.meta.window).toBe('90d')

  // Non-vacuous telemetry assertions: real project has positive production code and files
  expect(d30.metrics.prodLines).toBeGreaterThan(0)
  expect(d30.metrics.totalFiles).toBeGreaterThan(0)
  expect(d30.providers.some(p => p.id === 'builtin' && p.status === 'ready')).toBe(true)

  // Current LOC snapshot must be 100% identical across all 3 historical windows
  for (const other of [d7, d90]) {
    expect(other.metrics.prodLines).toBe(d30.metrics.prodLines)
    expect(other.metrics.testLines).toBe(d30.metrics.testLines)
    expect(other.metrics.totalFiles).toBe(d30.metrics.totalFiles)
    expect(other.metrics.testToProdRatio).toBe(d30.metrics.testToProdRatio)
    expect(other.metrics.filesOverBudget).toBe(d30.metrics.filesOverBudget)
  }

  // Available historical commits and trend series are monotonically non-decreasing across 7d -> 30d -> 90d
  expect(d7.meta.availableCommitsInWindow).toBeLessThanOrEqual(d30.meta.availableCommitsInWindow)
  expect(d30.meta.availableCommitsInWindow).toBeLessThanOrEqual(d90.meta.availableCommitsInWindow)
  expect(d7.trends.length).toBeLessThanOrEqual(d30.trends.length)
  expect(d30.trends.length).toBeLessThanOrEqual(d90.trends.length)
  if (d30.trends.length > 0) {
    const latestTrend = d30.trends[d30.trends.length - 1]!
    expect(latestTrend.prodLines).toBe(d30.metrics.prodLines)
  }

  // Anatomy breakdowns must be non-empty and sum consistently with metrics.prodLines & metrics.testLines
  expect(d30.anatomyByLanguage.length).toBeGreaterThan(0)
  expect(d30.anatomyByZone.length).toBeGreaterThan(0)

  const langProdSum = d30.anatomyByLanguage.reduce((acc, l) => acc + l.prodLines, 0)
  const langTestSum = d30.anatomyByLanguage.reduce((acc, l) => acc + l.testLines, 0)
  expect(langProdSum).toBe(d30.metrics.prodLines)
  expect(langTestSum).toBe(d30.metrics.testLines)

  const zoneProdSum = d30.anatomyByZone.reduce((acc, z) => acc + z.prodLines, 0)
  const zoneTestSum = d30.anatomyByZone.reduce((acc, z) => acc + z.testLines, 0)
  expect(zoneProdSum).toBe(d30.metrics.prodLines)
  expect(zoneTestSum).toBe(d30.metrics.testLines)

  // Verdict internal arithmetic invariant
  expect(d30.verdict.activeStandardsTotal).toBeGreaterThan(0)
  expect(d30.verdict.standardsMet + d30.verdict.standardsUnderCeiling + d30.verdict.standardsBreached).toBe(
    d30.verdict.activeStandardsTotal,
  )
  expect(['healthy', 'warning', 'error']).toContain(d30.verdict.tone)
  expect(d30.topHotspots.length).toBeGreaterThan(0)
  expect(d30.topHotspots.length).toBeLessThanOrEqual(5)
})

test('QL-02 @S-475.2: GET /architecture returns non-empty topological zone layers with valid edge references', async ({
  request,
}) => {
  const client = await projectRest(request)
  const res = await client.get(`${BASE}/architecture`)
  expect(res.status()).toBe(200)
  const d = decodeUxSuccessResult<{
    source: string
    configured: boolean
    zones: Array<{
      id: string
      label: string
      layer: number
      prodLines: number
      testLines: number
      outboundEdges: Array<{ targetZoneId: string; targetLabel: string; legality: string; importCount: number }>
    }>
    breaches: Array<{ kind: string; fromZoneId: string; message: string }>
    cycles: unknown[]
  }>(await res.json())

  expect(['devkit', 'policy-zones', 'inferred-dirs']).toContain(d.source)
  expect(typeof d.configured).toBe('boolean')
  expect(d.zones.length).toBeGreaterThan(0)
  expect(d.zones.some(z => z.id === 'unassigned')).toBe(false)

  const zoneIds = new Set(d.zones.map(z => z.id))
  expect(d.zones[0]!.layer).toBe(0)

  // Topological layers must be sorted monotonically ascending (0 = foundation -> consumers)
  for (let i = 1; i < d.zones.length; i += 1) {
    expect(d.zones[i]!.layer).toBeGreaterThanOrEqual(d.zones[i - 1]!.layer)
  }

  for (const zone of d.zones) {
    expect(zone.id.trim().length).toBeGreaterThan(0)
    expect(zone.label.trim().length).toBeGreaterThan(0)
    for (const edge of zone.outboundEdges) {
      expect(zoneIds.has(edge.targetZoneId)).toBe(true)
      expect(['allowed', 'under-ceiling', 'breached']).toContain(edge.legality)
      expect(edge.importCount).toBeGreaterThan(0)
    }
  }
})

test('QL-03 @S-475.2: GET /hotspots returns sorted non-empty hotspots and consistent filter subsets across all 4 filters', async ({
  request,
}) => {
  const client = await projectRest(request)
  const ovRes = await client.get(`${BASE}/overview?window=30d`)
  const allRes = await client.get(`${BASE}/hotspots?window=30d&filter=all`)
  const overBudgetRes = await client.get(`${BASE}/hotspots?window=30d&filter=over-budget`)
  const overheatingRes = await client.get(`${BASE}/hotspots?window=30d&filter=overheating`)
  const fastestRes = await client.get(`${BASE}/hotspots?window=30d&filter=fastest-growing`)
  expect(ovRes.status()).toBe(200)
  expect(allRes.status()).toBe(200)
  expect(overBudgetRes.status()).toBe(200)
  expect(overheatingRes.status()).toBe(200)
  expect(fastestRes.status()).toBe(200)

  const ovData = decodeUxSuccessResult<OverviewPayload>(await ovRes.json())
  const allData = decodeUxSuccessResult<{
    zones: Array<{ id: string; label: string }>
    items: Array<{ path: string; codeLines: number; budgetStatus: string; pressureScore: number; agentBrief: string }>
    totalCount: number
  }>(await allRes.json())

  expect(allData.zones.length).toBeGreaterThan(0)
  expect(allData.items.length).toBeGreaterThan(0)
  expect(allData.totalCount).toBeGreaterThanOrEqual(allData.items.length)

  // Hotspots must be sorted descending by pressureScore and include actionable agentBriefs
  for (let i = 0; i < allData.items.length; i += 1) {
    const item = allData.items[i]!
    expect(item.path.length).toBeGreaterThan(0)
    expect(item.codeLines).toBeGreaterThan(0)
    expect(item.agentBrief).toContain(item.path)
    if (i > 0) {
      expect(item.pressureScore).toBeLessThanOrEqual(allData.items[i - 1]!.pressureScore)
    }
  }

  const overBudgetData = decodeUxSuccessResult<{
    items: Array<{ path: string; budgetStatus: string }>
    totalCount: number
  }>(await overBudgetRes.json())
  expect(overBudgetData.totalCount).toBe(ovData.metrics.filesOverBudget)
  expect(overBudgetData.totalCount).toBeLessThanOrEqual(allData.totalCount)
  for (const item of overBudgetData.items) {
    expect(['warn', 'error', 'under-ceiling']).toContain(item.budgetStatus)
  }

  const overheatingData = decodeUxSuccessResult<{ items: unknown[]; totalCount: number }>(await overheatingRes.json())
  const fastestData = decodeUxSuccessResult<{ items: unknown[]; totalCount: number }>(await fastestRes.json())
  expect(overheatingData.totalCount).toBeLessThanOrEqual(allData.totalCount)
  expect(fastestData.totalCount).toBeLessThanOrEqual(allData.totalCount)
})

test('QL-04 @S-475.2: GET /standards aligns evaluated counts with GET /overview verdict and preserves provider honesty', async ({
  request,
}) => {
  const client = await projectRest(request)
  const [ovRes, stdRes] = await Promise.all([
    client.get(`${BASE}/overview?window=30d`),
    client.get(`${BASE}/standards`),
  ])
  expect(ovRes.status()).toBe(200)
  expect(stdRes.status()).toBe(200)

  const ov = decodeUxSuccessResult<OverviewPayload>(await ovRes.json())
  const d = decodeUxSuccessResult<{
    providers: Array<{ id: string; status: string; available: boolean }>
    standards: Array<{ id: string; provider: string; domain: string; status: string; violations: unknown[] }>
  }>(await stdRes.json())

  expect(d.providers.find(p => p.id === 'builtin')).toMatchObject({ available: true, status: 'ready' })
  expect(d.providers.find(p => p.id === 'diff-guard')).toMatchObject({ available: true, status: 'ready' })
  expect(d.standards.some(s => s.id === 'budgets:prod-file-error')).toBe(true)
  expect(d.standards.some(s => s.id === 'budgets:test-file-error')).toBe(true)

  // Provider honesty: unrun or unavailable external providers must never report fabricated 'met' standards
  for (const provider of d.providers) {
    if (provider.status === 'not-scanned' || provider.status === 'unavailable' || provider.status === 'error') {
      const owned = d.standards.filter(s => s.provider === provider.id)
      for (const std of owned) {
        expect(std.status).toBe(provider.status)
      }
    }
  }

  const evaluated = d.standards.filter(s => s.status === 'met' || s.status === 'under-ceiling' || s.status === 'breached')
  expect(evaluated.length).toBe(ov.verdict.activeStandardsTotal)
  expect(evaluated.filter(s => s.status === 'met').length).toBe(ov.verdict.standardsMet)
  expect(evaluated.filter(s => s.status === 'under-ceiling').length).toBe(ov.verdict.standardsUnderCeiling)
  expect(evaluated.filter(s => s.status === 'breached').length).toBe(ov.verdict.standardsBreached)
})

test('QL-05 @S-475.4: POST /settings/preview recommends offer-freeze on tightened threshold and 400 rejections leave GET /settings unchanged', async ({
  request,
}) => {
  const client = await projectRest(request)
  const beforeRes = await client.get(`${BASE}/settings`)
  expect(beforeRes.status()).toBe(200)
  const beforeSettings = decodeUxSuccessResult<{
    policy: {
      schema: string
      budgets: {
        prodFileLines: { warn: number; error: number }
        testFileLines: { warn: number; error: number }
        maxNestingWarn: number
      }
      ratchets: Record<string, { ceilingTotal: number }>
    }
    runtimeSettings: { defaultWindow: string; knipMode: string }
    hasCustomConfig: boolean
    configSection: string
  }>(await beforeRes.json())

  expect(beforeSettings.policy.schema).toBe('kb.quality-policy/1')
  expect(beforeSettings.configSection).toBe('plugins.quality')
  expect(['7d', '30d', '90d']).toContain(beforeSettings.runtimeSettings.defaultWindow)

  // Tightened dry-run preview (warn: 5, error: 10) must detect affected prod files and recommend offer-freeze
  // (when exceeding any existing ceiling) without mutating persisted settings!
  const tightenedPreviewRes = await client.post(`${BASE}/settings/preview`, {
    data: {
      budgets: {
        prodFileLines: { warn: 5, error: 10 },
        testFileLines: { warn: 10, error: 20 },
        maxNestingWarn: 4,
      },
    },
  })
  expect(tightenedPreviewRes.status()).toBe(200)
  const tightenedPreview = decodeUxSuccessResult<{
    totalProdFiles: number
    totalTestFiles: number
    prodErrorCount: number
    existingProdCeiling: number | null
    transition: { kind: string; recommendedCeiling?: number }
  }>(await tightenedPreviewRes.json())

  expect(tightenedPreview.totalProdFiles).toBeGreaterThan(0)
  expect(tightenedPreview.prodErrorCount).toBeGreaterThan(0)
  const existingCeiling = beforeSettings.policy.ratchets['budgets:prod-file-error']?.ceilingTotal ?? 0
  if (tightenedPreview.prodErrorCount > existingCeiling) {
    expect(tightenedPreview.transition.kind).toBe('offer-freeze')
    expect(tightenedPreview.transition.recommendedCeiling).toBe(tightenedPreview.prodErrorCount)
  }

  const afterPreviewSettings = decodeUxSuccessResult<typeof beforeSettings>(
    await (await client.get(`${BASE}/settings`)).json(),
  )
  expect(afterPreviewSettings.hasCustomConfig).toBe(beforeSettings.hasCustomConfig)
  expect(afterPreviewSettings.policy).toEqual(beforeSettings.policy)

  // Invalid budget invariant (warn >= error) returns 400 KB_RUNTIME_INPUT_INVALID and leaves settings unchanged
  const invalidPreviewRes = await client.post(`${BASE}/settings/preview`, {
    data: {
      budgets: {
        prodFileLines: { warn: 900, error: 500 },
        testFileLines: { warn: 900, error: 1400 },
        maxNestingWarn: 6,
      },
    },
  })
  expect(invalidPreviewRes.status()).toBe(400)
  expect(await invalidPreviewRes.json()).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_INPUT_INVALID' },
  })

  // Invalid provider refresh payload returns 400 KB_RUNTIME_INPUT_INVALID and leaves settings unchanged
  const invalidRefreshRes = await client.post(`${BASE}/providers/refresh`, {
    data: { provider: 'nonexistent-tool' },
  })
  expect(invalidRefreshRes.status()).toBe(400)
  expect(await invalidRefreshRes.json()).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_INPUT_INVALID' },
  })

  const afterInvalidSettings = decodeUxSuccessResult<typeof beforeSettings>(
    await (await client.get(`${BASE}/settings`)).json(),
  )
  expect(afterInvalidSettings.hasCustomConfig).toBe(beforeSettings.hasCustomConfig)
  expect(afterInvalidSettings.policy).toEqual(beforeSettings.policy)
})

test('QL-06 @S-475.2: GET /history persists the HEAD commit recorded by GET /overview idempotently with zero duplicates', async ({
  request,
}) => {
  const client = await projectRest(request)

  const ovRes1 = await client.get(`${BASE}/overview?window=30d`)
  expect(ovRes1.status()).toBe(200)
  const ov = decodeUxSuccessResult<OverviewPayload>(await ovRes1.json())

  const histRes1 = await client.get(`${BASE}/history`)
  expect(histRes1.status()).toBe(200)
  const hist1 = decodeUxSuccessResult<{
    entries: Array<{ branch: string; commitSha: string; prodLines: number; testLines: number }>
  }>(await histRes1.json())

  expect(ov.meta.isGitRepo).toBe(true)
  expect(typeof ov.meta.headSha).toBe('string')

  const matchingFirst = hist1.entries.filter(
    e => e.commitSha === ov.meta.headSha && (!ov.meta.branch || e.branch === ov.meta.branch),
  )
  expect(matchingFirst).toHaveLength(1)
  expect(matchingFirst[0]!.prodLines).toBe(ov.metrics.prodLines)
  expect(matchingFirst[0]!.testLines).toBe(ov.metrics.testLines)

  // Repeat GET /overview and verify GET /history upserts idempotently without creating duplicate entries
  const ovRes2 = await client.get(`${BASE}/overview?window=30d`)
  expect(ovRes2.status()).toBe(200)

  const histRes2 = await client.get(`${BASE}/history`)
  expect(histRes2.status()).toBe(200)
  const hist2 = decodeUxSuccessResult<typeof hist1>(await histRes2.json())
  const matchingSecond = hist2.entries.filter(
    e => e.commitSha === ov.meta.headSha && (!ov.meta.branch || e.branch === ov.meta.branch),
  )
  expect(matchingSecond).toHaveLength(1)
})

test('QL-07 @S-475.6 @S-475.7: Activity standard references resolve active slugs, reject unknown slugs with 404, and validate ratchet exception requests with zero side effects', async ({
  request,
}) => {
  const client = await projectRest(request)

  const beforeSettingsRes = await client.get(`${BASE}/settings`)
  expect(beforeSettingsRes.status()).toBe(200)
  const beforeSettings = decodeUxSuccessResult<{
    policy: unknown
    hasCustomConfig: boolean
    configSection: string
  }>(await beforeSettingsRes.json())

  // Valid Activity standard reference slug resolves with exact standard metadata
  const validRefRes = await client.get(`${BASE}/references/standards/budgets--prod-file-error`)
  expect(validRefRes.status()).toBe(200)
  const resolvedRef = decodeUxSuccessResult<{
    id: string
    standardId: string
    title: string
    domain: string
    status: string
    currentCount: number
    ceilingCount: number | null
  }>(await validRefRes.json())
  expect(resolvedRef.id).toBe('budgets--prod-file-error')
  expect(resolvedRef.standardId).toBe('budgets:prod-file-error')
  expect(resolvedRef.domain).toBe('modularity')
  expect(resolvedRef.title.length).toBeGreaterThan(0)

  // Unknown Activity standard reference slug returns canonical 404 KB_RUNTIME_RESOURCE_NOT_FOUND
  const missingRefRes = await client.get(`${BASE}/references/standards/unknown--nonexistent-standard`)
  expect(missingRefRes.status()).toBe(404)
  expect(await missingRefRes.json()).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_RESOURCE_NOT_FOUND' },
  })

  // Missing reason on POST /ratchets/requests returns canonical 400 KB_RUNTIME_INPUT_INVALID with zero policy mutation
  const invalidReqRes = await client.post(`${BASE}/ratchets/requests`, {
    data: { standardId: 'budgets:prod-file-error', reason: '' },
  })
  expect(invalidReqRes.status()).toBe(400)
  expect(await invalidReqRes.json()).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_INPUT_INVALID' },
  })

  // Idempotent sync when no pending operator decisions exist returns 200 with zero mutations
  const syncRes = await client.post(`${BASE}/ratchets/requests/sync`, { data: {} })
  expect(syncRes.status()).toBe(200)
  const syncData = decodeUxSuccessResult<{
    ok: boolean
    processedCount: number
    approvedCount: number
    rejectedCount: number
    outcomes: unknown[]
  }>(await syncRes.json())
  expect(syncData.ok).toBe(true)
  expect(syncData.approvedCount).toBe(0)
  expect(syncData.rejectedCount).toBe(0)

  const afterSettingsRes = await client.get(`${BASE}/settings`)
  expect(afterSettingsRes.status()).toBe(200)
  const afterSettings = decodeUxSuccessResult<typeof beforeSettings>(await afterSettingsRes.json())
  expect(afterSettings).toEqual(beforeSettings)
})

test('QL-08 @S-475.8: GET /audit returns honest fail-closed status, supports includeBaselined, rejects invalid detectors, and ignores arbitrary baseline paths', async ({
  request,
}) => {
  const client = await projectRest(request)

  // Invalid detector filter returns canonical 400 KB_RUNTIME_INPUT_INVALID
  const badOnlyRes = await client.get(`${BASE}/audit?only=unknown-detector`)
  expect(badOnlyRes.status()).toBe(400)
  expect(await badOnlyRes.json()).toMatchObject({
    ok: false,
    error: { code: 'KB_RUNTIME_INPUT_INVALID' },
  })

  // Default GET /audit ignores arbitrary client-supplied baseline paths and never fabricates ok:true when unavailable/error
  const auditRes = await client.get(`${BASE}/audit?baseline=/etc/passwd`)
  expect(auditRes.status()).toBe(200)
  const audit = decodeUxSuccessResult<{
    status: 'ready' | 'unavailable' | 'error'
    available: boolean
    ok: boolean
    baselinePath?: string
    detectors: Array<{ id: string; baselined: number; findings: Array<{ baselined?: boolean }> }>
    findings: Array<{ baselined?: boolean }>
    summary: { total: number; baselined: number; detectorsTotal: number }
  }>(await auditRes.json())

  expect(audit.baselinePath).not.toBe('/etc/passwd')
  if (audit.status !== 'ready') {
    expect(audit.ok).toBe(false)
  } else {
    // Active-only default omits baselined findings while keeping baselined counts intact
    expect(audit.findings.every(f => !f.baselined)).toBe(true)
    expect(audit.summary.detectorsTotal).toBe(audit.detectors.length)

    const withBaselineRes = await client.get(`${BASE}/audit?includeBaselined=true`)
    expect(withBaselineRes.status()).toBe(200)
    const withBaseline = decodeUxSuccessResult<typeof audit>(await withBaselineRes.json())
    expect(withBaseline.status).toBe('ready')
    expect(withBaseline.summary.baselined).toBe(audit.summary.baselined)
    expect(withBaseline.findings.length).toBeGreaterThanOrEqual(audit.findings.length)
  }
})
