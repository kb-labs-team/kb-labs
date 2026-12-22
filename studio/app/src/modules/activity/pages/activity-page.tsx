import { requestReferences, resolveActivityHref } from '../request-reference'
import { useActivityNavigation } from '../use-activity-navigation'
import { controlReceiptState } from '../control-receipt'
import { useShellBack } from '@kb-labs/studio-hooks';
import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { Bell, BellOff, ChevronDown, ChevronRight, Clock3, FileText } from 'lucide-react'
import { formatRelativeTime, UIBadge, UIButton, UIInput, UIPage, UIPageHeader, UIProgress, UISelect, UITabs } from '@kb-labs/studio-ui-kit'
import type { ActivityRecord, ActivityInteraction, ActivityActionDescriptor } from '@kb-labs/core-platform'
import type { ActivityFilters, ActivityItem, ActivitySource, ActivityView, ActivityReference, ActivityNotification } from '@kb-labs/studio-data-client'
import { useDataSources } from '@/providers/data-sources-provider'
import { useProjectContext } from '@/providers/project-context-provider'
import { useActivityFeed } from './use-activity-feed'
import styles from './activity-page.module.css'

const key = () => globalThis.crypto.randomUUID()
const message = (error: unknown) => error instanceof Error ? error.message : 'The operation is unavailable.'
const date = (value: string) => {
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString()
}
const relative = (value: string) => formatRelativeTime(value)
const label = (item: ActivityItem) => item.recordType === 'activity' ? item.title
  : item.recordType === 'interaction' ? item.prompt : item.summary
const timestamp = (item: ActivityItem) => item.recordType === 'activity' ? item.updatedAt
  : item.recordType === 'event' ? item.occurredAt : undefined
const stateLabel = (item: ActivityItem) => item.recordType === 'event' ? 'Event' : item.status

function Status({ item }: { item: ActivityItem }) {
  const status = stateLabel(item)
  const variant = status === 'completed' ? 'success' : status === 'failed' ? 'error'
    : status === 'waiting' || status === 'open' ? 'warning' : status === 'running' ? 'info' : 'default'
  return <UIBadge variant={variant}>{status}</UIBadge>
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
  const [expanded, setExpanded] = useState(false)
  const [children, setChildren] = useState<ActivityRecord[]>([])
  const [token, setToken] = useState<string>()
  const [error, setError] = useState<string>()
  const [loading, setLoading] = useState(false)
  const [count, setCount] = useState<number>()
  useEffect(() => {
    if (!expanded || item.recordType !== 'activity') { return }
    let valid = true
    setLoading(true)
    void source.children(item.id).then(result => {
      if (valid) { setChildren(result.records); setCount(result.count); setToken(result.nextPageToken); setError(undefined) }
    }).catch(err => { if (valid) { setError(message(err)) } }).finally(() => { if (valid) { setLoading(false) } })
    return () => { valid = false }
  }, [expanded, item.id, item.recordType, source, revision])
  const visibleChildren = children.filter(child => matchesActivityView(child, view, filters))
  const more = async () => {
    if (!token) { return }
    try {
      const result = await source.children(item.id, token)
      setChildren(previous => [...previous, ...result.records.filter(child => !previous.some(old => old.id === child.id))])
      setToken(result.nextPageToken)
    } catch (err) { setError(message(err)) }
  }
  return <div>
    <div className={styles.row} data-selected={selected === item.id} style={{ paddingInlineStart: depth * 18 }}>
      {item.recordType === 'activity'
        ? <UIButton variant="text" size="small" aria-label={(expanded ? 'Collapse ' : 'Expand ') + item.title}
            aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
            icon={expanded ? <ChevronDown size={15} /> : <ChevronRight size={15} />} />
        : <span className={styles.expand}>{item.recordType === 'event' ? <Clock3 size={15} /> : <Bell size={15} />}</span>}
      <button className={styles.rowButton} data-selected={selected === item.id} onClick={() => onSelect(item)}>
        <span className={styles.rowTitle}>{label(item)}</span>
        <span className={styles.rowMeta} title={timestamp(item) ? date(timestamp(item)!) : undefined}>
          {item.recordType !== 'interaction' && item.source}{timestamp(item) && ' · ' + relative(timestamp(item)!)}
          {item.recordType === 'activity' && item.progress?.message && ' · ' + item.progress.message}
        </span>
      </button>
      <Status item={item} />
    </div>
    {expanded && <div>
      {!loading && count !== undefined && count > 0 && <div className={styles.childSummary}>
        {count} {count === 1 ? 'child' : 'children'} · {Object.entries(visibleChildren.reduce<Record<string, number>>((totals, child) => {
          totals[child.status] = (totals[child.status] ?? 0) + 1
          return totals
        }, {})).map(([status, amount]) => amount + ' ' + status).join(' · ')}{token ? ' (loaded)' : ''}
      </div>}
      {loading && <div className={styles.childNote}>Loading children…</div>}
      {error && <div role="alert" className={styles.childNote}>{error}</div>}
      {!loading && !error && !children.length && <div className={styles.childNote}>No child activities</div>}
      {visibleChildren.map(child => <ActivityRow key={child.id} item={child} selected={selected} onSelect={onSelect} depth={depth + 1} source={source} revision={revision} view={view} filters={filters} />)}
      {token && <UIButton variant="text" onClick={() => { void more() }}>More children</UIButton>}
    </div>}
  </div>
}

