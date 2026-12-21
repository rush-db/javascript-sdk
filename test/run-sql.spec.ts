/**
 * `ai.runSql` and `ai.getSchemaMarkdown` send the SQL path's options as given
 * and keep them across pages.
 */
import { describe, it, expect } from 'vitest'

import type { HttpClientInterface, HttpClientResponseInterface } from '../src/network/HttpClient.js'
import { RushDB } from '../src/sdk/sdk.js'

type Sent = { path: string; body: any }

function fakeResponse(body: unknown): HttpClientResponseInterface {
  return {
    getHeaders: () => ({}),
    getRawResponse: () => body,
    getStatusCode: () => 200,
    toJSON: async () => body,
    toStream: () => undefined
  } as HttpClientResponseInterface
}

function backend(reply: (path: string) => unknown) {
  const sent: Sent[] = []
  const httpClient: HttpClientInterface = {
    makeRequest: async (url, config) => {
      const path = url.replace('https://sql.test/api/v1', '')
      const raw = (config as any).requestData
      sent.push({ path, body: typeof raw === 'string' ? JSON.parse(raw) : raw })
      return fakeResponse(reply(path))
    }
  }
  return { client: new RushDB('sql-token', { url: 'https://sql.test/api/v1', httpClient }), sent }
}

describe('ai.runSql', () => {
  it('sends expand and total when given, and keeps them for the next page', async () => {
    const { client, sent } = backend(() => ({ success: true, data: [{ city: 'Berlin', people: 3 }] }))
    const result = await client.ai.runSql('SELECT 1', { limit: 1, expand: false, total: false })
    await result.next()

    expect(sent.map((s) => s.body)).toEqual([
      { sql: 'SELECT 1', skip: 0, limit: 1, expand: false, total: false },
      { sql: 'SELECT 1', skip: 1, limit: 1, expand: false, total: false }
    ])
    expect(result.data[0].data).toEqual({ city: 'Berlin', people: 3 })
  })

  it('sends only the page by default', async () => {
    const { client, sent } = backend(() => ({ success: true, total: 1, data: [] }))
    await client.ai.runSql('SELECT 1')
    expect(sent[0].body).toEqual({ sql: 'SELECT 1', skip: 0, limit: 100 })
  })

  it('reads a missing total as the rows returned so far', async () => {
    const { client } = backend(() => ({ success: true, data: [{ a: 1 }, { a: 2 }] }))
    const result = await client.ai.runSql('SELECT 1', { skip: 10, limit: 2, total: false })
    expect(result.total).toBe(12)
  })
})

describe('ai.runSql catalog warnings', () => {
  it('keeps the warnings of the SQL read', async () => {
    const warning = { kind: 'unknownValue', labels: ['Person'], property: 'city', value: 'berlin' }
    const { client } = backend(() => ({ success: true, total: 0, data: [], warnings: [warning] }))
    const result = await client.ai.runSql('SELECT 1')
    expect(result.catalogWarnings).toEqual([warning])
  })
})

describe('ai.getSchemaMarkdown', () => {
  it('passes the dialect through', async () => {
    const { client, sent } = backend(() => ({ success: true, data: '## How to query' }))
    const response = await client.ai.getSchemaMarkdown({ dialect: 'sql' })
    expect(sent[0]).toEqual({ path: '/ai/schema/md', body: { dialect: 'sql' } })
    expect(response.data).toBe('## How to query')
  })
})
