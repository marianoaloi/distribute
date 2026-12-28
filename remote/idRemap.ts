import crypto from "crypto";
import { posixInside } from "./pathMap";

// A destination media id is the MD5 of the file's bytes (the verified copy);
// the MD5 of the stored path (relative to the folder, "/" separators) is its
// pathMd5 column. An item id is "<mediaId>" or "<mediaId>_<position>", frame
// files are "<itemId>.jpg". Servers running an older CLI hashed the path
// (even the ABSOLUTE one) into the id, so item ids are re-keyed old -> new.

export const pathMd5Of = (rel: string): string => crypto.createHash("md5").update(rel).digest("hex");

// A stored path as a path relative to the server root: absolute paths under
// the root are converted, relative ones stay, anything else is null.
export const storedToRelative = (stored: string | null, serverRoot: string): string | null => {
    if (!stored) return null;
    if (stored.startsWith("/")) return posixInside(serverRoot, stored);
    const rel = stored.replace(/\\/g, "/").replace(/^\.\//, "");
    return rel === "" || rel.split("/").includes("..") ? null : rel;
};

export const remapItemId = (oldMediaId: string, newId: string, itemId: string): string | null => {
    if (itemId === oldMediaId) return newId;
    return itemId.startsWith(`${oldMediaId}_`) ? newId + itemId.slice(oldMediaId.length) : null;
};

// "tmp/frames/<old>_end10s.jpg" (or an absolute path) -> "tmp/frames/<new>_end10s.jpg".
export const remapThumbPath = (thumbPath: string | null, oldId: string, newId: string): string | null => {
    if (!thumbPath) return null;
    const base = thumbPath.replace(/\\/g, "/").split("/").pop() ?? "";
    if (base === "" || !base.endsWith(".jpg")) return null;
    const name = base.startsWith(`${oldId}_`) ? newId + base.slice(oldId.length) : base;
    return `tmp/frames/${name}`;
};

// The cache files a media owns: one frame per video/GIF item (framePosition
// not empty) plus its thumbnail, de-duplicated.
export const cacheNamesFor = (itemIds: Array<{ id: string; framePosition: string }>, thumbPath: string | null): string[] => {
    const names = new Set<string>();
    for (const it of itemIds) if (it.framePosition) names.add(`${it.id}.jpg`);
    const thumb = thumbPath ? thumbPath.replace(/\\/g, "/").split("/").pop() : null;
    if (thumb && thumb.endsWith(".jpg")) names.add(thumb);
    return [...names];
};
