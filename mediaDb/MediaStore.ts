import * as HashStore from "../compareImg/HashStore";
import fs from "fs";
import path from "path";

import type { MediaRow, UpsertMediaInput, MediaMissingMd5Row, MediaAwaitingSortRow, DetectionBox, DetectionRow, DetectMediaRef, ItemDetectionState } from "../types/domain";
import { getCacheDir, mediaIdFor } from "../thumbnails/cache";
import { fromStoredPath, toStoredPath } from "../DirectorioCache";
import { parseClassExpr, type ClassExpr } from "./classExpr";
import { resolveStoredPaths } from "./relativePaths";

export const ensureReady = (): void => HashStore.ensureReady();

const MEDIA_COLUMNS = ["localPath", "filename", "mime", "kind", "size", "mtimeMs", "contentMd5", "hasAudio", "thumbPath", "updatedAt"] as const;

const MEDIA_SELECT_COLUMNS = "id, localPath, contentMd5, size, mtimeMs, hasAudio, thumbPath , mime, kind, futurePosition";

// Callers (util.js's transformDataStreaming) re-upsert every media row on
// every folder load without knowing the backfilled contentMd5, so a plain
// `contentMd5 = excluded.contentMd5` would null out an already-hashed file
// on its very next load - undoing the backfill and making it re-hash every
// file, every open, forever. Only clear it when the file actually changed
// under the same path (size or mtime differs); otherwise keep whatever is
// already stored, and still let an explicit non-null value through so
// setContentMd5 callers (the backfill itself) aren't second-guessed.
export const upsertMedia = (row: UpsertMediaInput): void => {
    const db = HashStore.getDb();
    const columns = ["id", ...MEDIA_COLUMNS];
    const assignments = MEDIA_COLUMNS.map((c) => {
        if (c !== "contentMd5") return `${c} = excluded.${c}`;
        return `contentMd5 = CASE
            WHEN excluded.contentMd5 IS NOT NULL THEN excluded.contentMd5
            WHEN media.size <> excluded.size OR media.mtimeMs <> excluded.mtimeMs THEN NULL
            ELSE media.contentMd5
        END`;
    }).join(", ");
    const stmt = db.prepare(`
        INSERT INTO media (${columns.join(", ")}) VALUES (${columns.map((c) => `@${c}`).join(", ")})
        ON CONFLICT(id) DO UPDATE SET ${assignments}
    `);
    stmt.run({
        mime: null,
        contentMd5: null,
        updatedAt: Date.now(),
        ...row,
        localPath: toStoredPath(row.localPath),
        thumbPath: row.thumbPath ? toStoredPath(row.thumbPath) : null,
        hasAudio: row.hasAudio ? 1 : 0,
    });
};

export const setContentMd5 = (id: string, contentMd5: string): void => {
    const db = HashStore.getDb();
    db.prepare("UPDATE media SET contentMd5 = ?, updatedAt = ? WHERE id = ?").run(contentMd5, Date.now(), id);
};

export const setThumbPath = (id: string, thumbPath: string): void => {
    const db = HashStore.getDb();
    db.prepare("UPDATE media SET thumbPath = ?, updatedAt = ? WHERE id = ?").run(toStoredPath(thumbPath), Date.now(), id);
};

// Records where a media ended up after a successful move, or clears it back to
// null when that move is undone. Deliberately NOT part of MEDIA_COLUMNS above:
// transformDataStreaming re-upserts every row on every folder load without
// knowing this value, so an `ON CONFLICT ... futurePosition = excluded.x`
// assignment would wipe it on the very next open - the same trap the
// contentMd5 CASE exists to avoid.
export const setFuturePosition = (id: string, futurePosition: string | null, moveBatchId: string | null): void => {
    const db = HashStore.getDb();
    db.prepare("UPDATE media SET futurePosition = ?, movedAt = ?, moveBatchId = ?, updatedAt = ? WHERE id = ?")
        .run(futurePosition ? toStoredPath(futurePosition) : null, futurePosition ? Date.now() : null, futurePosition ? moveBatchId : null, Date.now(), id);
};

