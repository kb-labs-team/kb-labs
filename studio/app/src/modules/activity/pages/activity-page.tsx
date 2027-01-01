import { requestReferences, resolveActivityHref } from '../request-reference'
import { useActivityNavigation } from '../use-activity-navigation'
import { controlReceiptState } from '../control-receipt'
import { UISurfaceSlot, useFormatters, useLocale, useShellBack } from '@kb-labs/studio-hooks';
import type { StudioSurfaceDescriptor } from '@kb-labs/plugin-contracts';
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { UIBadge, UIButton, UICopyButton, UIIcon, UIInput, UIPage, UIPageHeader, UIProgress, UISelect, UITabs, UITooltip } from '@kb-labs/studio-ui-kit'
import type { ActivityRecord, ActivityInteraction, ActivityActionDescriptor } from '@kb-labs/core-platform'
import type { ActivityFilters, ActivityItem, ActivitySource, ActivityView, ActivityReference, ActivityNotification } from '@kb-labs/studio-data-client'
import { useDataSources } from '@/providers/data-sources-provider'
import { useProjectContext } from '@/providers/project-context-provider'
import { AsyncEvidencePanel } from '../components/AsyncEvidencePanel'
import { useActivityFeed } from './use-activity-feed'
import styles from './activity-page.module.css'

const key = () => globalThis.crypto.randomUUID()
const message = (error: unknown, fallback: string) => error instanceof Error ? error.message : fallback
const UNEXPECTED_WIRE_ERROR = 'An unexpected error occurred.'
const UNAVAILABLE_WIRE_ERROR = 'Activity is unavailable.'
function localizeActivityError(raw: string, t: (key: string, params?: Record<string, string | number>, fallback?: string) => string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed === UNEXPECTED_WIRE_ERROR) {
    return t('activity.page.unexpectedError', undefined, 'An unexpected error occurred.')
  }
  if (trimmed === UNAVAILABLE_WIRE_ERROR) {
    return t('activity.page.unavailable', undefined, 'Activity is unavailable.')
  }
  return trimmed
}
function formatActionLabel(action: string, t: (key: string, params?: Record<string, string | number>, fallback?: string) => string): string {
  const lower = action.trim().toLowerCase()
  const fallback = lower ? lower.charAt(0).toUpperCase() + lower.slice(1) : action
  if (lower === 'retry' || lower === 'cancel' || lower === 'pause' || lower === 'resume') {
    return t(`activity.inspector.actionLabels.${lower}`, undefined, fallback)
  }
  return fallback
}
function shortRecordId(id: string): string {
  return id.length > 16 ? `${id.slice(0, 12)}…` : id
}
function isPlainSurfaceObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) { return false }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
function parseActivitySurface(raw: unknown): StudioSurfaceDescriptor | null {
  if (!isPlainSurfaceObject(raw)) { return null }
  if (raw.schema !== 'kb.studio-surface/1' || raw.provider !== 'plugin') { return null }
  if (typeof raw.ownerId !== 'string' || !raw.ownerId.trim()) { return null }
  if (typeof raw.surfaceId !== 'string' || !raw.surfaceId.trim()) { return null }
  if (typeof raw.instanceId !== 'string' || !raw.instanceId.trim()) { return null }
  if (typeof raw.propsVersion !== 'number' || !Number.isSafeInteger(raw.propsVersion) || raw.propsVersion <= 0) { return null }
  if (raw.placement !== 'inline' && raw.placement !== 'inspector' && raw.placement !== 'both') { return null }
  if (!isPlainSurfaceObject(raw.props)) { return null }
  if (!isPlainSurfaceObject(raw.fallback) || typeof raw.fallback.title !== 'string' || !raw.fallback.title.trim()) { return null }
  const fallback: StudioSurfaceDescriptor['fallback'] = {
    title: raw.fallback.title,
    ...(typeof raw.fallback.summary === 'string' ? { summary: raw.fallback.summary } : {}),
  }
  return {
    schema: 'kb.studio-surface/1',
    provider: 'plugin',
    ownerId: raw.ownerId.trim(),
    surfaceId: raw.surfaceId.trim(),
    instanceId: raw.instanceId.trim(),
    placement: raw.placement,
    propsVersion: raw.propsVersion,
    props: raw.props,
    fallback,
  }
}
const label = (item: ActivityItem) => item.recordType === 'activity' ? item.title
  : item.recordType === 'interaction' ? item.prompt : item.summary
const timestamp = (item: ActivityItem) => item.recordType === 'activity' ? item.updatedAt
  : item.recordType === 'event' ? item.occurredAt : undefined
const stateLabel = (item: ActivityItem) => item.recordType === 'event' ? 'Event' : item.status

