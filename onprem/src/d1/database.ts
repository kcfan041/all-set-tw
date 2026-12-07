// Cloudflare D1 binding 的本機實作，底層為 better-sqlite3（與 D1 相同的 SQLite 引擎）。
//
// 相容範圍以上游實際使用的介面為準：prepare／bind／first／all／run／raw、batch、
// exec、withSession、dump，以及 meta.changes／last_row_id。語意重點：
// - batch 是單一交易：任何一句失敗就整批 rollback（D1 的保證，同步鎖 guard 依賴它）。
// - 外鍵永遠啟用（D1 預設）；migration 以 PRAGMA defer_foreign_keys 延後檢查。
// - 綁定值的型別規則與 D1 相同：undefined 與一般物件直接拒絕，boolean 轉成 0/1。
import Database from "better-sqlite3";

type SqliteDatabase = Database.Database;
type Row = Record<string, unknown>;

const STATEMENT_CACHE_LIMIT = 512;
const NUMBERED_PARAMETER = /\?\d+/;

export class D1Error extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "D1Error";
  }
}

export function openSqliteDatabase(
  file: string,
  options: { readonly?: boolean } = {},
): SqliteDatabase {
  const db = new Database(file, { readonly: options.readonly ?? false });
  if (!options.readonly) {
    db.pragma("journal_mode = WAL");
    // 金融資料：寧可慢一點，也要在斷電後保住已 commit 的交易。
    db.pragma("synchronous = FULL");
  }
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");
  return db;
}

function toSqliteValue(value: unknown): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case "string":
    case "number":
      return value;
    case "boolean":
      return value ? 1 : 0;
    case "bigint":
      return value;
    case "undefined":
      throw new D1Error(
        "D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'",
      );
    case "object":
      if (value instanceof ArrayBuffer) return Buffer.from(value);
      if (ArrayBuffer.isView(value))
        return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      throw new D1Error(
        "D1_TYPE_ERROR: Type 'object' not supported for value '[object]'",
      );
    default:
      throw new D1Error(
        `D1_TYPE_ERROR: Type '${typeof value}' not supported for value`,
      );
  }
}

function fromSqliteValue(value: unknown): unknown {
  // D1 以 number[] 回傳 BLOB。
  if (Buffer.isBuffer(value)) return Array.from(value as Buffer);
  if (typeof value === "bigint") return Number(value);
  return value;
}

type Execution = {
  columns: string[];
  rows: unknown[][];
  changes: number;
  lastRowId: number;
  durationMs: number;
  readonly: boolean;
};

class StatementRunner {
  private readonly cache = new Map<string, Database.Statement>();
  private readonly changesQuery: Database.Statement;

  constructor(readonly db: SqliteDatabase) {
    this.changesQuery = db.prepare(
      "SELECT changes() AS changes, last_insert_rowid() AS last_row_id",
    );
  }

  private prepare(sql: string) {
    const cached = this.cache.get(sql);
    if (cached) return cached;
    const statement = this.db.prepare(sql);
    if (this.cache.size >= STATEMENT_CACHE_LIMIT) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(sql, statement);
    return statement;
  }

  execute(sql: string, values: readonly unknown[]): Execution {
    const startedAt = performance.now();
    try {
      const statement = this.prepare(sql);
      // SQLite 的 ?NNN（上游用來重複引用同一個值）在 better-sqlite3 屬於具名參數，
      // 必須以 { "1": 值, "2": 值 } 綁定；D1 則一律依位置綁定。
      const params: readonly unknown[] = NUMBERED_PARAMETER.test(sql)
        ? [Object.fromEntries(values.map((value, index) => [index + 1, value]))]
        : values;
      if (statement.reader) {
        const rows = statement.raw(true).all(...params) as unknown[][];
        const columns = statement.columns().map((column) => column.name);
        let changes = 0;
        let lastRowId = 0;
        if (!statement.readonly) {
          // INSERT/UPDATE/DELETE ... RETURNING
          const info = this.changesQuery.get() as {
            changes: number;
            last_row_id: number;
          };
          changes = info.changes;
          lastRowId = info.last_row_id;
        }
        return {
          columns,
          rows: rows.map((row) => row.map(fromSqliteValue)),
          changes,
          lastRowId,
          durationMs: performance.now() - startedAt,
          readonly: statement.readonly,
        };
      }
      const info = statement.run(...params);
      return {
        columns: [],
        rows: [],
        changes: info.changes,
        lastRowId: Number(info.lastInsertRowid),
        durationMs: performance.now() - startedAt,
        readonly: statement.readonly,
      };
    } catch (error) {
      throw wrapSqliteError(error);
    }
  }

  clearCache() {
    this.cache.clear();
  }
}

function wrapSqliteError(error: unknown): Error {
  if (error instanceof D1Error) return error;
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? String((error as { code: unknown }).code)
      : "SQLITE_ERROR";
  const message = error instanceof Error ? error.message : String(error);
  // 與 D1 的錯誤格式一致：「D1_ERROR: <sqlite message>: <SQLITE_CODE>」。
  return new D1Error(`D1_ERROR: ${message}: ${code}`, { cause: error });
}

