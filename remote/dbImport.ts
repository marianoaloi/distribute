import { RemoteFailure } from "./errors";
import { commonColumns, transformDetections, transformItems, transformMedia } from "./dbRows";
import type { DestMediaRow, Row, ServerMediaRow } from "./dbRows";
import { cacheNamesFor, newMediaId, storedToRelative } from "./idRemap";
import { hasTable, quoteIdent, tableColumns, userVersion } from "./sqlDb";
import type { SqlDb } from "./sqlDb";
import type { SelectedGroup } from "./reportSelect";
import type { VerifiedFile } from "./transfer";

// Merges the server index.db rows of the VERIFIED files into the
// destination's index.db, in one transaction (synchronous, on injected
// handles). The server DB comes from whatever CLI version wrote it: every
// table and column is optional, paths may be absolute and ids hashed from
// them, so ids are recomputed from the relative path and everything derived
// from them is remapped.

const FINGERPRINT_VERSION = 2;
const CLASS_CONFLICT_WARNING = "the destination folder uses a different object-class list; detections were not imported - run detection in the app";

export interface CacheJob {
    serverPath: string;
    oldId: string;
    newId: string;
    // Cache files of this media: name on the server, name in the destination.
    names: Array<{ server: string; local: string }>;
}

export interface ImportArgs {
    server: SqlDb | null;
    dest: SqlDb;
    ensureSchema(db: SqlDb): void;
    files: VerifiedFile[];
    serverRoot: string;
    destRoot: string;
    now(): number;
    localStat(rel: string): { size: number; mtimeMs: number };
    algorithm?: string;
    groups?: SelectedGroup[];
}

export interface ImportResult {
    mediaRows: number;
    itemRows: number;
    detectionRows: number;
    detectionsSkipped: boolean;
    groupsWritten: number;
    cacheJobs: CacheJob[];
    warnings: string[];
}

// Rows in an existing destination index must already be in the current
// format: ensureSchema would wipe the fingerprints of an older version.
const guardDest = (dest: SqlDb): void => {
    const rows = ["media", "items"].some(t => hasTable(dest, t) && dest.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get());
    if (!rows) return;
    let relative = false;
    if (hasTable(dest, "folder_meta")) relative = dest.prepare("SELECT value FROM folder_meta WHERE key = 'pathFormat'").get()?.value === "relative";
    if (userVersion(dest) !== FINGERPRINT_VERSION || !relative) {
        throw new RemoteFailure("dest-db-format", "Open the destination folder once in the app so its index is converted to the current format, then retry.");
    }
};

const param = (v: unknown): unknown => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);

class Gathered {
    media: Array<{ row: DestMediaRow; file: VerifiedFile; oldId: string }> = [];
    items: Row[] = [];
    links: Array<[string, string]> = [];
    idMap = new Map<string, string>();
    detections: Row[] = [];
    states: Row[] = [];
    cacheJobs: CacheJob[] = [];
    warnings: string[] = [];
}

class Importer {
    private readonly g = new Gathered();
    private readonly has: Record<string, boolean> = {};
    private itemsOk = false;

    constructor(private readonly a: ImportArgs) {
        const server = a.server;
        for (const t of ["media", "items", "media_item", "item_detection", "item_detection_state", "model_path",
            "detection_class", "detection_group", "detection_focus", "detection_unfocus"]) this.has[t] = !!server && hasTable(server, t);
        this.itemsOk = this.has.items && this.has.media_item && !!server && userVersion(server) === FINGERPRINT_VERSION;
        if (this.has.items && !this.itemsOk) this.g.warnings.push("The server index uses another fingerprint version: fingerprints will be rebuilt by Rebuild index.");
    }

    run(): ImportResult {
        const { a, g } = this;
        for (const file of a.files) this.gatherFile(file);
        const conflict = this.classConflict();
        const importDet = !conflict && g.detections.length + g.states.length > 0;
        if (conflict) g.warnings.push(CLASS_CONFLICT_WARNING);
        let detectionRows = 0;
        let groupsWritten = 0;
        let itemRows = 0;
        a.dest.transaction(() => {
            this.setMeta();
            this.writeMedia();
            itemRows = this.writeItems();
            if (importDet) detectionRows = this.writeDetections();
            groupsWritten = this.writePixelGroups();
        });
        return {
            mediaRows: g.media.length, itemRows, detectionRows, detectionsSkipped: conflict, groupsWritten,
            cacheJobs: g.cacheJobs, warnings: [...new Set(g.warnings)],
        };
    }

