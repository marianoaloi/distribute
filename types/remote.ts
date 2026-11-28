// Shared contract of the Remote Duplication Resolver (main process <-> renderer).
// Types only: the renderer imports it with `import type`, so nothing here may
// exist at runtime. Channel names are string literals on both sides.

export type RemoteAlgorithm = "pixel" | "objects" | "frames" | "blurFrames";

export interface RemoteRequest {
    algorithm: RemoteAlgorithm;
    username: string;
    host: string;
    port?: number;
    reportPath: string;
    maxGroups: number;
    destFolder: string;
    // Delete the saved copy of the server database and download it again.
    reloadServerDb?: boolean;
}

export type RemoteErrorCode =
    | "invalid-request" | "busy" | "key-not-found" | "key-encrypted"
    | "host-unknown" | "host-changed" | "auth-failed" | "network" | "timeout"
    | "permission" | "sftp-unavailable" | "lock-busy" | "report-missing"
    | "report-invalid" | "dest-invalid" | "dest-db-format" | "db-download"
    | "db-import" | "cancelled" | "internal";

export interface RemoteError { code: RemoteErrorCode; message: string }

export type RemoteSkipReason =
    | "invalid-windows-name" | "path-too-long" | "case-collision" | "outside-root"
    | "app-tmp-folder" | "symlink" | "not-regular-file" | "changed-since-plan"
    | "download-failed" | "size-mismatch" | "md5-mismatch" | "write-failed"
    | "timeout" | "network" | "delete-refused" | "delete-refused-changed"
    | "delete-failed";

export interface RemoteSkip { relPath: string; reason: RemoteSkipReason; detail?: string }

export type RemoteServerDbAction = "reuse" | "download" | "reload" | "none";

export interface RemotePlan {
    planId: string;
    algorithm: RemoteAlgorithm;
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

export interface RemoteRunRequest { planId: string; confirmDelete: true }

export interface RemoteState {
    running: boolean;
    progress: RemoteProgress | null;
    summary: RemoteSummary | null;
}
