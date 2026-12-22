import fs from "fs";
import path from "path";
import { createHash } from "crypto";
import type Database from "better-sqlite3";
import { FRAME_POSITIONS } from "../compareImg/videoFrames";
import { moveTargetFor } from "../DirectorioCache";
import { moveSync } from "../fileOps/moveSync";
import { freeTarget, reallyInside, sameInode } from "../mediaDb/duplicateMove";
import { rekeyMedia } from "../mediaDb/rekeyMedia";
import type { LocalFiles } from "./contentIdentity";
import { destPathFor } from "./pathMap";

// The destination folder's disk behind the identity decisions of the import.
// The destination is NOT necessarily the folder the app has open, so nothing
// here uses the app's active root (unlike mediaDb/mediaIdentity.ts): paths
// are resolved against destRoot, frames live in <destRoot>/tmp/frames.

const md5Sync = (file: string): string => {
    const hash = createHash("md5");
    const buf = Buffer.alloc(1 << 20);
    const fd = fs.openSync(file, "r");
    try {
        for (let n = fs.readSync(fd, buf, 0, buf.length, null); n > 0; n = fs.readSync(fd, buf, 0, buf.length, null)) hash.update(buf.subarray(0, n));
    } finally { fs.closeSync(fd); }
    return hash.digest("hex");
};

// To <destRoot>/tmp/R keeping the subfolder; never overwrites, never moves a link.
const moveToTmpR = (destRoot: string, file: string): string | null => {
    try {
        const st = fs.lstatSync(file);
        if (st.isSymbolicLink() || !st.isFile()) return null;
        if (!reallyInside(destRoot, file)) {
            console.error(`remote: ${file} is reached through a link to a folder outside ${destRoot}; left in place`);
            return null;
        }
        const target = freeTarget(moveTargetFor(destRoot, "R", file));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        moveSync(file, target);
        console.log(`remote: duplicate ${file} moved to ${target}`);
        return target;
    } catch (error) {
        console.error("remote: could not move duplicate", file, "-", (error as Error).message);
        return null;
    }
};

// <old>_<position>.jpg -> <new>_<position>.jpg, never overwriting.
const renameFrames = (destRoot: string, renamed: Map<string, string>): void => {
    const dir = path.join(destRoot, "tmp", "frames");
    for (const [oldId, newId] of renamed) {
        for (const position of FRAME_POSITIONS) {
            const from = path.join(dir, `${oldId}_${position}.jpg`);
            const to = path.join(dir, `${newId}_${position}.jpg`);
            try { if (fs.existsSync(from) && !fs.existsSync(to)) fs.renameSync(from, to); } catch { /* extracted again when needed */ }
        }
    }
};

export const realLocalFiles = (destRoot: string, raw: Database.Database): LocalFiles => {
    const abs = (rel: string): string => destPathFor(destRoot, rel) ?? path.join(destRoot, "\u0000invalid");
    const stat = (rel: string): fs.Stats | null => { try { return fs.statSync(abs(rel)); } catch { return null; } };
    return {
        exists: (rel) => stat(rel)?.isFile() === true,
        same: (a, b) => {
            if (a === b) return true;
            const x = stat(a);
            const y = stat(b);
            return x !== null && y !== null && sameInode(abs(a), abs(b));
        },
        holds: (rel, row, md5) => {
            const st = stat(rel);
            if (st === null) return false;
            if (st.size === row.size && st.mtimeMs === row.mtimeMs) return true;
            try { return md5Sync(abs(rel)) === md5; } catch { return false; }
        },
        moveDuplicate: (rel) => moveToTmpR(destRoot, abs(rel)),
        rekey: (_db, oldId, newId) => rekeyMedia(raw, oldId, newId),
        renameFrames: (renamed) => renameFrames(destRoot, renamed),
    };
};