type Schema = { type?: string; properties?: Record<string, { type?: string; title?: string; enum?: unknown[] }>; required?: string[] }
function InteractionForm({ item, onAccepted }: { item: ActivityInteraction; onAccepted: () => void }) {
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
    } catch (err) { setError(message(err)) } finally { setBusy(false) }
  }
  if (item.status !== 'open') { return <p>Request is {item.status}.</p> }
  return <form className={styles.form} onSubmit={event => {
    event.preventDefault()
    if (item.kind === 'form') {
      const missing = (schema.required ?? []).find(field => !fields[field]?.trim())
      if (missing) { setError('Required field: ' + missing); return }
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
      : item.kind === 'acknowledgement' ? <UIButton variant="primary" loading={busy} onClick={() => { void submit(true) }}>Acknowledge</UIButton>
      : item.kind === 'form' ? <>
        {Object.entries(schema.properties ?? {}).map(([field, definition]) => <label key={field}>
          {definition.title ?? field}{schema.required?.includes(field) && ' *'}
          {definition.enum || definition.type === 'boolean'
            ? <UISelect aria-label={definition.title ?? field} value={fields[field] || undefined} placeholder="Select an option"
                options={definition.enum
                  ? definition.enum.map((option, index) => ({ value: String(index), label: typeof option === 'string' ? option : JSON.stringify(option) }))
                  : ['true', 'false'].map(option => ({ value: option, label: option }))}
                onChange={val => setFields(previous => ({ ...previous, [field]: String(val) }))} />
            : <UIInput value={fields[field] ?? ''} onChange={val => setFields(previous => ({ ...previous, [field]: val }))} />}
        </label>)}
        <UIButton variant="primary" htmlType="submit" loading={busy}>Submit answer</UIButton>
      </> : item.kind === 'text' ? <>
        <label>Answer<UIInput value={value} onChange={setValue} /></label>
        <UIButton variant="primary" htmlType="submit" loading={busy}>Submit answer</UIButton>
      </> : <p>This request type is not supported.</p>}
    {error && <p role="alert">{error}</p>}
  </form>
}

function Inspector({ item, source, onRefresh, revision, onUnavailable }: { item: ActivityItem; source: ActivitySource; onRefresh: () => void; revision: number; onUnavailable: () => void }) {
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
        setNotice(state === 'rejected' ? 'The owner could not apply the command.' : 'The owner applied the command.')
      }).catch(() => {})
    }
    check()
    const timer = setInterval(check, 3000)
    return () => { valid = false; clearInterval(timer) }
  }, [pendingControl, item.id, source])
  const run = async (operation: () => Promise<unknown>, success: string) => {
    setBusy(true); setNotice(undefined)
    try { await operation(); setNotice(success || undefined); onRefresh() } catch (err) { setNotice(message(err)) } finally { setBusy(false) }
  }
  const resolve = async (reference: ActivityReference) => {
    try {
      const destination = await resolveActivityHref(source, reference, window.location.origin)
      openDestination(destination)
    } catch (err) { setNotice(message(err)) }
  }
  const references = record.recordType === 'interaction' ? parentReferences : record.references
  return <aside className={styles.inspector} aria-label="Activity details">
    {dialog}
    <div className={styles.eyebrow}>Details</div>
    <h2>{label(record)}</h2>
    <Status item={record} />
    {record.recordType === 'activity' && <>
      {record.stale && <p role="status">Updates are overdue. Last known state shown.</p>}
      {record.summary && <p>{record.summary}</p>}
      {record.outcome && <p>Outcome · {typeof record.outcome === 'string' ? record.outcome : JSON.stringify(record.outcome)}</p>}
      {record.progress && <div className={styles.detailBlock}>
        <h3>Progress</h3>
        {record.progress.message && <p>{record.progress.message}</p>}
        {record.progress.completed !== undefined && <p>{record.progress.completed}{record.progress.total !== undefined ? ' / ' + record.progress.total : ''} {record.progress.unit ?? 'completed'}</p>}
        {record.progress.total !== undefined && record.progress.total > 0 && record.progress.completed !== undefined &&
          <UIProgress aria-label="Progress" showInfo={false}
            percent={Math.min(100, Math.max(0, record.progress.completed / record.progress.total * 100))} />}
      </div>}
      <div className={styles.detailBlock}>
        <h3>Actions</h3>
        <div className={styles.actions}>
          <UIButton disabled={busy} icon={subscribed ? <BellOff size={15} /> : <Bell size={15} />}
            onClick={() => { void run(async () => { if (subscribed) { await source.unsubscribe(record.id, key()) } else { await source.subscribe(record.id, key()) } setSubscribed(!subscribed) }, subscribed ? 'Unsubscribed.' : 'Subscribed.') }}>
            {subscribed ? 'Unsubscribe' : 'Subscribe'}
          </UIButton>
          {actions.map(action => <UIButton key={action.action} disabled={busy || !action.enabled || !!pendingControl} title={action.reason}
            onClick={() => {
              const operation = record.id + ':' + record.version + ':' + action.action
              const requestKey = commandKeys.current.get(operation) ?? key()
              commandKeys.current.set(operation, requestKey)
              void run(async () => {
                const receipt = await source.control({ id: record.id, action: action.action, expectedVersion: record.version, requestKey })
                if (!receipt || typeof receipt !== 'object' || !('id' in receipt) || typeof receipt.id !== 'string') {
                  throw new Error('The control receipt is unavailable.')
                }
                commandKeys.current.delete(operation)
                setPendingControl({ action: action.action, id: receipt.id })
              }, '')
            }}>
            {action.action}
          </UIButton>)}
        </div>
        {pendingControl && <p role="status">{pendingControl.action} accepted. Waiting for the owner.</p>}
        {actions.filter(action => !action.enabled && action.reason).map(action => <p key={action.action}>{action.action} · {action.reason}</p>)}
      </div>
    </>}
    {record.recordType === 'event' && <p>{record.summary}</p>}
    {record.recordType === 'interaction' && record.status === 'open' && (interactionAction?.enabled
      ? <InteractionForm key={record.id + ':' + record.version} item={record} onAccepted={() => {
          setRecord({ ...record, status: 'accepted' })
          setNotice('Answer accepted. Waiting for the owner.')
          onRefresh()
        }} />
      : <p>{interactionAction?.reason ?? 'Answering is unavailable until permission is verified.'}</p>)}
    <dl className={styles.metadata}>
      <dt>Record ID</dt><dd>{record.id}</dd>
      {record.recordType !== 'interaction' && <><dt>Source</dt><dd>{record.source}</dd></>}
      {timestamp(record) && <><dt>Updated</dt><dd>{date(timestamp(record)!)}</dd></>}
      {record.recordType === 'activity' && record.parentId && <><dt>Parent</dt><dd><UIButton variant="link" size="small" onClick={() => navigate('/p/activity?record=' + encodeURIComponent(record.parentId!))}>Parent activity</UIButton></dd></>}
      {record.recordType === 'interaction' && <><dt>Activity</dt><dd><Link to={'/p/activity?record=' + encodeURIComponent(record.activityId)}>Parent activity</Link></dd></>}
      {record.recordType === 'interaction' && record.expiresAt && <><dt>Expires</dt><dd>{date(record.expiresAt)}</dd></>}
    </dl>
    {references.length > 0 && <div className={styles.detailBlock}>
      <h3>References</h3>
      {references.map((reference, index) => <UIButton key={index} variant="text" icon={<FileText size={15} />}
        onClick={() => { void resolve(reference) }}>{reference.label}</UIButton>)}
    </div>}
    {notice && <p role="status" className={styles.notice}>{notice}</p>}
  </aside>
}

