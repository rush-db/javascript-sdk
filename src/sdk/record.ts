import type {
  CatalogWarning,
  ExtractAggregateFields,
  FlattenTypes,
  InferSchemaTypesRead,
  InferSchemaTypesWrite,
  MaybeArray,
  OptionalKeysRead,
  PropertyDraft,
  RequiredKeysRead,
  Schema,
  SearchQuery
} from '../types/index.js'
import type { TextSearchReport, VectorSearchReport } from '../api/types.js'
import type { RestAPI } from '../api/api.js'
import type { Transaction } from './transaction.js'

import { idToDate, idToTimestamp } from './utils.js'
import { toBoolean } from '../common/utils.js'
import { bindClient, boundClient, resolveClient } from './owner.js'

/**
 * Internal properties that are present on all database records.
 * These are system fields managed by RushDB.
 */
type DBRecordInternalProps<S extends Schema = Schema> = {
  readonly __id: string
  readonly __label: string
  readonly __score?: number
  readonly __proptypes?: FlattenTypes<
    {
      [Key in RequiredKeysRead<S>]: S[Key]['type']
    } & {
      [Key in OptionalKeysRead<S>]?: S[Key]['type']
    }
  >
}

/**
 * Properties defined by the user's schema.
 */
export type RecordProps<S extends Schema = Schema> =
  S extends S ? InferSchemaTypesRead<S>
  : {
      [K in keyof S]?: S[K]
    }

/**
 * DBRecord with possible computed metric fields based on a search query.
 * Uses select/groupBy as canonical. The legacy aggregate clause is deprecated and only present for vector similarity until select supports it.
 */
export type DBRecordInferred<S extends Schema, Q extends SearchQuery<S>> =
  Q extends { select: infer Sel extends Record<string, any> } ? DBRecord<S> & ExtractAggregateFields<Sel>
  : Q extends { aggregate: infer A extends Record<string, any> } ?
    DBRecord<S> & ExtractAggregateFields<A> // deprecated, vector similarity only
  : DBRecord<S>

/**
 * Represents a database record with both system fields and user-defined fields.
 * This is the raw data structure returned from database queries.
 */
export type DBRecord<S extends Schema = Schema> = FlattenTypes<
  DBRecordInternalProps<S> & FlattenTypes<RecordProps<S>>
>

/**
 * Target for operations like update, delete, etc.
 * Can be a record object, a record instance, or a record ID.
 */
export type DBRecordTarget = DBRecord<any> | DBRecordInstance<any> | string

/**
 * Target for relationship operations.
 * Can be an array of records, record instances, or record IDs.
 */
export type RelationTarget =
  | DBRecordsArrayInstance<any>
  | MaybeArray<DBRecord<any>>
  | MaybeArray<DBRecordInstance<any>>
  | MaybeArray<string>

/**
 * Represents a relationship between two records.
 */
export type Relation = {
  sourceId: string
  sourceLabel: string
  targetId: string
  targetLabel: string
  type: string
  direction: RelationDirection
  properties: Record<string, unknown>
  /** Type of each typed property (engines that type relationship properties send it). */
  propertyTypes?: Record<string, RelationPropertyType>
}

/** Type of a relationship property value. */
export type RelationPropertyType =
  | 'string'
  | 'number'
  | 'boolean'
  | 'datetime'
  | 'date'
  | 'localtime'
  | 'localdatetime'
  | 'duration'
  | 'point'

/**
 * Direction of a relationship.
 * 'in' for incoming relationships, 'out' for outgoing relationships.
 */
export type RelationDirection = 'in' | 'out'

/**
 * Options for creating or modifying relationships.
 */
export type RelationOptions = {
  direction?: RelationDirection
  type?: string
  properties?: Record<string, unknown>
}

/**
 * Options for detaching (removing) relationships.
 */
export type RelationDetachOptions = {
  direction?: RelationDirection
  typeOrTypes?: MaybeArray<string>
}

/**
 * Options for creating database records.
 */
