import { pathMd5Of, remapItemId, remapThumbPath } from "./idRemap";
import type { VerifiedFile } from "./transfer";

// PURE row transforms of the database import: a server row (any CLI
// version: absolute paths, ids hashed from them or from the content) becomes
// a destination row (relative paths, id = MD5 of the verified bytes).

export type Row = Record<string, unknown>;

export interface ServerMediaRow extends Row { id: string }

export interface DestMediaRow {
    id: string;
    localPath: string;
    filename: string;
    mime: string | null;
    kind: string;
    size: number;
    mtimeMs: number;
    contentMd5: string | null;
    pathMd5: string;
    hasAudio: number;
    thumbPath: string | null;
}

const str = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

// The thumbnail is the media's own end10s frame; a path that is not
// "<oldId>_*.jpg" (the video placeholder, another media's file) is dropped.
const ownThumb = (thumb: string | null, oldId: string, newId: string): string | null => {
    if (!thumb) return null;
    const base = thumb.replace(/\\/g, "/").split("/").pop() ?? "";
    return base.startsWith(`${oldId}_`) ? remapThumbPath(thumb, oldId, newId) : null;
};

// size and mtimeMs are the LOCAL file's: the app trusts a cached row only
// when both equal the file's own (util.ts). The id and contentMd5 are the MD5
// of the bytes verified after the transfer, never the server row's column
// (it may be stale or missing). serverRoot is accepted so the path columns
// of an old row can be read relative to it.
export const transformMedia = (
    serverRow: ServerMediaRow | null, file: VerifiedFile, serverRoot: string,
): { row: DestMediaRow; oldId: string; newId: string; warnings: string[] } => {
    void serverRoot;
    const oldId = serverRow?.id ?? file.memberIds[0] ?? "";
    const newId = file.md5;
    const warnings: string[] = [];
    if (serverRow && serverRow.thumbPath && !ownThumb(str(serverRow.thumbPath), oldId, newId)) {
        warnings.push("A thumbnail path that does not belong to its media was ignored.");
    }
    const row: DestMediaRow = {
        id: newId,
        localPath: file.relPath,
        filename: file.relPath.split("/").pop() ?? file.relPath,
        mime: str(serverRow?.mime) ?? str(file.mime),
        kind: str(serverRow?.kind) ?? file.kind,
        size: file.size,
        mtimeMs: file.localMtimeMs,
        contentMd5: file.md5,
        pathMd5: pathMd5Of(file.relPath),
        hasAudio: typeof serverRow?.hasAudio === "number" ? serverRow.hasAudio : file.hasAudio ? 1 : 0,
        thumbPath: ownThumb(str(serverRow?.thumbPath), oldId, newId),
    };
    return { row, oldId, newId, warnings };
};

// The media's items under their new ids. `links` are the item ids the server
// links to the media; an id of an unrecognised format is reported in skippedIds.
export const transformItems = (
    oldId: string, newId: string, itemRows: Array<Row & { id: string }>, links: string[],
): { items: Row[]; links: Array<[string, string]>; skippedIds: string[]; idMap: Map<string, string> } => {
    const byId = new Map(itemRows.map(r => [r.id, r]));
    const out = { items: [] as Row[], links: [] as Array<[string, string]>, skippedIds: [] as string[], idMap: new Map<string, string>() };
    for (const oldItem of links) {
        const itemId = remapItemId(oldId, newId, oldItem);
        if (itemId === null) { out.skippedIds.push(oldItem); continue; }
        const row = byId.get(oldItem);
        if (!row) continue;
        out.items.push({ ...row, id: itemId });
        out.links.push([newId, itemId]);
        out.idMap.set(oldItem, itemId);
    }
    return out;
};

// item_detection / item_detection_state rows: itemId through idMap, modelPathId
// through modelPathMap (null when unknown). Rows of items not in idMap are dropped.
export const transformDetections = (rows: Row[], idMap: Map<string, string>, modelPathMap: Map<number, number>): Row[] => {
    const out: Row[] = [];
    for (const r of rows) {
        const itemId = idMap.get(String(r.itemId));
        if (itemId === undefined) continue;
        const next: Row = { ...r, itemId };
        if ("modelPathId" in r) next.modelPathId = typeof r.modelPathId === "number" ? modelPathMap.get(r.modelPathId) ?? null : null;
        out.push(next);
    }
    return out;
};

export const commonColumns = (a: string[], b: string[]): string[] => {
    const other = new Set(b);
    return a.filter(c => other.has(c));
};
