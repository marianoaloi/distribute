// A better-sqlite3 stand-in for jest, built on Node's own node:sqlite.
//
// node_modules/better-sqlite3 is compiled for Electron's ABI and cannot load
// under jest's Node (see detectRetry.test.ts), so tests that need a real
// SQLite file do:
//
//   jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").ShimDatabase)
//
// Covers the subset the app uses: new Database(path, {readonly, fileMustExist}),
// prepare().run/get/all/iterate/pluck/raw, exec, pragma(src, {simple}),
// transaction(fn) (nested -> savepoints, a returned promise throws like the
// real one), inTransaction, open, close. Blobs come back as Buffers and rows
// as plain objects, as better-sqlite3 returns them.
import fs from "fs"
import path from "path"

// jest's own require cannot resolve "node:" builtins; this bypasses it.
const { DatabaseSync } = (process as any).getBuiltinModule("node:sqlite")

export class SqliteError extends Error {
    code: string
    constructor(message: string, code: string) {
        super(message)
        this.name = "SqliteError"
        this.code = code
    }
}

const isNamed = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array)

const checkBindable = (v: unknown): void => {
    if (v === null || typeof v === "number" || typeof v === "string" || typeof v === "bigint" || v instanceof Uint8Array) return
    throw new TypeError("SQLite3 can only bind numbers, strings, bigints, buffers, and null")
}

// better-sqlite3 takes anonymous values, arrays of them (flattened) and one
// object of named parameters, in any order; node:sqlite wants the object first.
const bindArgs = (params: unknown[]): unknown[] => {
    let named: Record<string, unknown> | undefined
    const anonymous: unknown[] = []
    for (const p of params) {
        if (isNamed(p)) {
            Object.values(p).forEach(checkBindable)
            named = { ...named, ...p }
        } else for (const v of Array.isArray(p) ? p : [p]) {
            checkBindable(v)
            anonymous.push(v)
        }
    }
    return named ? [named, ...anonymous] : anonymous
}

const toValue = (v: unknown): unknown =>
    v instanceof Uint8Array && !Buffer.isBuffer(v) ? Buffer.from(v.buffer, v.byteOffset, v.byteLength) : v

const toRow = (row: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
    if (row === undefined) return undefined
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(row)) out[key] = toValue(row[key])
    return out
}

class ShimStatement {
    private pluckMode = false
    private rawMode = false
    constructor(private readonly stmt: any, readonly source: string) {}

    pluck(on = true): this { this.pluckMode = on; if (on) this.rawMode = false; return this }
    raw(on = true): this { this.rawMode = on; if (on) this.pluckMode = false; return this }

    private shape(row: Record<string, unknown> | undefined): unknown {
        const plain = toRow(row)
        if (plain === undefined) return undefined
        if (this.pluckMode) return Object.values(plain)[0]
        if (this.rawMode) return Object.values(plain)
        return plain
    }

    run(...params: unknown[]): { changes: number; lastInsertRowid: number } {
        const r = this.stmt.run(...bindArgs(params))
        return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) }
    }
    get(...params: unknown[]): unknown { return this.shape(this.stmt.get(...bindArgs(params))) }
    all(...params: unknown[]): unknown[] {
        return (this.stmt.all(...bindArgs(params)) as Array<Record<string, unknown>>).map(r => this.shape(r))
    }
    iterate(...params: unknown[]): IterableIterator<unknown> { return this.all(...params)[Symbol.iterator]() }
}

type TxFn = ((...args: unknown[]) => unknown) & { deferred: TxFn; immediate: TxFn; exclusive: TxFn; default: TxFn }

let savepointSeq = 0

export class ShimDatabase {
    static SqliteError = SqliteError
    readonly name: string
    readonly memory: boolean
    readonly readonly: boolean
    open = true
    private readonly db: any

    constructor(filename: string = "", options: { readonly?: boolean; fileMustExist?: boolean; timeout?: number } = {}) {
        this.name = filename
        this.memory = filename === "" || filename === ":memory:"
        this.readonly = !!options.readonly
        if (!this.memory) {
            if (!fs.existsSync(path.dirname(path.resolve(filename))))
                throw new TypeError("Cannot open database because the directory does not exist")
            if ((options.fileMustExist || options.readonly) && !fs.existsSync(filename))
                throw new SqliteError("unable to open database file", "SQLITE_CANTOPEN")
        }
        this.db = new DatabaseSync(this.memory ? ":memory:" : filename, { readOnly: this.readonly })
    }

    get inTransaction(): boolean { return !!this.db.isTransaction }

    prepare(source: string): ShimStatement { return new ShimStatement(this.db.prepare(source), source) }

    exec(source: string): this { this.db.exec(source); return this }

    pragma(source: string, options: { simple?: boolean } = {}): unknown {
        const rows = this.prepare(`PRAGMA ${source}`).all() as Array<Record<string, unknown>>
        return options.simple ? (rows[0] === undefined ? undefined : Object.values(rows[0])[0]) : rows
    }

    transaction(fn: (...args: any[]) => unknown): TxFn {
        const wrap = (mode: string): TxFn => {
            const run = (...args: unknown[]): unknown => {
                const nested = this.inTransaction
                const savepoint = `shim_sp_${++savepointSeq}`
                this.db.exec(nested ? `SAVEPOINT ${savepoint}` : `BEGIN ${mode}`)
                try {
                    const result = fn(...args)
                    if (result && typeof (result as Promise<unknown>).then === "function")
                        throw new TypeError("Transaction function cannot return a promise")
                    this.db.exec(nested ? `RELEASE ${savepoint}` : "COMMIT")
                    return result
                } catch (error) {
                    if (nested) { this.db.exec(`ROLLBACK TO ${savepoint}`); this.db.exec(`RELEASE ${savepoint}`) }
                    else if (this.inTransaction) this.db.exec("ROLLBACK")
                    throw error
                }
            }
            return run as TxFn
        }
        const tx = wrap("DEFERRED")
        tx.deferred = tx
        tx.default = tx
        tx.immediate = wrap("IMMEDIATE")
        tx.exclusive = wrap("EXCLUSIVE")
        return tx
    }

    close(): this {
        if (this.open) this.db.close()
        this.open = false
        return this
    }
}

export default ShimDatabase
