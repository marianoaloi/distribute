// The small SQL surface the importer needs. better-sqlite3 cannot load
// under jest (Electron ABI), so dbImport/serverDb depend on this interface:
// production wraps better-sqlite3 (sqlAdapters.ts), tests wrap node:sqlite.

export interface SqlStatement {
    run(...params: unknown[]): { changes: number | bigint };
    get(...params: unknown[]): any; // eslint-disable-line @typescript-eslint/no-explicit-any
    all(...params: unknown[]): any[]; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export interface SqlDb {
    prepare(sql: string): SqlStatement;
    exec(sql: string): void;
    // BEGIN/COMMIT around fn; ROLLBACK and rethrow when fn throws.
    transaction<T>(fn: () => T): T;
    // "table_info(x)" -> rows; "user_version" -> the number.
    pragma(sql: string): any; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export interface ClosableSqlDb extends SqlDb { close(): void }

export const hasTable = (db: SqlDb, name: string): boolean =>
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);

export const tableColumns = (db: SqlDb, name: string): string[] =>
    (db.pragma(`table_info(${name})`) as Array<{ name: string }>).map(c => c.name);

export const userVersion = (db: SqlDb): number => {
    const v = db.pragma("user_version");
    if (typeof v === "number") return v;
    if (Array.isArray(v)) return Number(v[0]?.user_version ?? 0);
    return Number(v ?? 0);
};

export const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;