export type DBRecordCreationOptions = {
  returnResult?: boolean
  suggestTypes?: boolean
  convertNumericValuesToNumbers?: boolean
  capitalizeLabels?: boolean
  /**
   * When true, empty strings ('') and empty arrays ([]) are treated as unset and skipped
   * (no property is created). Zero (0) and false are real values and are never affected.
   * Defaults to false.
   */
  skipEmptyValues?: boolean
  relationshipType?: string
  mergeStrategy?: 'append' | 'rewrite'
  mergeBy?: string[]
  /**
   * Shorthand for `mergeBy: []` + `mergeStrategy: 'append'`: match existing
   * records on all incoming keys and merge (upsert) instead of creating
   * duplicates on re-import.
   */
  merge?: boolean
}

export class DBRecordInstance<S extends Schema = Schema, Q extends SearchQuery<S> = SearchQuery<S>> {
  data: DBRecordInferred<S, Q>

  /**
   * Creates a new DBRecordInstance.
   * Typically, you don't create these directly but receive them from query results.
   *
   * @param data - The raw record data
   * @param client - The client the record was read through; the instance's
   *   methods are sent through it. When omitted, the most recently created
   *   RushDB instance is used.
   */
  constructor(data: DBRecordInferred<S, Q> = {} as DBRecordInferred<S, Q>, client?: RestAPI) {
    this.data = data
    bindClient(this, client)
  }

  /**
   * Checks if this record instance exists.
   * A record is considered to exist if it has a valid ID and label.
   */
  get exists(): boolean {
    return toBoolean(this.data.__id) && toBoolean(this.data.__label)
  }

  /**
   * The unique ID of this record.
   * @throws Error if the ID is missing or invalid
   */
  get id(): string {
    if (!toBoolean(this.data.__id)) {
      throw new Error(
        `DBRecordInstance: Unable to access 'id'. The Record's \`data.__id\` is missing or incorrect.`
      )
    }
    return this.data.__id
  }

  /**
   * The label (type) of this record.
   * @throws Error if the label is missing or invalid
   */
  get label(): string {
    if (!toBoolean(this.data.__label)) {
      throw new Error(
        `DBRecordInstance: Unable to access 'label'. The Record's \`data.__label\` is missing or incorrect.`
      )
    }
    return this.data.__label
  }

  /**
   * The property types of this record.
   * @throws Error if the property types are missing or invalid
   */
  get proptypes() {
    if (!toBoolean(this.data.__proptypes)) {
      throw new Error(
        `DBRecordInstance: Unable to access 'proptypes'. The Record's \`data.__proptypes\` is missing or incorrect.`
      )
    }
    return this.data.__proptypes
  }

  /**
   * The creation date of this record, derived from its ID.
   * @throws Error if the ID is missing or invalid
   */
  get date(): Date {
    try {
      return idToDate(this.id)
    } catch {
      throw new Error(
        `DBRecordInstance: Unable to access 'date'. The Record's \`data.__id\` is missing or incorrect.`
      )
    }
  }

  /**
   * The creation timestamp of this record, derived from its ID.
   * @throws Error if the ID is missing or invalid
   */
  get timestamp(): number {
    try {
      return idToTimestamp(this.id)
    } catch {
      throw new Error(
        `DBRecordInstance: Unable to access 'timestamp'. The Record's \`data.__id\` is missing or invalid.`
      )
    }
  }

  /**
   * The similarity score from the most recent vector search.
   * Only present on records returned by `records.vectorSearch()`.
   * Returns `undefined` for records from regular `find`/`search` queries.
   * Equivalent to `data.__score`.
   */
  get score(): number | undefined {
    return this.data.__score
  }

  /**
   * Deletes this record from the database.
   *
   * @param transaction - Optional transaction or transaction ID
   * @returns Promise resolving to the result of the delete operation
   * @throws Error if the record data is undefined
   */
  async delete(transaction?: Transaction | string) {
    if (!toBoolean(this.data)) {
      throw new Error('DBRecordInstance: Unable to delete Record. The Record data is undefined.')
    }

    const instance = resolveClient(boundClient(this))
    return await instance.records.deleteById(this.id, transaction)
  }

  /**
   * Updates specific fields of this record.
   *
   * @param data - The fields to update and their new values
   * @param transaction - Optional transaction or transaction ID
   * @returns Promise resolving to the updated record
   * @throws Error if the record data is undefined
   */
  async update<S extends Schema = Schema>(
    data: Partial<InferSchemaTypesWrite<S>> | Array<PropertyDraft>,
    transaction?: Transaction | string
  ) {
    if (!toBoolean(this.data)) {
      throw new Error('DBRecordInstance: Unable to update Record. The Record data is undefined.')
    }

    const instance = resolveClient(boundClient(this))
    return instance.records.update({ label: this.label, target: this.id, data }, transaction)
  }

