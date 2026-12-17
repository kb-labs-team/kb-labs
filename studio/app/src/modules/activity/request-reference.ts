import type { ActivityReference, ActivitySource } from '@kb-labs/studio-data-client'

/** Requests inherit navigation from their owner. Never parse links from a prompt. */
export async function requestReferences(source: Pick<ActivitySource, 'read'>, activityId: string) {
  const { record } = await source.read(activityId)
  return record.recordType === 'activity' && record.id === activityId ? record.references : []
}

export async function resolveActivityHref(source: Pick<ActivitySource, 'resolve'>, reference: ActivityReference, origin: string) {
  const result = await source.resolve(reference)
  if (result.available !== true || typeof result.href !== 'string' || !result.href.trim()) { throw new Error(result.reason ?? 'This reference is unavailable.') }
  const url = new URL(result.href, origin)
  if (url.username || url.password || !['http:', 'https:'].includes(url.protocol)) {
    throw new Error('This reference is unavailable.')
  }
  return { external: url.origin !== origin, href: url.href, host: url.host }
}
