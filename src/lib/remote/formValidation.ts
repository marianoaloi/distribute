import type { RemoteAlgorithm } from "../../../types/remote";

// Pure form validation of the Remote screen (no electron/redux imports). Mirrors
// remote/validate.ts of the main process, which revalidates everything.

export interface RemoteFormValues {
    algorithm: RemoteAlgorithm
    username: string
    host: string
    port: string
    reportPath: string
    maxGroups: string
    destFolder: string
    // One-shot: not remembered between sessions, cleared when a run starts.
    reloadServerDb: boolean
}

export type RemoteFormErrors = Partial<Record<keyof RemoteFormValues, string>>;

export const REMOTE_ALGORITHMS: RemoteAlgorithm[] = ["pixel", "objects", "frames", "blurFrames"];
export const DEFAULT_MAX_GROUPS = 10;
export const MAX_GROUPS_LIMIT = 100000;

export const DEFAULT_REMOTE_FORM: RemoteFormValues = {
    algorithm: "pixel",
    username: "",
    host: "",
    port: "",
    reportPath: "",
    maxGroups: String(DEFAULT_MAX_GROUPS),
    destFolder: "",
    reloadServerDb: false,
};

const USERNAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const HOST_RE = /^[A-Za-z0-9.:_-]{1,255}$/;
const INTEGER_RE = /^\d+$/;

// Why p cannot be the absolute path of a file on the server, or null.
export const serverFileError = (p: string): string | null => {
    if (!p.startsWith("/")) return "Must be an absolute path on the server (starts with /)";
    if (p.length > 4096) return "Path is too long";
    if (p.includes("\0") || /[\r\n]/.test(p)) return "Path contains an invalid character";
    if (p.split("/").includes("..")) return "Path must not contain '..'";
    if (p.endsWith("/")) return "Must point to a file, not a folder";
    return null;
};

// The fields every remote form has: the server and the destination.
export const connectionErrors = (form: Pick<RemoteFormValues, "username" | "host" | "port" | "destFolder">): Record<string, string> => {
    const errors: Record<string, string> = {};
    if (!USERNAME_RE.test(form.username.trim())) errors.username = "Letters, digits, . _ - only (up to 64)";
    if (!HOST_RE.test(form.host.trim())) errors.host = "IP address or DNS name";
    const port = form.port.trim();
    if (port !== "" && (!INTEGER_RE.test(port) || Number(port) < 1 || Number(port) > 65535)) errors.port = "1 - 65535";
    if (form.destFolder.trim() === "") errors.destFolder = "Choose the destination folder";
    return errors;
};

export const wholeNumberError = (text: string, max: number): string | null => {
    const n = text.trim();
    return INTEGER_RE.test(n) && Number(n) >= 1 && Number(n) <= max ? null : `Whole number, 1 - ${max}`;
};

// Returns the error text of every invalid field (empty object = valid).
export const validateForm = (form: RemoteFormValues): Record<string, string> => {
    const errors = connectionErrors(form);
    if (!REMOTE_ALGORITHMS.includes(form.algorithm)) errors.algorithm = "Choose an algorithm";
    const pathError = serverFileError(form.reportPath.trim());
    if (pathError) errors.reportPath = pathError;
    const groupsError = wholeNumberError(form.maxGroups, MAX_GROUPS_LIMIT);
    if (groupsError) errors.maxGroups = groupsError;
    return errors;
};

