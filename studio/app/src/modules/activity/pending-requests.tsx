import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { useLocale } from '@kb-labs/studio-hooks'
import { UIBox, UIButton, UITypographyText } from '@kb-labs/studio-ui-kit'
import type { ActivityInteraction } from '@kb-labs/core-platform'
import type { ActivitySource } from '@kb-labs/studio-data-client'
import { requestReferences, resolveActivityHref } from './request-reference'

/** Mounted only while the bell is open, keyed to the active project. */
export function PendingRequests({ source, close, onDestination }: {
  source: ActivitySource
  close: () => void
  onDestination: (destination: Awaited<ReturnType<typeof resolveActivityHref>>) => void
}) {
  const { t } = useLocale()
  const [items, setItems] = useState<ActivityInteraction[]>()
  const [error, setError] = useState<string>()
  const [opening, setOpening] = useState<string>()
  const active = useRef(false)
  const unavailableText = t('activity.pendingRequests.unavailable', undefined, 'Pending requests are unavailable.')
  useEffect(() => {
    active.current = true
    let current = true
    // Strict Mode can dispose a mount before it has issued the inbox read.
    queueMicrotask(() => {
      if (!current) { return }
      void source.snapshot({ view: 'inbox', pageSize: 5 }).then(result => {
        if (current) { setItems(result.records.filter((item): item is ActivityInteraction => item.recordType === 'interaction')) }
      }).catch(() => { if (current) { setError(unavailableText) } })
    })
    return () => { active.current = false; current = false }
  }, [source, unavailableText])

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
      setError(t('activity.pendingRequests.linkUnavailable', undefined, 'Link unavailable. Review the request in Activity.'))
    } finally { setOpening(undefined) }
  }
  return <section aria-label={t('activity.pendingRequests.ariaLabel', undefined, 'Pending requests')} style={{ padding: 'var(--space-3, 12px) var(--space-4, 16px)', borderBottom: '1px solid var(--border-primary)' }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
      <UITypographyText strong>{t('activity.pendingRequests.heading', undefined, 'Pending requests')}</UITypographyText>
      <Link to="/p/activity" onClick={close}>{t('activity.pendingRequests.viewActivity', undefined, 'View Activity')}</Link>
    </div>
    {error && <p role="status">{error}</p>}
    {!error && !items && <UITypographyText type="secondary">{t('activity.pendingRequests.loading', undefined, 'Loading requests…')}</UITypographyText>}
    {items?.length === 0 && <UITypographyText type="secondary">{t('activity.pendingRequests.empty', undefined, 'No pending requests.')}</UITypographyText>}
    {items?.map(item => <UIBox key={item.id} mt={4} style={{ display: 'grid', gap: 6 }}>
      <UITypographyText style={{ overflowWrap: 'anywhere' }}>{item.prompt}</UITypographyText>
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
        <Link to={'/p/activity?record=' + encodeURIComponent(item.id)} onClick={close}>{t('activity.pendingRequests.reviewInActivity', undefined, 'Review in Activity')}</Link>
        <UIButton size="small" loading={opening === item.id} disabled={!!opening} onClick={() => { void openSource(item) }}>{t('activity.pendingRequests.openInContext', undefined, 'Open in context')}</UIButton>
      </div>
    </UIBox>)}
  </section>
}
