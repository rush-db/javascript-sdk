import type { HttpClient } from '../network/HttpClient.js'
import { DirectEngine } from '../direct/engine.js'
import { createDirectFetcher } from '../direct/router.js'
import type {
  DBRecord,
  DBRecordCreationOptions,
  DBRecordInferred,
  DBRecordTarget,
  Relation,
  RelationDetachOptions,
  RelationDirection,
  RelationOptions,
  RelationPropertyType,
  RelationTarget
} from '../sdk/record.js'
import { DBRecordInstance, DBRecordsArrayInstance } from '../sdk/record.js'
import type { SDKConfig, State } from '../sdk/types.js'
import type {
  AnyObject,
  CatalogWarning,
  FlatObject,
  InferSchemaTypesWrite,
  MaybeArray,
  OrderDirection,
  Property,
  PropertyDraft,
  JoinCandidate,
  NameSuggestion,
  PropertyValuesData,
  PropertyValuesSearch,
  Schema,
  SchemaSummaryLabel,
  SearchValuesParams,
  ValueMatchesData,
  RelationshipSearchQuery,
  SearchQuery,
  Where
} from '../types/index.js'
import type { ApiResponse } from './types.js'
import type {
  CreateEmbeddingIndexParams,
  DeleteRelationshipPatternOptions,
  EmbeddingIndex,
  EmbeddingIndexStats,
  RelationshipPattern,
  RelationshipPatternListResponse,
  RunSqlOptions,
  SchemaMarkdownDialect,
  SmartSearchOptions,
  SmartSearchSqlResponse,
  UpsertEmbeddingVectorsParams,
  UpsertEmbeddingVectorsResult,
  CreateTextIndexParams,
  CreatePropertyIndexParams,
  IngestChunkFailure,
  PropertyIndex,
  TextIndex,
  TextSearchParams,
  TextSearchReport,
  VectorEntry,
  VectorSearchParams,
  VectorSearchReport,
  VectorSearchResult
} from './types.js'

import {
  getOwnProperties,
  isArray,
  isEmptyObject,
  isFlatObject,
  jsonImportRequiresLabel,
  isObject,
  isString,
  removeUndefinedDeep,
  toBoolean
} from '../common/utils.js'
import { createFetcher } from '../network/index.js'
import { createConnectionsApi } from './connections.js'
import { createImportsApi } from './imports.js'
import type { UploadTransport } from './uploads.js'
import { EmptyTargetError, NonUniqueResultError } from '../sdk/errors.js'
import { Transaction } from '../sdk/transaction.js'
import {
  buildTransactionHeader,
  buildUrl,
  chunked,
  chunkSizeOf,
  csvChunks,
  pickCatalogWarnings,
  searchUntilApplied,
  generateRandomId,
  isPropertyDraft,
  pickRecordId,
  pickTransactionId
} from './utils.js'

export class RestAPI {
  public fetcher: ReturnType<typeof createFetcher>
  public options: SDKConfig['options']
  public logger: SDKConfig['logger']
  /**
   * Direct engine transport (standalone `rushdb`) when `direct` mode is set.
   * In direct mode every request is answered from the engine; nothing is sent
   * to RushDB Cloud.
   */
  public direct: DirectEngine | undefined
  /**
   * @internal Raw requests for file uploads (presigned part URLs and direct
   * uploads through the API); unset in direct mode.
   */
  public uploadTransport: UploadTransport | undefined

  constructor(token?: string, config?: SDKConfig & { httpClient: HttpClient }) {
    this.fetcher = null as unknown as ReturnType<typeof createFetcher>

    if (config?.direct) {
      if (!config.engineUrl) {
        throw new Error('Direct mode requires `engineUrl`, the standalone engine base URL.')
      }
      if (!config.httpClient) {
        throw new Error('Direct mode requires an HTTP client; import the SDK from its Node or browser entry.')
      }
      this.direct = new DirectEngine({
        engineUrl: config.engineUrl,
        token: token ?? '',
        httpClient: config.httpClient,
        scope: config.scope
      })
      this.fetcher = createDirectFetcher(this.direct) as ReturnType<typeof createFetcher>
    } else if (config?.httpClient) {
      const url = buildUrl(config)
      this.fetcher = createFetcher({
        httpClient: config.httpClient,
        token,
        url
      })
      this.uploadTransport = { httpClient: config.httpClient, token, url }
    }

    if (config?.options) {
      this.options = config?.options
    }

    if (config?.logger) {
      this.logger = config?.logger
    }
  }

  _extractTargetIds(target: RelationTarget, operation: string): Array<string> {
    // target is DBRecordInstance
    if (target instanceof DBRecordInstance) {
      const id = pickRecordId(target)
      if (!id) throw new EmptyTargetError(`${operation} error: Target id is empty`)
      return [id]
    }

    // target is Array<DBRecordInstance>
    if (isArray(target) && target.every((r) => r instanceof DBRecordInstance)) {
      const ids = target.map(pickRecordId).filter(toBoolean)
      if (!ids.length) throw new EmptyTargetError(`${operation} error: Target ids are empty`)
      return ids as Array<string>
    }

    // target is DBRecordsArrayInstance
    if (target instanceof DBRecordsArrayInstance) {
      const ids = target.data?.map(pickRecordId).filter(toBoolean)
      if (!ids?.length) throw new EmptyTargetError(`${operation} error: Target ids are empty`)
      return ids as Array<string>
    }

    // target is DBRecord
    if (isObject(target) && '__id' in target) {
      return [target.__id]
    }

    // target is Array<DBRecord>
    if (isArray(target) && target.every((r) => isObject(r) && '__id' in r)) {
      const ids = target.map(pickRecordId).filter(toBoolean)
      if (!ids.length) throw new EmptyTargetError(`${operation} error: Target ids are empty`)
      return ids as Array<string>
    }

    // target is MaybeArray<string>
    return (
      isArray(target) ? target
      : isString(target) ? [target]
      : []
    )
  }