function ActivityViewPanel({ view, filters, source }: { view: ActivityView; filters: ActivityFilters; source: ActivitySource }) {
  const feed = useActivityFeed(source, view, filters)
  const [selected, setSelected] = useState<ActivityItem>()
  const [notifications, setNotifications] = useState<ActivityNotification[]>([])
  const [notificationError, setNotificationError] = useState<string>()
  useEffect(() => {
    if (view !== 'inbox') { return }
    let valid = true
    void source.notifications().then(result => { if (valid) { setNotifications(result.records); setNotificationError(undefined) } })
      .catch(err => { if (valid) { setNotificationError(message(err)) } })
    return () => { valid = false }
  }, [source, view, feed.revision])
  const markRead = async (notification: ActivityNotification) => {
    try {
      const updated = await source.markRead(notification.id, key())
      setNotifications(previous => previous.map(item => item.id === updated.id ? updated : item))
    } catch (err) { setNotificationError(message(err)) }
  }
  const activityIds = new Set(feed.records.filter(item => item.recordType === 'activity').map(item => item.id))
  const records = feed.records.filter(item => item.recordType !== 'activity' || !item.parentId || !activityIds.has(item.parentId))
  const clearSelection = useMemo(() => () => setSelected(undefined), [])
  const current = selected && (feed.records.find(item => item.id === selected.id) ?? selected)
  return <>
    {view === 'inbox' && notifications.some(notification => !notification.readAt) && <section className={styles.notifications}>
      <h2>Notifications</h2>
      {notifications.filter(notification => !notification.readAt).map(notification => <div key={notification.id} className={styles.notification}>
        <UIButton variant="text" onClick={() => {
          void source.read(notification.interactionId ?? notification.activityId).then(result => setSelected(result.record))
            .catch(err => setNotificationError(message(err)))
        }}>{notification.type} · {date(notification.createdAt)}</UIButton>
        <UIButton variant="text" onClick={() => { void markRead(notification) }}>Mark notification read</UIButton>
      </div>)}
    </section>}
    {notificationError && <p role="alert">{notificationError}</p>}
    <div className={styles.workspace}>
      <section className={styles.list} aria-label={view === 'inbox' ? 'Requests' : view === 'live' ? 'Live activity' : 'Activity history'}>
        <div className={styles.listHeading}>{view === 'inbox' ? 'Pending requests' : view === 'live' ? 'Current work' : 'Recent history'}</div>
        {feed.loading && <p className={styles.empty}>Loading activity…</p>}
        {feed.error && <div className={styles.empty} role="alert">{feed.error} <UIButton onClick={feed.reload}>Retry</UIButton></div>}
        {!feed.loading && !feed.error && !records.length && <p className={styles.empty}>{view === 'inbox' ? 'No pending requests.' : 'No activity to show.'}</p>}
        {records.map(item => <ActivityRow key={item.id} item={item} selected={selected?.id} onSelect={setSelected} source={source} revision={feed.revision} view={view} filters={filters} />)}
        {feed.nextPageToken && <UIButton variant="text" onClick={() => { void feed.loadMore() }}>Load more</UIButton>}
      </section>
      {current && <Inspector key={current.id} item={current} source={source} onRefresh={feed.reload} revision={feed.revision} onUnavailable={clearSelection} />}
    </div>
  </>
}

