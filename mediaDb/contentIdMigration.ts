// One-time conversion of a database whose media ids are MD5s of the PATH into
// one whose ids are MD5s of the file CONTENT (folder_meta idFormat = "content").
//
// What happens, in this order:
//  1. A backup copy of the database is written next to it (VACUUM INTO), once.
//  2. One transaction: pathMd5 is filled for every row, every row that has a
//     contentMd5 is re-keyed to it (media, media_item, items_duplicated and the
//     item tables - set-based SQL, so hundreds of thousands of rows stay fast),
//     and exact duplicates are merged: of rows sharing a contentMd5 the one whose
//     file is on disk survives, then the one with index data, then the oldest;
//     it takes the data of a removed row when it has none of its own. Rows
//     without a contentMd5 stay provisional (id = pathMd5): the "hash" stage
//     converts them through resolveIdentity.
//  3. Only AFTER the commit, the files of the removed rows go to tmp/R - once
//     both files are verified to still hold the same bytes. An interrupted or
//     failed move heals itself: the next scan sees a new duplicate.
// A failed conversion rolls back and throws: the app must never run with a mix
// of path ids and content ids.
import fs from "fs";
import path from "path";
import type Database from "better-sqlite3";
import { fromStoredPath, getActiveRoot, relativeInside } from "../DirectorioCache";
import { fileMd5Sync } from "../hashing/fileHash";
import { hashFor } from "../thumbnails/cache";
import { moveDuplicate, relation } from "./duplicateMove";
import { renameFrameFiles } from "./rekeyMedia";
import { getMeta, setMeta } from "./relativePaths";

export const CONTENT_FORMAT = "content";
export const BACKUP_NAME = "index.before-content-id.db";

interface DupRow {
    id: string;
    contentMd5: string;
    localPath: string;
    futurePosition: string | null;
    size: number;
    mtimeMs: number;
    hasData: number;
}

interface Removed { row: DupRow; keeper: DupRow }

const sqlString = (text: string): string => `'${text.replace(/'/g, "''")}'`;

const writeBackup = (db: Database.Database): string | null => {
    const hasRows = (db.prepare("SELECT COUNT(*) AS n FROM media").get() as { n: number }).n > 0;
    if (!hasRows) return null;
    const file = path.join(path.dirname(db.name), BACKUP_NAME);
    if (fs.existsSync(file)) return file;
    // Written under a temporary name and renamed when complete: a partial copy
    // left by an interrupted run is never mistaken for a backup.
    const partial = `${file}.tmp`;
    fs.rmSync(partial, { force: true });
    db.exec(`VACUUM INTO ${sqlString(partial)}`);
    fs.renameSync(partial, file);
    return file;
};

// pathMd5 of every row that has none, in keyset chunks (an open iterator would
// block the writes).
const fillPathMd5 = (db: Database.Database): void => {
    const select = db.prepare("SELECT rowid, localPath FROM media WHERE pathMd5 IS NULL AND rowid > ? ORDER BY rowid LIMIT 5000");
    const update = db.prepare("UPDATE media SET pathMd5 = ? WHERE rowid = ?");
    let after = 0;
    for (;;) {
        const rows = select.all(after) as Array<{ rowid: number; localPath: string }>;
        if (rows.length === 0) return;
        for (const r of rows) update.run(hashFor(r.localPath), r.rowid);
        after = rows[rows.length - 1].rowid;
    }
};

const fileOf = (row: DupRow): string => fromStoredPath(row.futurePosition ?? row.localPath);

// Rows sharing a contentMd5, best survivor first.
const duplicateGroups = (db: Database.Database): DupRow[][] => {
    const rows = db.prepare(`
        SELECT id, contentMd5, localPath, futurePosition, size, mtimeMs,
               EXISTS (SELECT 1 FROM media_item WHERE media_item.mediaId = media.id) AS hasData
        FROM media
        WHERE contentMd5 IN (SELECT contentMd5 FROM media WHERE contentMd5 IS NOT NULL GROUP BY contentMd5 HAVING COUNT(*) > 1)
        ORDER BY contentMd5, rowid`).all() as DupRow[];
    const groups = new Map<string, DupRow[]>();
    for (const row of rows) groups.set(row.contentMd5, [...(groups.get(row.contentMd5) ?? []), row]);
    return [...groups.values()].map(group => {
        const scored = group.map((row, order) => ({ row, order, onDisk: fs.existsSync(fileOf(row)) ? 1 : 0 }));
        scored.sort((a, b) => b.onDisk - a.onDisk || b.row.hasData - a.row.hasData || a.order - b.order);
        return scored.map(s => s.row);
    });
};

