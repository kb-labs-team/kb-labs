import { randomUUID } from 'node:crypto'
import { closeSync, lstatSync, openSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

interface DispatchInput {
  dispatchId: string
  registrationId: string
  runId: string
  jobId: string
  dueAt: number
}

interface DispatchRecord extends DispatchInput {
  projectId: string
  state: 'queued' | 'claimed' | 'held' | 'completed' | 'retried' | 'cancelled'
  claimId: string | null
}

const TABLE = `CREATE TABLE dispatches (
  projectId TEXT NOT NULL, dispatchId TEXT NOT NULL,
  registrationId TEXT NOT NULL, runId TEXT NOT NULL, jobId TEXT NOT NULL,
  dueAt INTEGER NOT NULL CHECK(dueAt >= 0),
  state TEXT NOT NULL CHECK(state IN ('queued', 'claimed', 'held', 'completed', 'retried', 'cancelled')),
  claimId TEXT,
  PRIMARY KEY(projectId, dispatchId),
  CHECK((state IN ('queued', 'cancelled') AND claimId IS NULL) OR
        (state IN ('claimed', 'held', 'completed', 'retried') AND claimId IS NOT NULL))
) STRICT`
const ACTIVE_INDEX = `CREATE UNIQUE INDEX one_active_dispatch_per_job
  ON dispatches(projectId, runId, jobId)
  WHERE state IN ('queued', 'claimed', 'held')`

function identifier(value: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256 || value.trim() !== value) {
    throw new Error('Invalid dispatch identifier')
  }
  return value
}

function timestamp(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) { throw new Error('Invalid dispatch timestamp') }
  return value
}

function record(row: Record<string, unknown> | undefined): DispatchRecord | null {
  if (!row) { return null }
  const { projectId, dispatchId, registrationId, runId, jobId, dueAt, state, claimId } = row
  if (typeof projectId !== 'string' || typeof dispatchId !== 'string' ||
      typeof registrationId !== 'string' || typeof runId !== 'string' || typeof jobId !== 'string' ||
      typeof dueAt !== 'number' || !Number.isSafeInteger(dueAt) || dueAt < 0 ||
      (state !== 'queued' && state !== 'claimed' && state !== 'held' && state !== 'completed' &&
        state !== 'retried' && state !== 'cancelled') ||
      (claimId !== null && typeof claimId !== 'string') ||
      (state === 'queued' || state === 'cancelled' ? claimId !== null : !claimId)) {
    throw new Error('Invalid persisted dispatch record')
  }
  return { projectId, dispatchId, registrationId, runId, jobId, dueAt, state, claimId }
}

function normalizedSql(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim()
}

/**
 * Unconnected local-only primitive. All writers must use this store against the
 * same SQLite database on a local filesystem with working SQLite file locks
 * and sync semantics. The caller must establish that provenance. Registration
 * admission and process spawn are deliberately outside this store's guarantee.
 * Busy operations fail immediately and require an asynchronous retry policy
 * at the caller boundary.
 */
export class DurableDispatchStore {
  private readonly db: DatabaseSync
  private readonly projectId: string

  constructor(databasePath: string, projectId: string) {
    if (!isAbsolute(databasePath)) { throw new Error('A local absolute database path is required') }
    this.projectId = identifier(projectId)
    // The parent directory must be trusted and local.
    try {
      closeSync(openSync(databasePath, 'wx', 0o600))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { throw error }
      if (!lstatSync(databasePath).isFile()) { throw new Error('Dispatch database must be a regular file') }
    }
    this.db = new DatabaseSync(databasePath)
    try {
      this.db.exec('PRAGMA busy_timeout = 0; PRAGMA synchronous = EXTRA;')
      if (this.db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') {
        throw new Error('Dispatch database requires DELETE journal mode')
      }
      if (this.db.prepare('PRAGMA user_version').get()?.user_version === 0) {
        this.transaction(() => {
          // Another initializer may have committed before we acquired the lock.
          const version = this.db.prepare('PRAGMA user_version').get()?.user_version
          if (version !== 0) { return }
          const existing = this.db.prepare("SELECT name FROM sqlite_master WHERE name NOT GLOB 'sqlite_*'").get()
          if (existing) { throw new Error('Dispatch database is not empty') }
          this.db.exec(`${TABLE}; ${ACTIVE_INDEX}; PRAGMA user_version = 1;`)
        })
      }
      this.validateSchema()
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private validateSchema(): void {
    if (this.db.prepare('PRAGMA user_version').get()?.user_version !== 1) {
      throw new Error('Unsupported dispatch database schema version')
    }
    const rows = this.db.prepare("SELECT name, sql FROM sqlite_master WHERE name NOT GLOB 'sqlite_*' ORDER BY name").all()
    const expected = new Map([['dispatches', normalizedSql(TABLE)], ['one_active_dispatch_per_job', normalizedSql(ACTIVE_INDEX)]])
    if (rows.length !== expected.size || rows.some((row) =>
      typeof row.name !== 'string' || typeof row.sql !== 'string' || expected.get(row.name) !== normalizedSql(row.sql))) {
      throw new Error('Invalid dispatch database schema')
    }
  }

  /** Return only after COMMIT has succeeded, including for a claim. */
  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      try { this.db.exec('ROLLBACK') } catch { /* Preserve the original failure. */ }
      throw error
    }
  }

