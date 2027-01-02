import React, { Suspense } from 'react';
import { UISkeletonDetail } from '@kb-labs/sdk/studio';
import type { UIDiffViewerProps, UIFileViewerProps } from '@kb-labs/sdk/studio-code';

const LazyUIFileViewerImpl = React.lazy(() =>
  import('@kb-labs/sdk/studio-code').then((mod) => ({ default: mod.UIFileViewer })),
);

const LazyUICodeDiffViewerImpl = React.lazy(() =>
  import('@kb-labs/sdk/studio-code').then((mod) => ({ default: mod.UICodeDiffViewer })),
);

/**
 * Lazy wrapper around `@kb-labs/sdk/studio-code`'s `UIFileViewer` so Shiki
 * (`@shikijs/engine-javascript`) stays out of the initial Agents Studio bundle.
 */
export function LazyFileViewer(props: UIFileViewerProps) {
  return (
    <Suspense fallback={<UISkeletonDetail variant="document" />}>
      <LazyUIFileViewerImpl {...props} />
    </Suspense>
  );
}

/**
 * Lazy wrapper around `@kb-labs/sdk/studio-code`'s `UICodeDiffViewer`.
 */
export function LazyCodeDiffViewer(props: Omit<UIDiffViewerProps, 'tokenizeLines'>) {
  return (
    <Suspense fallback={<UISkeletonDetail variant="code" />}>
      <LazyUICodeDiffViewerImpl {...props} />
    </Suspense>
  );
}
