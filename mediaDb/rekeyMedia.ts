// Re-keys one media from oldId to newId everywhere its id is used: the media
// row itself, media_item, items_duplicated and every item-keyed table (an item
// id is "<mediaId>" or "<mediaId>_<position>", so it follows its media). Used
// when a file's content changes under the same path (a transformed video), when
// a provisional row finally gets its content id, and by the content-id
// migration. The data is MOVED, not recomputed.
//
// Runs inside the caller's transaction. If rows for newId already exist, they
// win and the old ones are dropped - nothing is ever duplicated, and the old
// media row is removed only after its data has been moved or superseded. The
// caller decides beforehand which path the surviving row keeps.
import fs from "fs";
import path from "path";
import type Database from "better-sqlite3";
import { getFramesDir } from "../compareImg/cache";
import { FRAME_POSITIONS } from "../compareImg/videoFrames";

// Tables keyed by item id, as [table, column]. media_item is handled apart (it
// holds the media id too).
const ITEM_KEYED: Array<[table: string, column: string, unique: boolean]> = [
    ["items", "id", true],
    ["item_detection_state", "itemId", true],
    ["item_detection", "itemId", false],
];

// Item ids of mediaId: the id itself, or the id followed by "_...". '`' is the
// character after '_', so the pair of comparisons is an index range scan.
const itemRange = (column: string): string => `(${column} = @old OR (${column} >= @oldUnderscore AND ${column} < @oldBacktick))`;

export const rekeyMedia = (db: Database.Database, oldId: string, newId: string): void => {
    if (oldId === newId) return;
    // Each statement gets exactly the names it uses (strict drivers refuse extras).
    const range = { old: oldId, oldUnderscore: `${oldId}_`, oldBacktick: `${oldId}\`` };
    const move = { ...range, new: newId, len: oldId.length + 1 };
    const renamed = (column: string): string => `@new || substr(${column}, @len)`;

    for (const [table, column, unique] of ITEM_KEYED) {
        const set = `${column} = ${renamed(column)}`;
        if (unique) {
            // OR IGNORE skips rows whose target exists; those are superseded.
            db.prepare(`UPDATE OR IGNORE ${table} SET ${set} WHERE ${itemRange(column)}`).run(move);
        } else {
            db.prepare(`UPDATE ${table} SET ${set} WHERE ${itemRange(column)}
                AND NOT EXISTS (SELECT 1 FROM ${table} t WHERE t.${column} = ${renamed(`${table}.${column}`)})`).run(move);
        }
        db.prepare(`DELETE FROM ${table} WHERE ${itemRange(column)}`).run(range);
    }

    db.prepare("UPDATE OR IGNORE media_item SET mediaId = @new, itemId = @new || substr(itemId, @len) WHERE mediaId = @old").run({ old: oldId, new: newId, len: move.len });
    db.prepare("DELETE FROM media_item WHERE mediaId = ?").run(oldId);
    const groups = db.prepare("SELECT DISTINCT groupId FROM items_duplicated WHERE mediaId = ? OR mediaId = ?").all(oldId, newId) as Array<{ groupId: string }>;
    db.prepare("UPDATE OR IGNORE items_duplicated SET mediaId = ? WHERE mediaId = ?").run(newId, oldId);
    db.prepare("DELETE FROM items_duplicated WHERE mediaId = ?").run(oldId);
    // Merging two members of one group leaves it with one: not a duplicate group.
    const lonely = db.prepare("DELETE FROM items_duplicated WHERE groupId = ? AND (SELECT COUNT(*) FROM items_duplicated WHERE groupId = ?) < 2");
    for (const { groupId } of groups) lonely.run(groupId, groupId);

    const target = db.prepare("SELECT 1 FROM media WHERE id = ?").get(newId);
    if (target) {
        db.prepare("DELETE FROM media WHERE id = ?").run(oldId);
    } else {
        // The thumbnail is the end10s frame file, which follows the id.
        db.prepare(`UPDATE media SET id = @new,
            thumbPath = CASE WHEN thumbPath IS NULL THEN NULL ELSE replace(thumbPath, @oldUnderscore, @new || '_') END
            WHERE id = @old`).run({ new: newId, oldUnderscore: range.oldUnderscore, old: oldId });
    }
};

// Renames the frame files "<oldId>_<position>.jpg" to the new id. Called AFTER
// the transaction committed. Never overwrites: a frame that already exists
// under the new id wins and the old file is left where it is. A frame that
// cannot be renamed is simply extracted again by the next index.
export const renameFrameFiles = (renamed: Map<string, string>): void => {
    const dir = getFramesDir();
    const rename = (from: string, to: string): void => {
        try {
            if (!fs.existsSync(from) || fs.existsSync(to)) return;
            fs.renameSync(from, to);
        } catch (error) {
            console.error("rekeyMedia: could not rename frame", from, "-", (error as Error).message);
        }
    };
    if (renamed.size <= 500) {
        for (const [oldId, newId] of renamed) {
            for (const position of FRAME_POSITIONS) rename(path.join(dir, `${oldId}_${position}.jpg`), path.join(dir, `${newId}_${position}.jpg`));
        }
        return;
    }
    // Many files: one directory listing instead of a probe per position.
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { return; }
    for (const name of names) {
        const newId = name[32] === "_" ? renamed.get(name.slice(0, 32)) : undefined;
        if (newId) rename(path.join(dir, name), path.join(dir, newId + name.slice(32)));
    }
};