function Status({ item }: { item: ActivityItem }) {
  const { t } = useLocale()
  const raw = stateLabel(item)
  const variant = raw === 'completed' ? 'success' : raw === 'failed' ? 'error'
    : raw === 'waiting' || raw === 'open' ? 'warning' : raw === 'running' ? 'info' : 'default'
  const text = item.recordType === 'event'
    ? t('activity.status.event', undefined, 'Event')
    : t(`activity.status.${raw}`, undefined, raw)
  return <UIBadge variant={variant}>{text}</UIBadge>
}

function matchesActivityView(item: ActivityRecord, view?: ActivityView, filters?: ActivityFilters) {
  if (!view) { return true }
  const terminal = ['completed', 'failed', 'cancelled'].includes(item.status)
  if (view === 'inbox' || (view === 'live' && terminal) || (view === 'history' && !terminal)) { return false }
  return (!filters?.source || item.source === filters.source) &&
    (!filters?.outcome || item.outcome === filters.outcome) &&
    (!filters?.status || item.status === filters.status) &&
    (!filters?.title || item.title.toLowerCase().includes(filters.title.toLowerCase())) &&
    (!filters?.from || item.startedAt >= filters.from) &&
    (!filters?.to || item.startedAt <= filters.to)
}

function ActivityRow({ item, selected, onSelect, depth = 0, source, revision, view, filters }: {
  item: ActivityItem; selected?: string; onSelect: (item: ActivityItem) => void; depth?: number
  source: ActivitySource; revision: number; view?: ActivityView; filters?: ActivityFilters
}) {
  const { t } = useLocale()
  const { formatDate, formatRelativeTime } = useFormatters()
  const formatDateValue = (value: string) => formatDate(value, { dateStyle: 'short', timeStyle: 'medium' })
  const [expanded, setExpanded] = useState(false)
  const [children, setChildren] = useState<ActivityRecord[]>([])
  const [token, setToken] = useState<string>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [count, setCount] = useState<number>()
  const unavailableText = t('activity.page.operationUnavailable', undefined, 'The operation is unavailable.')
  useEffect(() => {
    if (!expanded || item.recordType !== 'activity') { return }
    let valid = true
    setLoading(true)
    void source.children(item.id).then(result => {
      if (valid) { setChildren(result.records); setCount(result.count); setToken(result.nextPageToken); setError(undefined) }
    }).catch(err => { if (valid) { setError(message(err, unavailableText)) } }).finally(() => { if (valid) { setLoading(false) } })
    return () => { valid = false }
  }, [expanded, item.id, item.recordType, source, revision, unavailableText])
  const visibleChildren = children.filter(child => matchesActivityView(child, view, filters))
  const more = async () => {
    if (!token) { return }
    try {
      const result = await source.children(item.id, token)
      setChildren(previous => [...previous, ...result.records.filter(child => !previous.some(old => old.id === child.id))])
      setToken(result.nextPageToken)
    } catch (err) { setError(message(err, unavailableText)) }
  }
  return <div>
    <div className={styles.row} data-selected={selected === item.id} style={{ paddingInlineStart: depth * 18 }}>
      {item.recordType === 'activity'
        ? <UIButton variant="text" size="small"
            aria-label={expanded
              ? t('activity.row.collapse', { title: item.title }, `Collapse ${item.title}`)
              : t('activity.row.expand', { title: item.title }, `Expand ${item.title}`)}
            aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
            icon={<UIIcon name={expanded ? 'chevron-down' : 'chevron-right'} size="sm" />} />
        : <span className={styles.expand}><UIIcon name={item.recordType === 'event' ? 'clock-3' : 'bell'} size="sm" /></span>}
      <UIButton variant="text" htmlType="button" className={styles.rowButton} data-selected={selected === item.id} onClick={() => onSelect(item)}>
        <span className={styles.rowTitle}>{label(item)}</span>
        <UITooltip title={timestamp(item) ? formatDateValue(timestamp(item)!) : undefined}>
          <span className={styles.rowMeta}>
            {item.recordType !== 'interaction' && item.source}{timestamp(item) && ' · ' + formatRelativeTime(timestamp(item)!)}
            {item.recordType === 'activity' && item.progress?.message && ' · ' + item.progress.message}
          </span>
        </UITooltip>
      </UIButton>
      <Status item={item} />
    </div>
    {expanded && <div>
      {!loading && count !== undefined && count > 0 && <div className={styles.childSummary}>
        {t('activity.row.childCount', { count }, `${count} ${count === 1 ? 'child' : 'children'}`)} · {Object.entries(visibleChildren.reduce<Record<string, number>>((totals, child) => {
          totals[child.status] = (totals[child.status] ?? 0) + 1
          return totals
        }, {})).map(([status, amount]) => `${amount} ${t(`activity.status.${status}`, undefined, status)}`).join(' · ')}{token ? t('activity.row.loadedSuffix', undefined, ' (loaded)') : ''}
      </div>}
      {loading && <div className={styles.childNote}>{t('activity.row.loadingChildren', undefined, 'Loading children…')}</div>}
      {error && <div role="alert" className={styles.childNote}>{error}</div>}
      {!loading && !error && !children.length && <div className={styles.childNote}>{t('activity.row.noChildren', undefined, 'No child activities')}</div>}
      {visibleChildren.map(child => <ActivityRow key={child.id} item={child} selected={selected} onSelect={onSelect} depth={depth + 1} source={source} revision={revision} view={view} filters={filters} />)}
      {token && <UIButton variant="text" onClick={() => { void more() }}>{t('activity.row.moreChildren', undefined, 'More children')}</UIButton>}
    </div>}
  </div>
}

