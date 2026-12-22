import { pathMd5Of } from "./idRemap";
import type { DestMediaRow } from "./dbRows";
import type { SqlDb } from "./sqlDb";

// Which destination row a fetched file becomes. A media id is the MD5 of the
// file's bytes (the verified download), so the same bytes can already be in
// the destination under another path: the existing row stays and the fetched
// copy is moved to tmp/R. Decisions are sequential on the destination's own
// rows, so two identical files of one batch see each other.

// What the destination's disk can tell (real one: realDeps.ts). Paths are
// stored paths (relative to the destination, "/" separators).
export interface LocalFiles {
    exists(rel: string): boolean;
    // True when both stored paths are one file on disk (same real path or inode).
    same(a: string, b: string): boolean;
    // True when the file at rel still holds `md5`: its size+mtime equal the
    // row's, else it is hashed now.
    holds(rel: string, row: { size: number; mtimeMs: number }, md5: string): boolean;
    // Moves the file to <root>/tmp/R (never overwriting); null when it failed.
    moveDuplicate(rel: string): string | null;
    // Re-keys a media (rows, items, detections) inside the caller's transaction.
    rekey(db: SqlDb, oldId: string, newId: string): void;
    // After the commit: frame files old id -> new id.
    renameFrames(renamed: Map<string, string>): void;
}

export interface MediaColumns { futurePosition: boolean; pathMd5: boolean; moveColumns: boolean }

export const mediaColumns = (cols: readonly string[]): MediaColumns => ({
    futurePosition: cols.includes("futurePosition"), pathMd5: cols.includes("pathMd5"),
    moveColumns: cols.includes("movedAt") && cols.includes("moveBatchId"),
});

export type Decision = { action: "write"; rekeyedFrom: string | null } | { action: "duplicate"; keptId: string; keptRel: string };

interface Existing { id: string; localPath: string; size: number; mtimeMs: number; futurePosition?: string | null }

const baseName = (rel: string): string => rel.split("/").pop() ?? rel;

// The unfiled row owning a path (a filed row's original path is free).
const ownerOf = (db: SqlDb, c: MediaColumns, rel: string, exceptId: string): Existing | undefined =>
    db.prepare(`SELECT id, localPath, size, mtimeMs FROM media WHERE localPath = ? AND id <> ?${c.futurePosition ? " AND futurePosition IS NULL" : ""}`)
        .get(rel, exceptId);

// The owner N of the path takes the old path of R (which is about to move
// onto it), through a temporary name so UNIQUE(localPath) always holds.
const swapPaths = (db: SqlDb, c: MediaColumns, owner: Existing, r: Existing): void => {
    db.prepare("UPDATE media SET localPath = ? WHERE id = ?").run(`\u0000swap:${r.id}`, r.id);
    const sets = c.pathMd5 ? "localPath = ?, filename = ?, pathMd5 = ?" : "localPath = ?, filename = ?";
    const args: unknown[] = [r.localPath, baseName(r.localPath)];
    if (c.pathMd5) args.push(pathMd5Of(r.localPath));
    db.prepare(`UPDATE media SET ${sets} WHERE id = ?`).run(...args, owner.id);
};

export const decidePlacement = (db: SqlDb, local: LocalFiles, c: MediaColumns, row: DestMediaRow): Decision => {
    const p = row.localPath;
    const sel = `SELECT id, localPath, size, mtimeMs${c.futurePosition ? ", futurePosition" : ""} FROM media WHERE id = ?`;
    const r = db.prepare(sel).get(row.id) as Existing | undefined;
    const owner = ownerOf(db, c, p, row.id);
    if (!r) {
        if (!owner) return { action: "write", rekeyedFrom: null };
        // Same path, other content: the file was transformed (or its row was provisional).
        local.rekey(db, owner.id, row.id);
        return { action: "write", rekeyedFrom: owner.id };
    }
    const file = r.futurePosition ?? r.localPath;
    if (!local.same(file, p)) {
        if (local.exists(file) && local.holds(file, r, row.id)) return { action: "duplicate", keptId: r.id, keptRel: file };
        if (owner) swapPaths(db, c, owner, r);
    }
    return { action: "write", rekeyedFrom: null };
};

// The row of a stored path: the unfiled owner, or the row filed onto it.
export const idAtPath = (db: SqlDb, c: MediaColumns, rel: string): string | null => {
    // Two indexed lookups rather than one OR (which scans): the row at the path
    // wins over a row filed onto it.
    const at = db.prepare(`SELECT id FROM media WHERE localPath = ?${c.futurePosition ? " AND futurePosition IS NULL" : ""} LIMIT 1`).get(rel);
    if (at) return String(at.id);
    const filed = c.futurePosition ? db.prepare("SELECT id FROM media WHERE futurePosition = ? LIMIT 1").get(rel) : undefined;
    return filed ? String(filed.id) : null;
};
