import type { ClassExpr, ClassFilter, ClassPresence } from "../src/entity/FilterMedia";

// Shared contract of the Remote menu (main process <-> renderer).
// Types only: the renderer imports it with `import type`, so nothing here may
// exist at runtime. Channel names are string literals on both sides.

export type RemoteAlgorithm = "pixel" | "objects" | "frames" | "blurFrames";

// What chose the files. Only "algorithm" MOVES them (the originals are deleted
// from the server once verified); "list" and "sample" copy and delete nothing.
export type RemoteSource = "algorithm" | "list" | "sample";

export interface RemoteConnection {
    username: string;
    host: string;
    port?: number;
}

export interface RemoteRequest extends RemoteConnection {
    algorithm: RemoteAlgorithm;
    reportPath: string;
    maxGroups: number;
    destFolder: string;
    // Delete the saved copy of the server database and download it again.
    reloadServerDb?: boolean;
}

export type RemoteMediaType = "all" | "image" | "gif" | "video";

export type RemoteFetchQuery =
    // Absolute paths on the server.
    | { kind: "list"; paths: string[] }
    // "size" random media matching the same filters as the local grid.
    | { kind: "sample"; mediaType: RemoteMediaType; classFilter: ClassFilter; classPresence: ClassPresence; size: number };

// A copy-only download. dbPath is a copy of the server's index.db already on
// this PC: it gives the server folder, the classes and the media rows.
export interface RemoteFetchRequest extends RemoteConnection {
    destFolder: string;
    dbPath: string;
    query: RemoteFetchQuery;
}

// What the form shows about the picked server database.
export interface RemoteDbInfo {
    path: string;
    serverRoot: string;
    media: { image: number; gif: number; video: number };
    classNames: string[];
    groups: Array<{ name: string; expr: string; ast: ClassExpr }>;
}

export type RemoteDbInfoResult =
    | { ok: true; info: RemoteDbInfo }
    | { ok: false; path: string; error: RemoteError };

export type RemoteErrorCode =
    | "invalid-request" | "busy" | "key-not-found" | "key-encrypted"
    | "host-unknown" | "host-changed" | "auth-failed" | "network" | "timeout"
    | "permission" | "sftp-unavailable" | "lock-busy" | "report-missing"
    | "report-invalid" | "dest-invalid" | "dest-db-format" | "db-download"
    | "db-open" | "db-import" | "cancelled" | "internal";

export interface RemoteError { code: RemoteErrorCode; message: string }

export type RemoteSkipReason =
    | "not-found" | "invalid-windows-name" | "path-too-long" | "case-collision" | "outside-root"
    | "app-tmp-folder" | "symlink" | "not-regular-file" | "changed-since-plan"
    | "download-failed" | "size-mismatch" | "md5-mismatch" | "write-failed"
    | "timeout" | "network" | "delete-refused" | "delete-refused-changed"
    | "delete-failed";

export interface RemoteSkip { relPath: string; reason: RemoteSkipReason; detail?: string }

export type RemoteServerDbAction = "reuse" | "download" | "reload" | "none";

// Sample candidates that were replaced by other media.
export interface RemotePassedOver { inDestination: number; gone: number; unusable: number }

export interface RemotePlan {
    planId: string;
    source: RemoteSource;
    algorithm: RemoteAlgorithm | null; // null unless source is "algorithm"
    query: string | null; // the sample's filters in words, null otherwise
    passedOver: RemotePassedOver | null; // samples only
    serverRoot: string;
    destFolder: string;
    groupsAvailable: number;
    groups: number;
    files: number;
    totalBytes: number;
    overwrites: number;
    alreadyGone: number;
    skipped: RemoteSkip[]; // capped 200
    skippedTotal: number;
    sample: string[]; // first 10 relPaths
    serverDbBytes: number | null; // to download; null when nothing is downloaded
    // The saved copy of the server database (<dest>/tmp/hashIndex/<serverDbFile>):
    // reuse it, download it (none saved), reload it (saved one replaced) or none
    // (no copy to reuse and no index.db on the server).
    serverDbFile: string;
    serverDbAction: RemoteServerDbAction;
    serverDbSavedBytes: number | null; // size of the saved copy, null when there is none
    freeBytes: number | null;
    lock: "free" | "stale";
    warnings: string[];
}

export type RemotePlanResult =
    | { ok: true; plan: RemotePlan }
    | { ok: false; error: RemoteError };

export type RemotePhase = "connecting" | "database" | "download" | "import" | "cleanup" | "finishing";

export interface RemoteProgress {
    runId: string;
    source: RemoteSource;
    phase: RemotePhase;
    filesTotal: number;
    filesDone: number;
    filesVerified: number;
    bytesTotal: number;
    bytesDone: number;
    current: string[]; // up to 4 relPaths
    phaseDone: number;
    phaseTotal: number; // bytes in the database phase, files in import/cleanup
    skippedCount: number;
    errors: RemoteSkip[]; // last 50
    cancelRequested: boolean;
}

export type RemoteOutcome = "completed" | "completed-with-errors" | "cancelled" | "failed";

export interface RemoteSummary {
    runId: string;
    source: RemoteSource;
    outcome: RemoteOutcome;
    error?: RemoteError;
    destFolder: string;
    groups: number;
    filesVerified: number;
    bytesVerified: number;
    mediaRowsImported: number;
    cacheFilesCopied: number;
    cacheDeleted: number;
    serverDeleted: number;
    serverKept: number;
    skipped: RemoteSkip[]; // capped 500
    skippedTotal: number;
    notes: string[];
    warnings: string[];
    durationMs: number;
}

// confirmDelete must be true to run a plan that deletes originals.
export interface RemoteRunRequest { planId: string; confirmDelete: boolean }

export interface RemoteState {
    running: boolean;
    progress: RemoteProgress | null;
    summary: RemoteSummary | null;
}
