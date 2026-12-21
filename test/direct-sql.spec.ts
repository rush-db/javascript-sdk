/**
 * `ai.runSql` in direct mode runs the statement on the engine as SQL, paged,
 * counted and expanded the way RushDB Cloud answers `POST /records/sql-search`.
 */
import { describe, it, expect } from 'vitest'

import { pagedSqlStatement } from '../src/direct/sql.js'
import { HttpClientResponseInterface } from '../src/network/HttpClient.js'
import { DirectModeError } from '../src/sdk/errors.js'
import { RushDB, initSDK } from '../src/sdk/sdk.js'

const RECORD_ID = '0190a7e2-0000-7000-8000-000000000001'
const SQL_ENABLED = ['statementLanguages', 'language:searchquery', 'language:sql']

function fakeResponse(body: any, status = 200): HttpClientResponseInterface {
  return {
    getHeaders: () => ({}),
    getRawResponse: () => body,
    getStatusCode: () => status,
    toJSON: async () => body,
    toStream: () => undefined
  } as HttpClientResponseInterface
}

type Answer = (operation: any) => { body: any; status?: number }

/** A fake engine: `answer` gets each operation; the calls are recorded. */
function fakeEngine(answer: Answer, capabilities = SQL_ENABLED) {
  const operations: any[] = []
  initSDK({
    makeRequest: async (_url, config) => {
      const operation = (config.requestData as any).operation
      operations.push(operation)
      if (operation.kind === 'describe' && operation.describe.kind === 'capabilities') {
        return fakeResponse({ protocolVersion: 1, response: { kind: 'capabilities', capabilities } })
      }
      const { body, status } = answer(operation)
      return fakeResponse({ protocolVersion: 1, ...body }, status)
    }
  })
  return operations
}

const rows = (list: any[]) => ({ body: { response: { kind: 'rows', rows: list, total: list.length } } })
const statements = (operations: any[]) =>
  operations.filter((op) => op.query?.kind === 'statement').map((op) => op.query)
const directDb = () => new RushDB('ENGINE-SECRET', { direct: true, engineUrl: 'http://engine:3000' })

describe('ai.runSql in direct mode', () => {
  it('runs the page as a SQL statement and returns rows as selected', async () => {
    const operations = fakeEngine(() => rows([{ city: 'Berlin', n: 3 }]))
    const result = await directDb().ai.runSql('SELECT city, count(*) AS n FROM "Shop" GROUP BY city;', {
      limit: 10,
      expand: false,
      total: false
    })
    expect(statements(operations)).toEqual([
      {
        kind: 'statement',
        language: 'sql',
        statement: 'SELECT city, count(*) AS n FROM "Shop" GROUP BY city\nLIMIT 10 OFFSET 0',
        parameters: null
      }
    ])
    expect(result.data.map((record) => record.data)).toEqual([{ city: 'Berlin', n: 3 }])
  })

  it('counts with a second statement only when the page cannot tell the total', async () => {
    const operations = fakeEngine((op) =>
      op.query.statement.startsWith('SELECT count(*)') ? rows([{ total: 7 }]) : rows([{ n: 1 }, { n: 2 }])
    )
    const result = await directDb().ai.runSql('SELECT n FROM "T"', { skip: 2, limit: 2, expand: false })
    expect(statements(operations).map((q) => q.statement)).toEqual([
      'SELECT n FROM "T"\nLIMIT 2 OFFSET 2',
      'SELECT count(*) AS total FROM (\nSELECT n FROM "T"\n) AS rushdb_q'
    ])
    expect(result.total).toBe(7)
  })

  it('expands rows that name records, keeping the selected columns', async () => {
    fakeEngine((op) =>
      op.query.kind === 'statement' ?
        rows([{ __id: RECORD_ID, score: 9 }])
      : {
          body: {
            response: {
              kind: 'records',
              records: [{ id: RECORD_ID, label: 'Book', properties: { title: 'Dune' } }],
              total: 1
            }
          }
        }
    )
    const result = await directDb().ai.runSql('SELECT __id, score FROM "Book"')
    expect(result.data[0].data).toMatchObject({ __id: RECORD_ID, __label: 'Book', title: 'Dune', __columns: { score: 9 } })
  })

  it('refuses before sending the statement when the engine does not run SQL', async () => {
    const operations = fakeEngine(() => rows([]), ['statementLanguages', 'language:searchquery', 'language:cypher'])
    const outcome = await directDb().ai.runSql('SELECT 1').catch((error) => error)
    expect(outcome).toBeInstanceOf(DirectModeError)
    expect(outcome.message).toMatch(/--languages/)
    expect(statements(operations)).toHaveLength(0)
  })

  it('explains an engine that refuses the language', async () => {
    fakeEngine(
      () => ({
        body: { error: { code: 'language_disabled', message: 'query language `sql` is not enabled' } },
        status: 400
      }),
      []
    )
    const outcome = await directDb().ai.runSql('SELECT 1').catch((error) => error)
    expect(outcome).toBeInstanceOf(DirectModeError)
    expect(outcome.message).toMatch(/--languages/)
  })

  it('reports a planning error as a 400 with a hint', async () => {
    fakeEngine(() => ({
      body: { error: { code: 'not_found', message: "table 'Nope' not found", retryable: false } },
      status: 404
    }))
    await expect(directDb().ai.runSql('SELECT * FROM "Nope"')).rejects.toMatchObject({
      status: 400,
      code: 'not_found',
      message: "400 table 'Nope' not found",
      body: { hint: expect.stringMatching(/schema/) }
    })
  })

  it('refuses a statement that is not one SELECT', async () => {
    const operations = fakeEngine(() => rows([]))
    await expect(directDb().ai.runSql('DELETE FROM "Book"')).rejects.toMatchObject({ status: 400 })
    expect(operations).toHaveLength(0)
  })
})

describe('pagedSqlStatement', () => {
  it('narrows a page the statement sets itself', () => {
    expect(pagedSqlStatement('SELECT 1 LIMIT 5', 2, 100)).toBe('SELECT 1\nLIMIT 3 OFFSET 2')
  })
})