type Schema = { type?: string; properties?: Record<string, { type?: string; title?: string; enum?: unknown[] }>; required?: string[] }
function InteractionForm({ item, onAccepted }: { item: ActivityInteraction; onAccepted: () => void }) {
  const { t } = useLocale()
  const { activity: source } = useDataSources()
  const [value, setValue] = useState('')
  const [fields, setFields] = useState<Record<string, string>>({})
  const [error, setError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const pending = useRef<{ answer: string; key: string } | undefined>(undefined)
  const schema = item.inputSchema as Schema
  const submit = async (answer: unknown) => {
    setBusy(true); setError(undefined)
    try {
      const serialized = JSON.stringify(answer)
      if (!pending.current || pending.current.answer !== serialized) { pending.current = { answer: serialized, key: key() } }
      await source.answer({ id: item.id, expectedVersion: item.version, answer, requestKey: pending.current.key })
      pending.current = undefined
      onAccepted()
    } catch (err) { setError(message(err, t('activity.page.operationUnavailable', undefined, 'The operation is unavailable.'))) } finally { setBusy(false) }
  }
  if (item.status !== 'open') {
    const statusText = t(`activity.status.${item.status}`, undefined, item.status)
    return <p>{t('activity.interaction.requestStatus', { status: statusText }, `Request is ${item.status}.`)}</p>
  }
  return <form className={styles.form} onSubmit={event => {
    event.preventDefault()
    if (item.kind === 'form') {
      const missing = (schema.required ?? []).find(field => !fields[field]?.trim())
      if (missing) {
        setError(t('activity.interaction.requiredField', { field: missing }, `Required field: ${missing}`))
        return
      }
      const answer = Object.fromEntries(Object.entries(fields).map(([field, val]) => {
        const definition = schema.properties?.[field]
        const type = definition?.type
        if (definition?.enum) { return [field, definition.enum[Number(val)]] }
        return [field, type === 'number' || type === 'integer' ? Number(val) : type === 'boolean' ? val === 'true' : val]
      }))
      void submit(answer)
    } else { void submit(value) }
  }}>
    {item.kind === 'choice' ? <div className={styles.actions}>{(item.choices ?? []).map((choice, index) =>
      <UIButton key={index} disabled={busy} onClick={() => { void submit(choice) }}>{typeof choice === 'string' ? choice : JSON.stringify(choice)}</UIButton>)}</div>
      : item.kind === 'acknowledgement' ? <UIButton variant="primary" loading={busy} onClick={() => { void submit(true) }}>{t('activity.interaction.acknowledge', undefined, 'Acknowledge')}</UIButton>
      : item.kind === 'form' ? <>
        {Object.entries(schema.properties ?? {}).map(([field, definition]) => <label key={field}>
          {definition.title ?? field}{schema.required?.includes(field) && ' *'}
          {definition.enum || definition.type === 'boolean'
            ? <UISelect aria-label={definition.title ?? field} value={fields[field] || undefined} placeholder={t('activity.interaction.selectOption', undefined, 'Select an option')}
                options={definition.enum
                  ? definition.enum.map((option, index) => ({ value: String(index), label: typeof option === 'string' ? option : JSON.stringify(option) }))
                  : ['true', 'false'].map(option => ({ value: option, label: option }))}
                onChange={val => setFields(previous => ({ ...previous, [field]: String(val) }))} />
            : <UIInput value={fields[field] ?? ''} onChange={val => setFields(previous => ({ ...previous, [field]: val }))} />}
        </label>)}
        <UIButton variant="primary" htmlType="submit" loading={busy}>{t('activity.interaction.submitAnswer', undefined, 'Submit answer')}</UIButton>
      </> : item.kind === 'text' ? <>
        <label>{t('activity.interaction.answerLabel', undefined, 'Answer')}<UIInput value={value} onChange={setValue} /></label>
        <UIButton variant="primary" htmlType="submit" loading={busy}>{t('activity.interaction.submitAnswer', undefined, 'Submit answer')}</UIButton>
      </> : <p>{t('activity.interaction.unsupportedType', undefined, 'This request type is not supported.')}</p>}
    {error && <p role="alert">{error}</p>}
  </form>
}

function Inspector({ item, source, onRefresh, revision, onUnavailable }: { item: ActivityItem; source: ActivitySource; onRefresh: () => void; revision: number; onUnavailable: () => void }) {
  const { t } = useLocale()
  const { formatDate } = useFormatters()
  const formatDateValue = (value: string) => formatDate(value, { dateStyle: 'short', timeStyle: 'medium' })
  const navigate = useNavigate()
  const [record, setRecord] = useState<ActivityItem>(item)
  const [actions, setActions] = useState<ActivityActionDescriptor[]>([])
  const [interactionAction, setInteractionAction] = useState<{ enabled: boolean; reason?: string }>()
  const [parentReferences, setParentReferences] = useState<ActivityReference[]>([])
  const parentId = item.recordType === 'interaction' ? item.activityId : undefined
  const { openDestination, dialog } = useActivityNavigation(item.id)
  useEffect(() => {
    let current = true
    if (parentId) {
      void requestReferences(source, parentId).then(refs => {
        if (current) { setParentReferences(refs) }
      }).catch(() => { if (current) { setParentReferences([]) } })
    }
    return () => { current = false }
  }, [parentId, source])
  const commandKeys = useRef(new Map<string, string>())
  const [subscribed, setSubscribed] = useState(false)
  const [notice, setNotice] = useState<string>()
  const [pendingControl, setPendingControl] = useState<{ action: string; id: string }>()
  const [busy, setBusy] = useState(false)
  const [expiredLocally, setExpiredLocally] = useState(false)
  const expiresAt = record.recordType === 'interaction' ? record.expiresAt : undefined
  useEffect(() => {
    if (record.recordType !== 'interaction' || record.status !== 'open' || !expiresAt) {
      setExpiredLocally(false)
      return
    }
    const remaining = Date.parse(expiresAt) - Date.now()
    if (!Number.isFinite(remaining) || remaining <= 0) {
      setExpiredLocally(true)
      return
    }
    setExpiredLocally(false)
    const timer = window.setTimeout(() => {
      setExpiredLocally(true)
      onRefresh()
    }, Math.min(remaining, 2_147_483_647))
    return () => window.clearTimeout(timer)
  }, [record.id, record.recordType, record.status, expiresAt, onRefresh])
  const surfaceDescriptor = record.recordType === 'interaction'
    && record.status === 'open'
    && !expiredLocally
    && interactionAction?.enabled === true
    ? parseActivitySurface(record.surface)
    : null
  useEffect(() => {
    let valid = true
    void source.read(item.id).then(result => {
      if (valid) {
        setRecord(result.record)
        setActions(result.actions)
        setInteractionAction(result.interactionAction)
        const receipt = result.lastControl
        if (receipt?.action && ['pending', 'uncertain', 'delivered'].includes(receipt.status)) {
          setPendingControl(previous => previous ?? { action: receipt.action!, id: receipt.id })
        }
      }
    }).catch(() => { if (valid) { onUnavailable() } })
    if (item.recordType === 'activity') {
      void source.subscriptions().then(result => {
        if (valid) { setSubscribed(result.records.some(entry => entry.id === item.id && entry.subscribed)) }
      }).catch(() => {})
    }
    return () => { valid = false }
  }, [item.id, item.recordType, source, revision, onUnavailable])
  useEffect(() => {
    if (!pendingControl) { return }
    let valid = true
    const check = () => {
      void source.read(item.id).then(result => {
        if (!valid) { return }
        const state = controlReceiptState(pendingControl.id, result.lastControl)
        if (state === 'waiting') { return }
        setRecord(result.record)
        setActions(result.actions)
        setPendingControl(undefined)
        setNotice(state === 'rejected'
          ? t('activity.inspector.controlRejected', undefined, 'The owner could not apply the command.')
          : t('activity.inspector.controlApplied', undefined, 'The owner applied the command.'))
      }).catch(() => {})
    }
    check()
    const timer = setInterval(check, 3000)
    return () => { valid = false; clearInterval(timer) }
  }, [pendingControl, item.id, source, t])
  const run = async (operation: () => Promise<unknown>, success: string) => {
    setBusy(true); setNotice(undefined)
    try { await operation(); setNotice(success || undefined); onRefresh() }
    catch (err) { setNotice(message(err, t('activity.page.operationUnavailable', undefined, 'The operation is unavailable.'))) }
    finally { setBusy(false) }
  }
  const resolve = async (reference: ActivityReference) => {
    try {
      const destination = await resolveActivityHref(source, reference, window.location.origin)
      openDestination(destination)
    } catch (err) { setNotice(message(err, t('activity.page.operationUnavailable', undefined, 'The operation is unavailable.'))) }
  }
  const references = record.recordType === 'interaction' ? parentReferences : record.references
  return <aside className={styles.inspector} aria-label={t('activity.inspector.ariaLabel', undefined, 'Activity details')}>
    {dialog}
    <div className={styles.eyebrow}>{t('activity.inspector.eyebrow', undefined, 'Details')}</div>
    <h2>{label(record)}</h2>
    <Status item={record} />
    {record.recordType === 'activity' && <>
      {record.stale && <p role="status">{t('activity.inspector.staleNotice', undefined, 'Updates are overdue. Last known state shown.')}</p>}
      {record.summary && <p>{record.summary}</p>}
      {record.outcome && <p>{t('activity.inspector.outcomePrefix', { outcome: typeof record.outcome === 'string' ? record.outcome : JSON.stringify(record.outcome) }, `Outcome · ${typeof record.outcome === 'string' ? record.outcome : JSON.stringify(record.outcome)}`)}</p>}
      {record.progress && <div className={styles.detailBlock}>
        <h3>{t('activity.inspector.progress', undefined, 'Progress')}</h3>
        {record.progress.message && <p>{record.progress.message}</p>}
        {record.progress.completed !== undefined && <p>{record.progress.completed}{record.progress.total !== undefined ? ' / ' + record.progress.total : ''} {record.progress.unit ?? t('activity.inspector.completedUnit', undefined, 'completed')}</p>}
        {record.progress.total !== undefined && record.progress.total > 0 && record.progress.completed !== undefined && (() => {
          const progressStatus = record.status === 'failed'
            ? 'exception'
            : record.status === 'completed'
              ? 'success'
              : record.status === 'cancelled'
                ? 'normal'
                : 'active'
          const strokeColor = record.status === 'failed'
            ? 'var(--error-text, var(--color-error))'
            : record.status === 'cancelled'
              ? 'var(--text-tertiary)'
              : undefined
          return <UIProgress aria-label={t('activity.inspector.progress', undefined, 'Progress')} showInfo={false}
            status={progressStatus}
            {...(strokeColor ? { strokeColor } : {})}
            percent={Math.min(100, Math.max(0, record.progress.completed / record.progress.total * 100))} />
        })()}
      </div>}
      <div className={styles.detailBlock}>
        <h3>{t('activity.inspector.actions', undefined, 'Actions')}</h3>
        <div className={styles.actions}>
          <UIButton disabled={busy} icon={<UIIcon name={subscribed ? 'bell-off' : 'bell'} size="sm" />}
            onClick={() => {
              void run(async () => {
                if (subscribed) { await source.unsubscribe(record.id, key()) }
                else { await source.subscribe(record.id, key()) }
                setSubscribed(!subscribed)
              }, subscribed
                ? t('activity.inspector.unsubscribedNotice', undefined, 'Unsubscribed.')
                : t('activity.inspector.subscribedNotice', undefined, 'Subscribed.'))
            }}>
            {subscribed
              ? t('activity.inspector.unsubscribe', undefined, 'Unsubscribe')
              : t('activity.inspector.subscribe', undefined, 'Subscribe')}
          </UIButton>
          {actions.map(action => {
            const actionLabel = formatActionLabel(action.action, t)
            const actionIcon = action.action.trim().toLowerCase() === 'retry' ? <UIIcon name="rotate-cw" size="sm" /> : undefined
            return <UIButton key={action.action} disabled={busy || !action.enabled || !!pendingControl} title={action.reason}
              icon={actionIcon}
              onClick={() => {
                const operation = record.id + ':' + record.version + ':' + action.action
                const requestKey = commandKeys.current.get(operation) ?? key()
                commandKeys.current.set(operation, requestKey)
                void run(async () => {
                  const receipt = await source.control({ id: record.id, action: action.action, expectedVersion: record.version, requestKey })
                  if (!receipt || typeof receipt !== 'object' || !('id' in receipt) || typeof receipt.id !== 'string') {
                    throw new Error(t('activity.inspector.controlReceiptUnavailable', undefined, 'The control receipt is unavailable.'))
                  }
                  commandKeys.current.delete(operation)
                  setPendingControl({ action: action.action, id: receipt.id })
                }, '')
              }}>
              {actionLabel}
            </UIButton>
          })}
        </div>
        {pendingControl && <p role="status">{t('activity.inspector.controlAccepted', { action: formatActionLabel(pendingControl.action, t) }, `${formatActionLabel(pendingControl.action, t)} accepted. Waiting for the owner.`)}</p>}
        {actions.filter(action => !action.enabled && action.reason).map(action => <p key={action.action}>{formatActionLabel(action.action, t)} · {action.reason}</p>)}
      </div>
    </>}
    {record.recordType === 'event' && <p>{record.summary}</p>}
    {record.recordType === 'interaction' && record.status === 'open' && !expiredLocally && (interactionAction?.enabled
      ? <>
          {surfaceDescriptor && (
            <div className={styles.surfaceSlot}>
              <UISurfaceSlot descriptor={surfaceDescriptor} placement="inspector" />
            </div>
          )}
          <InteractionForm key={record.id + ':' + record.version} item={record} onAccepted={() => {
            setRecord({ ...record, status: 'accepted' })
            setNotice(t('activity.inspector.answerAccepted', undefined, 'Answer accepted. Waiting for the owner.'))
            onRefresh()
          }} />
        </>
      : <p>{interactionAction?.reason ?? t('activity.inspector.answerUnavailable', undefined, 'Answering is unavailable until permission is verified.')}</p>)}
    {record.recordType === 'interaction' && record.status === 'open' && expiredLocally && (
      <p>{t('activity.interaction.requestStatus', { status: t('activity.status.expired', undefined, 'expired') }, 'Request is expired.')}</p>
    )}
    <dl className={styles.metadata}>
      <dt>{t('activity.inspector.recordId', undefined, 'Record ID')}</dt>
      <dd>
        <span className={styles.recordIdCell}>
          <UITooltip title={record.id}><span className={styles.recordIdMono}>{shortRecordId(record.id)}</span></UITooltip>
          <UICopyButton
            value={record.id}
            label={t('activity.inspector.copyId', undefined, 'Copy')}
            copiedLabel={t('activity.inspector.copied', undefined, 'Copied')}
          />
        </span>
      </dd>
      {record.recordType !== 'interaction' && <><dt>{t('activity.inspector.source', undefined, 'Source')}</dt><dd>{record.source}</dd></>}
      {timestamp(record) && <><dt>{t('activity.inspector.updated', undefined, 'Updated')}</dt><dd>{formatDateValue(timestamp(record)!)}</dd></>}
      {record.recordType === 'activity' && record.parentId && <><dt>{t('activity.inspector.parent', undefined, 'Parent')}</dt><dd><UIButton variant="link" size="small" onClick={() => navigate('/p/activity?record=' + encodeURIComponent(record.parentId!))}>{t('activity.inspector.parentActivity', undefined, 'Parent activity')}</UIButton></dd></>}
      {record.recordType === 'interaction' && <><dt>{t('activity.inspector.activity', undefined, 'Activity')}</dt><dd><Link to={'/p/activity?record=' + encodeURIComponent(record.activityId)}>{t('activity.inspector.parentActivity', undefined, 'Parent activity')}</Link></dd></>}
      {record.recordType === 'interaction' && record.expiresAt && <><dt>{t('activity.inspector.expires', undefined, 'Expires')}</dt><dd>{formatDateValue(record.expiresAt)}</dd></>}
    </dl>
    {references.length > 0 && <div className={styles.detailBlock}>
      <h3>{t('activity.inspector.references', undefined, 'References')}</h3>
      {references.map((reference, index) => <UIButton key={index} variant="text" icon={<UIIcon name="file-text" size="sm" />}
        onClick={() => { void resolve(reference) }}>{reference.label}</UIButton>)}
    </div>}
    {notice && <p role="status" className={styles.notice}>{notice}</p>}
  </aside>
}

function ActivityViewPanel({ view, filters, source }: { view: ActivityView; filters: ActivityFilters; source: ActivitySource }) {
  const { t } = useLocale()
  const { formatDate } = useFormatters()
  const formatDateValue = (value: string) => formatDate(value, { dateStyle: 'short', timeStyle: 'medium' })
  const feed = useActivityFeed(source, view, filters)
  const [selected, setSelected] = useState<ActivityItem>()
  const [notifications, setNotifications] = useState<ActivityNotification[]>([])
  const [notificationError, setNotificationError] = useState<string>()
  const unavailableText = t('activity.page.operationUnavailable', undefined, 'The operation is unavailable.')
  useEffect(() => {
    if (view !== 'inbox') { return }
    let valid = true
    void source.notifications().then(result => { if (valid) { setNotifications(result.records); setNotificationError(undefined) } })
      .catch(err => { if (valid) { setNotificationError(message(err, unavailableText)) } })
    return () => { valid = false }
  }, [source, view, feed.revision, unavailableText])
  const markRead = async (notification: ActivityNotification) => {
    try {
      const updated = await source.markRead(notification.id, key())
      setNotifications(previous => previous.map(item => item.id === updated.id ? updated : item))
    } catch (err) { setNotificationError(message(err, unavailableText)) }
  }
  const activityIds = new Set(feed.records.filter(item => item.recordType === 'activity').map(item => item.id))
  const records = feed.records.filter(item => item.recordType !== 'activity' || !item.parentId || !activityIds.has(item.parentId))
  const clearSelection = useMemo(() => () => setSelected(undefined), [])
  const current = selected && (feed.records.find(item => item.id === selected.id) ?? selected)
  const listAria = view === 'inbox'
    ? t('activity.views.inboxAria', undefined, 'Requests')
    : view === 'live'
      ? t('activity.views.liveAria', undefined, 'Live activity')
      : t('activity.views.historyAria', undefined, 'Activity history')
  const listHeading = view === 'inbox'
    ? t('activity.views.inboxHeading', undefined, 'Pending requests')
    : view === 'live'
      ? t('activity.views.liveHeading', undefined, 'Current work')
      : t('activity.views.historyHeading', undefined, 'Recent history')
  return <>
    {view === 'inbox' && notifications.some(notification => !notification.readAt) && <section className={styles.notifications}>
      <h2>{t('activity.notifications.heading', undefined, 'Notifications')}</h2>
      {notifications.filter(notification => !notification.readAt).map(notification => <div key={notification.id} className={styles.notification}>
        <UIButton variant="text" onClick={() => {
          void source.read(notification.interactionId ?? notification.activityId).then(result => setSelected(result.record))
            .catch(err => setNotificationError(message(err, unavailableText)))
        }}>{notification.type} · {formatDateValue(notification.createdAt)}</UIButton>
        <UIButton variant="text" onClick={() => { void markRead(notification) }}>{t('activity.notifications.markRead', undefined, 'Mark notification read')}</UIButton>
      </div>)}
    </section>}
    {notificationError && <div className={styles.errorState} role="alert"><span>{localizeActivityError(notificationError, t)}</span></div>}
    <div className={styles.workspace}>
      <section className={styles.list} aria-label={listAria}>
        <div className={styles.listHeading}>{listHeading}</div>
        {feed.loading && <p className={styles.empty}>{t('activity.page.loading', undefined, 'Loading activity…')}</p>}
        {feed.error && <div className={styles.errorState} role="alert"><span>{localizeActivityError(feed.error, t)}</span> <UIButton size="small" onClick={feed.reload}>{t('activity.views.retry', undefined, 'Retry')}</UIButton></div>}
        {!feed.loading && !feed.error && !records.length && <p className={styles.empty}>{view === 'inbox' ? t('activity.views.inboxEmpty', undefined, 'No pending requests.') : t('activity.views.empty', undefined, 'No activity to show.')}</p>}
        {records.map(item => <ActivityRow key={item.id} item={item} selected={selected?.id} onSelect={setSelected} source={source} revision={feed.revision} view={view} filters={filters} />)}
        {feed.nextPageToken && <UIButton variant="text" onClick={() => { void feed.loadMore() }}>{t('activity.views.loadMore', undefined, 'Load more')}</UIButton>}
      </section>
      {current && <Inspector key={current.id} item={current} source={source} onRefresh={feed.reload} revision={feed.revision} onUnavailable={clearSelection} />}
    </div>
  </>
}

function ProjectActivity({ projectId, source, headerProps }: {
  projectId: string
  source: ActivitySource
  headerProps: { title: string; description: string }
}) {
  const { t } = useLocale()
  const [params, setParams] = useSearchParams()
  const sourceFilter = params.get('source') ?? ''
  const outcome = params.get('outcome') ?? ''
  const time = params.get('time') ?? ''
  const setFilter = (name: string, value: string) => {
    setParams(previous => {
      const next = new URLSearchParams(previous)
      if (value) { next.set(name, value) } else { next.delete(name) }
      return next
    }, { replace: true })
  }
  const filters = useMemo<ActivityFilters>(() => ({
    ...(sourceFilter.trim() ? { source: sourceFilter.trim() } : {}),
    ...(outcome ? { outcome } : {}),
    ...(time ? { from: new Date(Date.now() - Number(time) * 3600000).toISOString() } : {}),
  }), [sourceFilter, outcome, time])
  const emptyFilters = useMemo<ActivityFilters>(() => ({}), [])
  const tabs = <UITabs syncUrl items={([
    ['inbox', t('activity.tabs.inbox', undefined, 'For you')],
    ['live', t('activity.tabs.live', undefined, 'Live')],
    ['history', t('activity.tabs.history', undefined, 'History')],
  ] as const).map(([view, title]) => ({
    key: view, label: title,
    children: <>
      {view === 'history' && <div className={styles.filters}>
        <UIInput aria-label={t('activity.filters.sourceLabel', undefined, 'Source')} placeholder={t('activity.filters.sourcePlaceholder', undefined, 'Filter by source')} value={sourceFilter} onChange={value => setFilter('source', value)} allowClear />
        <UISelect aria-label={t('activity.filters.timeRangeLabel', undefined, 'Time range')} value={time} onChange={value => setFilter('time', String(value))} options={[
          { value: '', label: t('activity.filters.allTime', undefined, 'All time') },
          { value: '24', label: t('activity.filters.last24h', undefined, 'Last 24 hours') },
          { value: '168', label: t('activity.filters.last7d', undefined, 'Last 7 days') },
          { value: '720', label: t('activity.filters.last30d', undefined, 'Last 30 days') },
        ]} />
        <UISelect aria-label={t('activity.filters.outcomeLabel', undefined, 'Outcome')} value={outcome} onChange={value => setFilter('outcome', String(value))} options={[
          { value: '', label: t('activity.filters.allOutcomes', undefined, 'All outcomes') },
          ...['completed', 'failed', 'cancelled'].map(value => ({ value, label: t(`activity.status.${value}`, undefined, value) })),
        ]} />
      </div>}
      {view === 'inbox' && <AsyncEvidencePanel projectId={projectId} />}
      <ActivityViewPanel key={view} view={view} filters={view === 'history' ? filters : emptyFilters} source={source} />
    </>,
  }))} />
  return <UIPageHeader {...headerProps} tabs={tabs} />
}

export function ActivityPage() {
  const { t } = useLocale()
  const { projectId } = useProjectContext()
  const { activity } = useDataSources()
  const [params, setParams] = useSearchParams()
  const previousProject = useRef(projectId)
  useEffect(() => {
    if (previousProject.current === projectId) { return }
    previousProject.current = projectId
    setParams(previous => {
      const next = new URLSearchParams(previous)
      next.delete('record')
      next.delete('activityId')
      return next
    }, { replace: true })
  }, [projectId, setParams])
  const recordId = params.get('record') ?? params.get('activityId')
  const headerProps = {
    title: t('activity.page.title', undefined, 'Activity'),
    description: t('activity.page.description', undefined, 'Live runs, pending approvals, and workspace history'),
  }
  return <UIPage>
    {projectId ? recordId ? (
      <>
        <UIPageHeader {...headerProps} />
        <ActivityRecordPage key={projectId + ':' + recordId} id={recordId} source={activity} />
      </>
    ) : (
      <ProjectActivity key={projectId} projectId={projectId} source={activity} headerProps={headerProps} />
    ) : (
      <>
        <UIPageHeader {...headerProps} />
        <p>{t('activity.page.selectProject', undefined, 'Select a project to view activity.')}</p>
      </>
    )}
  </UIPage>
}

function ActivityRecordPage({ id, source }: { id: string; source: ActivitySource }) {
  const { t } = useLocale()
  useShellBack({ to: '/p/activity', label: t('activity.page.backToActivity', undefined, 'Back to Activity') })
  const navigate = useNavigate()
  const [item, setItem] = useState<ActivityItem>()
  const [error, setError] = useState<string>()
  const [revision, setRevision] = useState(0)
  const unavailableText = t('activity.page.operationUnavailable', undefined, 'The operation is unavailable.')
  useEffect(() => {
    let valid = true
    void source.read(id).then(result => { if (valid) { setItem(result.record) } })
      .catch(err => { if (valid) { setError(message(err, unavailableText)); setItem(undefined) } })
    return () => { valid = false }
  }, [id, source, revision, unavailableText])
  const clear = useMemo(() => () => { setItem(undefined); setError(t('activity.page.unavailable', undefined, 'Activity is unavailable.')) }, [t])
  return <>
    {error ? <div className={styles.errorState} role="alert"><span>{localizeActivityError(error, t)}</span></div> : item
      ? <div className={styles.workspace}>
          {item.recordType === 'activity' && <section className={styles.list} aria-label={t('activity.page.treeAria', undefined, 'Activity tree')}>
            <ActivityRow item={item} selected={id} source={source} revision={revision}
              onSelect={child => navigate('/p/activity?record=' + encodeURIComponent(child.id))} />
          </section>}
          <Inspector item={item} source={source} revision={revision} onRefresh={() => setRevision(n => n + 1)} onUnavailable={clear} />
        </div>
      : <p>{t('activity.page.loading', undefined, 'Loading activity…')}</p>}
  </>
}
