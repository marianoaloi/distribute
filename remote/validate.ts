import path from "path";
import type { RemoteAlgorithm, RemoteError, RemoteRequest } from "../types/remote";

// Shape check of what the renderer sends. No filesystem access: whether the
// destination really exists or is writable is the planner's job.
export type ValidationResult =
    | { ok: true; value: RemoteRequest }
    | { ok: false; error: RemoteError };

const ALGORITHMS: RemoteAlgorithm[] = ["pixel", "objects", "frames", "blurFrames"];
const USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const HOST_RE = /^[A-Za-z0-9.:_-]{1,255}$/;
const MAX_REPORT_PATH = 4096;
const MAX_GROUPS_LIMIT = 100000;

const fail = (message: string): ValidationResult => ({ ok: false, error: { code: "invalid-request", message } });

const validPort = (port: unknown): number | null =>
    typeof port === "number" && Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;

const validReportPath = (p: unknown): string | null => {
    if (typeof p !== "string" || p.length === 0 || p.length > MAX_REPORT_PATH) return null;
    if (!p.startsWith("/") || /[\0\r\n]/.test(p)) return null;
    return p.split("/").includes("..") ? null : p;
};

const validDest = (p: unknown): string | null => {
    if (typeof p !== "string" || p.trim() === "" || p.includes("\0")) return null;
    if (!path.isAbsolute(p)) return null;
    return path.parse(p).root === p ? null : p;
};

export const validateRequest = (raw: unknown): ValidationResult => {
    if (typeof raw !== "object" || raw === null) return fail("Invalid request");
    const r = raw as Record<string, unknown>;
    if (!ALGORITHMS.includes(r.algorithm as RemoteAlgorithm)) return fail("Unknown algorithm");
    if (typeof r.username !== "string" || !USER_RE.test(r.username)) return fail("Invalid username");
    if (typeof r.host !== "string" || !HOST_RE.test(r.host)) return fail("Invalid server name or address");
    if (r.port !== undefined && validPort(r.port) === null) return fail("Invalid port (1-65535)");
    const reportPath = validReportPath(r.reportPath);
    if (reportPath === null) return fail("The report path must be an absolute path on the server (starting with /)");
    const max = r.maxGroups;
    if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > MAX_GROUPS_LIMIT) {
        return fail(`Maximum groups must be a whole number from 1 to ${MAX_GROUPS_LIMIT}`);
    }
    const destFolder = validDest(r.destFolder);
    if (destFolder === null) return fail("Choose a destination folder (not a drive root)");
    if (r.reloadServerDb !== undefined && typeof r.reloadServerDb !== "boolean") return fail("Invalid database reload option");
    const value: RemoteRequest = {
        algorithm: r.algorithm as RemoteAlgorithm,
        username: r.username,
        host: r.host,
        reportPath,
        maxGroups: max,
        destFolder,
    };
    if (r.port !== undefined) value.port = r.port as number;
    if (r.reloadServerDb === true) value.reloadServerDb = true;
    return { ok: true, value };
};
