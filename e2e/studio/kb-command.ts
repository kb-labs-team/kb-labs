import { execFileSync, type ExecFileSyncOptions } from 'node:child_process'

const MAX_OUTPUT_EXCERPT_CHARS = 2_000
const TRUNCATE_HEAD_CHARS = 1_000
const TRUNCATE_TAIL_CHARS = 1_000

const SECRET_PATTERNS: readonly RegExp[] = [
  /(authorization\s*[:=]\s*(?:bearer\s+)?)[^\s,;'"}\]]+/gi,
  /(bearer\s+)[^\s,;'"}\]]+/gi,
  /((?:["']?(?:password|passwd|secret|token|api[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token)["']?\s*[:=]\s*["']?))[^"'\s,;}\]]+/gi,
  /(https?:\/\/[^\s/@]+):[^\s/@]+@/gi,
]

interface ExecFileError extends Error {
  code?: string | number
  status?: number | null
  signal?: NodeJS.Signals | null
  stdout?: string | Buffer | null
  stderr?: string | Buffer | null
}

function isExecFileError(error: unknown): error is ExecFileError {
  return error instanceof Error && (
    'status' in error || 'signal' in error || 'stdout' in error || 'stderr' in error || 'code' in error
  )
}

function redactSecrets(value: string): string {
  let result = value
  for (const pattern of SECRET_PATTERNS) {
    result = result.replace(pattern, '$1[REDACTED]')
  }
  return result
}

function formatOutputExcerpt(output: string | Buffer | null | undefined): string {
  if (output == null) return ''
  const text = (typeof output === 'string' ? output : output.toString('utf8')).trim()
  if (text.length === 0) return ''
  const redacted = redactSecrets(text)
  if (redacted.length <= MAX_OUTPUT_EXCERPT_CHARS) return redacted
  const omitted = redacted.length - TRUNCATE_HEAD_CHARS - TRUNCATE_TAIL_CHARS
  return `${redacted.slice(0, TRUNCATE_HEAD_CHARS)}\n... [truncated ${omitted} chars] ...\n${redacted.slice(-TRUNCATE_TAIL_CHARS)}`
}

function formatProcessError(
  executable: string,
  args: readonly string[],
  error: ExecFileError,
): Error {
  const command = redactSecrets([executable, ...args].join(' '))
  const details: string[] = []
  if (error.status !== undefined && error.status !== null) {
    details.push(`exit status ${error.status}`)
  }
  if (error.signal) {
    details.push(`signal ${error.signal}`)
  }
  if (error.code !== undefined && error.status == null) {
    details.push(`code ${error.code}`)
  }
  const summary = details.length > 0 ? ` (${details.join(', ')})` : ''
  const parts = [`Command failed${summary}: ${command}`]
  const stdout = formatOutputExcerpt(error.stdout)
  const stderr = formatOutputExcerpt(error.stderr)
  if (stdout) parts.push(`stdout:\n${stdout}`)
  if (stderr) parts.push(`stderr:\n${stderr}`)
  return new Error(parts.join('\n'), { cause: error })
}

export function runProcessSync(
  executable: string,
  args: readonly string[],
  options: Omit<ExecFileSyncOptions, 'encoding'> = {},
): string {
  try {
    return execFileSync(executable, [...args], { ...options, encoding: 'utf8' })
  } catch (error) {
    if (isExecFileError(error)) {
      throw formatProcessError(executable, args, error)
    }
    throw error
  }
}

export function runKbCommand(
  path: readonly string[],
  options: Omit<ExecFileSyncOptions, 'encoding'> = {},
  executable = 'kb',
  arguments_: readonly string[] = [],
): string {
  if (path.length === 0 || path.some((part) => part.length === 0)) {
    throw new Error('kb command requires a non-empty path and arguments')
  }
  return runProcessSync(executable, [...path, ...arguments_], options)
}

export function restartPlatform(executable: string, root: string): string {
  return runProcessSync(executable, ['restart', '--platform-root', root, '--json'], {
    timeout: 300_000, stdio: 'pipe',
  })
}
