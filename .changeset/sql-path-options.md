---
'@rushdb/javascript-sdk': minor
---

SQL path options. `ai.getSchemaMarkdown({ dialect: 'sql' })` returns the schema led by how to query it in SQL. `ai.runSql(sql, { expand: false, total: false })` returns the rows as the statement selected them (no record lookup) and skips counting; `next()` keeps both options. `ai.runSql` results carry the read's `catalogWarnings` (texts no row holds, with the stored spelling). New types `RunSqlOptions` and `SchemaMarkdownDialect`. Needs a RushDB Core with the SQL path: an older server ignores `dialect` and refuses `expand` and `total` with a 400. `ai.runSql` now also works in direct mode: the statement runs on the engine as SQL, paged, counted and expanded as RushDB Cloud does it; an engine started without `sql` among `--languages` gets a `DirectModeError` saying how to enable it. `ai.runSql` is no longer in `CLOUD_ONLY_METHODS`.
