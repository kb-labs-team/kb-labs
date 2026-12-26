import { createHash } from 'node:crypto'
import type {
  SourcePathSegment,
  WorkflowSourcePatch,
} from '@kb-labs/workflow-contracts'
import {
  isAlias,
  isMap,
  isNode,
  isScalar,
  isSeq,
  LineCounter,
  parseDocument,
  Scalar,
  type Alias,
  type Document,
  type Node,
  type Pair,
  type YAMLMap,
} from 'yaml'

export type { SourcePathSegment, WorkflowSourcePatch }

export interface SourceRange {
  startOffset: number
  endOffset: number
  startLine: number
  startCol: number
  endLine: number
  endCol: number
}

export interface YamlSyntaxError {
  message: string
  code: string
  range: SourceRange
}

export type UnsupportedYamlConstructKind =
  | 'anchor'
  | 'alias'
  | 'merge_key'
  | 'custom_tag'

export interface UnsupportedYamlConstruct {
  kind: UnsupportedYamlConstructKind
  path: readonly SourcePathSegment[]
  range: SourceRange
  detail: string
}

export interface WorkflowSourceParseResult {
  documentHash: string
  rawYaml: string
  parseStatus: 'valid' | 'invalid'
  syntaxErrors: readonly YamlSyntaxError[]
  unsupportedConstructs: readonly UnsupportedYamlConstruct[]
  specPreview: Record<string, unknown> | null
}

export type SourcePatchErrorCode =
  | 'SOURCE_YAML_INVALID'
  | 'UNSAFE_YAML_PATCH_CONSTRUCT'
  | 'PATCH_TARGET_NOT_FOUND'
  | 'PATCH_INVALID_OPERATION'

export interface TextRangeEdit {
  startOffset: number
  endOffset: number
  startLine: number
  endLine: number
  replacement: string
}

export type ApplySourcePatchResult =
  | {
      ok: true
      rawYaml: string
      documentHash: string
      changed: boolean
      changedRanges: readonly TextRangeEdit[]
    }
  | {
      ok: false
      code: SourcePatchErrorCode
      message: string
      line?: number
    }

const STANDARD_YAML_TAGS = new Set<string>([
  'tag:yaml.org,2002:str',
  'tag:yaml.org,2002:int',
  'tag:yaml.org,2002:float',
  'tag:yaml.org,2002:bool',
  'tag:yaml.org,2002:null',
  'tag:yaml.org,2002:seq',
  'tag:yaml.org,2002:map',
  'tag:yaml.org,2002:binary',
  'tag:yaml.org,2002:timestamp',
])