const TEMP_TABLES = ["media_id_map", "data_id_map", "removed_media"];

// Item ids are "<mediaId>" or "<mediaId>_<position>"; a media id is 32 hex chars.
const prefixIn = (column: string, table: string): string =>
    `substr(${column}, 1, 32) IN (SELECT oldId FROM ${table}) AND (length(${column}) = 32 OR substr(${column}, 33, 1) = '_')`;

// Re-keys by the three maps: media_id_map (media rows, old -> content id),
// data_id_map (their data, including a removed row's data given to a keeper
// that has none) and removed_media (rows to drop, with their keeper).
const applyMaps = (db: Database.Database): void => {
    const rename = (column: string): string => `${column} = (SELECT newId FROM data_id_map WHERE oldId = substr(${column}, 1, 32)) || substr(${column}, 33)`;
    for (const [table, column] of [["items", "id"], ["item_detection_state", "itemId"], ["item_detection", "itemId"]]) {
        db.exec(`UPDATE OR IGNORE ${table} SET ${rename(column)} WHERE ${prefixIn(column, "data_id_map")}`);
        db.exec(`DELETE FROM ${table} WHERE ${prefixIn(column, "data_id_map")} OR ${prefixIn(column, "removed_media")}`);
    }
    db.exec(`UPDATE OR IGNORE media_item SET mediaId = (SELECT newId FROM data_id_map WHERE oldId = mediaId),
                 itemId = (SELECT newId FROM data_id_map WHERE oldId = mediaId) || substr(itemId, 33)
             WHERE mediaId IN (SELECT oldId FROM data_id_map)`);
    db.exec("DELETE FROM media_item WHERE mediaId IN (SELECT oldId FROM data_id_map) OR mediaId IN (SELECT oldId FROM removed_media)");
    // Group membership: a removed row's groups go to its keeper.
    db.exec(`UPDATE OR IGNORE items_duplicated SET mediaId = (SELECT newId FROM media_id_map WHERE oldId = mediaId)
             WHERE mediaId IN (SELECT oldId FROM media_id_map)`);
    db.exec(`UPDATE OR IGNORE items_duplicated SET mediaId = (SELECT keeperId FROM removed_media WHERE oldId = mediaId)
             WHERE mediaId IN (SELECT oldId FROM removed_media)`);
    db.exec("DELETE FROM items_duplicated WHERE mediaId IN (SELECT oldId FROM media_id_map) OR mediaId IN (SELECT oldId FROM removed_media)");
    db.exec(`UPDATE media SET thumbPath = replace(thumbPath, id || '_', (SELECT newId FROM media_id_map WHERE oldId = media.id) || '_')
             WHERE thumbPath IS NOT NULL AND id IN (SELECT oldId FROM media_id_map)`);
    db.exec("DELETE FROM media WHERE id IN (SELECT oldId FROM removed_media)");
    db.exec("UPDATE media SET id = (SELECT newId FROM media_id_map WHERE oldId = media.id) WHERE id IN (SELECT oldId FROM media_id_map)");
};

const buildMaps = (db: Database.Database, removed: Removed[]): void => {
    for (const t of TEMP_TABLES) db.exec(`DROP TABLE IF EXISTS temp.${t}`);
    db.exec(`CREATE TEMP TABLE media_id_map (oldId TEXT PRIMARY KEY, newId TEXT NOT NULL);
             CREATE TEMP TABLE data_id_map (oldId TEXT PRIMARY KEY, newId TEXT NOT NULL);
             CREATE TEMP TABLE removed_media (oldId TEXT PRIMARY KEY, keeperId TEXT NOT NULL);`);
    // Every row with a contentMd5 whose id is not it yet; removed rows excluded.
    db.exec(`INSERT INTO media_id_map SELECT id, contentMd5 FROM media WHERE contentMd5 IS NOT NULL AND id <> contentMd5`);
    const insertRemoved = db.prepare("INSERT INTO removed_media (oldId, keeperId) VALUES (?, ?)");
    for (const { row } of removed) insertRemoved.run(row.id, row.contentMd5);
    db.exec("DELETE FROM media_id_map WHERE oldId IN (SELECT oldId FROM removed_media)");
    db.exec("INSERT INTO data_id_map SELECT oldId, newId FROM media_id_map");
    // A keeper without data takes the first removed row's data.
    const donated = new Set<string>();
    for (const { row, keeper } of removed) {
        if (keeper.hasData || !row.hasData || donated.has(keeper.id)) continue;
        db.prepare("DELETE FROM data_id_map WHERE oldId = ?").run(keeper.id);
        db.prepare("INSERT OR REPLACE INTO data_id_map (oldId, newId) VALUES (?, ?)").run(row.id, row.contentMd5);
        donated.add(keeper.id);
    }
};