    private serverMedia(file: VerifiedFile): ServerMediaRow | null {
        const server = this.a.server;
        if (!server || !this.has.media) return null;
        for (const id of file.memberIds) {
            const row = server.prepare("SELECT * FROM media WHERE id = ?").get(id);
            if (row) return row as ServerMediaRow;
        }
        return (server.prepare("SELECT * FROM media WHERE localPath IN (?, ?) LIMIT 1").get(file.serverPath, file.relPath) as ServerMediaRow | undefined) ?? null;
    }

    private gatherFile(file: VerifiedFile): void {
        const srv = this.serverMedia(file);
        const t = transformMedia(srv, file, this.a.serverRoot);
        const local = this.a.localStat(file.relPath);
        const row = { ...t.row, size: local.size, mtimeMs: local.mtimeMs };
        this.g.media.push({ row, file, oldId: t.oldId });
        this.g.warnings.push(...t.warnings);
        if (srv && this.itemsOk) this.gatherItems(t.oldId, t.newId, file, srv);
    }

    private gatherItems(oldId: string, newId: string, file: VerifiedFile, srv: ServerMediaRow): void {
        const server = this.a.server as SqlDb;
        const links = (server.prepare("SELECT itemId FROM media_item WHERE mediaId = ?").all(oldId) as Array<{ itemId: string }>).map(r => r.itemId);
        const rows = links.map(id => server.prepare("SELECT * FROM items WHERE id = ?").get(id)).filter(Boolean) as Array<Row & { id: string }>;
        const t = transformItems(oldId, newId, rows, links);
        if (t.skippedIds.length > 0) this.g.warnings.push("An item with an unrecognised id format was skipped.");
        this.g.items.push(...t.items);
        this.g.links.push(...t.links);
        for (const [o, n] of t.idMap) this.g.idMap.set(o, n);
        for (const oldItem of t.idMap.keys()) {
            if (this.has.item_detection) this.g.detections.push(...(server.prepare("SELECT * FROM item_detection WHERE itemId = ?").all(oldItem) as Row[]));
            if (this.has.item_detection_state) this.g.states.push(...(server.prepare("SELECT * FROM item_detection_state WHERE itemId = ?").all(oldItem) as Row[]));
        }
        this.addCacheJob(file, oldId, newId, t, srv);
    }

    private addCacheJob(file: VerifiedFile, oldId: string, newId: string, t: ReturnType<typeof transformItems>, srv: ServerMediaRow): void {
        const thumbRel = storedToRelative(typeof srv.thumbPath === "string" ? srv.thumbPath : null, this.a.serverRoot);
        const thumbBase = thumbRel && thumbRel.startsWith("tmp/frames/") ? thumbRel.slice("tmp/frames/".length) : null;
        const own = thumbBase && thumbBase.startsWith(`${oldId}_`) && !thumbBase.includes("/") ? thumbBase : null;
        const itemIds = t.items.map(it => ({ id: String(it.id), framePosition: typeof it.framePosition === "string" ? it.framePosition : "" }));
        const oldItemIds = [...t.idMap.keys()].map((o, i) => ({ id: o, framePosition: itemIds[i]?.framePosition ?? "" }));
        const names = cacheNamesFor(oldItemIds, own).filter(n => n.startsWith(`${oldId}_`) || n === `${oldId}.jpg`);
        if (names.length === 0) return;
        this.g.cacheJobs.push({
            serverPath: file.serverPath, oldId, newId,
            names: names.map(n => ({ server: n, local: `${newId}${n.slice(oldId.length)}` })),
        });
    }

    // Detections only make sense under the class list they were made with.
    private classConflict(): boolean {
        const dest = this.a.dest;
        const destClasses = new Map((dest.prepare("SELECT classId, name FROM detection_class").all() as Array<{ classId: number; name: string }>).map(c => [c.classId, c.name]));
        if (destClasses.size === 0) return false;
        const used = new Set(this.g.detections.map(d => d.classId as number));
        const server = this.a.server;
        const serverNames = new Map<number, string>();
        if (server && this.has.detection_class) {
            for (const c of server.prepare("SELECT classId, name FROM detection_class").all() as Array<{ classId: number; name: string }>) serverNames.set(c.classId, c.name);
        }
        for (const id of used) {
            const mine = destClasses.get(id);
            if (mine === undefined || (serverNames.has(id) && serverNames.get(id) !== mine)) return true;
        }
        return false;
    }

    private setMeta(): void {
        const meta = this.a.dest.prepare("INSERT INTO folder_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING");
        meta.run("rootPath", this.a.destRoot);
        meta.run("pathFormat", "relative");
    }