function ProjectActivity({ source, headerProps }: {
  source: ActivitySource
  headerProps: { title: string; description: string }
}) {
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
    ['inbox', 'For you'], ['live', 'Live'], ['history', 'History'],
  ] as const).map(([view, title]) => ({
    key: view, label: title,
    children: <>
      {view === 'history' && <div className={styles.filters}>
        <UIInput aria-label="Source" placeholder="Filter by source" value={sourceFilter} onChange={value => setFilter('source', value)} allowClear />
        <UISelect aria-label="Time range" value={time} onChange={value => setFilter('time', String(value))} options={[
          { value: '', label: 'All time' }, { value: '24', label: 'Last 24 hours' }, { value: '168', label: 'Last 7 days' }, { value: '720', label: 'Last 30 days' },
        ]} />
        <UISelect aria-label="Outcome" value={outcome} onChange={value => setFilter('outcome', String(value))} options={[
          { value: '', label: 'All outcomes' }, ...['completed', 'failed', 'cancelled'].map(value => ({ value, label: value })),
        ]} />
      </div>}
      <ActivityViewPanel key={view} view={view} filters={view === 'history' ? filters : emptyFilters} source={source} />
    </>,
  }))} />
  return <UIPageHeader {...headerProps} tabs={tabs} />
}