// Makes newLocalPath the file's home: used after organize/sortMediaByKind.ts
// moves a filed media, so the invariant "futurePosition IS NULL -> the file is
// at localPath" holds again. media.id is mediaIdFor(localPath) (util.ts), so the id
// changes with the path - otherwise the next folder load would compute a new
// id for this file and collide with this row on the UNIQUE localPath index.
// media_item and items_duplicated hold media ids too and are re-keyed in the
// same transaction; `items` is not (an item id is a content key, and the
// thumbnail cache is just re-made for the new path). Returns the new id, or
// null when a stale row already holds that id/path - the caller logs and moves on.
export const relocateMedia = (id: string, newLocalPath: string): string | null => {
    const db = HashStore.getDb();
    const newId = mediaIdFor(newLocalPath);
    const storedPath = toStoredPath(newLocalPath);
    const relocate = db.transaction(() => {
        const taken = db.prepare("SELECT 1 FROM media WHERE (id = ? OR localPath = ?) AND id <> ?").get(newId, storedPath, id);
        if (taken) return null;
        db.prepare(`UPDATE media SET id = ?, localPath = ?, filename = ?, futurePosition = NULL, movedAt = NULL, moveBatchId = NULL, updatedAt = ?
                    WHERE id = ?`).run(newId, storedPath, path.basename(newLocalPath), Date.now(), id);
        db.prepare("UPDATE media_item SET mediaId = ? WHERE mediaId = ?").run(newId, id);
        db.prepare("UPDATE items_duplicated SET mediaId = ? WHERE mediaId = ?").run(newId, id);
        return newId;
    });
    return relocate();
};

// Every media that has been filed into a destination folder and is still
// there, for organize/sortMediaByKind.ts to send back into per-kind folders.
// Deliberately its own narrow row shape rather than widening the shared
// MediaRow: this is the only caller that needs filename and hasAudio together,
// and MediaRow is selected on much hotter paths.
export const findMediaWithFuturePosition = (): MediaAwaitingSortRow[] => {
    const db = HashStore.getDb();
    return db.prepare(`
        SELECT id, localPath, filename, kind, hasAudio, futurePosition
        FROM media
        WHERE futurePosition IS NOT NULL
    `).all().map((row) => resolveStoredPaths(row as MediaAwaitingSortRow));
};

// SQLite's default SQLITE_MAX_VARIABLE_NUMBER is 999, so ids are looked up in
// chunks. The only string interpolation is the placeholder list, built purely
// from chunk.length - every id value itself is bound, never concatenated.
const ID_CHUNK = 400;

export const findMediaByIds = (ids: string[]): Map<string, MediaRow> => {
    const db = HashStore.getDb();
    const result = new Map<string, MediaRow>();
    for (let i = 0; i < ids.length; i += ID_CHUNK) {
        const chunk = ids.slice(i, i + ID_CHUNK);
        if (chunk.length === 0) continue;
        const placeholders = chunk.map(() => "?").join(",");
        const rows = db.prepare(
            `SELECT ${MEDIA_SELECT_COLUMNS} FROM media WHERE id IN (${placeholders})`
        ).all(...chunk) as MediaRow[];
        for (const row of rows) result.set(row.id, resolveStoredPaths(row));
    }
    return result;
};

// Which of these items were already detected by THIS model against THIS
// configured class list (their item_detection_state says so) - including
// items the model found nothing in. Another model or class list, or a state
// row from before that was recorded, counts as not done. Keyed by ITEM id
// (an image's item id is its media id; a video/GIF frame's is
// "<mediaId>_<position>"). Chunked IN lookups instead of loading the table.
export const findDetectedItemIds = (itemIds: string[], modelPathId: number, classList: string): Set<string> => {
    const db = HashStore.getDb();
    const done = new Set<string>();
    const sql = (n: number): string => `
        SELECT itemId FROM item_detection_state
        WHERE modelPathId = ? AND classList = ? AND itemId IN (${new Array(n).fill("?").join(",")})`;
    // Full-size chunks share one prepared statement; only the tail differs.
    const fullChunk = itemIds.length >= ID_CHUNK ? db.prepare(sql(ID_CHUNK)) : null;
    for (let i = 0; i < itemIds.length; i += ID_CHUNK) {
        const chunk = itemIds.slice(i, i + ID_CHUNK);
        if (chunk.length === 0) continue;
        const stmt = chunk.length === ID_CHUNK && fullChunk ? fullChunk : db.prepare(sql(chunk.length));
        const rows = stmt.all(modelPathId, classList, ...chunk) as Array<{ itemId: string }>;
        for (const row of rows) done.add(row.itemId);
    }
    return done;
};

