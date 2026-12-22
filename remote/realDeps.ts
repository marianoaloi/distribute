import fs from "fs";
import path from "path";
import { createHash, randomUUID } from "crypto";
import Database from "better-sqlite3";
import { createSchema } from "../compareImg/HashStore";
import { realLocalFiles } from "./destFiles";
import { importIntoDest } from "./dbImport";
import { destPathFor } from "./pathMap";
import type { FetchPlannerDeps } from "./fetchPlanner";
import type { DestDbState, PlanFs } from "./planner";
import type { RunDeps } from "./runner";
import { wrapDatabase } from "./sqlAdapters";
import type { ClosableSqlDb } from "./sqlDb";
import type { SessionFactory } from "./sshSession";
import type { TransferFs } from "./transfer";

// The real file system, SQLite and clock behind the injected interfaces of
// the planner and the runner. Everything native lives here so the logic
// modules stay loadable (and testable) without Electron.

export const realTransferFs = (): TransferFs => ({
    mkdirp: (dir) => { fs.mkdirSync(dir, { recursive: true }); },
    createWriteStream: (p) => fs.createWriteStream(p),
    statSize: (p) => { try { return fs.statSync(p).size; } catch { return null; } },
    statMtimeMs: (p) => { try { return fs.statSync(p).mtimeMs; } catch { return null; } },
    rename: (from, to) => { fs.renameSync(from, to); },
    unlink: (p) => { try { fs.unlinkSync(p); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e; } },
    utimes: (p, sec) => { fs.utimesSync(p, sec, sec); },
    fsync: (p) => {
        const fd = fs.openSync(p, "r+");
        try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    },
    md5File: (p) => new Promise((resolve, reject) => {
        const hash = createHash("md5");
        fs.createReadStream(p).on("data", (c) => hash.update(c)).on("error", reject).on("end", () => resolve(hash.digest("hex")));
    }),
});

const readDestDbState = (dbPath: string): DestDbState | null => {
    if (!fs.existsSync(dbPath)) return null;
    let db: Database.Database | null = null;
    try {
        db = new Database(dbPath, { readonly: true, fileMustExist: true });
        const has = (t: string): boolean => !!db!.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
        const hasRows = ["media", "items"].some(t => has(t) && !!db!.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get());
        const meta = (key: string): string | null => {
            const row = has("folder_meta") ? db!.prepare("SELECT value FROM folder_meta WHERE key = ?").get(key) as { value: string | null } | undefined : undefined;
            return row?.value ?? null;
        };
        return { userVersion: db.pragma("user_version", { simple: true }) as number, hasRows, pathFormat: meta("pathFormat"), idFormat: meta("idFormat") };
    } catch {
        // An unreadable index is treated as holding rows of an unknown format.
        return { userVersion: -1, hasRows: true, pathFormat: null, idFormat: null };
    } finally {
        db?.close();
    }
};

export const realPlanFs = (): PlanFs => ({
    exists: fs.existsSync,
    isDirectory: (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } },
    isWritable: (p) => { try { fs.accessSync(p, fs.constants.W_OK); return true; } catch { return false; } },
    freeBytes: (p) => {
        try {
            const s = (fs as unknown as { statfsSync?: (q: string) => { bavail: number; bsize: number } }).statfsSync?.(p);
            return s ? s.bavail * s.bsize : null;
        } catch { return null; }
    },
    fileSize: (p) => { try { const st = fs.statSync(p); return st.isFile() ? st.size : null; } catch { return null; } },
    destDbState: readDestDbState,
});

// Read/write, so SQLite can apply the copy's -wal; nothing writes rows to it.
const openServerDb = async (p: string): Promise<ClosableSqlDb | null> => (fs.existsSync(p) ? wrapDatabase(new Database(p)) : null);

export const realPlannerDeps = (): FetchPlannerDeps =>
    ({ fsx: realPlanFs(), platform: process.platform, newId: randomUUID, openServerDb, random: Math.random });

// releaseActiveDb: the app's global index handle may point at the
// destination folder; it is released before the import owns the file.
export const realRunDeps = (connect: SessionFactory, releaseActiveDb: (destRoot: string) => void): RunDeps => ({
    connect,
    fsx: realTransferFs(),
    platform: process.platform,
    now: Date.now,
    newRunId: randomUUID,
    openServerDb,
    importDb: async (args) => {
        releaseActiveDb(args.destRoot);
        const dir = path.join(args.destRoot, "tmp", "hashIndex");
        fs.mkdirSync(dir, { recursive: true });
        const raw = new Database(path.join(dir, "index.db"));
        try {
            raw.pragma("busy_timeout = 5000");
            return importIntoDest({
                server: args.server, dest: wrapDatabase(raw), ensureSchema: () => createSchema(raw),
                files: args.files, serverRoot: args.serverRoot, destRoot: args.destRoot, now: Date.now,
                algorithm: args.algorithm, groups: args.groups, local: realLocalFiles(args.destRoot, raw),
                localStat: (rel) => {
                    const st = fs.statSync(destPathFor(args.destRoot, rel) ?? rel);
                    return { size: st.size, mtimeMs: st.mtimeMs };
                },
            });
        } finally {
            raw.close();
        }
    },
});