const YAML_PLAIN_KEY_RE = /^[A-Za-z0-9_.-]+$/
const YAML_PLAIN_SCALAR_UNSAFE_START_RE = /^[-?:,[\]{}#&*!|>'"%@`\s]/
const YAML_PLAIN_SCALAR_UNSAFE_CONTENT_RE = /:\s|\s#|[\r\n\t]|^$/
const YAML_RESERVED_PLAIN_RE =
  /^(?:true|false|null|yes|no|on|off|y|n|~|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?|0x[0-9a-fA-F]+|0o[0-7]+|[-+]?\.inf|\.nan)$/i

function sha256Hex(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function makeRange(
  startOffset: number,
  endOffset: number,
  lineCounter: LineCounter,
  length: number,
): SourceRange {
  const clampedStart = Math.max(0, Math.min(startOffset, length))
  const clampedEnd = Math.max(clampedStart, Math.min(endOffset, length))
  const startPos = lineCounter.linePos(clampedStart)
  const endPos = lineCounter.linePos(clampedEnd)
  return {
    startOffset: clampedStart,
    endOffset: clampedEnd,
    startLine: startPos.line,
    startCol: startPos.col,
    endLine: endPos.line,
    endCol: endPos.col,
  }
}

function nodeRange(
  node: Node | Alias | null | undefined,
  lineCounter: LineCounter,
  length: number,
): SourceRange {
  if (node && Array.isArray(node.range)) {
    const start = node.range[0]
    const end = node.range[1]
    return makeRange(start, end, lineCounter, length)
  }
  return makeRange(0, 0, lineCounter, length)
}

function keyToString(key: unknown): string | null {
  if (isScalar(key)) {
    if (typeof key.value === 'string') {
      return key.value
    }
    if (
      typeof key.value === 'number' ||
      typeof key.value === 'boolean' ||
      key.value === null
    ) {
      return String(key.value)
    }
  }
  return null
}

function tokenPrefixRange(
  rawYaml: string,
  node: Node | Alias,
  token: string,
  lineCounter: LineCounter,
): SourceRange {
  const baseRange = nodeRange(node, lineCounter, rawYaml.length)
  const searchEnd = baseRange.startOffset
  const foundIdx = rawYaml.lastIndexOf(token, searchEnd)
  if (foundIdx !== -1) {
    const between = rawYaml.slice(foundIdx + token.length, searchEnd)
    // Only snap back to the token if nothing except whitespace/comments separates it from the node
    if (/^(?:\s|#[^\n]*\n)*$/.test(between)) {
      return makeRange(
        foundIdx,
        Math.max(foundIdx + token.length, baseRange.endOffset),
        lineCounter,
        rawYaml.length,
      )
    }
  }
  return baseRange
}

function collectUnsupportedConstructs(
  node: unknown,
  path: readonly SourcePathSegment[],
  rawYaml: string,
  lineCounter: LineCounter,
  length: number,
  out: UnsupportedYamlConstruct[],
): void {
  if (!node) {
    return
  }

  if (isAlias(node)) {
    out.push({
      kind: 'alias',
      path,
      range: nodeRange(node, lineCounter, length),
      detail: `YAML alias *${node.source} cannot be safely patched`,
    })
    return
  }

  if (!isNode(node)) {
    return
  }

  if (typeof node.anchor === 'string' && node.anchor.length > 0) {
    out.push({
      kind: 'anchor',
      path,
      range: tokenPrefixRange(rawYaml, node, `&${node.anchor}`, lineCounter),
      detail: `YAML anchor &${node.anchor} cannot be safely patched`,
    })
  }

  if (typeof node.tag === 'string' && !STANDARD_YAML_TAGS.has(node.tag)) {
    out.push({
      kind: 'custom_tag',
      path,
      range: tokenPrefixRange(rawYaml, node, node.tag, lineCounter),
      detail: `Custom YAML tag ${node.tag} cannot be safely patched`,
    })
  }

  if (isMap(node)) {
    for (const pair of node.items) {
      const keyStr = keyToString(pair.key)
      const isMergeKey =
        isScalar(pair.key) &&
        pair.key.value === '<<' &&
        pair.key.type !== Scalar.QUOTE_SINGLE &&
        pair.key.type !== Scalar.QUOTE_DOUBLE

      if (isMergeKey) {
        const keyRng = isNode(pair.key)
          ? nodeRange(pair.key, lineCounter, length)
          : makeRange(0, 0, lineCounter, length)
        const valRng = isNode(pair.value)
          ? nodeRange(pair.value, lineCounter, length)
          : keyRng
        out.push({
          kind: 'merge_key',
          path: [...path, '<<'],
          range: makeRange(
            keyRng.startOffset,
            Math.max(keyRng.endOffset, valRng.endOffset),
            lineCounter,
            length,
          ),
          detail: 'YAML merge key << cannot be safely patched',
        })
      }

      const keyPath: readonly SourcePathSegment[] =
        keyStr !== null ? [...path, keyStr] : [...path]
      collectUnsupportedConstructs(pair.key, keyPath, rawYaml, lineCounter, length, out)
      collectUnsupportedConstructs(pair.value, keyPath, rawYaml, lineCounter, length, out)
    }
    return
  }

  if (isSeq(node)) {
    for (let i = 0; i < node.items.length; i += 1) {
      collectUnsupportedConstructs(
        node.items[i],
        [...path, i],
        rawYaml,
        lineCounter,
        length,
        out,
      )
    }
  }
}

function parseInternal(rawYaml: string): {
  doc: Document.Parsed
  lineCounter: LineCounter
  result: WorkflowSourceParseResult
} {
  const lineCounter = new LineCounter()
  const doc = parseDocument(rawYaml, {
    keepSourceTokens: true,
    lineCounter,
    strict: true,
    uniqueKeys: true,
  })

  const syntaxErrors: YamlSyntaxError[] = doc.errors.map((err) => {
    const pos = err.pos
    const startOffset = Array.isArray(pos) ? pos[0] : 0
    const endOffset = Array.isArray(pos) ? (pos[1] ?? pos[0]) : startOffset
    return {
      message: err.message,
      code: err.code,
      range: makeRange(startOffset, endOffset, lineCounter, rawYaml.length),
    }
  })

  const unsupportedConstructs: UnsupportedYamlConstruct[] = []
  if (syntaxErrors.length === 0 && doc.contents) {
    collectUnsupportedConstructs(
      doc.contents,
      [],
      rawYaml,
      lineCounter,
      rawYaml.length,
      unsupportedConstructs,
    )
  }

  const parseStatus: 'valid' | 'invalid' =
    syntaxErrors.length === 0 ? 'valid' : 'invalid'

  let specPreview: Record<string, unknown> | null = null
  if (parseStatus === 'valid' && doc.contents && isMap(doc.contents)) {
    const json: unknown = doc.toJSON()
    if (json !== null && typeof json === 'object' && !Array.isArray(json)) {
      specPreview = json as Record<string, unknown>
    }
  }

  return {
    doc,
    lineCounter,
    result: {
      documentHash: sha256Hex(rawYaml),
      rawYaml,
      parseStatus,
      syntaxErrors,
      unsupportedConstructs,
      specPreview,
    },
  }
}

export function parseWorkflowSource(rawYaml: string): WorkflowSourceParseResult {
  return parseInternal(rawYaml).result
}

function isPathPrefix(
  prefix: readonly SourcePathSegment[],
  target: readonly SourcePathSegment[],
): boolean {
  if (prefix.length > target.length) {
    return false
  }
  for (let i = 0; i < prefix.length; i += 1) {
    if (prefix[i] !== target[i]) {
      return false
    }
  }
  return true
}

function findIntersectingConstruct(
  targetPath: readonly SourcePathSegment[],
  constructs: readonly UnsupportedYamlConstruct[],
): UnsupportedYamlConstruct | null {
  for (const construct of constructs) {
    if (
      isPathPrefix(construct.path, targetPath) ||
      isPathPrefix(targetPath, construct.path)
    ) {
      return construct
    }
    if (construct.kind === 'merge_key') {
      const parentMapPath = construct.path.slice(0, -1)
      if (isPathPrefix(parentMapPath, targetPath)) {
        return construct
      }
    }
  }
  return null
}

function getLineStart(src: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, src.length))
  const idx = src.lastIndexOf('\n', clamped > 0 ? clamped - 1 : 0)
  if (clamped === 0 || idx === -1) {
    return 0
  }
  return idx + 1
}

function getLineEndWithNewline(src: string, offset: number): number {
  const clamped = Math.max(0, Math.min(offset, src.length))
  if (clamped > 0 && src[clamped - 1] === '\n') {
    return clamped
  }
  const idx = src.indexOf('\n', clamped)
  if (idx === -1) {
    return src.length
  }
  return idx + 1
}

function getIndentAt(src: string, offset: number): string {
  const lineStart = getLineStart(src, offset)
  let i = lineStart
  while (i < src.length && (src[i] === ' ' || src[i] === '\t')) {
    i += 1
  }
  return src.slice(lineStart, i)
}

function getPairFromMap(map: YAMLMap, key: string): Pair | null {
  for (const pair of map.items) {
    if (keyToString(pair.key) === key) {
      return pair
    }
  }
  return null
}

function getNodeAtPath(
  root: Node | null,
  path: readonly SourcePathSegment[],
): Node | null {
  let current: unknown = root
  for (const seg of path) {
    if (isMap(current) && typeof seg === 'string') {
      const pair = getPairFromMap(current, seg)
      if (!pair) {
        return null
      }
      current = pair.value
    } else if (isSeq(current) && typeof seg === 'number') {
      if (seg < 0 || seg >= current.items.length) {
        return null
      }
      current = current.items[seg]
    } else {
      return null
    }
  }
  return isNode(current) ? current : null
}

function formatKey(key: string): string {
  if (
    YAML_PLAIN_KEY_RE.test(key) &&
    !YAML_RESERVED_PLAIN_RE.test(key) &&
    !YAML_PLAIN_SCALAR_UNSAFE_START_RE.test(key)
  ) {
    return key
  }
  return JSON.stringify(key)
}

function canUsePlainString(value: string): boolean {
  if (value.length === 0) {
    return false
  }
  if (value.trim() !== value) {
    return false
  }
  if (YAML_PLAIN_SCALAR_UNSAFE_START_RE.test(value)) {
    return false
  }
  if (YAML_PLAIN_SCALAR_UNSAFE_CONTENT_RE.test(value)) {
    return false
  }
  if (YAML_RESERVED_PLAIN_RE.test(value)) {
    return false
  }
  return true
}

function formatSingleQuoted(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function formatScalarValue(
  value: string | number | boolean | null,
  existing: Scalar | null,
  blockIndent: string,
): { text: string; includesTrailingNewline: boolean } {
  if (value === null) {
    return { text: 'null', includesTrailingNewline: false }
  }
  if (typeof value === 'boolean') {
    return { text: value ? 'true' : 'false', includesTrailingNewline: false }
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      return {
        text: Number.isNaN(value) ? '.nan' : value > 0 ? '.inf' : '-.inf',
        includesTrailingNewline: false,
      }
    }
    return { text: String(value), includesTrailingNewline: false }
  }

  // String value
  if (value.includes('\n')) {
    const chomp =
      value.endsWith('\n') ? (value.endsWith('\n\n') ? '+' : '') : '-'
    const styleChar =
      existing?.type === Scalar.BLOCK_FOLDED ? '>' : '|'
    const bodyLines = (chomp === '-' ? value : value.replace(/\n$/, '')).split('\n')
    const indented = bodyLines
      .map((line) => (line.length === 0 ? '' : `${blockIndent}${line}`))
      .join('\n')
    return {
      text: `${styleChar}${chomp}\n${indented}\n`,
      includesTrailingNewline: true,
    }
  }

  if (existing?.type === Scalar.QUOTE_DOUBLE) {
    return { text: JSON.stringify(value), includesTrailingNewline: false }
  }
  if (existing?.type === Scalar.QUOTE_SINGLE) {
    return { text: formatSingleQuoted(value), includesTrailingNewline: false }
  }
  if (canUsePlainString(value)) {
    return { text: value, includesTrailingNewline: false }
  }
  return { text: JSON.stringify(value), includesTrailingNewline: false }
}

function formatYamlValueLines(
  value: unknown,
  indent: string,
): string[] {
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number'
  ) {
    return [formatScalarValue(value, null, `${indent}  `).text]
  }
  if (typeof value === 'string') {
    if (value.includes('\n')) {
      const chomp = value.endsWith('\n') ? (value.endsWith('\n\n') ? '+' : '') : '-'
      const bodyLines = (chomp === '-' ? value : value.replace(/\n$/, '')).split('\n')
      return [
        `|${chomp}`,
        ...bodyLines.map((line) => (line.length === 0 ? '' : `${indent}  ${line}`)),
      ]
    }
    return [formatScalarValue(value, null, `${indent}  `).text]
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return ['[]']
    }
    const lines: string[] = []
    for (const item of value) {
      lines.push(...formatSeqItem(item, indent).split('\n'))
    }
    return lines
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).filter(
      ([, v]) => v !== undefined,
    )
    if (entries.length === 0) {
      return ['{}']
    }
    const lines: string[] = []
    for (const [k, v] of entries) {
      const fk = formatKey(k)
      if (
        v === null ||
        typeof v === 'boolean' ||
        typeof v === 'number' ||
        (typeof v === 'string' && !v.includes('\n'))
      ) {
        lines.push(`${indent}${fk}: ${formatScalarValue(v, null, `${indent}  `).text}`)
      } else if (typeof v === 'string' && v.includes('\n')) {
        const rendered = formatYamlValueLines(v, indent)
        lines.push(`${indent}${fk}: ${rendered[0]}`)
        for (let i = 1; i < rendered.length; i += 1) {
          lines.push(rendered[i]!)
        }
      } else if (Array.isArray(v) && v.length === 0) {
        lines.push(`${indent}${fk}: []`)
      } else if (
        typeof v === 'object' &&
        !Array.isArray(v) &&
        Object.entries(v as Record<string, unknown>).filter(([, inner]) => inner !== undefined)
          .length === 0
      ) {
        lines.push(`${indent}${fk}: {}`)
      } else if (
        Array.isArray(v) &&
        v.every(
          (item) =>
            item === null ||
            typeof item === 'boolean' ||
            typeof item === 'number' ||
            (typeof item === 'string' && !item.includes('\n')),
        )
      ) {
        const inline = v
          .map((item) =>
            formatScalarValue(
              item as string | number | boolean | null,
              null,
              `${indent}  `,
            ).text,
          )
          .join(', ')
        lines.push(`${indent}${fk}: [${inline}]`)
      } else {
        lines.push(`${indent}${fk}:`)
        lines.push(...formatYamlValueLines(v, `${indent}  `))
      }
    }
    return lines
  }
  return [JSON.stringify(String(value))]
}

