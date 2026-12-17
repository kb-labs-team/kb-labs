import { useLayoutEffect, useRef, useState } from 'react'
import { UIButton, UIModal } from '@kb-labs/studio-ui-kit'
import type { resolveActivityHref } from './request-reference'

type Destination = Awaited<ReturnType<typeof resolveActivityHref>>

/** Keep consent outside the bell popup so closing the popup cannot confirm a link. */
export function useActivityNavigation(scope: string) {
  const [pending, setPending] = useState<Destination>()
  const cancel = () => setPending(undefined)
  const activeScope = useRef<string | undefined>(scope)
  useLayoutEffect(() => {
    activeScope.current = scope
    setPending(undefined)
    return () => { activeScope.current = undefined }
  }, [scope])

  function openDestination(destination: Destination) {
    if (activeScope.current !== scope) { return }
    if (destination.external) { setPending(destination) }
    else { window.location.assign(destination.href) }
  }

  const dialog = pending && <UIModal open title="Open external link?" onCancel={cancel}
    footer={<>
      <UIButton autoFocus onClick={cancel}>Cancel</UIButton>
      <UIButton variant="primary" onClick={() => {
        cancel()
        if (activeScope.current === scope) { window.location.assign(pending.href) }
      }}>Open external link</UIButton>
    </>}>
    <p>You are leaving Studio. Check the destination before continuing.</p>
    <p dir="ltr" style={{ overflowWrap: 'anywhere' }}><strong>{pending.host}</strong></p>
    <p dir="ltr" style={{ overflowWrap: 'anywhere', maxHeight: '35dvh', overflow: 'auto' }}><code>{pending.href}</code></p>
  </UIModal>
  return { openDestination, dialog }
}
