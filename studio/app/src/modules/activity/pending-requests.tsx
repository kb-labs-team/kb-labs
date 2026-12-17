import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { UIButton, UITypographyText } from '@kb-labs/studio-ui-kit'
import type { ActivityInteraction } from '@kb-labs/core-platform'
import type { ActivitySource } from '@kb-labs/studio-data-client'
import { requestReferences, resolveActivityHref } from './request-reference'

/** Mounted only while the bell is open, keyed to the active project. */
export function PendingRequests({ source, close, onDestination }: {
  source: ActivitySource
  close: () => void
  onDestination: (destination: Awaited<ReturnType<typeof resolveActivityHref>>) => void
}) {
  const [items, setItems] = useState<ActivityInteraction[]>()
  const [error, setError] = useState<string>()
  const [opening, setOpening] = useState<string>()
  const active = useRef(false)
  useEffect(() => {
    active.current = true
    let current = true
    // Strict Mode can dispose a mount before it has issued the inbox read.
    queueMicrotask(() => {
      if (!current) { return }
      void source.snapshot({ view: 'inbox', pageSize: 5 }).then(result => {
        if (current) { setItems(result.records.filter((item): item is ActivityInteraction => item.recordType === 'interaction')) }
      }).catch(() => { if (current) { setError('Pending requests are unavailable.') } })
    })
    return () => { active.current = false; current = false }
  }, [source])

  async function openSource(item: ActivityInteraction) {
    setOpening(item.id)
    setError(undefined)
    try {
      const refs = await requestReferences(source, item.activityId)
      if (!active.current) { return }
      if (refs.length !== 1) {
        window.location.assign('/p/activity?record=' + encodeURIComponent(item.id))
        return
      }
      const destination = await resolveActivityHref(source, refs[0]!, window.location.origin)
      if (active.current) { close(); onDestination(destination) }
    } catch {
      setError('Link unavailable. Review the request in Activity.')
    } finally { setOpening(undefined) }
  }
  return <section aria-label="Pending requests" style={{ padding: '12px 16px', borderBottom: '1px solid var(--border-primary)' }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
      <UITypographyText strong>Pending requests</UITypographyText>
      <Link to="/p/activity" onClick={close}>View Activity</Link>
    </div>
    {error && <p role="status">{error}</p>}
    {!error && !items && <UITypographyText type="secondary">Loading requests…</UITypographyText>}
    {items?.length === 0 && <UITypographyText type="secondary">No pending requests.</UITypographyText>}
    {items?.map(item => <div key={item.id} style={{ display: 'grid', gap: 6, marginTop: 16 }}>
      <UITypographyText style={{ overflowWrap: 'anywhere' }}>{item.prompt}</UITypographyText>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <Link to={'/p/activity?record=' + encodeURIComponent(item.id)} onClick={close}>Review in Activity</Link>
        <UIButton size="small" loading={opening === item.id} disabled={!!opening} onClick={() => { void openSource(item) }}>Open in context</UIButton>
      </div>
    </div>)}
  </section>
}