  /**
   * Sets all fields of this record to the provided values.
   * This replaces all existing field values.
   *
   * @param data - The new field values
   * @param transaction - Optional transaction or transaction ID
   * @returns Promise resolving to the updated record
   * @throws Error if the record data is undefined
   */
  async set<S extends Schema = Schema>(
    data: InferSchemaTypesWrite<S> | Array<PropertyDraft>,
    transaction?: Transaction | string
  ) {
    if (!toBoolean(this.data)) {
      throw new Error('DBRecordInstance: Unable to set. The Record data is undefined.')
    }

    const instance = resolveClient(boundClient(this))
    return instance.records.set({ label: this.label, target: this.id, data }, transaction)
  }

  /**
   * Creates a relationship between this record and another record or records.
   *
   * @param target - The target record(s) to create a relationship with
   * @param options - Optional relationship options
   * @param transaction - Optional transaction or transaction ID
   * @returns Promise resolving to the result of the attach operation
   * @throws Error if the record data is undefined
   */
  async attach(target: RelationTarget, options?: RelationOptions, transaction?: Transaction | string) {
    if (!toBoolean(this.data)) {
      throw new Error('DBRecordInstance: Unable to attach Record. The Record data is undefined.')
    }

    const instance = resolveClient(boundClient(this))
    return instance.records.attach({ source: this.id, target, options }, transaction)
  }

  /**
   * Removes a relationship between this record and another record or records.
   *
   * @param target - The target record(s) to remove the relationship from
   * @param options - Optional detach options
   * @param transaction - Optional transaction or transaction ID
   * @returns Promise resolving to the result of the detach operation
   * @throws Error if the record data is undefined
   */
  async detach(target: RelationTarget, options?: RelationDetachOptions, transaction?: Transaction | string) {
    if (!toBoolean(this.data)) {
      throw new Error('DBRecordInstance: Unable to detach Record. The Record data is undefined.')
    }

    const instance = resolveClient(boundClient(this))
    return instance.records.detach({ source: this.id, target, options }, transaction)
  }
}

/**
 * Represents a collection of database records with additional methods for batch operations.
 * This class is typically returned from queries that match multiple records.
 *
 * @typeParam S - The schema type that defines the records' structure
 * @typeParam Q - The search query type that was used to retrieve these records
 */
export class DBRecordsArrayInstance<S extends Schema = Schema, Q extends SearchQuery<S> = SearchQuery<S>> {
  /** The array of record instances */
  data: Array<DBRecordInstance<S, Q>>
  /** The total number of records matching the query (may be more than the number in data) */
  total: number
  /** The search query that was used to retrieve these records */
  searchQuery?: SearchQuery<S>
  /** Warnings returned by AI-assisted query generation, when applicable. */
  warnings?: string[]
  /**
   * Labels, properties or compared texts in the query that no record holds,
   * with what the query most likely meant (the server's catalog check, RushDB
   * 3.0.14 and later). Absent when nothing is missing.
   */
  catalogWarnings?: CatalogWarning[]
  /** For Smart search (`ai.search`): the SQL statement that produced this result. */
  sql?: string
  /** For Smart search: a short title of the query. */
  name?: string
  /** For Smart search: the page of the statement's rows this result holds. */
  sqlPage?: { skip: number; limit: number; expand?: boolean; total?: boolean }
  /** For a vector search: how the engine ran it. */
  vectorSearch?: VectorSearchReport
  /** For a keyword or hybrid search: how the engine ran its keyword leg. */
  textSearch?: TextSearchReport
  /** For a hybrid search: how its legs were combined. */
  fusion?: 'rrf' | 'dbsf'