function formatMapEntry(
  key: string,
  value: unknown,
  indent: string,
): string {
  const fk = formatKey(key)
  if (
    value === null ||
    typeof value === 'boolean' ||
    typeof value === 'number' ||
    (typeof value === 'string' && !value.includes('\n'))
  ) {
    return `${indent}${fk}: ${formatScalarValue(value, null, `${indent}  `).text}`
  }
  if (typeof value === 'string' && value.includes('\n')) {
    const rendered = formatYamlValueLines(value, indent)
    return `${indent}${fk}: ${rendered.join('\n')}`
  }
  if (Array.isArray(value) && value.length === 0) {
    return `${indent}${fk}: []`
  }
  if (
    Array.isArray(value) &&
    value.every(
      (item) =>
        item === null ||
        typeof item === 'boolean' ||
        typeof item === 'number' ||
        (typeof item === 'string' && !item.includes('\n')),
    )
  ) {
    const inline = value
      .map((item) =>
        formatScalarValue(
          item as string | number | boolean | null,
          null,
          `${indent}  `,
        ).text,
      )
      .join(', ')
    return `${indent}${fk}: [${inline}]`
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
      .length === 0
  ) {
    return `${indent}${fk}: {}`
  }
  return `${indent}${fk}:\n${formatYamlValueLines(value, `${indent}  `).join('\n')}`
}

function formatSeqItem(value: unknown, indent: string): string {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const lines = formatYamlValueLines(value, `${indent}  `)
    if (lines.length === 0 || lines[0] === '{}') {
      return `${indent}- {}`
    }
    const first = lines[0]!.slice(`${indent}  `.length)
    const rest = lines.slice(1)
    return [`${indent}- ${first}`, ...rest].join('\n')
  }
  const lines = formatYamlValueLines(value, `${indent}  `)
  return `${indent}- ${lines.join('\n')}`
}

function pairSpan(src: string, pair: Pair): { start: number; end: number } {
  const keyStart =
    isNode(pair.key) && Array.isArray(pair.key.range) ? pair.key.range[0] : 0
  const valEnd =
    isNode(pair.value) && Array.isArray(pair.value.range)
      ? pair.value.range[1]
      : isNode(pair.key) && Array.isArray(pair.key.range)
        ? pair.key.range[1]
        : keyStart
  return {
    start: getLineStart(src, keyStart),
    end: getLineEndWithNewline(src, valEnd),
  }
}

function seqItemSpan(src: string, item: Node | Alias): { start: number; end: number } {
  const startOffset = Array.isArray(item.range) ? item.range[0] : 0
  const endOffset = Array.isArray(item.range) ? item.range[1] : startOffset
  return {
    start: getLineStart(src, startOffset),
    end: getLineEndWithNewline(src, endOffset),
  }
}

function getMapIndent(src: string, map: YAMLMap, parentIndent: string): string {
  if (map.items.length > 0 && isNode(map.items[0]!.key) && Array.isArray(map.items[0]!.key.range)) {
    return getIndentAt(src, map.items[0]!.key.range[0])
  }
  return `${parentIndent}  `
}

function getMapInsertPosition(src: string, map: YAMLMap): number {
  const lastPair = map.items[map.items.length - 1]
  if (lastPair) {
    return pairSpan(src, lastPair).end
  }
  if (Array.isArray(map.range)) {
    return getLineEndWithNewline(src, map.range[1])
  }
  return src.length
}