const convert = (db: Database.Database): { removed: Removed[]; frames: Map<string, string> } => {
    fillPathMd5(db);
    const removed: Removed[] = duplicateGroups(db).flatMap(group => group.slice(1).map(row => ({ row, keeper: group[0] })));
    buildMaps(db, removed);
    const frames = new Map(db.prepare("SELECT oldId, newId FROM data_id_map").all().map((r) => [(r as { oldId: string }).oldId, (r as { newId: string }).newId]));
    applyMaps(db);
    for (const t of TEMP_TABLES) db.exec(`DROP TABLE IF EXISTS temp.${t}`);
    // A merge can leave a group with a single member: not a duplicate of anything.
    db.exec("DELETE FROM items_duplicated WHERE groupId IN (SELECT groupId FROM items_duplicated GROUP BY groupId HAVING COUNT(*) < 2)");
    setMeta(db, "idFormat", CONTENT_FORMAT);
    return { removed, frames };
};

// Both files must still be what the index recorded; when their size/mtime
// moved on, only a real byte-for-byte hash match (the stored contentMd5)
// allows the move. The keeper must exist: this is never the only copy.
const stillIdentical = (removed: Removed): boolean => {
    const { row, keeper } = removed;
    const check = (r: DupRow): boolean => {
        try {
            const stat = fs.statSync(fileOf(r));
            if (stat.size === r.size && stat.mtimeMs === r.mtimeMs) return true;
        } catch { return false; }
        return fileMd5Sync(fileOf(r)) === row.contentMd5;
    };
    // Another name of the kept file (hard link, junction, letter case) is not a copy.
    return relation(fileOf(row), fileOf(keeper)) === false && check(keeper) && check(row);
};

const moveRemoved = (removed: Removed[]): number => {
    let moved = 0;
    for (const item of removed) {
        const file = fileOf(item.row);
        if (item.row.futurePosition !== null) {
            console.log(`contentIdMigration: ${file} is filed and an exact copy of ${fileOf(item.keeper)}; left where it was filed`);
            continue;
        }
        if (relativeInside(getActiveRoot(), file) === null || !fs.existsSync(file)) continue;
        if (!stillIdentical(item)) {
            console.warn(`contentIdMigration: ${file} is no longer an exact copy of ${fileOf(item.keeper)}; left in place`);
            continue;
        }
        const movedTo = moveDuplicate(file);
        if (movedTo) {
            moved++;
            console.log(`contentIdMigration: duplicate ${file} (same content as ${fileOf(item.keeper)}) moved to ${movedTo}`);
        }
    }
    return moved;
};

// Run on every writable open, after migrateToRelativePaths (which still needs
// path-derived ids).
export const migrateToContentIds = (db: Database.Database, root: string = getActiveRoot()): void => {
    if (getMeta(db, "idFormat") === CONTENT_FORMAT) return;
    // Converting needs the relative-path conversion done first: it re-keys with
    // path-derived ids, so running it afterwards would leave contentMd5 set
    // with id != contentMd5. A failed (swallowed) one is retried on the next open.
    if (getMeta(db, "pathFormat") !== "relative") {
        throw new Error(`Cannot convert ${root}'s index to content ids: its paths are not converted to relative paths yet (see the log); nothing was changed`);
    }
    let backup: string | null = null;
    let result: ReturnType<typeof convert>;
    try {
        backup = writeBackup(db);
        result = db.transaction(() => convert(db))();
    } catch (error) {
        throw new Error(`Converting ${root}'s index to content ids failed and was rolled back${backup ? ` (backup: ${backup})` : ""}: ${(error as Error).message}`);
    }
    renameFrameFiles(result.frames);
    const moved = moveRemoved(result.removed);
    const merged = result.removed.length;
    if (merged > 0 || result.frames.size > 0) {
        console.log(`contentIdMigration: ${result.frames.size} media re-keyed to content ids, ${merged} exact duplicates merged, ${moved} files moved to tmp/R${backup ? `; backup ${backup}` : ""}`);
    }
};
