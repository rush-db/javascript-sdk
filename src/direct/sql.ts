import { DirectModeError } from '../sdk/errors.js'

/**
 * `ai.runSql` in direct mode: the statement runs on the engine as a SQL
 * `statement`, paged, counted and checked the way RushDB Cloud does it
 * (`POST /records/sql-search`), so both modes answer alike.
 */

export const SQL_STATEMENT_MAX_LENGTH = 20_000

/** The column that names a row's record. */
export const SQL_ID_COLUMN = '__id'

/** Where a record returned for a row keeps the columns the statement selected. */
export const SQL_COLUMNS_KEY = '__columns'

export const normalizeSqlStatement = (sql: unknown): string =>
  typeof sql === 'string' ? sql.trim().replace(/;\s*$/, '').trim() : ''

/** The reasons the statement cannot run as a read (empty when it can). */
export const validateSqlStatement = (sql: string): string[] => {
  if (!sql) {
    return ['sql must be a non-empty string']
  }
  const errors: string[] = []
  if (sql.length > SQL_STATEMENT_MAX_LENGTH) {
    errors.push(`sql must be at most ${SQL_STATEMENT_MAX_LENGTH} characters`)
  }
  if (!/^(select|with)\b/i.test(sql)) {
    errors.push('sql must be a single SELECT statement (it may start with WITH)')
  }
  if (sql.includes(';')) {
    errors.push('sql must be a single statement without ";"')
  }
  return errors
}

// A trailing top-level `LIMIT n [OFFSET m]` / `OFFSET m [LIMIT n]` the statement sets itself.
const TRAILING_PAGE = /\s(?:limit\s+(\d+)(?:\s+offset\s+(\d+))?|offset\s+(\d+)(?:\s+limit\s+(\d+))?)\s*$/i

/**
 * Pages the statement itself, since a subquery's ORDER BY does not survive an
 * outer LIMIT. A page the statement already sets is narrowed; otherwise one is
 * appended on its own line, past any trailing `--` comment.
 */
export const pagedSqlStatement = (sql: string, skip: number, limit: number) => {
  const own = sql.match(TRAILING_PAGE)
  if (!own) {
    return `${sql}\nLIMIT ${limit} OFFSET ${skip}`
  }
  const ownLimit = own[1] ?? own[4]
  const ownOffset = Number(own[2] ?? own[3] ?? 0)
  const pageLimit = ownLimit === undefined ? limit : Math.max(0, Math.min(limit, Number(ownLimit) - skip))
  return `${sql.slice(0, own.index)}\nLIMIT ${pageLimit} OFFSET ${ownOffset + skip}`
}

export const countSqlStatement = (sql: string) => `SELECT count(*) AS total FROM (\n${sql}\n) AS rushdb_q`

export const SQL_DISABLED_MESSAGE =
  'ai.runSql needs the engine to run SQL: start `rushdb serve` with `sql` among `--languages` (for example `--languages cypher,sql`), or leave `--languages` unset.'

/** Refuses before sending when the engine advertises its languages and SQL is not one of them. */
export const assertSqlEnabled = (capabilities: Set<string>) => {
  if (capabilities.has('statementLanguages') && !capabilities.has('language:sql')) {
    throw new DirectModeError(SQL_DISABLED_MESSAGE)
  }
}

// What the caller can do about each engine error a SQL read can end with (as RushDB Cloud answers).
const SQL_ERROR_STATUS: Record<string, { status: number; hint: string } | undefined> = {
  not_found: { status: 400, hint: 'Use only tables and columns the schema lists; quote them as spelled.' },
  invalid_request: { status: 400, hint: 'Fix the statement and run it again.' },
  unsupported: { status: 400, hint: 'Rewrite it as one plain SELECT.' },
  execution_failed: { status: 400, hint: 'Check the types the statement compares or casts.' },
  cancelled: {
    status: 408,
    hint: 'The query ran past its time limit: filter earlier, join on __id, or add a LIMIT.'
  },
  resource_exhausted: { status: 422, hint: 'The query scans or returns too much: add filters or a LIMIT.' }
}

/**
 * An engine error from a SQL read, as RushDB Cloud reports it: a status the
 * caller acts on and a `hint` beside the engine's message and code. An engine
 * without SQL enabled is a {@link DirectModeError} saying how to start it.
 */
export const sqlReadError = (error: unknown): unknown => {
  const failed = error as Error & { status?: number; code?: string; retryable?: boolean; body?: any }
  if (failed?.code === 'language_disabled') {
    return new DirectModeError(SQL_DISABLED_MESSAGE)
  }
  const mapped = typeof failed?.code === 'string' ? SQL_ERROR_STATUS[failed.code] : undefined
  if (!mapped) {
    return error
  }
  const status = failed.code === 'resource_exhausted' && failed.retryable === true ? 503 : mapped.status
  const message = String(failed.message ?? '').replace(/^\d{3}\s+/, '')
  const out = new Error(`${status} ${message}`) as Error & Record<string, unknown>
  out.status = status
  out.code = failed.code
  if (failed.retryable !== undefined) out.retryable = failed.retryable
  out.body = { statusCode: status, message, code: failed.code, hint: mapped.hint }
  return out
}
