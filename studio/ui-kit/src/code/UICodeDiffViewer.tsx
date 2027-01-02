import * as React from 'react';
import { UIDiffViewer as CoreUIDiffViewer, type UIDiffViewerProps } from '../content/UIDiffViewer';
import { tokenizeLinesTimeSliced } from './shiki-highlighter';

/**
 * Shiki-powered diff viewer (`@kb-labs/sdk/studio-code`).
 * Uses `@shikijs/engine-javascript` time-sliced tokenization (zero WASM, zero Worker).
 */
export function UICodeDiffViewer(props: Omit<UIDiffViewerProps, 'tokenizeLines'>) {
  return <CoreUIDiffViewer {...props} tokenizeLines={tokenizeLinesTimeSliced} />;
}
