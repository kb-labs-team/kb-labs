export { UIFileViewer, type UIFileViewerProps } from './UIFileViewer';
export { UICodeDiffViewer, UICodeDiffViewer as UIDiffViewer } from './UICodeDiffViewer';
export type {
  UIDiffViewerProps,
  DiffViewMode,
  DiffLineSide,
  DiffLineTarget,
  CodeToken,
  CodeTokenLines,
  CodeLineTokenizer,
} from '../content/UIDiffViewer';
export {
  parseUnifiedDiff,
  computeInlineDiff,
  detectLanguageFromPath,
  isMarkdownPath,
  isImagePath,
  type ParsedDiff,
  type DiffHunk,
  type DiffLine,
  type DiffLineType,
  type SplitDiffRow,
  type SplitDiffCell,
  type InlineRange,
} from '../content/diff-parser';
export {
  tokenizeLinesTimeSliced,
  resetCodeHighlighterForTests,
  DEFAULT_CHUNK_SIZE,
  MAX_HIGHLIGHT_LINES,
  MAX_HIGHLIGHT_BYTES,
  type TokenizeTimeSlicedOptions,
} from './shiki-highlighter';
