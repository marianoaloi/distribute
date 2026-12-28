import { parseClassExpr } from "../mediaDb/classExpr";
import type { MediaClasses } from "../src/lib/classMatch";
import type { RemoteDbInfo, RemoteMediaType } from "../types/remote";
import { RemoteFailure } from "./errors";
import { storedToRelative } from "./idRemap";
import { hasTable } from "./sqlDb";
import type { SqlDb } from "./sqlDb";

// Read-only questions to a local copy of a server's index.db: which folder it
// indexes, its classes and .maloi groups, and the media behind a path or a
// query. The copy may come from an older CLI, so every table is optional.

export interface DbMedia {
    id: string;
    relPath: string;
    kind: string;
    mime: string;
    hasAudio: boolean;
    contentMd5: string | null;
}

const MEDIA_COLUMNS = "id, localPath, kind, mime, hasAudio, contentMd5";
const FRAMES_DIR = "/tmp/frames/";

// folder_meta.rootPath; an older CLI (absolute paths, no folder_meta) still
// shows the root in its thumbnails, "<root>/tmp/frames/<name>.jpg".
const serverRootOf = (db: SqlDb): string => {
    let root: unknown = hasTable(db, "folder_meta") ? db.prepare("SELECT value FROM folder_meta WHERE key = 'rootPath'").get()?.value : null;
    if (typeof root !== "string" || root === "") {
        const thumb = db.prepare("SELECT thumbPath FROM media WHERE thumbPath LIKE '/%/tmp/frames/%' LIMIT 1").get()?.thumbPath as string | undefined;
        root = thumb ? thumb.slice(0, thumb.indexOf(FRAMES_DIR)) : null;
    }
    const clean = typeof root === "string" ? root.replace(/(.)\/+$/, "$1") : "";
    if (clean === "") throw new RemoteFailure("db-open", "This database does not say which server folder it indexes.");
    if (!clean.startsWith("/") || clean === "/") {
        throw new RemoteFailure("db-open", "This is the index of a folder on this PC, not of a server. Pick a file named server_<host>_<folder>.db.");
    }
    return clean;
};

export const readDbInfo = (db: SqlDb, file: string): RemoteDbInfo => {
    if (!hasTable(db, "media")) throw new RemoteFailure("db-open", "This file is not an index database of the app.");
    const serverRoot = serverRootOf(db);
    const media = { image: 0, gif: 0, video: 0 };
    for (const r of db.prepare("SELECT kind, COUNT(*) AS n FROM media GROUP BY kind").all() as Array<{ kind: string; n: number }>) {
        if (r.kind === "image" || r.kind === "gif" || r.kind === "video") media[r.kind] = r.n;
    }
    const classNames = hasTable(db, "detection_class")
        ? (db.prepare("SELECT name FROM detection_class ORDER BY classId ASC").all() as Array<{ name: string }>).map(r => r.name) : [];
    const groups: RemoteDbInfo["groups"] = [];
    if (hasTable(db, "detection_group")) {
        for (const g of db.prepare("SELECT * FROM detection_group ORDER BY position ASC").all() as Array<{ name: string; expr?: string }>) {
            // A group whose class ids no longer fit the class list is not offered.
            const parsed = typeof g.expr === "string" ? parseClassExpr(g.expr, classNames.length) : null;
            if (parsed?.ok) groups.push({ name: g.name, expr: g.expr as string, ast: parsed.ast });
        }
    }
    return { path: file, serverRoot, media, classNames, groups };
};

const str = (v: unknown): string => (typeof v === "string" ? v : "");

const toMedia = (row: Record<string, unknown>, serverRoot: string): DbMedia | null => {
    const relPath = storedToRelative(str(row.localPath), serverRoot);
    if (relPath === null) return null;
    return {
        id: str(row.id), relPath, kind: str(row.kind), mime: str(row.mime), hasAudio: row.hasAudio === 1,
        contentMd5: str(row.contentMd5) || null,
    };
};

// The media stored under a path, relative (current format) or absolute (older CLI).
export const findMediaByPath = (db: SqlDb, serverRoot: string, relPath: string): DbMedia | null => {
    const paths = [relPath, `${serverRoot}/${relPath}`];
    const sql = (extra: string): string => `SELECT ${MEDIA_COLUMNS} FROM media WHERE localPath IN (?, ?)${extra} LIMIT 1`;
    let row: Record<string, unknown> | undefined;
    try {
        // The row AT the path first: a filed row only names the path it came from.
        row = db.prepare(sql(" AND futurePosition IS NULL")).get(...paths);
    } catch { /* an older server db has no futurePosition: every row is at its path */ }
    // A filed row (or an older db) is still findable by its origin path.
    row ??= db.prepare(sql("")).get(...paths);
    return row ? toMedia(row, serverRoot) : null;
};

export const mediaRowids = (db: SqlDb, mediaType: RemoteMediaType): number[] => {
    const rows = mediaType === "all"
        ? db.prepare("SELECT rowid AS r FROM media").all()
        : db.prepare("SELECT rowid AS r FROM media WHERE kind = ?").all(mediaType);
    return (rows as Array<{ r: number }>).map(x => x.r);
};

const marks = (n: number): string => Array(n).fill("?").join(",");

// The media of these rowids, in the order given.
export const mediaByRowids = (db: SqlDb, serverRoot: string, rowids: readonly number[]): DbMedia[] => {
    if (rowids.length === 0) return [];
    const rows = db.prepare(`SELECT rowid AS r, ${MEDIA_COLUMNS} FROM media WHERE rowid IN (${marks(rowids.length)})`).all(...rowids) as Array<Record<string, unknown>>;
    const byRowid = new Map(rows.map(r => [r.r as number, r]));
    const out: DbMedia[] = [];
    for (const id of rowids) {
        const row = byRowid.get(id);
        const media = row ? toMedia(row, serverRoot) : null;
        if (media) out.push(media);
    }
    return out;
};

// Classes and score ranges over every item (all frames) of each media, as
// MediaStore.getDetectionClassScoresByMedia gives them to the local filter.
export const classesByMedia = (db: SqlDb, mediaIds: readonly string[]): Map<string, MediaClasses> => {
    const out = new Map<string, MediaClasses>();
    if (mediaIds.length === 0 || !["media_item", "item_detection", "detection_class"].every(t => hasTable(db, t))) return out;
    const rows = db.prepare(`
        SELECT mi.mediaId AS mediaId, c.name AS className, MIN(d.score) AS minScore, MAX(d.score) AS maxScore
        FROM media_item mi
        JOIN item_detection d ON d.itemId = mi.itemId
        JOIN detection_class c ON c.classId = d.classId
        WHERE mi.mediaId IN (${marks(mediaIds.length)})
        GROUP BY mi.mediaId, c.name
    `).all(...mediaIds) as Array<{ mediaId: string; className: string; minScore: number; maxScore: number }>;
    for (const r of rows) {
        let m = out.get(r.mediaId);
        if (!m) { m = { classes: [], classScores: {} }; out.set(r.mediaId, m); }
        m.classes.push(r.className);
        m.classScores[r.className] = { min: r.minScore, max: r.maxScore };
    }
    return out;
};