// Which of these items have at least one stored box carrying a class name.
// This is the backend twin of the renderer's "has class" (classFilter's
// hasClass over getDetectionClassesByMedia): a box whose classId has no
// detection_class name is not shown as a class, so it must not count here
// either, or the retry button and this check would disagree about which media
// are "without class". Chunked like findDetectedItemIds.
export const findItemIdsWithDetections = (itemIds: string[]): Set<string> => {
    const db = HashStore.getDb();
    const found = new Set<string>();
    for (let i = 0; i < itemIds.length; i += ID_CHUNK) {
        const chunk = itemIds.slice(i, i + ID_CHUNK);
        if (chunk.length === 0) continue;
        const rows = db.prepare(`
            SELECT DISTINCT item_detection.itemId AS itemId FROM item_detection
            JOIN detection_class ON detection_class.classId = item_detection.classId
            WHERE detection_class.name IS NOT NULL
              AND item_detection.itemId IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as Array<{ itemId: string }>;
        for (const row of rows) found.add(row.itemId);
    }
    return found;
};

// The configured class list as stored in item_detection_state.classList.
export const classListKey = (classNames: string[]): string => classNames.join(",");

export const findAllMediaThatExists = (): MediaRow[] => {
    const db = HashStore.getDb();
    return (db.prepare(`SELECT ${MEDIA_SELECT_COLUMNS} FROM media`).all() as MediaRow[])
        .map(row => resolveStoredPaths(row))
        .filter(row => fs.existsSync(row.localPath));
};

export const findAllItemsExists = (): DetectMediaRef[] => {
    const db = HashStore.getDb();
    return db.prepare(`select
                    m.id as idMedia,
                    i.id  as idItem ,
	                i.framePosition,
                    ${MEDIA_SELECT_COLUMNS
                        .split(",")
                        .map(c => c.trim())
                        .filter(c => c !== "id")
                        .map(c => `m.${c} as ${c}`).join(", ")}
                from
                    media m
                left join media_item mi on
                    m.id = mi.mediaId
                left join items i on
                    i.id = mi.itemId`)
                    .all()
            .map((row : any) => {
                return { 
                    id: row.idMedia, 
                    itemId: row.idItem,
                    media: row.kind === "image" ? fromStoredPath(row.localPath) : path.join(getCacheDir(),`${row.idItem}.jpg`), 
                    mime: row.mime,
                    kind: row.kind,
                    contentMd5: row.contentMd5,
                    framePosition: row.framePosition
                } as DetectMediaRef;
            })
        .filter(row => fs.existsSync(row.media));
}

export const findAllDetectionExists = (): Map<string, ItemDetectionState[]> => {
    const db = HashStore.getDb();
    const rows = db.prepare(`
        select id.itemId , id.classId, dc.name as classname, id.score, id.x, id.y, id.w, id.h
        from item_detection id 
        join detection_class dc on id.classId = dc.classId 
        `).all() as ItemDetectionState[];

    return rows.reduce((map, row) => {
        if (!map.has(row.itemId)) map.set(row.itemId, []);
        map.get(row.itemId)!.push(row);
        return map;
    }, new Map<string, ItemDetectionState[]>());
};

// Keyset-paginated by rowid: rows that fail to hash (e.g. moved away) stay
// NULL, so a plain LIMIT would return them first forever and starve every row
// behind them. afterRowid is the last row of the previous batch.
export const mediaMissingContentMd5 = (limit: number, afterRowid = 0): MediaMissingMd5Row[] => {
    const db = HashStore.getDb();
    return (db.prepare("SELECT rowid, id, localPath, kind FROM media WHERE contentMd5 IS NULL AND rowid > ? ORDER BY rowid LIMIT ?").all(afterRowid, limit) as MediaMissingMd5Row[])
        .map(row => resolveStoredPaths(row));
};

// Upfront total for backfillContentMd5's progress reporting - mediaMissingContentMd5
// only ever returns one page at a time, so the running hash pass needs this
// separately to know how much work is ahead of it.
export const countMediaMissingContentMd5 = (): number => {
    const db = HashStore.getDb();
    const row = db.prepare("SELECT COUNT(*) as c FROM media WHERE contentMd5 IS NULL").get() as { c: number };
    return row.c;
};

// The folder's UI settings as one JSON row of folder_meta (see folderSettings.ts).
const FOLDER_SETTINGS_KEY = "uiSettings";

export const getFolderSettings = (): string | null =>
    (HashStore.getDb().prepare("SELECT value FROM folder_meta WHERE key = ?").get(FOLDER_SETTINGS_KEY) as { value: string | null } | undefined)?.value ?? null;

export const saveFolderSettings = (json: string): void => {
    HashStore.getDb()
        .prepare("INSERT INTO folder_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(FOLDER_SETTINGS_KEY, json);
};

export const getDetectionClasses = (): string[] => {
    const db = HashStore.getDb();
    return (db.prepare("SELECT name FROM detection_class ORDER BY classId ASC").all() as Array<{ name: string }>).map((r) => r.name);
};

export const saveDetectionClasses = (names: string[]): void => {
    const db = HashStore.getDb();
    const del = db.prepare("DELETE FROM detection_class");
    const insert = db.prepare("INSERT INTO detection_class (classId, name, updatedAt) VALUES (?, ?, ?)");
    const run = db.transaction((list: string[]) => {
        del.run();
        const now = Date.now();
        list.forEach((name, classId) => insert.run(classId, name, now));
    });
    run(names);
};

// expr is the canonical text (formatClassExpr(ast)); only it is stored, and
// ast is rebuilt on read so the two can never disagree.
export interface DetectionGroup {
    name: string;
    expr: string;
    ast: ClassExpr;
}

export const getDetectionGroups = (): DetectionGroup[] => {
    const db = HashStore.getDb();
    const rows = db.prepare("SELECT name, expr FROM detection_group ORDER BY position ASC").all() as Array<{ name: string; expr: string }>;
    const groups: DetectionGroup[] = [];
    for (const r of rows) {
        // Infinity: the class list may have shrunk since the group was saved;
        // the renderer simply matches nothing for an unknown id.
        const parsed = parseClassExpr(r.expr, Infinity);
        if (parsed.ok) groups.push({ name: r.name, expr: r.expr, ast: parsed.ast });
        else console.warn(`[detection_group] skipping "${r.name}": ${parsed.error}`);
    }
    return groups;
};

// Replaces all saved groups (an empty list clears them).
export const saveDetectionGroups = (groups: DetectionGroup[]): void => {
    const db = HashStore.getDb();
    const del = db.prepare("DELETE FROM detection_group");
    const insert = db.prepare("INSERT INTO detection_group (position, name, expr) VALUES (?, ?, ?)");
    const run = db.transaction((list: DetectionGroup[]) => {
        del.run();
        list.forEach((g, position) => insert.run(position, g.name, g.expr));
    });
    run(groups);
};

// The .maloi class-id list tables (mediaSchema.ts). Only these fixed names
// are ever interpolated into the SQL.
type ClassIdTable = "detection_focus" | "detection_unfocus";

// Class ids may point past a class list that has since shrunk; the renderer
// simply finds no name for them.
const getClassIds = (table: ClassIdTable): number[] => {
    const db = HashStore.getDb();
    return (db.prepare(`SELECT classId FROM ${table} ORDER BY position ASC`).all() as Array<{ classId: number }>).map((r) => r.classId);
};

// Replaces the saved list (an empty list clears it).
const saveClassIds = (table: ClassIdTable, classIds: number[]): void => {
    const db = HashStore.getDb();
    const del = db.prepare(`DELETE FROM ${table}`);
    const insert = db.prepare(`INSERT INTO ${table} (position, classId) VALUES (?, ?)`);
    const run = db.transaction((list: number[]) => {
        del.run();
        list.forEach((classId, position) => insert.run(position, classId));
    });
    run(classIds);
};

export const getDetectionFocus = (): number[] => getClassIds("detection_focus");
export const saveDetectionFocus = (classIds: number[]): void => saveClassIds("detection_focus", classIds);
export const getDetectionUnfocus = (): number[] => getClassIds("detection_unfocus");
export const saveDetectionUnfocus = (classIds: number[]): void => saveClassIds("detection_unfocus", classIds);

// Mirrors setDetectionState above, one level down: records the class names
// found on THIS item (not the whole media) - see mediaSchema.js's
// item_detection_state table - plus, when given, the model and configured
// class list it was detected with (findDetectedItemIds' done-check).
export const setItemDetectionState = (itemId: string, classesSnapshot: string, detectedWith?: { modelPathId: number; classList: string }): void => {
    const db = HashStore.getDb();
    db.prepare(`
        INSERT INTO item_detection_state (itemId, detectionClasses, detectionAt, modelPathId, classList)
        VALUES (@itemId, @classesSnapshot, @detectedAt, @modelPathId, @classList)
        ON CONFLICT(itemId) DO UPDATE SET detectionClasses = excluded.detectionClasses, detectionAt = excluded.detectionAt,
            modelPathId = excluded.modelPathId, classList = excluded.classList
    `).run({ itemId, classesSnapshot, detectedAt: Date.now(), modelPathId: detectedWith?.modelPathId ?? null, classList: detectedWith?.classList ?? null });
};




// Upserts the row for this model path (one row per distinct path ever
// chosen - see mediaSchema.js's model_path table) and returns its id, so
// item_detection can reference *which* model produced a result without
// repeating the path text on every row.
export const getOrCreateModelPath = (path: string): number => {
    const db = HashStore.getDb();
    const row = db.prepare(`
        INSERT INTO model_path (path, updatedAt) VALUES (@path, @updatedAt)
        ON CONFLICT(path) DO UPDATE SET updatedAt = excluded.updatedAt
        RETURNING id
    `).get({ path, updatedAt: Date.now() }) as { id: number };
    return row.id;
};

// Detection now runs per item (an image's 1 item, or a video/GIF's up to 4
// frame items - see app.js's detectObjects), not per media - className is
// intentionally not stored, it's joined from detection_class at read time.
export const replaceItemDetections = (itemId: string, boxes: DetectionBox[], modelPathId: number | null): void => {
    const db = HashStore.getDb();
    const del = db.prepare("DELETE FROM item_detection WHERE itemId = ?");
    const insert = db.prepare(`
        INSERT INTO item_detection (itemId, classId, score, x, y, w, h, modelPathId, detectedAt)
        VALUES (@itemId, @classId, @score, @x, @y, @w, @h, @modelPathId, @detectedAt)
    `);
    const run = db.transaction((list: DetectionBox[]) => {
        del.run(itemId);
        const detectedAt = Date.now();
        list.forEach((box) => insert.run({
            itemId,
            classId: box.classId,
            score: box.score,
            x: box.x,
            y: box.y,
            w: box.w,
            h: box.h,
            modelPathId: modelPathId ?? null,
            detectedAt,
        }));
    });
    run(boxes || []);
};

const ITEM_DETECTION_SELECT = `
    SELECT item_detection.classId AS classId, detection_class.name AS className,
           item_detection.score AS score, item_detection.x AS x, item_detection.y AS y,
           item_detection.w AS w, item_detection.h AS h, model_path.path AS modelPath
    FROM item_detection
    LEFT JOIN detection_class ON detection_class.classId = item_detection.classId
    LEFT JOIN model_path ON model_path.id = item_detection.modelPathId
    WHERE item_detection.itemId = ?
`;

// Prepared once per connection: the detection pass replays stored boxes
// through this for every already-done item of a media it redoes.
let itemDetectionStmt: { db: unknown; stmt: { all(...args: unknown[]): unknown[] } } | null = null;
export const getItemDetections = (itemId: string): DetectionRow[] => {
    const db = HashStore.getDb();
    if (!itemDetectionStmt || itemDetectionStmt.db !== db) itemDetectionStmt = { db, stmt: db.prepare(ITEM_DETECTION_SELECT) };
    return itemDetectionStmt.stmt.all(itemId) as DetectionRow[];
};

export interface DetectionRowWithMediaId extends DetectionRow {
    mediaId: string;
}

// Boxes for on-screen overlay: only the single "display item" per media (the
// sole item for an image, the end10s frame item for a video/GIF - the one
// whose pixels the grid actually shows as the thumbnail), so x/y/w/h stay
// spatially valid against the displayed image. items.framePosition is '' for
// an image's item and 'end10s' for that one video/GIF frame - mutually
// exclusive per media, so this single WHERE picks exactly one item per media
// with no extra grouping needed. Ordered by mediaId so app.js can group with
// a single linear scan.
export const getAllDisplayDetections = (): DetectionRowWithMediaId[] => {
    const db = HashStore.getDb();
    return db.prepare(`
        SELECT media_item.mediaId AS mediaId, item_detection.classId AS classId,
               detection_class.name AS className, item_detection.score AS score,
               item_detection.x AS x, item_detection.y AS y, item_detection.w AS w, item_detection.h AS h,
               model_path.path AS modelPath
        FROM media_item
        JOIN items ON items.id = media_item.itemId
        JOIN item_detection ON item_detection.itemId = items.id
        LEFT JOIN detection_class ON detection_class.classId = item_detection.classId
        LEFT JOIN model_path ON model_path.id = item_detection.modelPathId
        WHERE items.framePosition IN ('', 'end10s')
        ORDER BY media_item.mediaId
    `).all() as DetectionRowWithMediaId[];
};

export interface FrameDetectionRow extends DetectionRowWithMediaId {
    framePosition: string;
}

// Every video/GIF frame item's boxes (not just the display one above), for the
// zoom modal's frames panel - each frame tile overlays the boxes detected on
// that exact frame, so x/y/w/h are spatially valid against it.
export const getFrameDetectionsForMedias = (mediaIds: string[]): FrameDetectionRow[] => {
    if (mediaIds.length === 0) return [];
    const db = HashStore.getDb();
    return db.prepare(`
        SELECT media_item.mediaId AS mediaId, items.framePosition AS framePosition,
               item_detection.classId AS classId, detection_class.name AS className,
               item_detection.score AS score,
               item_detection.x AS x, item_detection.y AS y, item_detection.w AS w, item_detection.h AS h,
               model_path.path AS modelPath
        FROM media_item
        JOIN items ON items.id = media_item.itemId
        JOIN item_detection ON item_detection.itemId = items.id
        LEFT JOIN detection_class ON detection_class.classId = item_detection.classId
        LEFT JOIN model_path ON model_path.id = item_detection.modelPathId
        WHERE items.framePosition != '' AND media_item.mediaId IN (${mediaIds.map(() => "?").join(",")})
    `).all(...mediaIds) as FrameDetectionRow[];
};

// Filtering (classFilter.tsx/gridImg.tsx) only needs "does this media contain
// class X anywhere", so - unlike the display boxes above - it uses the union
// of classes across EVERY item linked to a media (all 4 frames for a video/
// GIF, not just the thumbnail one). DISTINCT collapses the same class
// detected in multiple frames/boxes into one entry per media.
export const getDetectionClassesByMedia = (): Array<{ mediaId: string; className: string }> => {
    const db = HashStore.getDb();
    return db.prepare(`
        SELECT DISTINCT media_item.mediaId AS mediaId, detection_class.name AS className
        FROM media_item
        JOIN item_detection ON item_detection.itemId = media_item.itemId
        LEFT JOIN detection_class ON detection_class.classId = item_detection.classId
        WHERE detection_class.name IS NOT NULL
    `).all() as Array<{ mediaId: string; className: string }>;
};

// Same union-across-items semantics as getDetectionClassesByMedia, plus the
// lowest/highest detection score per (media, class) for the classFilter's
// per-term score threshold ("at least one detection of X with score >= t").
export const getDetectionClassScoresByMedia = (): Array<{ mediaId: string; className: string; minScore: number; maxScore: number }> => {
    const db = HashStore.getDb();
    return db.prepare(`
        SELECT media_item.mediaId AS mediaId, detection_class.name AS className,
               MIN(item_detection.score) AS minScore, MAX(item_detection.score) AS maxScore
        FROM media_item
        JOIN item_detection ON item_detection.itemId = media_item.itemId
        LEFT JOIN detection_class ON detection_class.classId = item_detection.classId
        WHERE detection_class.name IS NOT NULL
        GROUP BY media_item.mediaId, detection_class.name
    `).all() as Array<{ mediaId: string; className: string; minScore: number; maxScore: number }>;
};
