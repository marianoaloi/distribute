import { DEFAULT_REMOTE_FORM, REMOTE_ALGORITHMS, RemoteFormValues, validateForm } from "../../../remote/formValidation";
import type { RemotePhase, RemoteProgress, RemoteRequest, RemoteSkipReason } from "../../../../../types/remote";

// Pure helpers of the Remote "Get Files by Algorithm" screen (validation,
// persistence, formatting). They mirror remote/validate.ts of the main
// process, which revalidates everything - this only gives early feedback.

export * from "../../../remote/formValidation";
export const validateRemoteForm = validateForm;

export const isRemoteFormValid = (form: RemoteFormValues): boolean => Object.keys(validateRemoteForm(form)).length === 0;

// Builds the request sent to the main process. Call only on a valid form.
export const toRemoteRequest = (form: RemoteFormValues): RemoteRequest => {
    const request: RemoteRequest = {
        algorithm: form.algorithm,
        username: form.username.trim(),
        host: form.host.trim(),
        reportPath: form.reportPath.trim(),
        maxGroups: Number(form.maxGroups.trim()),
        destFolder: form.destFolder,
    };
    if (form.port.trim() !== "") request.port = Number(form.port.trim());
    if (form.reloadServerDb) request.reloadServerDb = true;
    return request;
};

const STORAGE_KEY = "distribute.remote.form";

// Only non-secret text fields are remembered (there are no passwords in this
// feature); the reload checkbox always starts unticked.
export const loadRemoteForm = (): RemoteFormValues => {
    if (typeof localStorage === "undefined") return DEFAULT_REMOTE_FORM;
    try {
        const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
        const merged: Record<string, string | boolean> = { ...DEFAULT_REMOTE_FORM };
        (Object.keys(DEFAULT_REMOTE_FORM) as (keyof RemoteFormValues)[]).forEach(key => {
            if (typeof raw[key] === "string" && typeof DEFAULT_REMOTE_FORM[key] === "string") merged[key] = raw[key];
        });
        const form = merged as unknown as RemoteFormValues;
        return REMOTE_ALGORITHMS.includes(form.algorithm) ? form : { ...form, algorithm: DEFAULT_REMOTE_FORM.algorithm };
    } catch {
        return DEFAULT_REMOTE_FORM;
    }
};

export const saveRemoteForm = (form: RemoteFormValues) => {
    if (typeof localStorage === "undefined") return;
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(form));
    } catch {
        // best-effort
    }
};

export const formatBytes = (bytes: number): string => {
    if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB"];
    let value = bytes;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
    return `${unit === 0 ? value : value.toFixed(value >= 100 ? 0 : 1)} ${units[unit]}`;
};

export const PHASE_LABELS: Record<RemotePhase, string> = {
    connecting: "Connecting to the server",
    database: "Downloading the server database",
    download: "Copying and verifying files",
    import: "Importing database rows and thumbnails",
    cleanup: "Removing verified originals from the server",
    finishing: "Finishing",
};

export const SKIP_REASON_LABELS: Record<RemoteSkipReason, string> = {
    "not-found": "Not found on the server",
    "invalid-windows-name": "Name not valid on Windows",
    "path-too-long": "Path too long for Windows",
    "case-collision": "Name differs only in case from another file",
    "outside-root": "Outside the analysed root",
    "app-tmp-folder": "Inside the app tmp folder",
    "symlink": "Symbolic link",
    "not-regular-file": "Not a regular file",
    "changed-since-plan": "Changed on the server since the plan",
    "download-failed": "Download failed",
    "size-mismatch": "Size mismatch",
    "md5-mismatch": "MD5 mismatch",
    "write-failed": "Could not write locally",
    "timeout": "Timed out",
    "network": "Connection lost",
    "delete-refused": "Original not deleted (safety check)",
    "delete-refused-changed": "Original not deleted (changed)",
    "delete-failed": "Original could not be deleted",
};

// 0..1 for the bar of the current phase, or null when it has no measurable total.
export const progressFraction = (p: RemoteProgress): number | null => {
    const ratio = (done: number, total: number) => total > 0 ? Math.min(1, Math.max(0, done / total)) : null;
    switch (p.phase) {
        case "download": return ratio(p.bytesDone, p.bytesTotal);
        case "database":
        case "import":
        case "cleanup": return ratio(p.phaseDone, p.phaseTotal);
        default: return null;
    }
};