function applyEdit(
  src: string,
  lineCounter: LineCounter,
  startOffset: number,
  endOffset: number,
  replacement: string,
): { next: string; edit: TextRangeEdit } {
  const startLine = lineCounter.linePos(Math.max(0, Math.min(startOffset, src.length))).line
  const endLine = lineCounter.linePos(Math.max(0, Math.min(endOffset, src.length))).line
  const next = src.slice(0, startOffset) + replacement + src.slice(endOffset)
  return {
    next,
    edit: {
      startOffset,
      endOffset,
      startLine,
      endLine,
      replacement,
    },
  }
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true
  }
  if (
    a === null ||
    b === null ||
    typeof a !== 'object' ||
    typeof b !== 'object'
  ) {
    return false
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false
    }
    return a.every((item, idx) => deepEqual(item, b[idx]))
  }
  const aObj = a as Record<string, unknown>
  const bObj = b as Record<string, unknown>
  const aKeys = Object.keys(aObj).filter((k) => aObj[k] !== undefined)
  const bKeys = Object.keys(bObj).filter((k) => bObj[k] !== undefined)
  if (aKeys.length !== bKeys.length) {
    return false
  }
  return aKeys.every(
    (k) => Object.prototype.hasOwnProperty.call(bObj, k) && deepEqual(aObj[k], bObj[k]),
  )
}

function insertIntoMap(
  src: string,
  lineCounter: LineCounter,
  map: YAMLMap,
  parentKey: Pair | null,
  key: string,
  value: unknown,
  parentIndent: string,
): { next: string; edit: TextRangeEdit } {
  const entryIndent = getMapIndent(src, map, parentIndent)
  const entryText = formatMapEntry(key, value, entryIndent)

  if (map.flow) {
    const startOffset = Array.isArray(map.range) ? map.range[0] : 0
    const endOffset = Array.isArray(map.range) ? map.range[1] : startOffset
    const closeIdx = src.lastIndexOf('}', endOffset)
    const inlineVal =
      typeof value === 'object' && value !== null
        ? JSON.stringify(value)
        : formatScalarValue(
            value as string | number | boolean | null,
            null,
            entryIndent,
          ).text
    const inlinePair = `${formatKey(key)}: ${inlineVal}`
    if (map.items.length === 0) {
      return applyEdit(src, lineCounter, startOffset, endOffset, `{ ${inlinePair} }`)
    }
    const before = src.slice(0, closeIdx).trimEnd()
    const sep = before.endsWith(',') ? ' ' : ', '
    return applyEdit(
      src,
      lineCounter,
      before.length,
      closeIdx,
      `${sep}${inlinePair} `,
    )
  }

  // Empty block map (no pairs)
  if (map.items.length === 0 && parentKey && isNode(parentKey.key) && Array.isArray(parentKey.key.range)) {
    const keyEndLine = getLineEndWithNewline(src, parentKey.key.range[1])
    const needsLeadingNewline = keyEndLine === src.length && !src.endsWith('\n')
    const replacement = `${needsLeadingNewline ? '\n' : ''}${entryText}\n`
    return applyEdit(src, lineCounter, keyEndLine, keyEndLine, replacement)
  }

  const insertPos = getMapInsertPosition(src, map)
  const needsLeadingNewline = insertPos > 0 && src[insertPos - 1] !== '\n'
  const replacement = `${needsLeadingNewline ? '\n' : ''}${entryText}\n`
  return applyEdit(src, lineCounter, insertPos, insertPos, replacement)
}

function replacePairValue(
  src: string,
  lineCounter: LineCounter,
  pair: Pair,
  key: string,
  newValue: unknown,
  mapIndent: string,
): { next: string; edit: TextRangeEdit } {
  const valNode = pair.value
  const pairStart =
    isNode(pair.key) && Array.isArray(pair.key.range)
      ? getLineStart(src, pair.key.range[0])
      : 0
  const valEnd =
    isNode(valNode) && Array.isArray(valNode.range)
      ? valNode.range[1]
      : isNode(pair.key) && Array.isArray(pair.key.range)
        ? pair.key.range[1]
        : pairStart
  const fullEnd = getLineEndWithNewline(src, valEnd)
  const trailingNewline =
    fullEnd > 0 && src[fullEnd - 1] === '\n' ? '\n' : ''
  const entry = formatMapEntry(key, newValue, mapIndent)
  return applyEdit(src, lineCounter, pairStart, fullEnd, `${entry}${trailingNewline}`)
}

function removePairFromMap(
  src: string,
  lineCounter: LineCounter,
  map: YAMLMap,
  parentPair: Pair | null,
  targetPair: Pair,
): { next: string; edit: TextRangeEdit } {
  if (map.flow) {
    const idx = map.items.indexOf(targetPair)
    const kStart =
      isNode(targetPair.key) && Array.isArray(targetPair.key.range)
        ? targetPair.key.range[0]
        : 0
    const vEnd =
      isNode(targetPair.value) && Array.isArray(targetPair.value.range)
        ? targetPair.value.range[1]
        : kStart
    let rmStart = kStart
    let rmEnd = vEnd
    if (map.items.length === 1) {
      const mStart = Array.isArray(map.range) ? map.range[0] : 0
      const mEnd = Array.isArray(map.range) ? map.range[1] : mStart
      return applyEdit(src, lineCounter, mStart, mEnd, '{}')
    }
    if (idx < map.items.length - 1) {
      const nextComma = src.indexOf(',', vEnd)
      if (nextComma !== -1) {
        rmEnd = nextComma + 1
        while (rmEnd < src.length && src[rmEnd] === ' ') {
          rmEnd += 1
        }
      }
    } else {
      const prevComma = src.lastIndexOf(',', kStart)
      if (prevComma !== -1) {
        rmStart = prevComma
        while (rmStart > 0 && src[rmStart - 1] === ' ') {
          rmStart -= 1
        }
      }
    }
    return applyEdit(src, lineCounter, rmStart, rmEnd, '')
  }

  const span = pairSpan(src, targetPair)
  if (map.items.length === 1 && parentPair && isNode(parentPair.key) && Array.isArray(parentPair.key.range)) {
    const parentValEnd = getLineEndWithNewline(src, parentPair.key.range[1])
    const keyIndent = getIndentAt(src, parentPair.key.range[0])
    const keyText = keyToString(parentPair.key) ?? ''
    const hasNewline = span.end > 0 && src[span.end - 1] === '\n'
    return applyEdit(
      src,
      lineCounter,
      getLineStart(src, parentPair.key.range[0]),
      Math.max(parentValEnd, span.end),
      `${keyIndent}${formatKey(keyText)}: {}${hasNewline ? '\n' : ''}`,
    )
  }

  return applyEdit(src, lineCounter, span.start, span.end, '')
}

function getParentPair(
  root: Node | null,
  parentPath: readonly SourcePathSegment[],
): Pair | null {
  if (parentPath.length === 0 || !root) {
    return null
  }
  const grandParent = getNodeAtPath(root, parentPath.slice(0, -1))
  const last = parentPath[parentPath.length - 1]
  if (isMap(grandParent) && typeof last === 'string') {
    return getPairFromMap(grandParent, last)
  }
  return null
}