  /**
   * Creates a new DBRecordsArrayInstance.
   * Typically, you don't create these directly but receive them from query results.
   *
   * @param data - The array of record instances
   * @param total - The total number of records matching the query
   * @param searchQuery - The search query that was used to retrieve these records
   * @param warnings - Warnings returned by AI-assisted query generation
   * @param client - The client the records were read through; batch methods and
   *   pagination are sent through it. When omitted, the most recently created
   *   RushDB instance is used.
   */
  constructor(
    data: Array<DBRecordInstance<S, Q>> = [],
    total: number = 0,
    searchQuery?: SearchQuery<S>,
    warnings?: string[],
    client?: RestAPI
  ) {
    this.data = data
    this.total = total
    this.searchQuery = searchQuery
    this.warnings = warnings
    bindClient(this, client)
  }

  /**
   * Deletes all records in this result set.
   *
   * @param transaction - Optional transaction or transaction ID
   * @returns Promise resolving to the delete result
   */
  async deleteAll(transaction?: Transaction | string): Promise<{ success: boolean }> {
    const ids = this.data.map((r) => r.id)
    if (!ids.length) {
      return { success: true }
    }
    const instance = resolveClient(boundClient(this))
    return await instance.records.deleteById(ids, transaction)
  }

  /**
   * Fetches the next page of results: of the original search query, or of the
   * SQL statement for a Smart search result.
   *
   * @param options - If `preserveData` is true, appends new results to existing data; otherwise replaces.
   * @returns Promise resolving to the next page as a new DBRecordsArrayInstance
   */
  async next(options?: { preserveData?: boolean }): Promise<DBRecordsArrayInstance<S, Q>> {
    if (this.sql) {
      const { skip, limit, ...shape } = this.sqlPage ?? { skip: 0, limit: 100 }
      const nextPage = { ...shape, skip: skip + limit, limit }
      const result = await resolveClient(boundClient(this)).ai.runSql<S>(this.sql, nextPage)
      if (options?.preserveData) {
        this.data = [...this.data, ...(result.data as Array<DBRecordInstance<S, Q>>)]
        this.total = result.total
        this.sqlPage = nextPage
        return this
      }
      result.name = this.name
      return result as unknown as DBRecordsArrayInstance<S, Q>
    }

    if (!this.searchQuery) {
      throw new Error('DBRecordsArrayInstance: Cannot paginate — no searchQuery was provided.')
    }

    const currentSkip = this.searchQuery.skip ?? 0
    const currentLimit = this.searchQuery.limit ?? 100
    const nextQuery: SearchQuery<S> = {
      ...this.searchQuery,
      skip: currentSkip + currentLimit
    }

    const instance = resolveClient(boundClient(this))
    const result = await instance.records.find<S, Q>(nextQuery as Q, undefined)

    if (options?.preserveData) {
      this.data = [...this.data, ...result.data]
      this.total = result.total
      this.searchQuery = nextQuery
      return this
    }

    return result
  }

  /**
   * Exports the records in this result set to a CSV string.
   *
   * @returns CSV string with headers derived from the first record's properties
   */
  exportCsv(): string {
    if (!this.data.length) return ''

    const systemKeys = new Set(['__id', '__label', '__proptypes'])
    const headers = Object.keys(this.data[0].data).filter((k) => !systemKeys.has(k))

    const escapeField = (value: unknown): string => {
      const str = value === null || value === undefined ? '' : String(value)
      if (str.includes(',') || str.includes('"') || str.includes('\n')) {
        return `"${str.replace(/"/g, '""')}"`
      }
      return str
    }

    const rows = this.data.map((record) =>
      headers.map((h) => escapeField((record.data as Record<string, unknown>)[h])).join(',')
    )

    return [headers.join(','), ...rows].join('\n')
  }

  /**
   * Updates properties across all records in this result set.
   * Records are updated in batches of 100.
   *
   * @param patch - The fields to update and their new values
   * @param transaction - Optional transaction or transaction ID
   */
  async setProperties(
    patch: Partial<InferSchemaTypesWrite<S>>,
    transaction?: Transaction | string
  ): Promise<void> {
    const BATCH_SIZE = 100
    const instance = resolveClient(boundClient(this))

    for (let i = 0; i < this.data.length; i += BATCH_SIZE) {
      const batch = this.data.slice(i, i + BATCH_SIZE)
      await Promise.all(
        batch.map((record) =>
          instance.records.update({ target: record.id, label: record.data.__label, data: patch }, transaction)
        )
      )
    }
  }
}