function toObjects(execution: Execution): Row[] {
  const { columns } = execution;
  return execution.rows.map((row) => {
    const object: Row = {};
    for (let index = 0; index < columns.length; index += 1)
      object[columns[index]!] = row[index];
    return object;
  });
}

function toResult(execution: Execution): D1Result<Row> {
  return {
    success: true,
    results: toObjects(execution),
    meta: {
      served_by: "all-set-onprem.sqlite",
      served_by_primary: true,
      duration: execution.durationMs,
      changes: execution.changes,
      last_row_id: execution.lastRowId,
      changed_db: execution.changes > 0,
      size_after: 0,
      rows_read: execution.rows.length,
      rows_written: execution.changes,
    },
  } as D1Result<Row>;
}

const STATEMENT_INTERNALS = Symbol("onprem.d1.statement");

class LocalD1PreparedStatement {
  readonly [STATEMENT_INTERNALS]: { sql: string; params: readonly unknown[] };

  constructor(
    private readonly runner: StatementRunner,
    sql: string,
    params: readonly unknown[] = [],
  ) {
    this[STATEMENT_INTERNALS] = { sql, params };
  }

  bind(...values: unknown[]) {
    return new LocalD1PreparedStatement(
      this.runner,
      this[STATEMENT_INTERNALS].sql,
      values.map(toSqliteValue),
    );
  }

  private execute() {
    const { sql, params } = this[STATEMENT_INTERNALS];
    return this.runner.execute(sql, params);
  }

  async first<T = Row>(column?: string): Promise<T | null> {
    const execution = this.execute();
    const row = toObjects(execution)[0];
    if (!row) return null;
    if (column === undefined) return row as T;
    if (!(column in row))
      throw new D1Error(`D1_COLUMN_NOTFOUND: Column not found (${column})`);
    return row[column] as T;
  }

  async run<T = Row>(): Promise<D1Result<T>> {
    return toResult(this.execute()) as D1Result<T>;
  }

  async all<T = Row>(): Promise<D1Result<T>> {
    return toResult(this.execute()) as D1Result<T>;
  }

  async raw<T = unknown[]>(options?: { columnNames?: boolean }): Promise<T[]> {
    const execution = this.execute();
    return (
      options?.columnNames
        ? [execution.columns, ...execution.rows]
        : execution.rows
    ) as T[];
  }
}

function statementInternals(statement: D1PreparedStatement) {
  const internals = (statement as unknown as LocalD1PreparedStatement)[
    STATEMENT_INTERNALS
  ];
  if (!internals)
    throw new D1Error(
      "D1_ERROR: batch() only accepts statements prepared by this database.",
    );
  return internals;
}

export class LocalD1Database {
  private readonly runner: StatementRunner;

  constructor(readonly sqlite: SqliteDatabase) {
    this.runner = new StatementRunner(sqlite);
  }

  prepare(query: string): D1PreparedStatement {
    return new LocalD1PreparedStatement(
      this.runner,
      query,
    ) as unknown as D1PreparedStatement;
  }

  async batch<T = Row>(
    statements: D1PreparedStatement[],
  ): Promise<D1Result<T>[]> {
    if (statements.length === 0) return [];
    const prepared = statements.map(statementInternals);
    // better-sqlite3 是同步的：整批在同一個 tick 內完成，不會與其他請求交錯。
    this.sqlite.exec("BEGIN IMMEDIATE");
    try {
      const results = prepared.map(({ sql, params }) =>
        toResult(this.runner.execute(sql, params)),
      );
      this.sqlite.exec("COMMIT");
      return results as D1Result<T>[];
    } catch (error) {
      if (this.sqlite.inTransaction) this.sqlite.exec("ROLLBACK");
      throw wrapSqliteError(error);
    }
  }

  async exec(query: string): Promise<D1ExecResult> {
    const startedAt = performance.now();
    try {
      this.sqlite.exec(query);
    } catch (error) {
      throw wrapSqliteError(error);
    }
    this.runner.clearCache();
    return {
      count: query.split(";").filter((part) => part.trim().length > 0).length,
      duration: performance.now() - startedAt,
    };
  }

  /** 單機 SQLite 沒有讀取副本；session 與資料庫本身相同。 */
  withSession(_constraintOrBookmark?: string): D1DatabaseSession {
    return {
      prepare: (query: string) => this.prepare(query),
      batch: <T = Row>(statements: D1PreparedStatement[]) =>
        this.batch<T>(statements),
      getBookmark: () => null,
    } as unknown as D1DatabaseSession;
  }

  async dump(): Promise<ArrayBuffer> {
    const bytes = this.sqlite.serialize();
    return bytes.buffer.slice(
      bytes.byteOffset,
      bytes.byteOffset + bytes.byteLength,
    ) as ArrayBuffer;
  }

  asBinding(): D1Database {
    return this as unknown as D1Database;
  }
}