function applySinglePatch(
  src: string,
  patch: WorkflowSourcePatch,
):
  | { ok: true; next: string; edit: TextRangeEdit | null }
  | { ok: false; code: SourcePatchErrorCode; message: string; line?: number } {
  const { doc, lineCounter, result } = parseInternal(src)
  if (result.parseStatus === 'invalid') {
    return {
      ok: false,
      code: 'SOURCE_YAML_INVALID',
      message: result.syntaxErrors[0]?.message ?? 'Workflow YAML is invalid',
      line: result.syntaxErrors[0]?.range.startLine,
    }
  }

  const root = isNode(doc.contents) ? doc.contents : null
  if (!root || !isMap(root)) {
    return {
      ok: false,
      code: 'SOURCE_YAML_INVALID',
      message: 'Workflow YAML root must be a mapping',
      line: 1,
    }
  }

  const guardPath = (
    path: readonly SourcePathSegment[],
  ): { ok: false; code: SourcePatchErrorCode; message: string; line?: number } | null => {
    const hit = findIntersectingConstruct(path, result.unsupportedConstructs)
    if (hit) {
      return {
        ok: false,
        code: 'UNSAFE_YAML_PATCH_CONSTRUCT',
        message: hit.detail,
        line: hit.range.startLine,
      }
    }
    return null
  }

  switch (patch.op) {
    case 'set_scalar': {
      if (patch.path.length === 0) {
        return {
          ok: false,
          code: 'PATCH_INVALID_OPERATION',
          message: 'set_scalar requires a non-empty path',
        }
      }
      const blocked = guardPath(patch.path)
      if (blocked) {
        return blocked
      }

      const existing = getNodeAtPath(root, patch.path)
      if (existing) {
        if (isAlias(existing)) {
          return {
            ok: false,
            code: 'UNSAFE_YAML_PATCH_CONSTRUCT',
            message: `YAML alias *${existing.source} cannot be safely patched`,
            line: nodeRange(existing, lineCounter, src.length).startLine,
          }
        }
        if (!isScalar(existing)) {
          return {
            ok: false,
            code: 'PATCH_INVALID_OPERATION',
            message: `Target at ${patch.path.join('.')} is not a scalar`,
            line: nodeRange(existing, lineCounter, src.length).startLine,
          }
        }
        if (Object.is(existing.value, patch.value)) {
          return { ok: true, next: src, edit: null }
        }
        if (!Array.isArray(existing.range)) {
          return {
            ok: false,
            code: 'PATCH_TARGET_NOT_FOUND',
            message: `Missing source range for ${patch.path.join('.')}`,
          }
        }

        const startOffset = existing.range[0]
        let endOffset = existing.range[1]
        const parentIndent = getIndentAt(src, startOffset)
        const formatted = formatScalarValue(
          patch.value,
          existing,
          `${parentIndent}  `,
        )

        let replacement = formatted.text
        const existingSlice = src.slice(startOffset, endOffset)
        const existingEndsWithNewline = existingSlice.endsWith('\n')

        if (formatted.includesTrailingNewline && !existingEndsWithNewline) {
          // Keep any trailing inline comment on its own line? Block scalars own their line.
          endOffset = getLineEndWithNewline(src, endOffset)
          if (endOffset === src.length && !src.endsWith('\n')) {
            replacement = formatted.text.replace(/\n$/, '')
          }
        } else if (!formatted.includesTrailingNewline && existingEndsWithNewline) {
          replacement = `${formatted.text}\n`
        }

        const { next, edit } = applyEdit(
          src,
          lineCounter,
          startOffset,
          endOffset,
          replacement,
        )
        return { ok: true, next, edit }
      }

      // Create missing key inside existing parent map
      const parentPath = patch.path.slice(0, -1)
      const leaf = patch.path[patch.path.length - 1]
      const parent = parentPath.length === 0 ? root : getNodeAtPath(root, parentPath)
      if (!parent || !isMap(parent) || typeof leaf !== 'string') {
        return {
          ok: false,
          code: 'PATCH_TARGET_NOT_FOUND',
          message: `Parent map not found for ${patch.path.join('.')}`,
        }
      }

      const parentPair = getParentPair(root, parentPath)
      const parentIndent =
        parentPair && isNode(parentPair.key) && Array.isArray(parentPair.key.range)
          ? getIndentAt(src, parentPair.key.range[0])
          : ''
      const { next, edit } = insertIntoMap(
        src,
        lineCounter,
        parent,
        parentPair,
        leaf,
        patch.value,
        parentIndent,
      )
      return { ok: true, next, edit }
    }

    case 'delete_key': {
      if (patch.path.length === 0) {
        return {
          ok: false,
          code: 'PATCH_INVALID_OPERATION',
          message: 'delete_key requires a non-empty path',
        }
      }
      const blocked = guardPath(patch.path)
      if (blocked) {
        return blocked
      }
      const parentPath = patch.path.slice(0, -1)
      const leaf = patch.path[patch.path.length - 1]
      const parent = parentPath.length === 0 ? root : getNodeAtPath(root, parentPath)
      if (!parent) {
        return {
          ok: false,
          code: 'PATCH_TARGET_NOT_FOUND',
          message: `Parent not found for ${patch.path.join('.')}`,
        }
      }

      if (isMap(parent) && typeof leaf === 'string') {
        const pair = getPairFromMap(parent, leaf)
        if (!pair) {
          return { ok: true, next: src, edit: null }
        }
        const parentPair = getParentPair(root, parentPath)
        const { next, edit } = removePairFromMap(
          src,
          lineCounter,
          parent,
          parentPair,
          pair,
        )
        return { ok: true, next, edit }
      }

      if (isSeq(parent) && typeof leaf === 'number') {
        if (leaf < 0 || leaf >= parent.items.length || !Number.isInteger(leaf)) {
          return {
            ok: false,
            code: 'PATCH_TARGET_NOT_FOUND',
            message: `Sequence index ${leaf} out of range at ${parentPath.join('.')}`,
          }
        }
        const item = parent.items[leaf]
        if (!isNode(item) && !isAlias(item)) {
          return {
            ok: false,
            code: 'PATCH_TARGET_NOT_FOUND',
            message: `Sequence item ${leaf} is missing`,
          }
        }
        const span = seqItemSpan(src, item)
        const { next, edit } = applyEdit(src, lineCounter, span.start, span.end, '')
        return { ok: true, next, edit }
      }

      return {
        ok: false,
        code: 'PATCH_INVALID_OPERATION',
        message: `Cannot delete ${patch.path.join('.')}`,
      }
    }

    case 'set_on_manual': {
      const blocked = guardPath(['on', 'manual'])
      if (blocked) {
        return blocked
      }
      const onPair = getPairFromMap(root, 'on')
      if (!onPair) {
        const { next, edit } = insertIntoMap(
          src,
          lineCounter,
          root,
          null,
          'on',
          { manual: patch.enabled },
          '',
        )
        return { ok: true, next, edit }
      }
      if (!isMap(onPair.value)) {
        return {
          ok: false,
          code: 'PATCH_INVALID_OPERATION',
          message: 'Workflow "on" section must be a mapping',
          line: isNode(onPair.key)
            ? nodeRange(onPair.key, lineCounter, src.length).startLine
            : undefined,
        }
      }
      return applySinglePatch(src, {
        op: 'set_scalar',
        path: ['on', 'manual'],
        value: patch.enabled,
      })
    }

    case 'upsert_step': {
      const stepsPath: readonly SourcePathSegment[] = ['jobs', patch.jobId, 'steps']
      const blockedSteps = guardPath(stepsPath)
      if (blockedSteps) {
        return blockedSteps
      }

      const jobNode = getNodeAtPath(root, ['jobs', patch.jobId])
      if (!jobNode || !isMap(jobNode)) {
        return {
          ok: false,
          code: 'PATCH_TARGET_NOT_FOUND',
          message: `Job "${patch.jobId}" not found`,
        }
      }

      const stepsPair = getPairFromMap(jobNode, 'steps')
      if (!stepsPair || !isSeq(stepsPair.value)) {
        return {
          ok: false,
          code: 'PATCH_TARGET_NOT_FOUND',
          message: `Job "${patch.jobId}" has no steps sequence`,
        }
      }
      const seq = stepsPair.value

      // Check if an existing step matches step.id
      let matchIndex = -1
      const stepId = typeof patch.step.id === 'string' && patch.step.id.length > 0
        ? patch.step.id
        : null

      if (stepId !== null) {
        for (let i = 0; i < seq.items.length; i += 1) {
          const item = seq.items[i]
          if (isMap(item)) {
            const idPair = getPairFromMap(item, 'id')
            if (idPair && keyToString(idPair.value) === stepId) {
              matchIndex = i
              break
            }
          }
        }
      }

      if (matchIndex !== -1) {
        const blockedItem = guardPath([...stepsPath, matchIndex])
        if (blockedItem) {
          return blockedItem
        }
        const existingItem = seq.items[matchIndex]!
        if (isNode(existingItem) && deepEqual(existingItem.toJSON(), patch.step)) {
          return { ok: true, next: src, edit: null }
        }
        const stepsKeyIndent =
          isNode(stepsPair.key) && Array.isArray(stepsPair.key.range)
            ? getIndentAt(src, stepsPair.key.range[0])
            : '    '
        const itemIndent =
          isNode(existingItem) && Array.isArray(existingItem.range)
            ? getIndentAt(src, getLineStart(src, existingItem.range[0]))
            : `${stepsKeyIndent}  `
        const span = seqItemSpan(src, existingItem as Node)
        const trailingNewline = span.end > 0 && src[span.end - 1] === '\n' ? '\n' : ''
        const formatted = formatSeqItem(patch.step, itemIndent)
        const { next, edit } = applyEdit(
          src,
          lineCounter,
          span.start,
          span.end,
          `${formatted}${trailingNewline}`,
        )
        return { ok: true, next, edit }
      }

      // Insert new step
      const insertIdx =
        patch.index === undefined ? seq.items.length : patch.index
      if (
        !Number.isInteger(insertIdx) ||
        insertIdx < 0 ||
        insertIdx > seq.items.length
      ) {
        return {
          ok: false,
          code: 'PATCH_INVALID_OPERATION',
          message: `Invalid step index ${String(patch.index)}`,
        }
      }

      const stepsKeyIndent =
        isNode(stepsPair.key) && Array.isArray(stepsPair.key.range)
          ? getIndentAt(src, stepsPair.key.range[0])
          : '    '
      const itemIndent =
        seq.items.length > 0 &&
        isNode(seq.items[0]) &&
        Array.isArray(seq.items[0].range)
          ? getIndentAt(src, seq.items[0].range[0]).slice(0, -2) ||
            `${stepsKeyIndent}  `
          : `${stepsKeyIndent}  `
      // Compute exact dash indent by inspecting the first item's line
      const dashIndent =
        seq.items.length > 0 &&
        isNode(seq.items[0]) &&
        Array.isArray(seq.items[0].range)
          ? getIndentAt(src, getLineStart(src, seq.items[0].range[0]))
          : itemIndent

      if (seq.flow) {
        const inlineStep = JSON.stringify(patch.step)
        const seqStart = Array.isArray(seq.range) ? seq.range[0] : 0
        const seqEnd = Array.isArray(seq.range) ? seq.range[1] : seqStart
        if (seq.items.length === 0) {
          const { next, edit } = applyEdit(
            src,
            lineCounter,
            seqStart,
            seqEnd,
            `[${inlineStep}]`,
          )
          return { ok: true, next, edit }
        }
        const closeIdx = src.lastIndexOf(']', seqEnd)
        const before = src.slice(0, closeIdx).trimEnd()
        const sep = before.endsWith(',') ? ' ' : ', '
        const { next, edit } = applyEdit(
          src,
          lineCounter,
          before.length,
          closeIdx,
          `${sep}${inlineStep}`,
        )
        return { ok: true, next, edit }
      }

      const formatted = formatSeqItem(patch.step, dashIndent)
      if (seq.items.length === 0) {
        const keyLineStart =
          isNode(stepsPair.key) && Array.isArray(stepsPair.key.range)
            ? getLineStart(src, stepsPair.key.range[0])
            : 0
        const keyLineEnd =
          isNode(stepsPair.key) && Array.isArray(stepsPair.key.range)
            ? getLineEndWithNewline(src, stepsPair.key.range[1])
            : src.length
        const trailingNewline = keyLineEnd > 0 && src[keyLineEnd - 1] === '\n' ? '\n' : ''
        const { next, edit } = applyEdit(
          src,
          lineCounter,
          keyLineStart,
          keyLineEnd,
          `${stepsKeyIndent}steps:\n${formatted}${trailingNewline}`,
        )
        return { ok: true, next, edit }
      }

      if (insertIdx === seq.items.length) {
        const lastItem = seq.items[seq.items.length - 1] as Node
        const lastSpan = seqItemSpan(src, lastItem)
        const needsLeadingNewline = lastSpan.end > 0 && src[lastSpan.end - 1] !== '\n'
        const { next, edit } = applyEdit(
          src,
          lineCounter,
          lastSpan.end,
          lastSpan.end,
          `${needsLeadingNewline ? '\n' : ''}${formatted}\n`,
        )
        return { ok: true, next, edit }
      }

      const anchorItem = seq.items[insertIdx] as Node
      const anchorSpan = seqItemSpan(src, anchorItem)
      const { next, edit } = applyEdit(
        src,
        lineCounter,
        anchorSpan.start,
        anchorSpan.start,
        `${formatted}\n`,
      )
      return { ok: true, next, edit }
    }

    case 'remove_step': {
      const stepsPath: readonly SourcePathSegment[] = ['jobs', patch.jobId, 'steps']
      const blockedSteps = guardPath(stepsPath)
      if (blockedSteps) {
        return blockedSteps
      }
      const seqNode = getNodeAtPath(root, stepsPath)
      if (!seqNode || !isSeq(seqNode)) {
        return {
          ok: false,
          code: 'PATCH_TARGET_NOT_FOUND',
          message: `Job "${patch.jobId}" steps sequence not found`,
        }
      }
      if (
        !Number.isInteger(patch.stepIndex) ||
        patch.stepIndex < 0 ||
        patch.stepIndex >= seqNode.items.length
      ) {
        return {
          ok: false,
          code: 'PATCH_TARGET_NOT_FOUND',
          message: `Step index ${patch.stepIndex} out of bounds in job "${patch.jobId}"`,
        }
      }
      const blockedItem = guardPath([...stepsPath, patch.stepIndex])
      if (blockedItem) {
        return blockedItem
      }

      const jobNode = getNodeAtPath(root, ['jobs', patch.jobId])
      const stepsPair = jobNode && isMap(jobNode) ? getPairFromMap(jobNode, 'steps') : null
      const item = seqNode.items[patch.stepIndex] as Node | Alias
      const span = seqItemSpan(src, item)

      if (seqNode.items.length === 1 && stepsPair && isNode(stepsPair.key) && Array.isArray(stepsPair.key.range)) {
        const keyLineStart = getLineStart(src, stepsPair.key.range[0])
        const keyIndent = getIndentAt(src, stepsPair.key.range[0])
        const trailingNewline = span.end > 0 && src[span.end - 1] === '\n' ? '\n' : ''
        const { next, edit } = applyEdit(
          src,
          lineCounter,
          keyLineStart,
          span.end,
          `${keyIndent}steps: []${trailingNewline}`,
        )
        return { ok: true, next, edit }
      }

      const { next, edit } = applyEdit(src, lineCounter, span.start, span.end, '')
      return { ok: true, next, edit }
    }

    case 'reorder_step': {
      const stepsPath: readonly SourcePathSegment[] = ['jobs', patch.jobId, 'steps']
      const blockedSteps = guardPath(stepsPath)
      if (blockedSteps) {
        return blockedSteps
      }
      const seqNode = getNodeAtPath(root, stepsPath)
      if (!seqNode || !isSeq(seqNode)) {
        return {
          ok: false,
          code: 'PATCH_TARGET_NOT_FOUND',
          message: `Job "${patch.jobId}" steps sequence not found`,
        }
      }
      const len = seqNode.items.length
      if (
        !Number.isInteger(patch.fromIndex) ||
        !Number.isInteger(patch.toIndex) ||
        patch.fromIndex < 0 ||
        patch.fromIndex >= len ||
        patch.toIndex < 0 ||
        patch.toIndex >= len
      ) {
        return {
          ok: false,
          code: 'PATCH_INVALID_OPERATION',
          message: `Invalid reorder indices (${patch.fromIndex} -> ${patch.toIndex}) for ${len} steps`,
        }
      }
      if (patch.fromIndex === patch.toIndex) {
        return { ok: true, next: src, edit: null }
      }

      const spans = seqNode.items.map((item) => seqItemSpan(src, item as Node | Alias))
      const minIdx = Math.min(patch.fromIndex, patch.toIndex)
      const maxIdx = Math.max(patch.fromIndex, patch.toIndex)

      // Preserve every untouched separator (blank lines / comments between steps)
      const itemTexts = spans.map((sp) => {
        const raw = src.slice(sp.start, sp.end)
        return raw.endsWith('\n') ? raw : `${raw}\n`
      })
      const [moved] = itemTexts.splice(patch.fromIndex, 1)
      itemTexts.splice(patch.toIndex, 0, moved!)

      const regionStart = spans[minIdx]!.start
      const regionEnd = spans[maxIdx]!.end
      const originalEndedWithNewline = regionEnd > 0 && src[regionEnd - 1] === '\n'

      const parts: string[] = []
      for (let i = minIdx; i <= maxIdx; i += 1) {
        parts.push(itemTexts[i]!)
        if (i < maxIdx) {
          const gapStart = spans[i]!.end
          const gapEnd = spans[i + 1]!.start
          parts.push(src.slice(gapStart, gapEnd))
        }
      }
      let replacement = parts.join('')
      if (!originalEndedWithNewline && replacement.endsWith('\n')) {
        replacement = replacement.slice(0, -1)
      }

      const { next, edit } = applyEdit(
        src,
        lineCounter,
        regionStart,
        regionEnd,
        replacement,
      )
      return { ok: true, next, edit }
    }

    case 'set_job_needs': {
      const needsPath: readonly SourcePathSegment[] = ['jobs', patch.jobId, 'needs']
      const blocked = guardPath(needsPath)
      if (blocked) {
        return blocked
      }
      const jobNode = getNodeAtPath(root, ['jobs', patch.jobId])
      if (!jobNode || !isMap(jobNode)) {
        return {
          ok: false,
          code: 'PATCH_TARGET_NOT_FOUND',
          message: `Job "${patch.jobId}" not found`,
        }
      }
      const needsPair = getPairFromMap(jobNode, 'needs')
      if (patch.needs.length === 0) {
        if (!needsPair) {
          return { ok: true, next: src, edit: null }
        }
        const jobPair = getParentPair(root, ['jobs', patch.jobId])
        const { next, edit } = removePairFromMap(
          src,
          lineCounter,
          jobNode,
          jobPair,
          needsPair,
        )
        return { ok: true, next, edit }
      }

      if (needsPair && isSeq(needsPair.value)) {
        const currentJson: unknown = needsPair.value.toJSON()
        if (deepEqual(currentJson, [...patch.needs])) {
          return { ok: true, next: src, edit: null }
        }
        const jobIndent = getMapIndent(src, jobNode, '  ')
        const { next, edit } = replacePairValue(
          src,
          lineCounter,
          needsPair,
          'needs',
          [...patch.needs],
          jobIndent,
        )
        return { ok: true, next, edit }
      }

      if (needsPair) {
        const jobIndent = getMapIndent(src, jobNode, '  ')
        const { next, edit } = replacePairValue(
          src,
          lineCounter,
          needsPair,
          'needs',
          [...patch.needs],
          jobIndent,
        )
        return { ok: true, next, edit }
      }

      const jobPair = getParentPair(root, ['jobs', patch.jobId])
      const jobParentIndent =
        jobPair && isNode(jobPair.key) && Array.isArray(jobPair.key.range)
          ? getIndentAt(src, jobPair.key.range[0])
          : '  '
      const { next, edit } = insertIntoMap(
        src,
        lineCounter,
        jobNode,
        jobPair,
        'needs',
        [...patch.needs],
        jobParentIndent,
      )
      return { ok: true, next, edit }
    }

    case 'set_job_outputs': {
      const outputsPath: readonly SourcePathSegment[] = ['jobs', patch.jobId, 'outputs']
      const blocked = guardPath(outputsPath)
      if (blocked) {
        return blocked
      }
      const jobNode = getNodeAtPath(root, ['jobs', patch.jobId])
      if (!jobNode || !isMap(jobNode)) {
        return {
          ok: false,
          code: 'PATCH_TARGET_NOT_FOUND',
          message: `Job "${patch.jobId}" not found`,
        }
      }
      const outputsPair = getPairFromMap(jobNode, 'outputs')
      const keys = Object.keys(patch.outputs)
      if (keys.length === 0) {
        if (!outputsPair) {
          return { ok: true, next: src, edit: null }
        }
        const jobPair = getParentPair(root, ['jobs', patch.jobId])
        const { next, edit } = removePairFromMap(
          src,
          lineCounter,
          jobNode,
          jobPair,
          outputsPair,
        )
        return { ok: true, next, edit }
      }

      if (outputsPair && isNode(outputsPair.value)) {
        if (deepEqual(outputsPair.value.toJSON(), patch.outputs)) {
          return { ok: true, next: src, edit: null }
        }
        const jobIndent = getMapIndent(src, jobNode, '  ')
        const { next, edit } = replacePairValue(
          src,
          lineCounter,
          outputsPair,
          'outputs',
          patch.outputs,
          jobIndent,
        )
        return { ok: true, next, edit }
      }

      const jobPair = getParentPair(root, ['jobs', patch.jobId])
      const jobParentIndent =
        jobPair && isNode(jobPair.key) && Array.isArray(jobPair.key.range)
          ? getIndentAt(src, jobPair.key.range[0])
          : '  '
      const { next, edit } = insertIntoMap(
        src,
        lineCounter,
        jobNode,
        jobPair,
        'outputs',
        patch.outputs,
        jobParentIndent,
      )
      return { ok: true, next, edit }
    }

    case 'add_job': {
      const jobId = patch.jobId.trim()
      if (!jobId) {
        return {
          ok: false,
          code: 'PATCH_INVALID_OPERATION',
          message: 'Job ID must be non-empty',
        }
      }
      const blocked = guardPath(['jobs', jobId])
      if (blocked) {
        return blocked
      }
      const jobsPair = getPairFromMap(root, 'jobs')
      if (!jobsPair || !isMap(jobsPair.value)) {
        const { next, edit } = insertIntoMap(
          src,
          lineCounter,
          root,
          null,
          'jobs',
          { [jobId]: patch.job },
          '',
        )
        return { ok: true, next, edit }
      }
      if (getPairFromMap(jobsPair.value, jobId)) {
        return {
          ok: false,
          code: 'PATCH_INVALID_OPERATION',
          message: `Job "${jobId}" already exists`,
        }
      }
      const { next, edit } = insertIntoMap(
        src,
        lineCounter,
        jobsPair.value,
        jobsPair,
        jobId,
        patch.job,
        '',
      )
      return { ok: true, next, edit }
    }

    case 'remove_job': {
      const jobId = patch.jobId.trim()
      if (!jobId) {
        return {
          ok: false,
          code: 'PATCH_INVALID_OPERATION',
          message: 'Job ID must be non-empty',
        }
      }
      const blocked = guardPath(['jobs', jobId])
      if (blocked) {
        return blocked
      }
      const jobsPair = getPairFromMap(root, 'jobs')
      if (!jobsPair || !isMap(jobsPair.value)) {
        return {
          ok: false,
          code: 'PATCH_TARGET_NOT_FOUND',
          message: `Job "${jobId}" not found`,
        }
      }
      if (jobsPair.value.items.length <= 1) {
        return {
          ok: false,
          code: 'PATCH_INVALID_OPERATION',
          message: 'Workflow must keep at least one job',
        }
      }
      const targetPair = getPairFromMap(jobsPair.value, jobId)
      if (!targetPair) {
        return {
          ok: false,
          code: 'PATCH_TARGET_NOT_FOUND',
          message: `Job "${jobId}" not found`,
        }
      }

      // Remove the target job first, then strip dangling `needs` references sequentially.
      const removedRes = removePairFromMap(
        src,
        lineCounter,
        jobsPair.value,
        jobsPair,
        targetPair,
      )
      let currentSrc = removedRes.next
      let lastEdit = removedRes.edit

      const siblingJobKeys: string[] = []
      for (const item of jobsPair.value.items) {
        const keyStr = isScalar(item.key) ? String(item.key.value) : String(item.key ?? '')
        if (keyStr && keyStr !== jobId && isMap(item.value)) {
          const needsPair = getPairFromMap(item.value, 'needs')
          if (needsPair && isSeq(needsPair.value)) {
            const arr = needsPair.value.toJSON() as unknown[]
            if (Array.isArray(arr) && arr.includes(jobId)) {
              siblingJobKeys.push(keyStr)
            }
          }
        }
      }

      for (const siblingKey of siblingJobKeys) {
        const parsedSibling = parseInternal(currentSrc)
        const siblingRoot = isNode(parsedSibling.doc.contents) ? parsedSibling.doc.contents : null
        const siblingJob = siblingRoot ? getNodeAtPath(siblingRoot, ['jobs', siblingKey]) : null
        const needsPair = siblingJob && isMap(siblingJob) ? getPairFromMap(siblingJob, 'needs') : null
        if (siblingJob && isMap(siblingJob) && needsPair && isSeq(needsPair.value)) {
          const nextNeeds = (needsPair.value.toJSON() as unknown[]).filter(
            (dep): dep is string => typeof dep === 'string' && dep !== jobId,
          )
          const cleanRes = applySinglePatch(currentSrc, {
            op: 'set_job_needs',
            jobId: siblingKey,
            needs: nextNeeds,
          })
          if (cleanRes.ok) {
            currentSrc = cleanRes.next
            if (cleanRes.edit) {
              lastEdit = cleanRes.edit
            }
          }
        }
      }

      return { ok: true, next: currentSrc, edit: lastEdit }
    }
  }
}

