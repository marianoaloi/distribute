import path from "path";
import type { ClassFilter, ClassFilterTerm, ClassPresence } from "../src/entity/FilterMedia";
import type {
    RemoteAlgorithm, RemoteConnection, RemoteError, RemoteFetchQuery, RemoteFetchRequest, RemoteMediaType, RemoteRequest,
} from "../types/remote";

// Shape check of what the renderer sends. No filesystem access: whether the
// destination really exists or is writable is the planner's job.
type Failed = { ok: false; error: RemoteError };
export type ValidationResult = { ok: true; value: RemoteRequest } | Failed;
export type FetchValidationResult = { ok: true; value: RemoteFetchRequest } | Failed;

const ALGORITHMS: RemoteAlgorithm[] = ["pixel", "objects", "frames", "blurFrames"];
const USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const HOST_RE = /^[A-Za-z0-9.:_-]{1,255}$/;
const MAX_SERVER_PATH = 4096;
const MAX_GROUPS_LIMIT = 100000;
const MEDIA_TYPES: RemoteMediaType[] = ["all", "image", "gif", "video"];
const PRESENCES: ClassPresence[] = ["", "with", "without"];
const MAX_LIST = 100000; // paths in a list, media in a sample
const MAX_FILTER_TERMS = 200;

const fail = (message: string): Failed => ({ ok: false, error: { code: "invalid-request", message } });

const validPort = (port: unknown): number | null =>
    typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;

const validServerPath = (p: unknown): string | null => {
    if (typeof p !== "string" || p.length === 0 || p.length > MAX_SERVER_PATH) return null;
    if (!p.startsWith("/") || /[\0\r\n]/.test(p)) return null;
    return p.split("/").includes("..") ? null : p;
};

const validDest = (p: unknown): string | null => {
    if (typeof p !== "string" || p.trim() === "" || p.includes("\0")) return null;
    if (!path.isAbsolute(p)) return null;
    return path.parse(p).root === p ? null : p;
};

const validConnection = (r: Record<string, unknown>): { ok: true; value: RemoteConnection } | Failed => {
    if (typeof r.username !== "string" || !USER_RE.test(r.username)) return fail("Invalid username");
    if (typeof r.host !== "string" || !HOST_RE.test(r.host)) return fail("Invalid server name or address");
    if (r.port !== undefined && validPort(r.port) === null) return fail("Invalid port (1-65535)");
    const value: RemoteConnection = { username: r.username, host: r.host };
    if (r.port !== undefined) value.port = r.port as number;
    return { ok: true, value };
};

export const validateRequest = (raw: unknown): ValidationResult => {
    if (typeof raw !== "object" || raw === null) return fail("Invalid request");
    const r = raw as Record<string, unknown>;
    if (!ALGORITHMS.includes(r.algorithm as RemoteAlgorithm)) return fail("Unknown algorithm");
    const connection = validConnection(r);
    if (!connection.ok) return connection;
    const reportPath = validServerPath(r.reportPath);
    if (reportPath === null) return fail("The report path must be an absolute path on the server (starting with /)");
    const max = r.maxGroups;
    if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > MAX_GROUPS_LIMIT) {
        return fail(`Maximum groups must be a whole number from 1 to ${MAX_GROUPS_LIMIT}`);
    }
    const destFolder = validDest(r.destFolder);
    if (destFolder === null) return fail("Choose a destination folder (not a drive root)");
    if (r.reloadServerDb !== undefined && typeof r.reloadServerDb !== "boolean") return fail("Invalid database reload option");
    const value: RemoteRequest = {
        ...connection.value,
        algorithm: r.algorithm as RemoteAlgorithm,
        reportPath,
        maxGroups: max,
        destFolder,
    };
    if (r.reloadServerDb === true) value.reloadServerDb = true;
    return { ok: true, value };
};

// A local file the renderer names: the copy of the server database.
export const validDbPath = (p: unknown): string | null =>
    typeof p === "string" && p !== "" && !p.includes("\0") && path.isAbsolute(p) ? p : null;

const validTerm = (raw: unknown): ClassFilterTerm | null => {
    if (typeof raw !== "object" || raw === null) return null;
    const t = raw as Record<string, unknown>;
    if (typeof t.className !== "string" || typeof t.negate !== "boolean") return null;
    if (t.group !== undefined && typeof t.group !== "string") return null;
    const score = t.score ?? null;
    if (score !== null && !(typeof score === "number" && Number.isInteger(score) && Math.abs(score) <= 100)) return null;
    const term: ClassFilterTerm = { className: t.className, negate: t.negate, score: score as number | null };
    if (t.group) term.group = t.group as string;
    return term;
};

const validFilter = (raw: unknown): ClassFilter | null => {
    if (!Array.isArray(raw) || !raw.every(Array.isArray) || raw.flat().length > MAX_FILTER_TERMS) return null;
    const filter = raw.map(group => (group as unknown[]).map(validTerm));
    return filter.flat().includes(null) ? null : filter as ClassFilter;
};

const validQuery = (raw: unknown): { ok: true; value: RemoteFetchQuery } | Failed => {
    const q = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
    if (q.kind === "list") {
        if (!Array.isArray(q.paths) || q.paths.length === 0) return fail("Write at least one file path");
        if (q.paths.length > MAX_LIST) return fail(`At most ${MAX_LIST} file paths`);
        const bad = q.paths.findIndex(p => validServerPath(p) === null);
        if (bad >= 0) return fail(`File ${bad + 1} of the list is not an absolute path on the server (starting with /)`);
        return { ok: true, value: { kind: "list", paths: q.paths as string[] } };
    }
    if (q.kind !== "sample") return fail("Unknown kind of download");
    if (!MEDIA_TYPES.includes(q.mediaType as RemoteMediaType)) return fail("Unknown media type");
    if (!PRESENCES.includes(q.classPresence as ClassPresence)) return fail("Invalid class selection");
    const classFilter = validFilter(q.classFilter);
    if (classFilter === null) return fail("Invalid class filter");
    const size = q.size;
    if (typeof size !== "number" || !Number.isInteger(size) || size < 1 || size > MAX_LIST) {
        return fail(`The sample size must be a whole number from 1 to ${MAX_LIST}`);
    }
    return { ok: true, value: { kind: "sample", mediaType: q.mediaType as RemoteMediaType, classFilter, classPresence: q.classPresence as ClassPresence, size } };
};

// The copy-only downloads: a list of server paths, or a sample.
export const validateFetchRequest = (raw: unknown): FetchValidationResult => {
    if (typeof raw !== "object" || raw === null) return fail("Invalid request");
    const r = raw as Record<string, unknown>;
    const connection = validConnection(r);
    if (!connection.ok) return connection;
    const dbPath = validDbPath(r.dbPath);
    if (dbPath === null) return fail("Choose the saved copy of the server database");
    const destFolder = validDest(r.destFolder);
    if (destFolder === null) return fail("Choose a destination folder (not a drive root)");
    const query = validQuery(r.query);
    if (!query.ok) return query;
    return { ok: true, value: { ...connection.value, dbPath, destFolder, query: query.value } };
};