export function ActivityPage() {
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
    title: 'Activity',
    description: 'Live runs, pending approvals, and workspace history',
  }
  return <UIPage>
    {projectId ? recordId ? (
      <>
        <UIPageHeader {...headerProps} />
        <ActivityRecordPage key={projectId + ':' + recordId} id={recordId} source={activity} />
      </>
    ) : (
      <ProjectActivity key={projectId} source={activity} headerProps={headerProps} />
    ) : (
      <>
        <UIPageHeader {...headerProps} />
        <p>Select a project to view activity.</p>
      </>
    )}
  </UIPage>
}

function ActivityRecordPage({ id, source }: { id: string; source: ActivitySource }) {
  useShellBack({ to: '/p/activity', label: 'Back to Activity' })
  const navigate = useNavigate()
  const [item, setItem] = useState<ActivityItem>()
  const [error, setError] = useState<string>()
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    let valid = true
    void source.read(id).then(result => { if (valid) { setItem(result.record) } })
      .catch(err => { if (valid) { setError(message(err)); setItem(undefined) } })
    return () => { valid = false }
  }, [id, source, revision])
  const clear = useMemo(() => () => { setItem(undefined); setError('Activity is unavailable.') }, [])
  return <>
    {error ? <p role="alert">{error}</p> : item
      ? <div className={styles.workspace}>
          {item.recordType === 'activity' && <section className={styles.list} aria-label="Activity tree">
            <ActivityRow item={item} selected={id} source={source} revision={revision}
              onSelect={child => navigate('/p/activity?record=' + encodeURIComponent(child.id))} />
          </section>}
          <Inspector item={item} source={source} revision={revision} onRefresh={() => setRevision(n => n + 1)} onUnavailable={clear} />
        </div>
      : <p>Loading activity…</p>}
  </>
}
