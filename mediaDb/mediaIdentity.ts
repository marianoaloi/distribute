// Who is this file? A media's id is the MD5 of its CONTENT, so the same bytes
// are the same media wherever they sit. resolveIdentity turns "a file on disk
// at P whose content MD5 is M" into the id to index it under, and decides what
// to do when the index already knows M: the file already indexed stays, the new
// one is a duplicate and goes to <root>/tmp/R - unless the indexed file is gone,
// in which case the new path is simply where that media lives now (a rename).
//
// The caller hashes first (hashing/fileHash.ts) and passes the result in; this
// module only reads/writes the media tables and, for duplicates, moves files.
// Data safety rules: a file is never overwritten, never deleted, and never moved
// unless another copy of the same bytes is verified to still exist.
import fs from "fs";
import path from "path";
import type Database from "better-sqlite3";
import * as HashStore from "../compareImg/HashStore";
import { fileMd5Sync } from "../hashing/fileHash";
import { fromStoredPath, toStoredPath } from "../DirectorioCache";
import { isInsideRoot, moveDuplicate, relation } from "./duplicateMove";
import { hashFor } from "../thumbnails/cache";
import { rekeyMedia, renameFrameFiles } from "./rekeyMedia";

export type Identity =
    | {
        action: "use";
        id: string;
        contentMd5: string | null;
        /** The row at this path was left exactly as it was (the file could not be read): do not upsert it. */
        untouched?: boolean;
        /** A row with this id no longer exists: its data was re-keyed to `id` (a transformed or just-hashed file). */
        replacedId?: string;
    }
    | {
        action: "duplicate";
        /** Where the new file was moved, or null when it was left in place (see the log). */
        movedTo: string | null;
        keptPath: string;
    };

export interface FileStat { size: number; mtimeMs: number }

interface Row {
    id: string;
    localPath: string;
    size: number;
    mtimeMs: number;
    contentMd5: string | null;
    futurePosition: string | null;
}

const ROW_COLUMNS = "id, localPath, size, mtimeMs, contentMd5, futurePosition";

export { isInsideRoot, moveDuplicate, relation };

const rowById = (db: Database.Database, id: string): Row | undefined =>
    db.prepare(`SELECT ${ROW_COLUMNS} FROM media WHERE id = ?`).get(id) as Row | undefined;

// The row that is AT this path (a filed media is elsewhere, so it owns no path).
const rowAtPath = (db: Database.Database, stored: string): Row | undefined =>
    db.prepare(`SELECT ${ROW_COLUMNS} FROM media WHERE localPath = ? AND futurePosition IS NULL`).get(stored) as Row | undefined;

// A file that is where the index says, unchanged (same size and mtime) and
// already hashed: nothing to compute, nothing to ask. Lets a re-scan skip
// hashing every file it has seen before.
export const cachedIdentity = (absolutePath: string, stat: FileStat): { id: string; contentMd5: string } | null => {
    const row = rowAtPath(HashStore.getDb(), toStoredPath(absolutePath));
    if (!row || !row.contentMd5 || row.size !== stat.size || row.mtimeMs !== stat.mtimeMs) return null;
    return { id: row.id, contentMd5: row.contentMd5 };
};

const duplicate = (absolutePath: string, keptPath: string): Identity => {
    const movedTo = moveDuplicate(absolutePath);
    if (movedTo) console.log(`mediaIdentity: duplicate ${absolutePath} (same content as ${keptPath}) moved to ${movedTo}`);
    else console.error(`mediaIdentity: duplicate ${absolutePath} (same content as ${keptPath}) was left in place and is not indexed`);
    return { action: "duplicate", movedTo, keptPath };
};

// Does the file the index calls R's really still hold content M? Trusts an
// unchanged size+mtime, otherwise hashes it now. "unreadable" when that fails.
const stillHolds = (row: Row, file: string, id: string): "yes" | "no" | "unreadable" => {
    let stat: fs.Stats;
    try { stat = fs.statSync(file); } catch { return "no"; }
    if (stat.size === row.size && stat.mtimeMs === row.mtimeMs) return "yes";
    const md5 = fileMd5Sync(file);
    if (md5 === null) return "unreadable";
    return md5 === id ? "yes" : "no";
};

const now = (): number => Date.now();

// Another unfiled row owns `stored` while R is about to take it. A provisional
// row for this very path is the same file: merged into R. Any other is stale
// (its file is not there any more): it gives the path up and takes R's old one,
// or a placeholder, so it stays findable if its file turns up again.
const vacate = (db: Database.Database, stored: string, r: Row, renamed: Map<string, string>): string | undefined => {
    const other = rowAtPath(db, stored);
    if (!other || other.id === r.id) return undefined;
    if (other.contentMd5 === null && other.id === hashFor(stored)) {
        rekeyMedia(db, other.id, r.id);
        renamed.set(other.id, r.id);
        return other.id;
    }
    const attempts = [r.localPath, `tmp/stale/${other.id}`];
    for (const to of attempts) {
        if (to === stored) continue;
        try {
            db.prepare("UPDATE media SET localPath = ?, pathMd5 = ?, updatedAt = ? WHERE id = ?").run(to, hashFor(to), now(), other.id);
            return undefined;
        } catch { /* taken: try the placeholder */ }
    }
    throw new Error(`cannot free the path ${stored} held by ${other.id}`);
};