  /**
   * API methods for managing database records
   */
  public records = {
    /**
     * Attaches a relation between records
     * @param source - The source record to create relation from
     * @param target - The target record(s) to create relation to
     * @param options - Optional relation configuration
     * @param options.type - The type of relation to create
     * @param options.direction - The direction of the relation
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise with the API response
     */
    attach: async (
      {
        source,
        target,
        options
      }: {
        source: DBRecordTarget
        target: RelationTarget
        options?: RelationOptions
      },
      transaction?: Transaction | string
    ) => {
      const txId = pickTransactionId(transaction)
      const recordId = pickRecordId(source)!
      const path = `/relationships/${recordId}`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: {
          targetIds: this._extractTargetIds(target, 'Attach'),
          ...(options?.type && { type: options.type }),
          ...(options?.direction && { direction: options.direction }),
          ...(options?.properties && { properties: options.properties })
        }
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<{ message: string }>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    },

    /**
     * Detaches (removes) a relation between records
     * @param source - The source record to remove relation from
     * @param target - The target record(s) to remove relation to
     * @param options - Optional detach configuration
     * @param options.typeOrTypes - The type(s) of relations to remove
     * @param options.direction - The direction of relations to remove
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise with the API response
     */
    detach: async (
      {
        source,
        target,
        options
      }: {
        source: DBRecordTarget
        target: RelationTarget
        options?: RelationDetachOptions
      },
      transaction?: Transaction | string
    ) => {
      const txId = pickTransactionId(transaction)
      const recordId = pickRecordId(source)!
      const path = `/relationships/${recordId}`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'PUT',
        requestData: {
          targetIds: this._extractTargetIds(target, 'Detach'),
          ...(options?.typeOrTypes && { typeOrTypes: options.typeOrTypes }),
          ...(options?.direction && { direction: options.direction })
        }
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<{ message: string }>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    },

    /**
     * Creates a new record in the database
     * @param label - The label/type of the record
     * @param data - The record data, either as a flat object or array of property drafts
     * @param options - Optional write configuration
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise resolving to the created DBRecordInstance
     * @throws Error if data is not a flat object and createMany should be used instead
     * @remarks In direct mode a record created inside a transaction is staged into it, with an id
     * generated by the SDK. An upsert or inline vectors inside a transaction throw `DirectModeError`.
     */
    create: async <S extends Schema = any>(
      {
        label,
        data: rawData,
        options,
        vectors
      }: {
        label: string
        data: InferSchemaTypesWrite<S> | Array<PropertyDraft>
        options?: Omit<DBRecordCreationOptions, 'returnResult' | 'capitalizeLabels' | 'relationshipType'>
        vectors?: VectorEntry[]
      },
      transaction?: Transaction | string
    ): Promise<DBRecordInstance<S>> => {
      const txId = pickTransactionId(transaction)
      const path = `/records`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''

      const data = getOwnProperties(removeUndefinedDeep(rawData))

      if (isArray(data) && data.every(isPropertyDraft)) {
        payload.requestData = { label, properties: data, options, ...(vectors?.length && { vectors }) }
      } else if (isFlatObject(data)) {
        payload.requestData = { label, data, options, ...(vectors?.length && { vectors }) }
      } else if (isObject(data)) {
        throw new Error(
          'Provided data is not a flat object. Consider using the `importJson` method for nested objects or arrays of nested objects, or use `createMany` for arrays of flat objects.'
        )
      } else {
        throw new Error('Provided data is not valid.')
      }

      this.logger?.({ requestId, path, ...payload })
      const response = await this.fetcher<ApiResponse<DBRecord<S> | undefined>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      if (response?.success && response?.data) {
        return new DBRecordInstance<S>(response.data, this)
      }

      return new DBRecordInstance<S>(undefined, this)
    },

    /**
     * Creates multiple flat records in a single operation.
     * Use this only for CSV-like flat rows (no nested objects/arrays).
     * For nested/complex JSON, use `records.importJson`.
     *
     * @param data - Object containing label, options and data array (of flat objects)
     * @param data.label - The label/type for all records
     * @param data.options - Optional write configuration
     * @param data.data - Array of flat record data to create
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise resolving to DBRecordsArrayInstance containing created records
     * @throws Error if any record is not flat. Use `records.importJson` for nested JSON.
     */
    createMany: async <S extends Schema = any>(
      data: {
        label: string
        data: Array<InferSchemaTypesWrite<S>>
        options?: DBRecordCreationOptions
        /**
         * Per-row inline vectors for external embedding indexes.
         * Accepts either:
         * - `VectorEntry[][]` — outer array indexed per record, inner array per vector property on that record.
         *   `vectors[i]` is applied to `data[i]`. Its length must not exceed `data.length`.
         * - `VectorEntry[]` — a flat list applied to the first record (single-record batches).
         *   Auto-wrapped into `[[entry1, entry2, …]]` so callers don't need the double nesting.
         */
        vectors?: VectorEntry[][] | VectorEntry[]
        /**
         * Rows per request, to send a large `data` in several requests one after another
         * (default the client's `options.ingestChunkSize`; unset or `0` sends one request, which
         * is all-or-nothing). 5,000 is recommended. Chunked, each request commits on its own
         * unless a `transaction` is passed.
         */
        chunkSize?: number
      },
      transaction?: Transaction | string
    ): Promise<DBRecordsArrayInstance<S>> => {
      // Normalize to array and validate flatness
      const items = isArray(data.data) ? data.data : [data.data]
      const allFlat = items.every((r) => isFlatObject(r))
      if (!allFlat) {
        throw new Error(
          'records.createMany supports only flat records (no nested objects/arrays). Use records.importJson for nested JSON.'
        )
      }

      // Normalize flat VectorEntry[] to per-record VectorEntry[][]
      const vectors =
        data.vectors ?
          isArray(data.vectors[0]) ? (data.vectors as VectorEntry[][])
          : [data.vectors as VectorEntry[]]
        : undefined

      if (vectors && vectors.length > items.length) {
        throw new Error(
          `records.createMany: vectors length (${vectors.length}) exceeds the number of data rows (${items.length}).`
        )
      }

      // Inject per-row vectors as $vectors on each item so the backend BFS handles them
      const itemsWithVectors =
        vectors?.length ?
          items.map((item, i) => (vectors[i]?.length ? { ...item, $vectors: vectors[i] } : item))
        : items

      const size = chunkSizeOf(data.chunkSize, this.options?.ingestChunkSize)
      return this.importInChunks<S>(
        '/records/import/json',
        chunked(itemsWithVectors, size).map((rows) => ({ label: data.label, data: rows, options: data.options })),
        transaction
      )
    },

    /**
     * Import nested or complex JSON payloads.
     * Works in two modes:
     *  - With `label` provided
     *  - Without `label`: expects a container object whose top-level values are objects or arrays.
     *
     * Throws if `label` is missing and the input is a top-level array or object record.
     *
     * @example
     * // with label
     * await db.records.importJson({ label: 'ITEM', data: [{...}, {...}] })
     * // without label
     * await db.records.importJson({ data: { ITEM: [{...}, {...}], USER: [{...}] } })
     */
    importJson: async <S extends Schema = any>(
      params: {
        data: any
        label?: string
        options?: DBRecordCreationOptions
        /**
         * Documents per request, to send a large array in several requests (default the client's
         * `options.nestedIngestChunkSize`, or `ingestChunkSize` for flat rows; unset or `0` sends
         * one request, which is all-or-nothing). 10,000 nested documents or 5,000 flat rows are
         * recommended. Chunked, each request commits on its own unless a `transaction` is passed.
         */
        chunkSize?: number
      },
      transaction?: Transaction | string
    ): Promise<DBRecordsArrayInstance<S>> => {
      const { data: rawData, options } = params
      let { label } = params

      const payloadData: any = rawData

      if (!label) {
        const own = isObject(rawData) && !isArray(rawData) ? getOwnProperties(rawData as AnyObject) : rawData
        if (jsonImportRequiresLabel(own)) {
          throw new Error(
            'records.importJson: Missing `label`. Provide `label` for top-level arrays or objects with primitive top-level properties, or pass a container object whose top-level values are objects or arrays, e.g. { ITEM: [...], USER: [...] }.'
          )
        }
      }

      // With a chunk size set, a top-level array is split into chunks of whole documents
      // (flat rows by `ingestChunkSize`, nested documents by `nestedIngestChunkSize`).
      // A container object is sent as it is.
      const documents: Array<any> | undefined = label && isArray(payloadData) ? payloadData : undefined
      const size =
        documents?.every((item) => isFlatObject(item)) ?
          chunkSizeOf(params.chunkSize, this.options?.ingestChunkSize)
        : chunkSizeOf(params.chunkSize, this.options?.nestedIngestChunkSize)
      const requests =
        documents ?
          chunked(documents, size).map((chunk) => ({ label, data: chunk, options }))
        : [{ label, data: payloadData, options }]
      return this.importInChunks<S>('/records/import/json', requests, transaction)
    },

    /**
     * Imports records from CSV data.
     * @param params - CSV import configuration
     * @param params.label - Label applied to imported records
     * @param params.data - Raw CSV string
     * @param params.options - Import options (type inference etc.)
     * @param params.parseConfig - CSV parsing configuration (subset allowed by server)
     * @param params.parentId - Optional parent record id for hierarchical imports
     */
    importCsv: async <S extends Schema = any>(
      params: {
        label: string
        data: string
        options?: DBRecordCreationOptions
        parseConfig?: {
          delimiter?: string
          header?: boolean
          skipEmptyLines?: boolean | 'greedy'
          dynamicTyping?: boolean
          quoteChar?: string
          escapeChar?: string
          newline?: string
        }
        parentId?: string
        /**
         * Per-row inline vectors for external embedding indexes.
         * `vectors[i]` is applied to CSV row `i` (0-based, after header).
         * Its length must not exceed the number of data rows — validated server-side.
         */
        vectors?: VectorEntry[][]
        /**
         * Data rows per request, to send a large file in several requests, each with the header
         * row (default the client's `options.ingestChunkSize`; unset or `0` sends one request,
         * which is all-or-nothing). 5,000 is recommended. Chunked, each request commits on its
         * own unless a `transaction` is passed.
         */
        chunkSize?: number
      },
      transaction?: Transaction | string
    ): Promise<DBRecordsArrayInstance<S>> => {
      const { chunkSize, ...request } = params
      const size = chunkSizeOf(chunkSize, this.options?.ingestChunkSize)
      return this.importInChunks<S>('/records/import/csv', csvChunks(request, size), transaction)
    },

    /**
     * Deletes records matching the search query
     * @param searchQuery - Query to identify records to delete
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise with the API response
     * @throws EmptyTargetError if query is empty and force delete is not allowed
     */
    delete: async <S extends Schema = any>(
      searchQuery: SearchQuery<S>,
      transaction?: Transaction | string
    ) => {
      if (isEmptyObject(searchQuery.where) && !this?.options?.allowForceDelete) {
        throw new EmptyTargetError(
          `You must specify criteria to delete records. Empty criteria are not allowed. If this was intentional, use the Dashboard instead.`
        )
      }
      const txId = pickTransactionId(transaction)
      const path = `/records/delete`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: searchQuery ?? {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<{ message: string }>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    },

    /**
     * Deletes record(s) by ID
     * @param idOrIds - Single ID or array of IDs to delete
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise with the API response
     */
    deleteById: async (idOrIds: MaybeArray<string>, transaction?: Transaction | string) => {
      const txId = pickTransactionId(transaction)
      const multipleTargets = isArray(idOrIds)
      const path = multipleTargets ? `/records/delete` : `/records/${idOrIds}`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: multipleTargets ? 'POST' : 'DELETE',
        requestData: multipleTargets ? { limit: 1000, where: { $id: { $in: idOrIds } } } : undefined
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<{ message: string }>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    },

    /**
     * Exports records matching the search query to CSV format
     * @param searchQuery - Query to identify records to export
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise with the API response containing CSV data
     */
    export: async <S extends Schema = any>(
      searchQuery: SearchQuery<S>,
      transaction?: Transaction | string
    ) => {
      const txId = pickTransactionId(transaction)
      const path = `/records/export/csv`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: searchQuery ?? {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<{ dateTime: string; fileContent: string }>>(
        path,
        payload
      )
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    },

    /**
     * Searches for records matching the query criteria
     * @param searchQueryWithEntryPoint - Search query with optional entry point ID
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise resolving to DBRecordsArrayInstance containing matched records
     */
    find: async <S extends Schema = any, Q extends SearchQuery<S> = SearchQuery<S>>(
      searchQueryWithEntryPoint: Q & { id?: string },
      transaction?: Transaction | string
    ): Promise<DBRecordsArrayInstance<S, Q>> => {
      const { id, ...searchQuery } = searchQueryWithEntryPoint

      const txId = pickTransactionId(transaction)
      const path = id ? `/records/${id}/search` : `/records/search`

      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: searchQuery ?? {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<Array<DBRecordInferred<S, Q>>>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      const dbRecordInstances = (response.data as Array<DBRecord<S>>).map((r) => {
        return new DBRecordInstance<S>(r, this)
      })

      const result = new DBRecordsArrayInstance<S, Q>(
        dbRecordInstances,
        response.total,
        searchQueryWithEntryPoint,
        undefined,
        this
      )
      const catalogWarnings = pickCatalogWarnings(response.warnings)
      if (catalogWarnings) {
        result.catalogWarnings = catalogWarnings
      }
      return result
    },

    /**
     * Performs vector similarity search over records whose `propertyName` has an embedding index.
     *
     * RushDB narrows candidates by `labels` and optional `where` filters first, then ranks them by
     * similarity. Pass either `query` for managed indexes or `queryVector` for external/custom vectors.
     *
     * @remarks In direct mode (a standalone engine) only `queryVector` works: a text `query` is embedded
     * with RushDB Cloud's managed model, so it throws `CloudOnlyError` without sending a request.
     *
     * @param params - Vector search parameters including the indexed property, labels, and query input
     */
    vectorSearch: async <S extends Schema = any>(
      { waitForPending, ...params }: VectorSearchParams,
      transaction?: Transaction | string
    ): Promise<DBRecordsArrayInstance<S>> =>
      searchUntilApplied(waitForPending, () => this.vectorSearchOnce<S>(params, transaction)),

    /**
     * Keyword (BM25) search over a text index: the records matching `query`,
     * best first (`__score`), among those `labels` and `where` select.
     * `total` counts every match, not just the page.
     *
     * An `eventual` text index (the default) applies writes shortly after
     * they commit, so a search sent right after a write may miss it; the
     * result's `textSearch.pending` counts the changes not applied yet. Pass
     * `waitForPending: true` to repeat the search until they are, or create
     * the index with `consistency: 'immediate'`.
     *
     * @param params - Keywords, the index (or the label whose one text index to use) and filters
     */
    textSearch: async <S extends Schema = any>(
      { waitForPending, ...params }: TextSearchParams,
      transaction?: Transaction | string
    ): Promise<DBRecordsArrayInstance<S>> =>
      searchUntilApplied(waitForPending, () => this.textSearchOnce<S>(params, transaction)),

    /**
     * Retrieves record(s) by ID
     * @param idOrIds - Single ID or array of IDs to retrieve
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise resolving to DBRecordInstance or DBRecordsArrayInstance depending on input
     * @throws EmptyTargetError if no id is provided
     */
    findById: async <
      S extends Schema = Schema,
      Arg extends MaybeArray<string> = MaybeArray<string>,
      Result = Arg extends Array<string> ? DBRecordsArrayInstance<S> : DBRecordInstance<S>
    >(
      idOrIds: Arg,
      transaction?: Transaction | string
    ): Promise<Result> => {
      if (isArray(idOrIds)) {
        if (!idOrIds.length || idOrIds.some((id) => !id)) {
          throw new EmptyTargetError('findById error: Target id is empty')
        }
      } else if (!idOrIds) {
        throw new EmptyTargetError('findById error: Target id is empty')
      }
      const txId = pickTransactionId(transaction)
      const path = isArray(idOrIds) ? `/records/search` : `/records/${idOrIds}`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: isArray(idOrIds) ? 'POST' : 'GET',
        requestData:
          isArray(idOrIds) ? { where: { $id: { $in: idOrIds } }, limit: idOrIds.length } : undefined
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<Array<DBRecord<S>> | DBRecord<S>>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      if (isArray(idOrIds)) {
        const dbRecordInstances = (response.data as Array<DBRecord<S>>).map((r) => {
          return new DBRecordInstance<S>(r, this)
        })

        return new DBRecordsArrayInstance<S>(dbRecordInstances, response.total, undefined, undefined, this) as Result
      } else {
        return new DBRecordInstance<S>(response.data as DBRecord<S>, this) as Result
      }
    },

    /**
     * Finds a single record matching the search query
     * @param searchQuery - Query to identify the record
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise resolving to DBRecordInstance
     * @throws EmptyTargetError if no search query is provided
     */
    findOne: async <S extends Schema = any, Q extends SearchQuery<S> = SearchQuery<S>>(
      searchQuery: Q,
      transaction?: Transaction | string
    ): Promise<DBRecordInstance<S>> => {
      if (!searchQuery) {
        throw new EmptyTargetError('findOne error: Search query is empty')
      }
      const txId = pickTransactionId(transaction)
      const path = `/records/search`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: { ...searchQuery, limit: 1, skip: 0 }
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<Array<DBRecordInferred<S, Q>>>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })
      const [record] = response.data

      return new DBRecordInstance<S, Q>(record, this)
    },

    /**
     * Finds a unique record matching the search query
     * @param searchQuery - Query to identify the record
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise resolving to DBRecordInstance
     * @throws EmptyTargetError if no search query is provided
     * @throws NonUniqueResultError if multiple records match the query
     */
    findUniq: async <S extends Schema = any, Q extends SearchQuery<S> = SearchQuery<S>>(
      searchQuery: Q,
      transaction?: Transaction | string
    ): Promise<DBRecordInstance<S, Q>> => {
      if (!searchQuery) {
        throw new EmptyTargetError('findUniq error: Search query is empty')
      }
      const txId = pickTransactionId(transaction)
      const path = `/records/search`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: { ...searchQuery, limit: 1, skip: 0 }
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<Array<DBRecordInferred<S, Q>>>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      if (typeof response.total !== 'undefined' && response.total > 1) {
        throw new NonUniqueResultError(response.total, searchQuery)
      }

      const [record] = response.data

      return new DBRecordInstance<S, Q>(record, this)
    },

    /**
     * Sets (overwrites) record data
     * @param target - The record to update
     * @param label - The label/type of the record
     * @param data - The new record data
     * @param options - Optional write configuration
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise resolving to updated DBRecordInstance
     * @throws Error if data is not a flat object
     */
    set: async <S extends Schema = any>(
      {
        target,
        label,
        data: rawData,
        options,
        vectors
      }: {
        target: DBRecordTarget
        label: string
        data: InferSchemaTypesWrite<S> | Array<PropertyDraft>
        options?: Omit<DBRecordCreationOptions, 'returnResult' | 'capitalizeLabels' | 'relationshipType'>
        vectors?: VectorEntry[]
      },
      transaction?: Transaction | string
    ) => {
      const txId = pickTransactionId(transaction)
      const recordId = pickRecordId(target)!
      const path = `/records/${recordId}`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'PUT',
        requestData: {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''

      const data = getOwnProperties(removeUndefinedDeep(rawData))

      if (isArray(data) && data.every(isPropertyDraft)) {
        payload.requestData = { label, properties: data, ...(vectors?.length && { vectors }) }
      } else if (isFlatObject(data)) {
        payload.requestData = { label, data, options, ...(vectors?.length && { vectors }) }
      } else if (isObject(data)) {
        throw new Error('Provided data is not a flat object. Consider to use `importJson` method.')
      } else {
        throw new Error('Provided data is not valid.')
      }

      this.logger?.({ requestId, path, ...payload })
      const response = await this.fetcher<ApiResponse<DBRecord<S> | undefined>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      if (response?.success && response?.data) {
        return new DBRecordInstance<S>(response.data, this)
      }

      return new DBRecordInstance<S>(undefined, this)
    },

    /**
     * Updates record data (partial update)
     * @param target - The record to update
     * @param label - The label/type of the record
     * @param data - The partial record data to update
     * @param options - Optional write configuration
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise resolving to updated DBRecordInstance
     * @throws Error if data is not a flat object
     */
    update: async <S extends Schema = any>(
      {
        target,
        label,
        data: rawData,
        options
      }: {
        target: DBRecordTarget
        label: string
        data: Partial<InferSchemaTypesWrite<S>> | Array<PropertyDraft>
        options?: Omit<DBRecordCreationOptions, 'returnResult' | 'capitalizeLabels' | 'relationshipType'>
      },
      transaction?: Transaction | string
    ) => {
      const recordId = pickRecordId(target)
      const txId = pickTransactionId(transaction)
      const path = `/records/${recordId}`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'PATCH',
        requestData: {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''

      const data = getOwnProperties(removeUndefinedDeep(rawData))

      if (isArray(data) && data.every(isPropertyDraft)) {
        payload.requestData = { label, properties: data }
      } else if (isFlatObject(data)) {
        payload.requestData = { label, data, options }
      } else if (isObject(data)) {
        throw new Error('Provided data is not a flat object. Consider to use `importJson` method.')
      } else {
        throw new Error('Provided data is not valid.')
      }

      this.logger?.({ requestId, path, ...payload })
      const response = await this.fetcher<ApiResponse<DBRecord<S> | undefined>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      if (response?.success && response?.data) {
        return new DBRecordInstance<S>(response.data, this)
      }

      return new DBRecordInstance<S>(undefined, this)
    },
    /**
     * Upserts a record: attempts to find an existing record matching mergeBy property values (and optional label)
     * If found: mergeStrategy determines behavior.
     *  - 'rewrite': replaces all existing own properties with incoming (like set)
     *  - 'append': updates/adds provided properties, keeps others
     * If not found: creates a new record.
     * @param label - The label/type of the record
     * @param data - Flat object or array of property drafts
     * @param options.mergeBy - Property names to match on; If `[]`, all incoming keys are used for matching.
     * @param options.mergeStrategy - 'rewrite' | 'append'
     * @param transaction - Optional transaction for atomic operations
     */
    upsert: async <S extends Schema = any>(
      {
        label,
        data: rawData,
        options,
        vectors
      }: {
        label?: string
        data: InferSchemaTypesWrite<S> | Array<PropertyDraft>
        options?: Omit<DBRecordCreationOptions, 'returnResult' | 'capitalizeLabels' | 'relationshipType'> & {
          mergeBy?: string[]
          mergeStrategy?: 'rewrite' | 'append'
        }
        vectors?: VectorEntry[]
      },
      transaction?: Transaction | string
    ): Promise<DBRecordInstance<S>> => {
      const txId = pickTransactionId(transaction)
      const path = `/records`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''

      const data = getOwnProperties(removeUndefinedDeep(rawData))

      const defaultOptions = {
        ...options,
        mergeBy: options?.mergeBy ?? []
      }

      if (isArray(data) && data.every(isPropertyDraft)) {
        payload.requestData = {
          label,
          properties: data,
          options: defaultOptions,
          ...(vectors?.length && { vectors })
        }
      } else if (isFlatObject(data)) {
        payload.requestData = { label, data, options: defaultOptions, ...(vectors?.length && { vectors }) }
      } else if (isObject(data)) {
        throw new Error(
          'Provided data is not a flat object. Upsert supports flat objects or property drafts array.'
        )
      } else {
        throw new Error('Provided data is not valid.')
      }

      this.logger?.({ requestId, path, ...payload })
      const response = await this.fetcher<ApiResponse<DBRecord<S> | undefined>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      if (response?.success && response?.data) {
        return new DBRecordInstance<S>(response.data, this)
      }

      return new DBRecordInstance<S>(undefined, this)
    }
  }

  /**
   * API methods for managing relations between records
   */
  public relationships = {
    /**
     * Reviews and manages relationship patterns inferred from the current project schema.
     */
    patterns: {
      /**
       * Lists inferred relationship patterns, schema relationships, and analysis status.
       * @remarks **RushDB Cloud only.** In direct mode this throws `CloudOnlyError` without sending a request.
       */
      list: async () => {
        const path = `/relationships/patterns`
        const payload = { method: 'GET', headers: {} }
        const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
        this.logger?.({ requestId, path, ...payload })

        const response = await this.fetcher<ApiResponse<RelationshipPatternListResponse>>(path, payload)
        this.logger?.({ requestId, path, ...payload, responseData: response.data })

        return response
      },

      /**
       * Queues schema analysis to generate relationship pattern suggestions.
       * @remarks **RushDB Cloud only.** In direct mode this throws `CloudOnlyError` without sending a request.
       */
      analyze: async () => {
        const path = `/relationships/patterns/analyze`
        const payload = { method: 'POST', headers: {}, requestData: {} }
        const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
        this.logger?.({ requestId, path, ...payload })

        const response = await this.fetcher<ApiResponse<{ queued: true }>>(path, payload)
        this.logger?.({ requestId, path, ...payload, responseData: response.data })

        return response
      },

      /**
       * Approves and applies a suggested relationship pattern.
       * @remarks **RushDB Cloud only.** In direct mode this throws `CloudOnlyError` without sending a request.
       */
      approve: async (id: string) => {
        const path = `/relationships/patterns/${encodeURIComponent(id)}/approve`
        const payload = { method: 'POST', headers: {}, requestData: {} }
        const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
        this.logger?.({ requestId, path, ...payload })

        const response = await this.fetcher<ApiResponse<RelationshipPattern | undefined>>(path, payload)
        this.logger?.({ requestId, path, ...payload, responseData: response.data })

        return response
      },

      /**
       * Ignores a suggested relationship pattern without applying it.
       * @remarks **RushDB Cloud only.** In direct mode this throws `CloudOnlyError` without sending a request.
       */
      ignore: async (id: string) => {
        const path = `/relationships/patterns/${encodeURIComponent(id)}/ignore`
        const payload = { method: 'POST', headers: {}, requestData: {} }
        const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
        this.logger?.({ requestId, path, ...payload })

        const response = await this.fetcher<ApiResponse<RelationshipPattern | undefined>>(path, payload)
        this.logger?.({ requestId, path, ...payload, responseData: response.data })

        return response
      },

      /**
       * Deletes a saved relationship pattern.
       * Pass deleteExisting to also remove relationships materialized by the pattern.
       * @remarks **RushDB Cloud only.** In direct mode this throws `CloudOnlyError` without sending a request.
       */
      delete: async (id: string, options?: DeleteRelationshipPatternOptions) => {
        const query = options?.deleteExisting ? '?deleteExisting=true' : ''
        const path = `/relationships/patterns/${encodeURIComponent(id)}${query}`
        const payload = { method: 'DELETE', headers: {} }
        const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
        this.logger?.({ requestId, path, ...payload })

        const response = await this.fetcher<ApiResponse<{ deleted: true }>>(path, payload)
        this.logger?.({ requestId, path, ...payload, responseData: response.data })

        return response
      }
    },

    /**
     * Creates many relationships by matching source and target records by keys
     * @param data - Configuration of source/target match and relation details
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise with the API response message
     */
    createMany: async (
      data: {
        source: { label: string; key?: string; where?: Where }
        target: { label: string; key?: string; where?: Where }
        type?: string
        direction?: RelationDirection
        properties?: Record<string, unknown>
        manyToMany?: boolean
      },
      transaction?: Transaction | string
    ) => {
      const txId = pickTransactionId(transaction)
      const path = `/relationships/create-many`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: data ?? {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<{ message: string }>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    },
    /**
     * Deletes many relationships by matching source and target records by keys or by manyToMany filter
     */
    deleteMany: async (
      data: {
        source: { label: string; key?: string; where?: Where }
        target: { label: string; key?: string; where?: Where }
        type?: string
        direction?: RelationDirection
        manyToMany?: boolean
      },
      transaction?: Transaction | string
    ) => {
      const txId = pickTransactionId(transaction)
      const path = `/relationships/delete-many`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: data ?? {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<{ message: string }>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    },
    /**
     * Updates the properties of existing relationships of one type, from `source` to each
     * `target` (or the reverse with `direction: 'in'`). `set` writes values (`null` stores an
     * explicit null); `unset` removes properties; `types` names a `set` value's type where JSON
     * can't (`datetime` stores an ISO string as a datetime). Pairs without such a relationship are
     * skipped; `updated` counts the relationships changed. Not available inside a transaction.
     * @param source - The source record
     * @param target - The target record(s)
     * @param type - The relationship type to update
     * @param direction - `out` (default) or `in`
     * @param set - Properties to write
     * @param unset - Property names to remove
     * @param types - Type of `set` properties, e.g. `{ since: 'datetime' }`
     * @returns Promise with the number of relationships updated
     */
    update: async ({
      source,
      target,
      type,
      direction,
      set,
      unset,
      types
    }: {
      source: DBRecordTarget
      target: RelationTarget
      type: string
      direction?: RelationDirection
      set?: Record<string, unknown>
      unset?: Array<string>
      types?: Record<string, RelationPropertyType>
    }) => {
      const recordId = pickRecordId(source)!
      const path = `/relationships/${recordId}`
      const payload = {
        headers: {},
        method: 'PATCH',
        requestData: {
          targetIds: this._extractTargetIds(target, 'Update'),
          type,
          ...(direction && { direction }),
          ...(set && { set }),
          ...(unset && { unset }),
          ...(types && Object.keys(types).length > 0 && { types })
        }
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<{ message: string; updated: number }>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    },
    /**
     * Searches for relations matching the query criteria.
     * Pagination (`limit`/`skip`) is part of the search query body, same as records search.
     * @param searchQuery - Query to identify relations
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise with the API response containing matched relations
     */
    find: async <S extends Schema = any>(
      searchQuery: RelationshipSearchQuery<S> = {},
      transaction?: Transaction | string
    ) => {
      const txId = pickTransactionId(transaction)
      const path = `/relationships/search`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: searchQuery ?? {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<Array<Relation>>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    }
  }

  /**
   * API methods for managing properties in the database
   */
  public properties = {
    /**
     * Deletes a property by its ID
     * @param id - The unique identifier of the property to delete
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise with the API response containing the deleted property
     */
    delete: async (id: string, transaction?: Transaction | string) => {
      const txId = pickTransactionId(transaction)
      const path = `/properties/${id}`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'DELETE'
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<Property>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    },

    /**
     * Searches for properties based on the provided query
     * @param searchQuery - Query parameters to filter properties
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise with the API response containing an array of matching properties
     */
    find: async <S extends Schema = any>(searchQuery: SearchQuery<S>, transaction?: Transaction | string) => {
      const txId = pickTransactionId(transaction)
      const path = `/properties/search`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: searchQuery ?? {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<Array<Property>>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    },

    /**
     * Retrieves a specific property by its ID
     * @param id - The unique identifier of the property to retrieve
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise with the API response containing the requested property
     * @throws EmptyTargetError if no id is provided
     */
    findById: async (id: string, transaction?: Transaction | string) => {
      if (!id) {
        throw new EmptyTargetError('findById error: Target id is empty')
      }
      const txId = pickTransactionId(transaction)
      const path = `/properties/${id}`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'GET'
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<Property>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    },

    /**
     * Retrieves values for a specific property
     * @param id - The unique identifier of the property
     * @param searchQuery - Query parameters to filter properties
     * @param searchQuery.query - Keep the values whose text matches (`match`: contains,
     *   prefix, exact, or similar for near spellings); the values then rank by record
     *   count and come with `counts`. `domainOnMiss: n` lists every value of a property
     *   holding at most `n` when nothing matches (`searchMissed: true`).
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise with the API response containing the property and its values
     */
    values: async (
      id: string,
      searchQuery?: SearchQuery & { orderBy?: OrderDirection } & PropertyValuesSearch,
      transaction?: Transaction | string
    ) => {
      const txId = pickTransactionId(transaction)
      const path = `/properties/${id}/values`

      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: searchQuery ?? {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<Property & PropertyValuesData>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      const catalogWarnings = pickCatalogWarnings(response.warnings)
      if (catalogWarnings && response.data) {
        response.data.catalogWarnings = catalogWarnings
      }
      return response
    }
  }

  /**
   * API methods for managing labels in the database
   */
  public labels = {
    /**
     * Searches for labels based on the provided query
     * @param searchQuery - Query parameters to filter labels
     * @param transaction - Optional transaction for atomic operations
     * @returns Promise with the API response containing a record of label names and their counts
     */
    find: async <S extends Schema = any>(searchQuery: SearchQuery<S>, transaction?: Transaction | string) => {
      const txId = pickTransactionId(transaction)

      const path = '/labels/search'
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: searchQuery ?? {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<Record<string, number>>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    }
  }

  /**
   * API methods for managing database transactions
   */
  public tx = {
    /**
     * Begins a new database transaction
     * @param config - Optional configuration object for the transaction
     * @param config.ttl - Time-to-live in milliseconds for the transaction
     * @returns A new Transaction instance that can be used for subsequent operations
     * @throws If the transaction cannot be started
     */
    begin: async (config?: Partial<{ ttl: number; autocommit: boolean }>) => {
      const path = `/tx`
      const payload = {
        method: 'POST',
        requestData: isObject(config) ? config : {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const transaction = await this.fetcher<ApiResponse<{ id: string }>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: transaction.data })

      return new Transaction(transaction.data.id, this)
    },

    /**
     * Commits a transaction, making its changes permanent
     * @param tx - The ID of the transaction or Transaction instance to commit
     * @returns An ApiResponse indicating success or failure of the commit
     * @throws If the transaction cannot be committed or doesn't exist
     */
    commit: async (tx: string | Transaction) => {
      const id = pickTransactionId(tx)!
      const path = `/tx/${id}/commit`
      const payload = {
        method: 'POST',
        requestData: {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<{ message: string }>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    },

    /**
     * Retrieves an existing transaction by its ID
     * @param tx - The ID of the transaction or Transaction instance to retrieve
     * @returns A Transaction instance representing the retrieved transaction
     * @throws If the transaction doesn't exist or cannot be retrieved
     */
    get: async (tx: string | Transaction) => {
      const id = pickTransactionId(tx)!
      const path = `/tx/${id}`
      const payload = {
        method: 'GET'
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const transaction = await this.fetcher<ApiResponse<{ id: string }>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: transaction.data })

      return new Transaction(transaction.data.id, this)
    },

    /**
     * Rolls back a transaction, undoing all changes made within it
     * @param tx - The ID of the transaction or Transaction instance to roll back
     * @returns An ApiResponse indicating success or failure of the rollback
     * @throws If the transaction cannot be rolled back or doesn't exist
     */
    rollback: async (tx: string | Transaction) => {
      const id = pickTransactionId(tx)!
      const path = `/tx/${id}/rollback`
      const payload = {
        method: 'POST',
        requestData: {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<{ message: string }>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    }
  }

  /**
   * Background file imports: `create` → `upload` → `preview` → `start`, or
   * `importFiles` for all of it; `get`/`wait` follow a run (file imports and
   * connection syncs alike). **RushDB Cloud only.**
   */
  public imports = createImportsApi(this)

  /**
   * Connections to SaaS tools, custom APIs and webhooks, and their syncs.
   * **RushDB Cloud only.**
   */
  public connections = createConnectionsApi(this)

  public settings = {
    /**
     * The project's settings.
     * @remarks **RushDB Cloud only.** In direct mode this throws `CloudOnlyError` without sending a request.
     */
    get: async () => {
      const path = `/sdk/settings`
      const payload = {
        method: 'GET'
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<State['serverSettings']>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    }
  }

  public query = {
    /**
     * Executes an openCypher statement against the project's data and
     * returns `{ records }`, one object per row. The engine must run with the
     * `cypher` language enabled (the bundled deploy templates enable it).
     *
     * @param param0 - Object containing the query and optional params
     * @param param0.query - Query string to execute
     * @param param0.params - Optional parameters to pass to the query
     * @param transaction - Optional transaction id or Transaction instance to run the query in
     * @returns ApiResponse<any> - Raw result returned by the server (wrapped in ApiResponse)
     */
    raw: async <T extends any = any>(
      { query, params }: { query: string; params?: FlatObject },
      transaction?: Transaction | string
    ) => {
      const txId = pickTransactionId(transaction)
      const path = `/query/raw`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: { query, params }
      }

      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<T>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    }
  }

  /**
   * Ordered and unique property indexes. An ordered index answers equality,
   * range and `$within` filters and sorting on one property of a label; a
   * unique one (`unique: true`, RushDB 3.0.14 and later) also refuses a write
   * that would give a second record of the label a value another record of it
   * holds, with a {@link UniqueConstraintError}.
   */
  public indexes = {
    /** Lists the project's ordered and unique indexes (text indexes are in `textIndexes`). */
    find: async () => this.textIndexRequest<PropertyIndex[]>('/indexes', 'GET'),

    /**
     * Declares an ordered index, or a unique one with `unique: true`. It is
     * built online: `status` starts at `building` and turns `ready`.
     * Declaring a unique index over data that already repeats a value is
     * refused with a 409.
     */
    create: async ({ unique, ...params }: CreatePropertyIndexParams) =>
      this.textIndexRequest<PropertyIndex>('/indexes', 'POST', {
        ...params,
        kind: unique ? 'unique' : 'ordered'
      }),

    /** Drops an ordered or unique index by name. */
    delete: async (name: string) =>
      this.textIndexRequest<{ deleted: boolean }>(`/indexes/${encodeURIComponent(name)}`, 'DELETE')
  }

  /**
   * BM25 text indexes, searched with `db.records.textSearch()` or as the
   * keyword leg of a hybrid `db.records.vectorSearch({ text })`.
   */
  public textIndexes = {
    /** Lists the project's text indexes. */
    find: async () => this.textIndexRequest<TextIndex[]>('/text-indexes', 'GET'),

    /**
     * Declares a text index over one property of a label, or every string of
     * it (`property: '*'`). It is built online; its `status` turns `ready`.
     */
    create: async (params: CreateTextIndexParams) =>
      this.textIndexRequest<TextIndex>('/text-indexes', 'POST', params),

    /** The name a new text index would get by default, unique in the project. */
    suggestName: async (params: Pick<CreateTextIndexParams, 'label' | 'property'>) =>
      this.textIndexRequest<{ name: string }>('/text-indexes/name-suggestion', 'POST', params),

    /** Drops a text index by name. */
    delete: async (name: string) =>
      this.textIndexRequest<{ deleted: boolean }>(`/text-indexes/${encodeURIComponent(name)}`, 'DELETE')
  }

  /**
   * Sends import requests one after another (one per chunk) and returns their
   * records together; `total` adds up the requests' totals. When a chunk of a
   * chunked write fails, its error gets `ingest` ({@link IngestChunkFailure}):
   * the chunks before it committed (or were staged, in a transaction).
   */
  private async importInChunks<S extends Schema = any>(
    path: string,
    requests: Array<Record<string, any>>,
    transaction?: Transaction | string
  ): Promise<DBRecordsArrayInstance<S>> {
    const txId = pickTransactionId(transaction)
    const records: Array<DBRecordInstance<S>> = []
    let total = 0
    for (const [index, requestData] of requests.entries()) {
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      let response: ApiResponse<Array<DBRecord<S>>>
      try {
        response = await this.fetcher<ApiResponse<Array<DBRecord<S>>>>(path, payload)
      } catch (error) {
        if (requests.length > 1 && error && typeof error === 'object') {
          const ingest: IngestChunkFailure = {
            chunks: requests.length,
            failedChunk: index,
            completedChunks: index,
            completedRecords: total,
            inTransaction: Boolean(txId)
          }
          Object.assign(error, { ingest })
        }
        throw error
      }
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      if (response?.success && response?.data) {
        // If `returnResult` was not explicitly set to `true`, `response.data` may be just `true`.
        // In that case, fallback to an empty array. Otherwise, map records to typed instances.
        const page = isArray(response.data) ? response.data.map((r) => new DBRecordInstance<S>(r, this)) : []
        records.push(...page)
        total += response.total ?? page.length
      }
    }
    return new DBRecordsArrayInstance<S>(records, total, undefined, undefined, this)
  }

  private async vectorSearchOnce<S extends Schema = any>(
    params: Omit<VectorSearchParams, 'waitForPending'>,
    transaction?: Transaction | string
  ): Promise<DBRecordsArrayInstance<S>> {
    const txId = pickTransactionId(transaction)
    const path = `/ai/search`
    const payload = {
      method: 'POST',
      headers: Object.assign({}, buildTransactionHeader(txId)),
      requestData: params
    }
    const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
    this.logger?.({ requestId, path, ...payload })

    const response = await this.fetcher<
      ApiResponse<
        VectorSearchResult<S>[],
        {
          meta?: {
            vectorSearch?: VectorSearchReport
            textSearch?: TextSearchReport
            fusion?: 'rrf' | 'dbsf'
          }
        }
      >
    >(path, payload)
    this.logger?.({ requestId, path, ...payload, responseData: response.data })

    const dbRecordInstances = (response.data ?? []).map((r) => new DBRecordInstance<S>(r as DBRecord<S>, this))
    const result = new DBRecordsArrayInstance<S>(dbRecordInstances, response.total ?? 0, undefined, undefined, this)
    result.vectorSearch = response.meta?.vectorSearch
    result.textSearch = response.meta?.textSearch
    result.fusion = response.meta?.fusion
    return result
  }

  private async textSearchOnce<S extends Schema = any>(
    params: Omit<TextSearchParams, 'waitForPending'>,
    transaction?: Transaction | string
  ): Promise<DBRecordsArrayInstance<S>> {
    const txId = pickTransactionId(transaction)
    const path = `/search/text`
    const payload = {
      method: 'POST',
      headers: Object.assign({}, buildTransactionHeader(txId)),
      requestData: params
    }
    const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
    this.logger?.({ requestId, path, ...payload })

    const response = await this.fetcher<
      ApiResponse<VectorSearchResult<S>[], { meta?: { textSearch?: TextSearchReport } }>
    >(path, payload)
    this.logger?.({ requestId, path, ...payload, responseData: response.data })

    const dbRecordInstances = (response.data ?? []).map((r) => new DBRecordInstance<S>(r as DBRecord<S>, this))
    const result = new DBRecordsArrayInstance<S>(dbRecordInstances, response.total ?? 0, undefined, undefined, this)
    result.textSearch = response.meta?.textSearch
    return result
  }

  private async textIndexRequest<T>(path: string, method: string, requestData?: Record<string, any>) {
    const payload = { method, headers: {}, ...(requestData === undefined ? {} : { requestData }) }
    const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
    this.logger?.({ requestId, path, ...payload })
    const response = await this.fetcher<ApiResponse<T>>(path, payload)
    this.logger?.({ requestId, path, ...payload, responseData: response.data })
    return response
  }

  /**
   * API methods for AI-assisted graph exploration.
   */
  public ai = {
    /**
     * Stored values matching a text across every property, with the label and property
     * holding each and its record count. Maps a word in a question to the value the data
     * actually stores (`"positive"` → `KCT = "+"` once combined with `getSchemaSummary`).
     * `match: 'similar'` finds near spellings (`spiderman` → `Spider-Man`).
     * @param params - The search text, match mode, labels to search and a limit.
     */
    searchValues: async (params: SearchValuesParams) => {
      const path = `/ai/values/search`
      const payload = { headers: {}, method: 'POST', requestData: params }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })
      const response = await this.fetcher<ApiResponse<ValueMatchesData>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })
      return response
    },

    /**
     * Every label with its properties in one read, from the live catalog: types, record
     * and exact distinct counts, numeric and date ranges, the values of properties that
     * hold few (`fewValues`, default 10), and relationship shapes.
     * @param params - Optional `labels` to summarize and `fewValues`.
     */
    getSchemaSummary: async (params?: { labels?: Array<string>; fewValues?: number }) => {
      const path = `/ai/schema/summary`
      const payload = { headers: {}, method: 'POST', requestData: params ?? {} }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })
      const response = await this.fetcher<ApiResponse<Array<SchemaSummaryLabel>>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })
      return response
    },

    /**
     * Labels and properties spelled like a name, ignoring case, separators and plural
     * endings: the answer to "no such label or property" (`patients.birthdate` →
     * `Patient.Birthday`).
     * @param params - The name (`text`, optionally `Label.property`) and a limit.
     */
    resolveNames: async (params: { text: string; limit?: number }) => {
      const path = `/ai/schema/names`
      const payload = { headers: {}, method: 'POST', requestData: params }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })
      const response = await this.fetcher<ApiResponse<Array<NameSuggestion>>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })
      return response
    },

    /**
     * Properties that look like references to another label's key, found from property
     * names and exact value containment (no language model), each with its evidence.
     * RushDB Cloud only: in direct mode it throws `CloudOnlyError`.
     * @param params - Optional `labels` the candidates must touch and `minConfidence` (default 0.5).
     */
    getJoinCandidates: async (params?: { labels?: Array<string>; minConfidence?: number }) => {
      const path = `/ai/schema/join-candidates`
      const payload = { headers: {}, method: 'POST', requestData: params ?? {} }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })
      const response = await this.fetcher<ApiResponse<Array<JoinCandidate>>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })
      return response
    },

    /**
     * Returns the full graph schema as structured JSON.
     * Each item contains the label name, record count, properties with value ranges/samples,
     * and cross-label relationships with direction.
     * Properties may include a `vectorIndexes` array when one or more embedding indexes
     * exist for that property — a non-empty array means the property is queryable with
     * `db.records.vectorSearch()`. Each entry exposes: id, name, sourceType, similarityFunction,
     * dimensions, status, and modelKey.
     * Use property `id` fields to pass to db.properties.values() for deeper drill-down.
     * @param params - Optional filter. `labels` scopes to specific labels only.
     *                 `force: true` bypasses the 1-hour schema cache and triggers a full recalculation.
     * @param transaction - Optional transaction for atomic operations
     */
    getSchema: async (
      params?: { labels?: string[]; force?: boolean },
      transaction?: Transaction | string
    ) => {
      const txId = pickTransactionId(transaction)
      const path = `/ai/schema`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: params ?? {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<unknown[]>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    },

    /**
     * Returns the full graph schema as compact Markdown tables.
     * Token-efficient — intended for direct LLM consumption.
     * Includes: labels with counts, properties with types and value ranges/samples,
     * cross-label relationship map, and a "Semantic Search" column per property that shows
     * `sourceType similarityFunction dimensionsd [status]` (e.g. `managed cosine 1536d [ready]`)
     * for indexed properties, or `—` when no embedding index exists.
     * @param params - Optional filter. `labels` scopes to specific labels only.
     *                 `force: true` bypasses the 1-hour schema cache and triggers a full recalculation.
     * @param transaction - Optional transaction for atomic operations
     */
    getSchemaMarkdown: async (
      params?: {
        labels?: string[]
        force?: boolean
        /** `sql` leads the schema with how to query it in SQL (for `ai.runSql`). Default `searchQuery`. */
        dialect?: SchemaMarkdownDialect
      },
      transaction?: Transaction | string
    ) => {
      const txId = pickTransactionId(transaction)
      const path = `/ai/schema/md`
      const payload = {
        headers: Object.assign({}, buildTransactionHeader(txId)),
        method: 'POST',
        requestData: params ?? {}
      }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<string>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      return response
    },

    /**
     * Embedding Index management methods.
     */
    indexes: {
      /**
       * Lists all embedding index policies configured for the current project.
       */
      find: async () => {
        const path = `/ai/indexes`
        const payload = { method: 'GET', headers: {} }
        const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
        this.logger?.({ requestId, path, ...payload })

        const response = await this.fetcher<ApiResponse<EmbeddingIndex[]>>(path, payload)
        this.logger?.({ requestId, path, ...payload, responseData: response.data })

        return response
      },

      /**
       * Creates a new embedding index policy for a string property.
       * @param params.name - Index name, unique within the project (defaults to
       *   `<label>.<property>.<model>.<dimensions>.<similarity>`)
       * @param params.propertyName - Name of the property to index
       * @param params.dimensions - Vector dimensionality produced by the model
       * @remarks In direct mode (a standalone engine) only external indexes (`external: true`) can be
       * created; a managed index is filled by RushDB Cloud's embedding model, so it throws `CloudOnlyError`.
       */
      create: async (params: CreateEmbeddingIndexParams) => {
        const path = `/ai/indexes`
        const { external, ...rest } = params
        const resolvedParams = external === true ? { ...rest, sourceType: 'external' as const } : rest
        const payload = {
          method: 'POST',
          headers: {},
          requestData: resolvedParams
        }
        const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
        this.logger?.({ requestId, path, ...payload })

        const response = await this.fetcher<ApiResponse<EmbeddingIndex>>(path, payload)
        this.logger?.({ requestId, path, ...payload, responseData: response.data })

        return response
      },

      /**
       * Upserts external vectors for a specific embedding index.
       * @param id - The target embedding index ID
       * @param params.items - Array of { recordId, vector }
       */
      upsertVectors: async (id: string, params: UpsertEmbeddingVectorsParams) => {
        const path = `/ai/indexes/${id}/vectors/upsert`
        const payload = {
          method: 'POST',
          headers: {},
          requestData: params
        }
        const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
        this.logger?.({ requestId, path, ...payload })

        const response = await this.fetcher<ApiResponse<UpsertEmbeddingVectorsResult>>(path, payload)
        this.logger?.({ requestId, path, ...payload, responseData: response.data })

        return response
      },

      /**
       * Deletes an embedding index policy by ID.
       * @param id - The ID of the embedding index to delete
       */
      delete: async (id: string) => {
        const path = `/ai/indexes/${id}`
        const payload = { method: 'DELETE', headers: {} }
        const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
        this.logger?.({ requestId, path, ...payload })

        const response = await this.fetcher<ApiResponse<{ deleted: boolean }>>(path, payload)
        this.logger?.({ requestId, path, ...payload, responseData: response.data })

        return response
      },

      /**
       * Returns indexing statistics for an embedding index.
       * @param id - The ID of the embedding index
       */
      stats: async (id: string) => {
        const path = `/ai/indexes/${id}/stats`
        const payload = { method: 'GET', headers: {} }
        const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
        this.logger?.({ requestId, path, ...payload })

        const response = await this.fetcher<ApiResponse<EmbeddingIndexStats>>(path, payload)
        this.logger?.({ requestId, path, ...payload, responseData: response.data })

        return response
      }
    },

    /**
     * Performs AI-assisted smart search from natural language.
     *
     * RushDB turns the prompt into one read-only SQL statement over the project's schema,
     * runs it, and returns the result with the statement (`sql`), a short title (`name`) and
     * any generation warnings attached. Rows that select a record's `__id` come back as full
     * records; aggregates come back as plain rows. `result.next()` pages through the statement.
     *
     * Use `db.records.vectorSearch({ ... })` for direct vector similarity over embedding indexes.
     *
     * @remarks **RushDB Cloud only.** In direct mode this throws `CloudOnlyError` without sending a request.
     *
     * @param prompt - Natural-language search request
     * @param options - Which page of the statement's rows to return
     */
    search: async <S extends Schema = any>(
      prompt: string,
      options?: SmartSearchOptions
    ): Promise<DBRecordsArrayInstance<S>> => {
      const generatePath = `/ai/sql-search`
      const generatePayload = { method: 'POST', headers: {}, requestData: { prompt } }
      const generateRequestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId: generateRequestId, path: generatePath, ...generatePayload })

      const generated = await this.fetcher<ApiResponse<SmartSearchSqlResponse>>(generatePath, generatePayload)
      this.logger?.({
        requestId: generateRequestId,
        path: generatePath,
        ...generatePayload,
        responseData: generated.data
      })

      const result = await this.ai.runSql<S>(generated.data.sql, options)
      result.name = generated.data.name
      result.warnings = generated.data.warnings
      return result
    },

    /**
     * Runs one read-only SQL statement over the project's schema, as Smart search does:
     * a statement from `ai.search` (its `sql`), or one written by hand. Labels are tables,
     * relationship types are `rushdb_edges.<type>` tables.
     *
     * @remarks **RushDB Cloud only.** In direct mode this throws `CloudOnlyError` without sending a request.
     *
     * @param sql - One read-only SELECT statement
     * @param options - Which page of the statement's rows to return; `expand: false` for the
     *   rows as selected, `total: false` to skip counting
     */
    runSql: async <S extends Schema = any>(
      sql: string,
      options?: RunSqlOptions
    ): Promise<DBRecordsArrayInstance<S>> => {
      const page = {
        skip: options?.skip ?? 0,
        limit: options?.limit ?? 100,
        ...(options?.expand !== undefined ? { expand: options.expand } : {}),
        ...(options?.total !== undefined ? { total: options.total } : {})
      }
      const path = `/records/sql-search`
      const payload = { method: 'POST', headers: {}, requestData: { sql, ...page } }
      const requestId = typeof this.logger === 'function' ? generateRandomId() : ''
      this.logger?.({ requestId, path, ...payload })

      const response = await this.fetcher<ApiResponse<Array<DBRecord<S>>>>(path, payload)
      this.logger?.({ requestId, path, ...payload, responseData: response.data })

      const result = new DBRecordsArrayInstance<S>(
        (response.data ?? []).map((r) => new DBRecordInstance<S>(r, this)),
        response.total ?? page.skip + (response.data?.length ?? 0),
        undefined,
        undefined,
        this
      )
      result.sql = sql
      result.sqlPage = page
      // Texts the statement compares that no row holds, with the stored spelling.
      const catalogWarnings = pickCatalogWarnings((response as { warnings?: unknown }).warnings)
      if (catalogWarnings) {
        result.catalogWarnings = catalogWarnings
      }
      return result
    }
  }
}
