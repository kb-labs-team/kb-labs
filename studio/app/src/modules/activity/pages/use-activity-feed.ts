import { useCallback, useEffect, useRef, useState } from 'react'
import { useEventBusContext } from '@kb-labs/studio-event-bus'
import type { ActivityFilters, ActivityItem, ActivitySource, ActivityView } from '@kb-labs/studio-data-client'

interface Feed {
  records: ActivityItem[]
  cursor?: string
  nextPageToken?: string
  loading: boolean
  error?: string
  revision: number
}

const initial: Feed = { records: [], loading: true, revision: 0 }
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'Activity is unavailable.'

export function useActivityFeed(source: ActivitySource, view: ActivityView, filters: ActivityFilters) {
  const [feed, setFeed] = useState<Feed>(initial)
  const [refresh, setRefresh] = useState(0)
  const generation = useRef(0)
  const bus = useEventBusContext()
  const reload = useCallback(() => setRefresh(value => value + 1), [])

  useEffect(() => {
    const current = ++generation.current
    let disposed = false
    let cursor: string | undefined
    let checking = false
    const active = () => !disposed && generation.current === current
    setFeed(initial)
    const snapshot = async () => {
      const result = await source.snapshot({ view, filters, pageSize: 100 })
      if (!active()) { return }
      cursor = result.cursor
      setFeed(previous => ({ ...result, loading: false, revision: previous.revision + 1 }))
    }
    const check = async () => {
      if (!active() || checking) { return }
      checking = true
      try {
        if (!cursor) { await snapshot(); return }
        let more = true
        let changed = false
        while (more && active()) {
          const result = await source.changes(cursor)
          cursor = result.cursor
          more = result.more
          changed ||= result.transitions.length > 0
        }
        if (changed && active()) { await snapshot() }
      } catch {
        // A cursor can expire or lose authorization. Discard its rows before resync.
        if (active()) {
          setFeed(initial)
          cursor = undefined
          try { await snapshot() } catch (error) {
            if (active()) { setFeed({ ...initial, loading: false, error: errorMessage(error) }) }
          }
        }
      } finally { checking = false }
    }
    void check()
    const timer = window.setInterval(() => { void check() }, 15000)
    const reconnect = () => { void check() }
    const unsubscribe = bus.subscribe<{ projectId?: string }>('activity:changed', () => { void check() }, 'studio', 'activity')
    window.addEventListener('online', reconnect)
    return () => {
      disposed = true
      window.clearInterval(timer)
      unsubscribe()
      window.removeEventListener('online', reconnect)
    }
  }, [source, view, filters, refresh, bus])

  const loadMore = useCallback(async () => {
    if (!feed.nextPageToken) { return }
    const current = generation.current
    try {
      const result = await source.snapshot({ view, filters, pageSize: 100, pageToken: feed.nextPageToken })
      if (current !== generation.current) { return }
      setFeed(previous => ({
        ...previous,
        records: [...previous.records, ...result.records.filter(item => !previous.records.some(existing => existing.id === item.id))],
        nextPageToken: result.nextPageToken,
      }))
    } catch (error) {
      if (current === generation.current) { setFeed(previous => ({ ...previous, error: errorMessage(error) })) }
    }
  }, [feed.nextPageToken, source, view, filters])

  return { ...feed, reload, loadMore }
}
