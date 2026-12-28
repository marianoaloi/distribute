import type Database from "better-sqlite3";
import type { ClosableSqlDb } from "./sqlDb";

// Production adapter: better-sqlite3 behind the SqlDb interface. Loaded only
// by realDeps.ts, never by the pure modules (it cannot load under jest).

export interface BetterSqlDb extends ClosableSqlDb { readonly raw: Database.Database }

export const wrapDatabase = (db: Database.Database): BetterSqlDb => ({
    raw: db,
    prepare: (sql) => {
        const stmt = db.prepare(sql);
        return {
            run: (...p) => stmt.run(...p),
            get: (...p) => stmt.get(...p),
            all: (...p) => stmt.all(...p),
        };
    },
    exec: (sql) => { db.exec(sql); },
    transaction: <T>(fn: () => T): T => db.transaction(fn)(),
    pragma: (sql) => db.pragma(sql),
    close: () => { db.close(); },
});
