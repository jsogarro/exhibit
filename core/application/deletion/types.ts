export interface SqlStatementLike {
  run(...params: unknown[]): { readonly changes: number }
  get(...params: unknown[]): unknown
  all(...params: unknown[]): unknown[]
}

export interface SqlDbLike {
  prepare(sql: string): SqlStatementLike
  exec(sql: string): void
  pragma(sql: string, opts?: { readonly simple?: boolean }): unknown
}

export interface SqlWriterLike {
  write<T>(fn: (db: SqlDbLike) => T | Promise<T>): Promise<T>
  unitOfWork<T>(fn: (db: SqlDbLike) => Promise<T>): Promise<T>
  readOnly<T>(fn: (db: SqlDbLike) => T): T
}