    private writeMedia(): void {
        const del = this.a.dest.prepare("DELETE FROM media WHERE localPath = ? AND id <> ?");
        const upsert = this.a.dest.prepare(`
            INSERT INTO media (id, localPath, filename, mime, kind, size, mtimeMs, contentMd5, hasAudio, thumbPath, updatedAt)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET localPath = excluded.localPath, filename = excluded.filename, mime = excluded.mime,
                kind = excluded.kind, size = excluded.size, mtimeMs = excluded.mtimeMs, contentMd5 = excluded.contentMd5,
                hasAudio = excluded.hasAudio, thumbPath = excluded.thumbPath, updatedAt = excluded.updatedAt`);
        const now = this.a.now();
        for (const { row: r } of this.g.media) {
            del.run(r.localPath, r.id);
            upsert.run(r.id, r.localPath, r.filename, r.mime, r.kind, r.size, r.mtimeMs, r.contentMd5, r.hasAudio, r.thumbPath, now);
        }
    }

    private insertRows(table: string, rows: Row[], verb: string): number {
        if (rows.length === 0) return 0;
        const cols = commonColumns(tableColumns(this.a.server as SqlDb, table), tableColumns(this.a.dest, table));
        const stmt = this.a.dest.prepare(`INSERT OR ${verb} INTO ${table} (${cols.map(quoteIdent).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`);
        for (const r of rows) stmt.run(...cols.map(c => param(r[c])));
        return rows.length;
    }

    private writeItems(): number {
        if (this.g.items.length === 0) return 0;
        const n = this.insertRows("items", this.g.items, "REPLACE");
        const link = this.a.dest.prepare("INSERT OR IGNORE INTO media_item (mediaId, itemId) VALUES (?, ?)");
        for (const [m, i] of this.g.links) link.run(m, i);
        return n;
    }

    private modelMap(): Map<number, number> {
        const map = new Map<number, number>();
        if (!this.has.model_path) return map;
        const { server, dest } = { server: this.a.server as SqlDb, dest: this.a.dest };
        const used = new Set([...this.g.detections, ...this.g.states].map(r => r.modelPathId).filter((v): v is number => typeof v === "number"));
        for (const id of used) {
            const src = server.prepare("SELECT path FROM model_path WHERE id = ?").get(id) as { path: string } | undefined;
            if (!src) continue;
            dest.prepare("INSERT OR IGNORE INTO model_path (path, updatedAt) VALUES (?, ?)").run(src.path, this.a.now());
            map.set(id, (dest.prepare("SELECT id FROM model_path WHERE path = ?").get(src.path) as { id: number }).id);
        }
        return map;
    }

    private copyIfEmpty(table: string): void {
        if (!this.has[table] || this.a.dest.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get()) return;
        this.insertRows(table, this.a.server!.prepare(`SELECT * FROM ${table}`).all() as Row[], "IGNORE");
    }

    private writeDetections(): number {
        const dest = this.a.dest;
        const destEmpty = !dest.prepare("SELECT 1 FROM detection_class LIMIT 1").get();
        if (destEmpty && this.has.detection_class) {
            this.insertRows("detection_class", this.a.server!.prepare("SELECT * FROM detection_class").all() as Row[], "IGNORE");
            for (const t of ["detection_group", "detection_focus", "detection_unfocus"]) this.copyIfEmpty(t);
        }
        const map = this.modelMap();
        const dets = transformDetections(this.g.detections, this.g.idMap, map);
        const states = transformDetections(this.g.states, this.g.idMap, map);
        const del = dest.prepare("DELETE FROM item_detection WHERE itemId = ?");
        for (const id of new Set(this.g.idMap.values())) del.run(id);
        const n = this.insertRows("item_detection", dets, "IGNORE");
        this.insertRows("item_detection_state", states, "REPLACE");
        return n;
    }

    // The pixel duplicates view reads the persisted items_duplicated; only
    // the groups of this run are rewritten, never the whole table.
    private writePixelGroups(): number {
        const { dest, algorithm, groups } = this.a;
        if (algorithm !== "pixel" || !groups) return 0;
        const exists = dest.prepare("SELECT 1 FROM media WHERE id = ?");
        const del = dest.prepare("DELETE FROM items_duplicated WHERE groupId = ?");
        const ins = dest.prepare("INSERT OR IGNORE INTO items_duplicated (groupId, mediaId, createdAt) VALUES (?, ?, ?)");
        const now = this.a.now();
        let written = 0;
        for (const g of groups) {
            const ids = g.memberRels.filter((r): r is string => r !== null).map(newMediaId).filter(id => exists.get(id));
            if (new Set(ids).size < 2) continue;
            del.run(g.groupId);
            for (const id of new Set(ids)) ins.run(g.groupId, id, now);
            written++;
        }
        return written;
    }
}

export const importIntoDest = (args: ImportArgs): ImportResult => {
    guardDest(args.dest);
    args.ensureSchema(args.dest);
    return new Importer(args).run();
};