// R's file is gone (or no longer holds M): R lives at P now.
const adopt = (db: Database.Database, r: Row, absolutePath: string, stat: FileStat, renamed: Map<string, string>): Identity => {
    const stored = toStoredPath(absolutePath);
    const replacedId = vacate(db, stored, r, renamed);
    db.prepare(`UPDATE media SET localPath = @localPath, pathMd5 = @pathMd5, filename = @filename, size = @size, mtimeMs = @mtimeMs,
        contentMd5 = @id, futurePosition = NULL, movedAt = NULL, moveBatchId = NULL, updatedAt = @now WHERE id = @id`)
        .run({ localPath: stored, pathMd5: hashFor(stored), filename: path.basename(absolutePath), size: stat.size, mtimeMs: stat.mtimeMs, id: r.id, now: now() });
    return { action: "use", id: r.id, contentMd5: r.id, ...(replacedId ? { replacedId } : {}) };
};

const refresh = (db: Database.Database, id: string, stat: FileStat): void => {
    db.prepare("UPDATE media SET size = ?, mtimeMs = ?, contentMd5 = ?, updatedAt = ? WHERE id = ?").run(stat.size, stat.mtimeMs, id, now(), id);
};

// Decides the id for the file at absolutePath. freshMd5 is its content MD5 as
// just computed, or null when it could not be read. Does its own DB writes
// (re-keys, renames) but NOT the insert of a brand-new row: the caller upserts
// it right away, before the next file is resolved, so two identical new files
// see each other. Never throws for a DB problem it can survive; a throw means
// nothing was moved.
export const resolveIdentity = (absolutePath: string, stat: FileStat, freshMd5: string | null, recheck = false): Identity => {
    const db = HashStore.getDb();
    const stored = toStoredPath(absolutePath);
    const renamed = new Map<string, string>();
    const outcome = db.transaction((): { identity: Identity; moveAfterCommit?: string } =>
        decide(db, absolutePath, stored, stat, freshMd5, renamed))();
    renameFrameFiles(renamed);
    if (!outcome.moveAfterCommit) return outcome.identity;
    // The hash may be minutes old (a whole slice of big files is hashed before
    // anything is decided). A file that changed since is not the duplicate that
    // was measured: it is judged again on what it holds now, never moved on old news.
    const current = statOrNull(absolutePath);
    if (!current) return { action: "duplicate", movedTo: null, keptPath: outcome.moveAfterCommit };
    if (current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) {
        if (recheck) {
            console.warn(`mediaIdentity: ${absolutePath} keeps changing; left in place and not indexed`);
            return { action: "duplicate", movedTo: null, keptPath: outcome.moveAfterCommit };
        }
        return resolveIdentity(absolutePath, { size: current.size, mtimeMs: current.mtimeMs }, fileMd5Sync(absolutePath), true);
    }
    return duplicate(absolutePath, outcome.moveAfterCommit);
};

const statOrNull = (p: string): fs.Stats | null => { try { return fs.statSync(p); } catch { return null; } };

const decide = (
    db: Database.Database, absolutePath: string, stored: string, stat: FileStat, md5: string | null, renamed: Map<string, string>,
): { identity: Identity; moveAfterCommit?: string } => {
    const at = rowAtPath(db, stored);
    if (md5 === null) return { identity: unreadable(db, stored, at) };

    const known = rowById(db, md5);
    if (known) return decideKnown(db, absolutePath, stat, known, renamed);

    if (at) {
        // The file at this path now holds other content (transformed in place),
        // or it was provisional and has just been hashed: same media, new id.
        rekeyMedia(db, at.id, md5);
        renamed.set(at.id, md5);
        db.prepare("UPDATE media SET contentMd5 = ?, size = ?, mtimeMs = ?, updatedAt = ? WHERE id = ?").run(md5, stat.size, stat.mtimeMs, now(), md5);
        return { identity: { action: "use", id: md5, contentMd5: md5, replacedId: at.id } };
    }
    return { identity: { action: "use", id: md5, contentMd5: md5 } };
};

const unreadable = (db: Database.Database, stored: string, at: Row | undefined): Identity => {
    if (at) return { action: "use", id: at.id, contentMd5: at.contentMd5, untouched: true };
    const provisional = hashFor(stored);
    // A filed row can hold the provisional id of this path: the new, unreadable
    // file cannot be told apart from it, so it is neither indexed nor moved.
    if (rowById(db, provisional)) return { action: "duplicate", movedTo: null, keptPath: fromStoredPath(stored) };
    return { action: "use", id: provisional, contentMd5: null };
};

const decideKnown = (
    db: Database.Database, absolutePath: string, stat: FileStat, known: Row, renamed: Map<string, string>,
): { identity: Identity; moveAfterCommit?: string } => {
    const keptFile = fromStoredPath(known.futurePosition ?? known.localPath);
    const rel = relation(keptFile, absolutePath);
    if (rel === "same-path") {
        // The row's own file (at its path, or at the place it was filed to):
        // nothing moves, nothing is re-pointed.
        refresh(db, known.id, stat);
        return { identity: { action: "use", id: known.id, contentMd5: known.id } };
    }
    if (rel === "alias") {
        console.warn(`mediaIdentity: ${absolutePath} is another name of ${keptFile}; left in place and not indexed`);
        return { identity: { action: "duplicate", movedTo: null, keptPath: keptFile } };
    }
    if (fs.existsSync(keptFile)) {
        const holds = stillHolds(known, keptFile, known.id);
        if (holds === "yes") return { identity: { action: "duplicate", movedTo: null, keptPath: keptFile }, moveAfterCommit: keptFile };
        if (holds === "unreadable") {
            console.error(`mediaIdentity: cannot verify ${keptFile}; ${absolutePath} left in place and not indexed`);
            return { identity: { action: "duplicate", movedTo: null, keptPath: keptFile } };
        }
    }
    return { identity: adopt(db, known, absolutePath, stat, renamed) };
};
