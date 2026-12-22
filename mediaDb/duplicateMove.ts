// The file-system half of duplicate handling, kept free of the database so the
// content-id migration and the identity module can both use it without a cycle.
// Data safety: nothing here overwrites, deletes, or moves a symlink.
import fs from "fs";
import path from "path";
import { moveSync } from "../fileOps/moveSync";
import { getActiveRoot, moveTargetFor, relativeInside } from "../DirectorioCache";

// Files under the opened folder are the only ones that get rows, hashes for
// identity, or moves.
export const isInsideRoot = (absolutePath: string): boolean => relativeInside(getActiveRoot(), absolutePath) !== null;

const norm = (p: string): string => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));

// Same device and inode. BigInt: NTFS file ids exceed 2^53, and as plain Numbers
// two different files would compare equal (and look like hard links).
export const sameInode = (a: string, b: string): boolean => {
    try {
        const sa = fs.statSync(a, { bigint: true });
        const sb = fs.statSync(b, { bigint: true });
        return sa.ino !== 0n && sa.ino === sb.ino && sa.dev === sb.dev;
    } catch {
        return false;
    }
};

// The file really lives under root: a junction or symlinked directory on the way
// can make a path look inside while its folder is somewhere else entirely, and a
// move would then take a file out of that other folder. Both sides are resolved.
export const reallyInside = (root: string, file: string): boolean => {
    try {
        const realRoot = fs.realpathSync(root);
        const realDir = fs.realpathSync(path.dirname(file));
        return realDir === realRoot || relativeInside(realRoot, realDir) !== null;
    } catch {
        return false;
    }
};

// "same-path": spelling of one path; "alias": a different path to the same
// file (hard link, symlink, other mount); false: two files.
export const relation = (a: string, b: string): "same-path" | "alias" | false => {
    if (norm(a) === norm(b)) return "same-path";
    try {
        if (sameInode(a, b)) return "alias";
        return fs.realpathSync(a) === fs.realpathSync(b) ? "alias" : false;
    } catch {
        return false;
    }
};

const lstatOrNull = (p: string): fs.Stats | null => { try { return fs.lstatSync(p); } catch { return null; } };

// "name.ext" -> "name (1).ext", "name (2).ext", ... until nothing exists there.
// `reserved` holds targets already promised to other moves still in flight.
export const freeTarget = (target: string, reserved?: ReadonlySet<string>): string => {
    const taken = (p: string): boolean => fs.existsSync(p) || (reserved?.has(p) ?? false);
    if (!taken(target)) return target;
    const { dir, name, ext } = path.parse(target);
    for (let n = 1; n < 10_000; n++) {
        const candidate = path.join(dir, `${name} (${n})${ext}`);
        if (!taken(candidate)) return candidate;
    }
    throw new Error(`no free name for ${target}`);
};

// Moves an exact duplicate to <root>/tmp/R (keeping its subfolder). Returns the
// new path, or null when it was NOT moved: outside the opened folder, a symlink
// (a link is not a copy), or the move failed - always logged, never thrown, so
// a scan carries on.
export const moveDuplicate = (absolutePath: string): string | null => {
    try {
        const root = getActiveRoot();
        if (relativeInside(root, absolutePath) === null) return null;
        const stat = lstatOrNull(absolutePath);
        if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
        if (!reallyInside(root, absolutePath)) {
            console.error(`mediaIdentity: ${absolutePath} is reached through a link to a folder outside ${root}; left in place`);
            return null;
        }
        const target = freeTarget(moveTargetFor(root, "R", absolutePath));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        moveSync(absolutePath, target);
        return target;
    } catch (error) {
        console.error("mediaIdentity: could not move duplicate", absolutePath, "-", (error as Error).message);
        return null;
    }
};

