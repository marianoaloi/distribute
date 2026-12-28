import { RemoteFailure } from "./errors";
import { commonColumns, transformDetections, transformItems, transformMedia } from "./dbRows";
import type { DestMediaRow, Row, ServerMediaRow } from "./dbRows";
import { decidePlacement, idAtPath, mediaColumns } from "./contentIdentity";
import type { LocalFiles, MediaColumns } from "./contentIdentity";
import { cacheNamesFor, storedToRelative } from "./idRemap";
import { hasTable, quoteIdent, tableColumns, userVersion } from "./sqlDb";
import type { SqlDb } from "./sqlDb";
import type { SelectedGroup } from "./reportSelect";
import type { VerifiedFile } from "./transfer";

// Merges the server index.db rows of the VERIFIED files into the
// destination's index.db, in one transaction (synchronous, on injected
// handles). The server DB comes from whatever CLI version wrote it: every
// table and column is optional, paths may be absolute and ids hashed from
// them (or from the content), so the destination id is the MD5 of the
// verified bytes and everything derived from the old id is remapped.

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
    local: LocalFiles;
    algorithm?: string;
    groups?: SelectedGroup[];
}

// Where the verified copy of a file ended up.
export interface Placement {
    serverPath: string;
    relPath: string;
    // "kept": at relPath, indexed. "duplicate": the content was already in the
    // destination; the fetched copy went to movedTo (null: the move failed and
    // the copy still lies unindexed at relPath).
    kind: "kept" | "duplicate";
    id: string;
    movedTo: string | null;
}

export interface ImportResult {
    mediaRows: number;
    itemRows: number;
    detectionRows: number;
    detectionsSkipped: boolean;
    groupsWritten: number;
    cacheJobs: CacheJob[];
    // One per file with a media row decision; the runner deletes a server
    // original only when its copy is confirmed where this says it is.
    placements?: Placement[];
    warnings: string[];
}

// Rows in an existing destination index must already be in the current
// format: ensureSchema would wipe the fingerprints of an older version.
const guardDest = (dest: SqlDb): void => {
    const rows = ["media", "items"].some(t => hasTable(dest, t) && dest.prepare(`SELECT 1 FROM ${t} LIMIT 1`).get());
    if (!rows) return;
    const meta = (key: string): unknown => (hasTable(dest, "folder_meta") ? dest.prepare("SELECT value FROM folder_meta WHERE key = ?").get(key)?.value : null);
    if (userVersion(dest) !== FINGERPRINT_VERSION || meta("pathFormat") !== "relative" || meta("idFormat") !== "content") {
        throw new RemoteFailure("dest-db-format", "Open the destination folder once in the app so its index is converted to the current format, then retry.");
    }
};

const param = (v: unknown): unknown => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);

// What one verified file brings from the server database.
interface Bundle {
    file: VerifiedFile;
    row: DestMediaRow;
    oldId: string;
    items: Row[];
    links: Array<[string, string]>;
    idMap: Map<string, string>;
    detections: Row[];
    states: Row[];
    job: CacheJob | null;
}