export function applySourcePatch(
  rawYaml: string,
  patches: readonly WorkflowSourcePatch[],
): ApplySourcePatchResult {
  const initial = parseWorkflowSource(rawYaml)
  if (initial.parseStatus === 'invalid') {
    return {
      ok: false,
      code: 'SOURCE_YAML_INVALID',
      message: initial.syntaxErrors[0]?.message ?? 'Workflow YAML is invalid',
      line: initial.syntaxErrors[0]?.range.startLine,
    }
  }

  if (patches.length === 0) {
    return {
      ok: true,
      rawYaml,
      documentHash: initial.documentHash,
      changed: false,
      changedRanges: [],
    }
  }

  let current = rawYaml
  const changedRanges: TextRangeEdit[] = []

  for (const patch of patches) {
    const step = applySinglePatch(current, patch)
    if (!step.ok) {
      return step
    }
    current = step.next
    if (step.edit) {
      changedRanges.push(step.edit)
    }
  }

  if (current === rawYaml) {
    return {
      ok: true,
      rawYaml,
      documentHash: initial.documentHash,
      changed: false,
      changedRanges: [],
    }
  }

  const verified = parseWorkflowSource(current)
  if (verified.parseStatus === 'invalid') {
    return {
      ok: false,
      code: 'SOURCE_YAML_INVALID',
      message:
        verified.syntaxErrors[0]?.message ??
        'Patched YAML failed syntax verification',
      line: verified.syntaxErrors[0]?.range.startLine,
    }
  }

  return {
    ok: true,
    rawYaml: current,
    documentHash: verified.documentHash,
    changed: true,
    changedRanges,
  }
}
