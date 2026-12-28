import path from "path";
import type { RemoteSkipReason } from "../types/remote";

// Mapping server paths onto the destination, and refusing every name the
// destination cannot hold. Pure: the platform is a parameter.

// The path of `p` below `root` ("a/b.jpg"), or null when p is the root itself
// or escapes it (".." segments, a sibling that merely shares the prefix).
export const posixInside = (root: string, p: string): string | null => {
    if (!root.startsWith("/") || !p.startsWith("/")) return null;
    const base = path.posix.normalize(root).replace(/\/+$/, "");
    if (base === "") return null;
    const full = path.posix.normalize(p);
    if (!full.startsWith(`${base}/`)) return null;
    const rel = full.slice(base.length + 1).replace(/\/+$/, "");
    if (rel === "" || rel.split("/").includes("..")) return null;
    return rel;
};

// A member path as the report lists it: absolute, or relative to the root.
export const relativeMemberPath = (root: string, memberPath: string): string | null =>
    posixInside(root, memberPath.startsWith("/") ? memberPath : `${root}/${memberPath}`);

export const absoluteMemberPath = (root: string, rel: string): string =>
    path.posix.join(path.posix.normalize(root), rel);

export interface PathProblem {
    reason: Extract<RemoteSkipReason, "invalid-windows-name" | "path-too-long">;
    detail: string;
}

const INVALID_CHARS = /[<>:"|?*\\\u0000-\u001f]/;
const RESERVED = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i;
const MAX_SEGMENT = 255;
const MAX_WIN_PATH = 259;

const segmentProblem = (seg: string): string | null => {
    if (seg.length > MAX_SEGMENT) return "a name is longer than 255 characters";
    if (INVALID_CHARS.test(seg)) return "a name has a character Windows does not allow";
    if (/[. ]$/.test(seg)) return "a name ends with a dot or a space";
    return RESERVED.test(seg.split(".")[0]) ? "a name is reserved on Windows" : null;
};

// Only meaningful on Windows; any other platform accepts every Linux name.
export const windowsPathProblem = (rel: string, destRoot: string, platform: string): PathProblem | null => {
    if (platform !== "win32") return null;
    for (const seg of rel.split("/")) {
        const detail = segmentProblem(seg);
        if (detail) return { reason: "invalid-windows-name", detail };
    }
    if (path.win32.join(destRoot, ...rel.split("/")).length > MAX_WIN_PATH) {
        return { reason: "path-too-long", detail: "the full path would exceed 259 characters" };
    }
    return null;
};

// Two relative paths that differ only in case are one file on Windows (and
// macOS); the first claim wins, the next is refused.
export const createCaseCollisionGuard = (platform: string): { claim(rel: string): boolean } => {
    const insensitive = platform === "win32" || platform === "darwin";
    const seen = new Set<string>();
    return {
        claim(rel: string): boolean {
            const key = insensitive ? rel.toLowerCase() : rel;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        },
    };
};

// The app's scan skips a folder named "tmp" at any depth, and the
// destination's own tmp/ holds its index and frames: no media goes there.
// Case-insensitive: "Tmp" is the destination's own tmp on Windows and macOS.
export const isAppTmpPath = (rel: string): boolean => rel.split("/").some(seg => seg.toLowerCase() === "tmp");

// Where rel lands below destRoot, or null when it would not stay inside it.
export const destPathFor = (destRoot: string, rel: string, platform: string = process.platform): string | null => {
    const lib = platform === "win32" ? path.win32 : path;
    const root = lib.resolve(destRoot);
    const full = lib.resolve(root, ...rel.split("/"));
    const inside = lib.relative(root, full);
    if (inside === "" || inside === ".." || inside.startsWith(`..${lib.sep}`) || lib.isAbsolute(inside)) return null;
    return full;
};
