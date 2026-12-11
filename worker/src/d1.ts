/** Minimal Cloudflare D1 API surface used by the Worker (structurally compatible with @cloudflare/workers-types D1Database). */
export interface D1Result<T = any> { results: T[]; success: boolean; meta: { changes?: number; last_row_id?: number; [k: string]: unknown } }
export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = any>(column?: string): Promise<T | null>;
  all<T = any>(): Promise<D1Result<T>>;
  run<T = any>(): Promise<D1Result<T>>;
}
export interface D1Database {
  prepare(sql: string): D1PreparedStatement;
  /** executes the statements in ONE implicit transaction (all or nothing) */
  batch<T = any>(stmts: D1PreparedStatement[]): Promise<D1Result<T>[]>;
  exec(sql: string): Promise<unknown>;
}