class Gathered {
    bundles: Bundle[] = [];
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
    private cols: MediaColumns = { futurePosition: false, pathMd5: false, moveColumns: false };
    private readonly placements: Placement[] = [];
    // rel path -> media id for every file of this run (a duplicate maps to the row that stays).
    private readonly placed = new Map<string, string>();
    private readonly renamed = new Map<string, string>();
    private readonly rekeyed = new Set<string>();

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
        let conflict = false;
        let detectionRows = 0;
        let groupsWritten = 0;
        let itemRows = 0;
        a.dest.transaction(() => {
            this.setMeta();
            this.aggregate(this.place());
            conflict = this.classConflict();
            if (conflict) g.warnings.push(CLASS_CONFLICT_WARNING);
            itemRows = this.writeItems();
            if (!conflict && g.detections.length + g.states.length > 0) detectionRows = this.writeDetections();
            groupsWritten = this.writePixelGroups();
        });
        this.afterCommit();
        return {
            mediaRows: this.placements.filter(p => p.kind === "kept").length, itemRows, detectionRows, detectionsSkipped: conflict, groupsWritten,
            cacheJobs: g.cacheJobs, placements: this.placements, warnings: [...new Set(g.warnings)],
        };
    }

    // The server's row: by the id the report gave, else by the path (relative
    // or absolute, unfiled; or the path a row was filed onto).
    private serverMedia(file: VerifiedFile): ServerMediaRow | null {
        const server = this.a.server;
        if (!server || !this.has.media) return null;
        for (const id of file.memberIds) {
            const row = server.prepare("SELECT * FROM media WHERE id = ?").get(id);
            if (row) return row as ServerMediaRow;
        }
        const filed = tableColumns(server, "media").includes("futurePosition");
        const paths = [file.serverPath, file.relPath];
        // Ordered lookups instead of one OR: the row AT a path, then a row filed
        // onto it, then (an older db without futurePosition, or a filed row's
        // origin path) any row with that path.
        const queries = filed
            ? ["SELECT * FROM media WHERE localPath IN (?, ?) AND futurePosition IS NULL LIMIT 1",
                "SELECT * FROM media WHERE futurePosition IN (?, ?) LIMIT 1",
                "SELECT * FROM media WHERE localPath IN (?, ?) LIMIT 1"]
            : ["SELECT * FROM media WHERE localPath IN (?, ?) LIMIT 1"];
        for (const sql of queries) {
            const row = server.prepare(sql).get(...paths) as ServerMediaRow | undefined;
            if (row) return row;
        }
        return null;
    }

    private gatherFile(file: VerifiedFile): void {
        const srv = this.serverMedia(file);
        const t = transformMedia(srv, file, this.a.serverRoot);
        const local = this.a.localStat(file.relPath);
        const b: Bundle = {
            file, oldId: t.oldId, row: { ...t.row, size: local.size, mtimeMs: local.mtimeMs },
            items: [], links: [], idMap: new Map(), detections: [], states: [], job: null,
        };
        this.g.bundles.push(b);
        this.g.warnings.push(...t.warnings);
        // The server's fingerprints and detections belong to the bytes it indexed.
        const indexed = srv && typeof srv.contentMd5 === "string" && srv.contentMd5 !== "" ? srv.contentMd5 : null;
        if (indexed !== null && indexed !== file.md5) {
            b.row.thumbPath = null;
            this.g.warnings.push("A file changed on the server after it was indexed: its fingerprints and detections were not imported - run detection in the app.");
        } else if (srv && this.itemsOk) this.gatherItems(b, srv);
    }

    private gatherItems(b: Bundle, srv: ServerMediaRow): void {
        const server = this.a.server as SqlDb;
        const { oldId, file } = b;
        const newId = b.row.id;
        const links = (server.prepare("SELECT itemId FROM media_item WHERE mediaId = ?").all(oldId) as Array<{ itemId: string }>).map(r => r.itemId);
        const rows = links.map(id => server.prepare("SELECT * FROM items WHERE id = ?").get(id)).filter(Boolean) as Array<Row & { id: string }>;
        const t = transformItems(oldId, newId, rows, links);
        if (t.skippedIds.length > 0) this.g.warnings.push("An item with an unrecognised id format was skipped.");
        b.items = t.items;
        b.links = t.links;
        b.idMap = t.idMap;
        for (const oldItem of t.idMap.keys()) {
            if (this.has.item_detection) b.detections.push(...(server.prepare("SELECT * FROM item_detection WHERE itemId = ?").all(oldItem) as Row[]));
            if (this.has.item_detection_state) b.states.push(...(server.prepare("SELECT * FROM item_detection_state WHERE itemId = ?").all(oldItem) as Row[]));
        }
        b.job = this.cacheJob(file, oldId, newId, t, srv);
    }

    private cacheJob(file: VerifiedFile, oldId: string, newId: string, t: ReturnType<typeof transformItems>, srv: ServerMediaRow): CacheJob | null {
        const thumbRel = storedToRelative(typeof srv.thumbPath === "string" ? srv.thumbPath : null, this.a.serverRoot);
        const thumbBase = thumbRel && thumbRel.startsWith("tmp/frames/") ? thumbRel.slice("tmp/frames/".length) : null;
        const own = thumbBase && thumbBase.startsWith(`${oldId}_`) && !thumbBase.includes("/") ? thumbBase : null;
        const itemIds = t.items.map(it => ({ id: String(it.id), framePosition: typeof it.framePosition === "string" ? it.framePosition : "" }));
        const oldItemIds = [...t.idMap.keys()].map((o, i) => ({ id: o, framePosition: itemIds[i]?.framePosition ?? "" }));
        const names = cacheNamesFor(oldItemIds, own).filter(n => n.startsWith(`${oldId}_`) || n === `${oldId}.jpg`);
        if (names.length === 0) return null;
        return { serverPath: file.serverPath, oldId, newId, names: names.map(n => ({ server: n, local: `${newId}${n.slice(oldId.length)}` })) };
    }

    // One media row per file, decided in order on the destination's own rows:
    // a file whose content is already indexed elsewhere writes nothing.
    private place(): Bundle[] {
        const { dest, local } = this.a;
        this.cols = mediaColumns(tableColumns(dest, "media"));
        const upsert = this.upsertStatement();
        const kept: Bundle[] = [];
        const now = this.a.now();
        for (const b of this.g.bundles) {
            const r = b.row;
            const p = decidePlacement(dest, local, this.cols, r);
            this.placed.set(r.localPath, p.action === "duplicate" ? p.keptId : r.id);
            if (p.action === "duplicate") {
                this.placements.push({ serverPath: b.file.serverPath, relPath: r.localPath, kind: "duplicate", id: p.keptId, movedTo: null });
                continue;
            }
            if (p.rekeyedFrom !== null) { this.renamed.set(p.rekeyedFrom, r.id); this.rekeyed.add(r.id); }
            upsert.run(r.id, r.localPath, r.filename, r.mime, r.kind, r.size, r.mtimeMs, r.contentMd5, r.hasAudio, r.thumbPath,
                ...(this.cols.pathMd5 ? [r.pathMd5] : []), now);
            this.placements.push({ serverPath: b.file.serverPath, relPath: r.localPath, kind: "kept", id: r.id, movedTo: null });
            kept.push(b);
        }
        return kept;
    }

    private upsertStatement(): ReturnType<SqlDb["prepare"]> {
        const c = this.cols;
        const names = ["id", "localPath", "filename", "mime", "kind", "size", "mtimeMs", "contentMd5", "hasAudio", "thumbPath", ...(c.pathMd5 ? ["pathMd5"] : []), "updatedAt"];
        const sets = names.slice(1).map(n => (n === "thumbPath" ? "thumbPath = COALESCE(excluded.thumbPath, media.thumbPath)" : `${n} = excluded.${n}`));
        // Filing an adopted row's file here ends its "filed" state.
        if (c.futurePosition) sets.push("futurePosition = NULL");
        if (c.moveColumns) sets.push("movedAt = NULL", "moveBatchId = NULL");
        return this.a.dest.prepare(`INSERT INTO media (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")}) ON CONFLICT(id) DO UPDATE SET ${sets.join(", ")}`);
    }

    // Only the files that got their own row bring items, detections and cache.
    private aggregate(kept: Bundle[]): void {
        const g = this.g;
        for (const b of kept) {
            g.items.push(...b.items);
            g.links.push(...b.links);
            for (const [o, n] of b.idMap) g.idMap.set(o, n);
            g.detections.push(...b.detections);
            g.states.push(...b.states);
            if (b.job) g.cacheJobs.push(b.job);
            // Data the destination kept for the old bytes is replaced by the server's.
            if (this.rekeyed.has(b.row.id) && b.idMap.size > 0) this.dropOldDetections([...b.idMap.values()]);
        }
    }

    private dropOldDetections(itemIds: string[]): void {
        for (const t of ["item_detection", "item_detection_state"]) {
            const del = this.a.dest.prepare(`DELETE FROM ${t} WHERE itemId = ?`);
            for (const id of itemIds) del.run(id);
        }
    }

    // Moves and frame renames touch files, so they wait for the commit: a
    // failed or interrupted move heals itself at the next scan.
    private afterCommit(): void {
        const { local } = this.a;
        let failed = 0;
        for (const p of this.placements) {
            if (p.kind !== "duplicate") continue;
            try { p.movedTo = local.moveDuplicate(p.relPath); } catch { p.movedTo = null; }
            if (p.movedTo === null) failed++;
        }
        const dups = this.placements.filter(p => p.kind === "duplicate").length;
        if (dups > 0) this.g.warnings.push(`${dups} fetched file(s) were already in the folder under another path: the copies were moved to tmp/R.`);
        if (failed > 0) this.g.warnings.push(`${failed} duplicate copy(ies) could not be moved to tmp/R and stay unindexed in the folder.`);
        try { if (this.renamed.size > 0) local.renameFrames(this.renamed); } catch (e) {
            this.g.warnings.push(`Frame files of replaced media could not be renamed: ${(e as Error).message}`);
        }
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
        // guardDest let only an empty or already converted index through.
        this.a.dest.prepare("INSERT INTO folder_meta (key, value) VALUES ('idFormat', 'content') ON CONFLICT(key) DO UPDATE SET value = 'content'").run();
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

    // Where a path of a group lives now: this run's file (a duplicate counts as
    // the row that stays), or a row an earlier run left there.
    private idOfRel(rel: string): string | null {
        return this.placed.get(rel) ?? idAtPath(this.a.dest, this.cols, rel);
    }

    // The pixel duplicates view reads the persisted items_duplicated; only
    // the groups of this run are rewritten, never the whole table.
    private writePixelGroups(): number {
        const { dest, algorithm, groups } = this.a;
        if (algorithm !== "pixel" || !groups) return 0;
        const del = dest.prepare("DELETE FROM items_duplicated WHERE groupId = ?");
        const ins = dest.prepare("INSERT OR IGNORE INTO items_duplicated (groupId, mediaId, createdAt) VALUES (?, ?, ?)");
        const now = this.a.now();
        let written = 0;
        for (const g of groups) {
            const ids = g.memberRels.map(r => (r === null ? null : this.idOfRel(r))).filter((id): id is string => id !== null);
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