  private insert(input: DispatchInput): void {
    this.db.prepare(`
      INSERT INTO dispatches (projectId, dispatchId, registrationId, runId, jobId, dueAt, state, claimId)
      VALUES (?, ?, ?, ?, ?, ?, 'queued', NULL)
    `).run(this.projectId, identifier(input.dispatchId), identifier(input.registrationId),
      identifier(input.runId), identifier(input.jobId), timestamp(input.dueAt))
  }

  enqueue(input: DispatchInput): void {
    this.transaction(() => this.insert(input))
  }

  get(dispatchId: string): DispatchRecord | null {
    return record(this.db.prepare('SELECT * FROM dispatches WHERE projectId = ? AND dispatchId = ?')
      .get(this.projectId, identifier(dispatchId)))
  }

  claim(dispatchId: string, registrationId: string, now: number): DispatchRecord | null {
    return this.transaction(() => {
      const result = this.db.prepare(`
        UPDATE dispatches SET state = 'claimed', claimId = ?
        WHERE projectId = ? AND dispatchId = ? AND registrationId = ? AND state = 'queued' AND dueAt <= ?
      `).run(randomUUID(), this.projectId, identifier(dispatchId), identifier(registrationId), timestamp(now))
      return result.changes === 1 ? this.get(dispatchId) : null
    })
  }

  private transitionClaim(dispatchId: string, claimId: string, state: 'held' | 'completed'): boolean {
    return this.transaction(() => this.db.prepare(`
      UPDATE dispatches SET state = ?
      WHERE projectId = ? AND dispatchId = ? AND claimId = ? AND state = 'claimed'
    `).run(state, this.projectId, identifier(dispatchId), identifier(claimId)).changes === 1)
  }

  hold(dispatchId: string, claimId: string): boolean {
    return this.transitionClaim(dispatchId, claimId, 'held')
  }

  complete(dispatchId: string, claimId: string): boolean {
    return this.transitionClaim(dispatchId, claimId, 'completed')
  }

  cancel(dispatchId: string, registrationId: string): boolean {
    return this.transaction(() => this.db.prepare(`
      UPDATE dispatches SET state = 'cancelled'
      WHERE projectId = ? AND dispatchId = ? AND registrationId = ? AND state = 'queued'
    `).run(this.projectId, identifier(dispatchId), identifier(registrationId)).changes === 1)
  }

  retry(dispatchId: string, claimId: string, nextDispatchId: string, dueAt: number): boolean {
    identifier(dispatchId)
    identifier(claimId)
    identifier(nextDispatchId)
    timestamp(dueAt)
    return this.transaction(() => {
      const current = this.get(dispatchId)
      if (!current || current.state !== 'claimed' || current.claimId !== claimId) { return false }
      this.db.prepare(`
        UPDATE dispatches SET state = 'retried'
        WHERE projectId = ? AND dispatchId = ? AND claimId = ? AND state = 'claimed'
      `).run(this.projectId, dispatchId, claimId)
      this.insert({
        dispatchId: nextDispatchId, registrationId: current.registrationId,
        runId: current.runId, jobId: current.jobId, dueAt,
      })
      return true
    })
  }

  close(): void {
    this.db.close()
  }
}
