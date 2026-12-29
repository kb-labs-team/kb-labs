import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parse as parseYaml } from 'yaml'
import { describe, it, expect, beforeEach } from 'vitest'
import { createInMemoryDocumentDatabase, type InMemoryDocumentDatabase } from '@kb-labs/core-platform/inmemory'
import { StepSpecSchema, WaitEventStepInputSchema, WorkflowSpecSchema } from '@kb-labs/workflow-contracts'
import {
  WaitEventStore,
  matchesWaitFilter,
  type WaitEventCandidate,
} from '../wait-event-store.js'

const TENANT_A = 'ten_alpha'
const TENANT_B = 'ten_beta'
const PROJECT_1 = 'prj_0000000000000001'
const PROJECT_2 = 'prj_0000000000000002'
const HEAD_SHA = 'deadbeef1234567890'
const BASE_NOW_MS = 1_750_000_000_000

describe('WaitEventStore & builtin:wait-event (ADR-0071)', () => {
  let db: InMemoryDocumentDatabase
  let store: WaitEventStore

  beforeEach(() => {
    db = createInMemoryDocumentDatabase()
    store = new WaitEventStore(db)
  })

  // case: S-440.6
  it('validates builtin:wait-event step spec and input schema defaults', () => {
    const step = StepSpecSchema.parse({
      name: 'wait-for-ci',
      uses: 'builtin:wait-event',
      with: {
        event: 'ci.check_suite.completed',
        correlationKey: HEAD_SHA,
        timeoutMs: 60_000,
      },
    })
    expect(step.uses).toBe('builtin:wait-event')

    const input = WaitEventStepInputSchema.parse(step.with)
    expect(input.onTimeout).toBe('fail')
    expect(input.event).toBe('ci.check_suite.completed')
    expect(input.correlationKey).toBe(HEAD_SHA)
    expect(input.timeoutMs).toBe(60_000)
  })

  // case: S-440.6
  it('supports dot-path equality, primitive equality, and array membership in matchesWaitFilter', () => {
    const payload = {
      action: 'completed',
      check_suite: {
        conclusion: 'success',
        head_branch: 'main',
      },
    }

    expect(matchesWaitFilter(payload, { action: 'completed' })).toBe(true)
    expect(matchesWaitFilter(payload, { 'check_suite.conclusion': 'success' })).toBe(true)
    expect(matchesWaitFilter(payload, { 'check_suite.conclusion': ['success', 'neutral'] })).toBe(true)
    expect(matchesWaitFilter(payload, { 'check_suite.conclusion': 'failure' })).toBe(false)
    expect(matchesWaitFilter(payload, { 'check_suite.conclusion': ['failure', 'cancelled'] })).toBe(false)
    expect(matchesWaitFilter(payload, { 'check_suite.missing.field': 'x' })).toBe(false)
    expect(matchesWaitFilter(payload, undefined)).toBe(true)
  })

  // case: S-440.6
  it('suspends at wait-event, ignores cross-project/cross-tenant/mismatched events, and resumes on exact match', async () => {
    const registered = await store.registerWait({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
      runId: 'run_1',
      stepId: 'step_wait_ci',
      eventType: 'ci.check_suite.completed',
      correlationKey: HEAD_SHA,
      matchFilter: {
        'check_suite.conclusion': ['success', 'neutral'],
        'check_suite.head_branch': 'main',
      },
      timeoutMs: 60_000,
      nowMs: BASE_NOW_MS,
    })

    expect(registered.resumedImmediately).toBe(false)
    expect(registered.output).toBeUndefined()
    expect(registered.record.status).toBe('waiting')
    expect(registered.record.revision).toBe(1)

    // Cross-project event is ignored
    const crossProject = await store.deliverEvent(
      {
        eventId: 'evt_other_project',
        tenantId: TENANT_A,
        projectId: PROJECT_2,
        eventType: 'ci.check_suite.completed',
        correlationKey: HEAD_SHA,
        payload: { check_suite: { conclusion: 'success', head_branch: 'main' } },
      },
      BASE_NOW_MS + 1_000,
    )
    expect(crossProject).toEqual([])

    // Cross-tenant event is ignored
    const crossTenant = await store.deliverEvent(
      {
        eventId: 'evt_other_tenant',
        tenantId: TENANT_B,
        projectId: PROJECT_1,
        eventType: 'ci.check_suite.completed',
        correlationKey: HEAD_SHA,
        payload: { check_suite: { conclusion: 'success', head_branch: 'main' } },
      },
      BASE_NOW_MS + 2_000,
    )
    expect(crossTenant).toEqual([])

    // Mismatched filter is ignored
    const mismatched = await store.deliverEvent(
      {
        eventId: 'evt_mismatch',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'ci.check_suite.completed',
        correlationKey: HEAD_SHA,
        payload: { check_suite: { conclusion: 'failure', head_branch: 'main' } },
      },
      BASE_NOW_MS + 3_000,
    )
    expect(mismatched).toEqual([])

    expect((await store.getWait(registered.record.id))?.status).toBe('waiting')

    // Matching event in same (tenantId, projectId) resumes the run
    const matchingPayload = { check_suite: { conclusion: 'success', head_branch: 'main' } }
    const resumed = await store.deliverEvent(
      {
        eventId: 'evt_match',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'ci.check_suite.completed',
        correlationKey: HEAD_SHA,
        payload: matchingPayload,
      },
      BASE_NOW_MS + 4_000,
    )

    expect(resumed).toEqual([
      {
        waitId: registered.record.id,
        runId: 'run_1',
        stepId: 'step_wait_ci',
        revision: 2,
        output: {
          matched: true,
          timedOut: false,
          eventId: 'evt_match',
          eventType: 'ci.check_suite.completed',
          payload: matchingPayload,
          matchedAt: new Date(BASE_NOW_MS + 4_000).toISOString(),
        },
      },
    ])

    // Two-phase: deliverEvent transitions waiting -> settling (NOT terminal yet)
    const settling = await store.getWait(registered.record.id)
    expect(settling?.status).toBe('settling')
    expect(settling?.pendingOutcome).toBe('matched')
    expect(settling?.matchedEventId).toBe('evt_match')
    expect(settling?.matchedPayload).toEqual(matchingPayload)
    expect(settling?.revision).toBe(2)

    // Redelivering the same event does not resume again while settling
    const duplicateWhileSettling = await store.deliverEvent(
      {
        eventId: 'evt_match',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'ci.check_suite.completed',
        correlationKey: HEAD_SHA,
        payload: matchingPayload,
      },
      BASE_NOW_MS + 4_500,
    )
    expect(duplicateWhileSettling).toEqual([])

    // Phase 2: confirmSettled transitions settling -> matched
    const confirmed = await store.confirmSettled(registered.record.id, resumed[0]!.revision, BASE_NOW_MS + 4_600)
    expect(confirmed?.status).toBe('matched')
    expect(confirmed?.pendingOutcome).toBeUndefined()
    expect(confirmed?.settlingLeaseUntilMs).toBeUndefined()
    expect(confirmed?.revision).toBe(3)

    // Redelivering the same event does not resume again after matched
    const duplicate = await store.deliverEvent(
      {
        eventId: 'evt_match',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'ci.check_suite.completed',
        correlationKey: HEAD_SHA,
        payload: matchingPayload,
      },
      BASE_NOW_MS + 5_000,
    )
    expect(duplicate).toEqual([])
  })

  // case: S-442.4
  it('registerWait always inserts waiting state and matches strictly through two-phase deliverEvent (P0-5-A)', async () => {
    const preArrival: WaitEventCandidate[] = [
      {
        eventId: 'evt_pre_arrival',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'ci.check_suite.completed',
        correlationKey: HEAD_SHA,
        payload: { check_suite: { conclusion: 'success' } },
        receivedAtMs: BASE_NOW_MS - 5_000,
      },
    ]

    const result = await store.registerWait({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
      runId: 'run_pre',
      stepId: 'step_wait',
      eventType: 'ci.check_suite.completed',
      correlationKey: HEAD_SHA,
      matchFilter: { 'check_suite.conclusion': 'success' },
      timeoutMs: 60_000,
      lookbackMs: 30_000,
      nowMs: BASE_NOW_MS,
    })

    expect(result.resumedImmediately).toBe(false)
    expect(result.output).toBeUndefined()
    expect(result.record.status).toBe('waiting')
    expect(result.record.revision).toBe(1)
    expect(await store.listWaiting({ runId: 'run_pre' })).toHaveLength(1)

    // Matching flows strictly through two-phase deliverEvent -> settling -> confirmSettled -> matched
    const resumed = await store.deliverEvent(preArrival[0]!, BASE_NOW_MS + 100)
    expect(resumed).toHaveLength(1)
    expect(resumed[0]?.waitId).toBe(result.record.id)
    expect(resumed[0]?.revision).toBe(2)
    expect((await store.getWait(result.record.id))?.status).toBe('settling')

    const confirmed = await store.confirmSettled(result.record.id, resumed[0]!.revision, BASE_NOW_MS + 200)
    expect(confirmed?.status).toBe('matched')
    expect(confirmed?.matchedEventId).toBe('evt_pre_arrival')
    expect(confirmed?.revision).toBe(3)
    expect(await store.listWaiting({ runId: 'run_pre' })).toEqual([])
  })

  // case: S-442.4
  it('ignores pre-arrival events older than lookbackMs and suspends as waiting', async () => {
    const staleInbox: WaitEventCandidate[] = [
      {
        eventId: 'evt_stale',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'ci.check_suite.completed',
        correlationKey: HEAD_SHA,
        payload: { check_suite: { conclusion: 'success' } },
        receivedAtMs: BASE_NOW_MS - 60_000,
      },
    ]

    const result = await store.registerWait({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
      runId: 'run_stale',
      stepId: 'step_wait',
      eventType: 'ci.check_suite.completed',
      correlationKey: HEAD_SHA,
      matchFilter: { 'check_suite.conclusion': 'success' },
      timeoutMs: 60_000,
      lookbackMs: 10_000,
      nowMs: BASE_NOW_MS,
    })

    expect(result.resumedImmediately).toBe(false)
    expect(result.output).toBeUndefined()
    expect(result.record.status).toBe('waiting')

    const resumed = await store.deliverEvent(staleInbox[0]!, BASE_NOW_MS + 100)
    expect(resumed).toEqual([])
    expect((await store.getWait(result.record.id))?.status).toBe('waiting')
  })

  // case: S-442.5
  it('recovers durable waiting record across WaitEventStore instances (daemon restart) and resumes cleanly', async () => {
    const registered = await store.registerWait({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
      runId: 'run_restart',
      stepId: 'step_wait',
      eventType: 'ci.check_suite.completed',
      correlationKey: HEAD_SHA,
      timeoutMs: 120_000,
      nowMs: BASE_NOW_MS,
    })

    // Simulate daemon restart with a brand-new WaitEventStore over the same IDocumentDatabase
    const restartedStore = new WaitEventStore(db)
    const recovered = await restartedStore.listWaiting({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
    })
    expect(recovered).toHaveLength(1)
    expect(recovered[0]?.id).toBe(registered.record.id)
    expect(recovered[0]?.status).toBe('waiting')

    const resumed = await restartedStore.deliverEvent(
      {
        eventId: 'evt_after_restart',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'ci.check_suite.completed',
        correlationKey: HEAD_SHA,
        payload: { conclusion: 'success' },
      },
      BASE_NOW_MS + 30_000,
    )

    expect(resumed).toHaveLength(1)
    expect(resumed[0]?.waitId).toBe(registered.record.id)
    expect(resumed[0]?.output.matched).toBe(true)
    expect(resumed[0]?.output.eventId).toBe('evt_after_restart')
    expect(await restartedStore.listWaiting({ runId: 'run_restart' })).toEqual([])
  })

  // case: S-442.6
  it('settles concurrent deliverEvent vs sweepTimeouts race atomically exactly once', async () => {
    for (let i = 0; i < 20; i += 1) {
      const waitDb = createInMemoryDocumentDatabase()
      const storeA = new WaitEventStore(waitDb)
      const storeB = i % 2 === 0 ? storeA : new WaitEventStore(waitDb)

      const registered = await storeA.registerWait({
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        runId: `run_race_${i}`,
        stepId: 'step_wait',
        eventType: 'ci.check_suite.completed',
        correlationKey: `${HEAD_SHA}_${i}`,
        timeoutMs: 1_000,
        onTimeout: 'continue',
        nowMs: BASE_NOW_MS,
      })

      const [resumed, timedOut] = await Promise.all([
        storeA.deliverEvent(
          {
            eventId: `evt_race_${i}`,
            tenantId: TENANT_A,
            projectId: PROJECT_1,
            eventType: 'ci.check_suite.completed',
            correlationKey: `${HEAD_SHA}_${i}`,
            payload: { attempt: i },
          },
          BASE_NOW_MS + 1_000,
        ),
        storeB.sweepTimeouts(BASE_NOW_MS + 1_000),
      ])

      expect(resumed.length + timedOut.length).toBe(1)

      const settlingRecord = await storeA.getWait(registered.record.id)
      expect(settlingRecord?.status).toBe('settling')
      expect(settlingRecord?.revision).toBe(2)
      if (resumed.length === 1) {
        expect(settlingRecord?.pendingOutcome).toBe('matched')
        expect(resumed[0]?.output.matched).toBe(true)
        expect(resumed[0]?.output.timedOut).toBe(false)
        const confirmed = await storeA.confirmSettled(registered.record.id, resumed[0]!.revision)
        expect(confirmed?.status).toBe('matched')
        expect(confirmed?.revision).toBe(3)
      } else {
        expect(settlingRecord?.pendingOutcome).toBe('timed_out')
        expect(timedOut[0]?.onTimeout).toBe('continue')
        expect(timedOut[0]?.output).toEqual({ matched: false, timedOut: true })
        const confirmed = await storeB.confirmSettled(registered.record.id, timedOut[0]!.revision)
        expect(confirmed?.status).toBe('timed_out')
        expect(confirmed?.revision).toBe(3)
      }
    }
  })

  // case: S-442.6
  it('cancelRunWaits prevents subsequent deliverEvent from resuming a cancelled run', async () => {
    const targetWait = await store.registerWait({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
      runId: 'run_cancelled',
      stepId: 'step_wait',
      eventType: 'ci.check_suite.completed',
      correlationKey: HEAD_SHA,
      timeoutMs: 60_000,
      nowMs: BASE_NOW_MS,
    })

    const otherWait = await store.registerWait({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
      runId: 'run_active',
      stepId: 'step_wait',
      eventType: 'ci.check_suite.completed',
      correlationKey: HEAD_SHA,
      timeoutMs: 60_000,
      nowMs: BASE_NOW_MS,
    })

    const cancelledCount = await store.cancelRunWaits(
      TENANT_A,
      PROJECT_1,
      'run_cancelled',
      BASE_NOW_MS + 1_000,
    )
    expect(cancelledCount).toBe(1)
    expect((await store.getWait(targetWait.record.id))?.status).toBe('cancelled')

    // Subsequent event resumes only the active run, never the cancelled one
    const resumed = await store.deliverEvent(
      {
        eventId: 'evt_late',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'ci.check_suite.completed',
        correlationKey: HEAD_SHA,
      },
      BASE_NOW_MS + 2_000,
    )

    expect(resumed).toHaveLength(1)
    expect(resumed[0]?.waitId).toBe(otherWait.record.id)
    expect(resumed[0]?.runId).toBe('run_active')
    expect((await store.getWait(targetWait.record.id))?.status).toBe('cancelled')
    expect((await store.getWait(targetWait.record.id))?.revision).toBe(2)

    // Cancelling again is a no-op
    expect(
      await store.cancelRunWaits(TENANT_A, PROJECT_1, 'run_cancelled', BASE_NOW_MS + 3_000),
    ).toBe(0)
  })

  // case: S-442.6
  it('reclaims stuck settling records after lease expiry and rejects stale confirmSettled revisions', async () => {
    const regMatch = await store.registerWait({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
      runId: 'run_crash_match',
      stepId: 'step_wait',
      eventType: 'ci.check_suite.completed',
      correlationKey: 'sha-crash-1',
      timeoutMs: 60_000,
      nowMs: BASE_NOW_MS,
    })

    const regTimeout = await store.registerWait({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
      runId: 'run_crash_timeout',
      stepId: 'step_wait',
      eventType: 'ci.check_suite.completed',
      correlationKey: 'sha-crash-2',
      timeoutMs: 5_000,
      onTimeout: 'continue',
      nowMs: BASE_NOW_MS,
    })

    // Phase 1: transition both into settling with a 10s lease, simulating crash before confirmSettled
    const matched = await store.deliverEvent(
      {
        eventId: 'evt_crash',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'ci.check_suite.completed',
        correlationKey: 'sha-crash-1',
        payload: { conclusion: 'success' },
      },
      BASE_NOW_MS + 1_000,
      10_000,
    )
    const timedOut = await store.sweepTimeouts(BASE_NOW_MS + 5_000, 10_000)
    expect(matched).toHaveLength(1)
    expect(timedOut).toHaveLength(1)

    // Before lease expiry, nothing is reclaimed
    expect(await store.reclaimStuckSettling(BASE_NOW_MS + 10_000, 10_000)).toEqual([])

    // After lease expiry, both are reclaimed with bumped revisions
    const reclaimed = await store.reclaimStuckSettling(BASE_NOW_MS + 16_000, 10_000)
    expect(reclaimed).toHaveLength(2)

    const reclaimedMatch = reclaimed.find((item) => item.waitId === regMatch.record.id)
    const reclaimedTimeout = reclaimed.find((item) => item.waitId === regTimeout.record.id)
    expect(reclaimedMatch?.kind).toBe('matched')
    expect(reclaimedMatch?.revision).toBe(3)
    expect(reclaimedMatch?.output).toMatchObject({
      matched: true,
      timedOut: false,
      eventId: 'evt_crash',
      payload: { conclusion: 'success' },
    })
    expect(reclaimedTimeout?.kind).toBe('timed_out')
    expect(reclaimedTimeout?.revision).toBe(3)
    expect(reclaimedTimeout?.output).toEqual({ matched: false, timedOut: true })

    // Stale confirmSettled with old revision=2 must fail
    expect(await store.confirmSettled(regMatch.record.id, matched[0]!.revision)).toBeNull()
    expect((await store.getWait(regMatch.record.id))?.status).toBe('settling')

    // Confirm with new revision=3 succeeds
    const confirmedMatch = await store.confirmSettled(regMatch.record.id, reclaimedMatch!.revision)
    const confirmedTimeout = await store.confirmSettled(regTimeout.record.id, reclaimedTimeout!.revision)
    expect(confirmedMatch?.status).toBe('matched')
    expect(confirmedTimeout?.status).toBe('timed_out')
    expect(confirmedMatch?.revision).toBe(4)
    expect(confirmedTimeout?.revision).toBe(4)

    // Subsequent reclaim finds nothing
    expect(await store.reclaimStuckSettling(BASE_NOW_MS + 60_000, 10_000)).toEqual([])
  })

  // probe: P0-5
  it('enforces per-wait lookbackMs on historical events so stale events only match eligible waits', async () => {
    const T = BASE_NOW_MS

    const waitShort = await store.registerWait({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
      runId: 'run_short_lookback',
      stepId: 'step_wait_1',
      eventType: 'ci.check_suite.completed',
      correlationKey: 'sha-lookback-probe',
      timeoutMs: 60_000,
      lookbackMs: 100,
      nowMs: T,
    })
    const waitLong = await store.registerWait({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
      runId: 'run_long_lookback',
      stepId: 'step_wait_2',
      eventType: 'ci.check_suite.completed',
      correlationKey: 'sha-lookback-probe',
      timeoutMs: 60_000,
      lookbackMs: 10_000,
      nowMs: T,
    })
    const waitNoLookback = await store.registerWait({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
      runId: 'run_no_lookback',
      stepId: 'step_wait_3',
      eventType: 'ci.check_suite.completed',
      correlationKey: 'sha-lookback-probe',
      timeoutMs: 60_000,
      nowMs: T,
    })

    expect(waitShort.record.createdAtMs).toBe(T)
    expect(waitShort.record.lookbackMs).toBe(100)
    expect(waitLong.record.lookbackMs).toBe(10_000)
    expect(waitNoLookback.record.lookbackMs).toBeUndefined()

    // Deliver a 5-second-old historical event: only waitLong (lookbackMs=10_000) is eligible
    const historicalResumed = await store.deliverEvent(
      {
        eventId: 'evt_historical_5s',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'ci.check_suite.completed',
        correlationKey: 'sha-lookback-probe',
        payload: { conclusion: 'success' },
        receivedAtMs: T - 5_000,
      },
      T + 100,
    )

    expect(historicalResumed).toHaveLength(1)
    expect(historicalResumed[0]?.waitId).toBe(waitLong.record.id)
    expect(historicalResumed[0]?.runId).toBe('run_long_lookback')

    // waitShort (lookbackMs=100) and waitNoLookback must remain untouched in 'waiting'
    expect((await store.getWait(waitShort.record.id))?.status).toBe('waiting')
    expect((await store.getWait(waitNoLookback.record.id))?.status).toBe('waiting')
    expect((await store.getWait(waitLong.record.id))?.status).toBe('settling')

    // Live event arriving after T matches both remaining waits
    const liveResumed = await store.deliverEvent(
      {
        eventId: 'evt_live_after_T',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'ci.check_suite.completed',
        correlationKey: 'sha-lookback-probe',
        payload: { conclusion: 'success' },
        receivedAtMs: T + 50,
      },
      T + 200,
    )
    expect(liveResumed.map((item) => item.waitId).sort()).toEqual(
      [waitShort.record.id, waitNoLookback.record.id].sort(),
    )
  })

  // case: S-440.9
  it('ignores Docs Bot and wrong repo/branch runs and settles ci-failure-auto-fix wait_ci_green on matching CI (PR) success or failure', async () => {
    const workflowPath = resolve(import.meta.dirname, '../../../../../.kb/workflows/ci-failure-auto-fix.yaml')
    const spec = WorkflowSpecSchema.parse(parseYaml(readFileSync(workflowPath, 'utf8')))
    const waitStep = spec.jobs['auto-fix-ci']?.steps.find((s) => s.id === 'wait_ci_green')
    expect(waitStep?.uses).toBe('builtin:wait-event')
    const waitInput = WaitEventStepInputSchema.parse(waitStep!.with)
    const publishBranch = 'kb/ci-fix-pr-42-12345678'
    const interpolateMatch = (raw: Record<string, unknown> | undefined) => {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(raw ?? {})) {
        out[k] = typeof v === 'string'
          ? v
              .replace('${{ inputs.owner }}', 'kb-labs-team')
              .replace('${{ inputs.repo }}', 'kb-labs')
              .replace('${{ inputs.branch }}', 'kb/fix-branch')
              .replace('${{ steps.safe_push.outputs.publishBranch }}', publishBranch)
          : v
      }
      return out
    }
    const scopedMatch = interpolateMatch(waitInput.match)
    expect(scopedMatch['repository.owner.login']).toBe('kb-labs-team')
    expect(scopedMatch['repository.name']).toBe('kb-labs')
    expect(scopedMatch['workflow_run.head_branch']).toBe(publishBranch)

    const repairSha = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const regSuccess = await store.registerWait({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
      runId: 'run_ci_green',
      stepId: 'wait_ci_green',
      eventType: waitInput.event,
      correlationKey: repairSha,
      matchFilter: scopedMatch,
      timeoutMs: waitInput.timeoutMs,
      lookbackMs: waitInput.lookbackMs,
      onTimeout: waitInput.onTimeout,
      nowMs: BASE_NOW_MS,
    })

    // Docs Bot success on the same SHA MUST NOT wake wait_ci_green
    const docsRes = await store.deliverEvent(
      {
        eventId: 'evt_docs_green',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'workflow_run.completed',
        correlationKey: repairSha,
        payload: {
          repository: { owner: { login: 'kb-labs-team' }, name: 'kb-labs' },
          workflow_run: { name: 'Docs Bot', event: 'pull_request', head_branch: publishBranch, conclusion: 'success' },
        },
      },
      BASE_NOW_MS + 1_000,
    )
    expect(docsRes).toEqual([])
    // CI (PR) success on a DIFFERENT repo or branch MUST NOT wake wait_ci_green
    const otherRepoRes = await store.deliverEvent(
      {
        eventId: 'evt_other_repo',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'workflow_run.completed',
        correlationKey: repairSha,
        payload: {
          repository: { owner: { login: 'other-org' }, name: 'kb-labs' },
          workflow_run: { name: 'CI (PR)', event: 'pull_request', head_branch: publishBranch, conclusion: 'success' },
        },
      },
      BASE_NOW_MS + 1_200,
    )
    expect(otherRepoRes).toEqual([])
    const otherBranchRes = await store.deliverEvent(
      {
        eventId: 'evt_other_branch',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'workflow_run.completed',
        correlationKey: repairSha,
        payload: {
          repository: { owner: { login: 'kb-labs-team' }, name: 'kb-labs' },
          workflow_run: { name: 'CI (PR)', event: 'pull_request', head_branch: 'kb/other-branch', conclusion: 'success' },
        },
      },
      BASE_NOW_MS + 1_400,
    )
    expect(otherBranchRes).toEqual([])
    expect((await store.getWait(regSuccess.record.id))?.status).toBe('waiting')

    // CI (PR) success wakes and settles wait_ci_green
    const ciSuccess = await store.deliverEvent(
      {
        eventId: 'evt_ci_green',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'workflow_run.completed',
        correlationKey: repairSha,
        payload: {
          repository: { owner: { login: 'kb-labs-team' }, name: 'kb-labs' },
          workflow_run: { name: 'CI (PR)', event: 'pull_request', head_branch: publishBranch, conclusion: 'success' },
        },
      },
      BASE_NOW_MS + 2_000,
    )
    expect(ciSuccess).toHaveLength(1)
    const settledSuccess = await store.confirmSettled(regSuccess.record.id, ciSuccess[0]!.revision, BASE_NOW_MS + 2_100)
    expect(settledSuccess?.status).toBe('matched')
    expect((settledSuccess?.matchedPayload?.workflow_run as Record<string, unknown>).conclusion).toBe('success')

    // Separate wait settles immediately on CI (PR) failure for fast escalation
    const failSha = 'cccccccccccccccccccccccccccccccccccccccc'
    const regFail = await store.registerWait({
      tenantId: TENANT_A,
      projectId: PROJECT_1,
      runId: 'run_ci_red',
      stepId: 'wait_ci_green',
      eventType: waitInput.event,
      correlationKey: failSha,
      matchFilter: scopedMatch,
      timeoutMs: waitInput.timeoutMs,
      lookbackMs: waitInput.lookbackMs,
      onTimeout: waitInput.onTimeout,
      nowMs: BASE_NOW_MS,
    })
    const ciFail = await store.deliverEvent(
      {
        eventId: 'evt_ci_red',
        tenantId: TENANT_A,
        projectId: PROJECT_1,
        eventType: 'workflow_run.completed',
        correlationKey: failSha,
        payload: {
          repository: { owner: { login: 'kb-labs-team' }, name: 'kb-labs' },
          workflow_run: { name: 'CI (PR)', event: 'pull_request', head_branch: publishBranch, conclusion: 'failure' },
        },
      },
      BASE_NOW_MS + 3_000,
    )
    expect(ciFail).toHaveLength(1)
    const settledFail = await store.confirmSettled(regFail.record.id, ciFail[0]!.revision, BASE_NOW_MS + 3_100)
    expect(settledFail?.status).toBe('matched')
    expect((settledFail?.matchedPayload?.workflow_run as Record<string, unknown>).conclusion).toBe('failure')
  })
})
