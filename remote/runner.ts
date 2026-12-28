import path from "path";
import type {
    RemoteError, RemoteOutcome, RemotePhase, RemoteProgress, RemoteSkip, RemoteSummary,
} from "../types/remote";
import { CancelToken } from "./cancel";
import { copyCache } from "./cacheCopy";
import type { CacheCopyResult } from "./cacheCopy";
import type { ImportResult } from "./dbImport";
import { deleteCacheFiles, deleteVerified } from "./deleter";
import { RemoteFailure, RemoteSkipError, toRemoteError } from "./errors";
import { checkLock } from "./lock";
import type { InternalPlan } from "./plan";
import { destPathFor } from "./pathMap";
import { runPool } from "./pool";
import type { SelectedFile, SelectedGroup } from "./reportSelect";
import { provideServerDb, savedServerDbPathOf } from "./serverDb";
import type { ClosableSqlDb, SqlDb } from "./sqlDb";
import type { RemoteSession } from "./sshSession";
import { downloadVerified, STALL_MS } from "./transfer";
import type { TransferFs, VerifiedFile } from "./transfer";

// Orchestrates one run, ordered for safety:
//   0 database  - the saved copy of the server index.db, or a new download of it
//   1 download  - copy + verify every file (.part, size, MD5 vs server md5sum)
//   2 import    - DB rows in one transaction, then the cache files
//   3 cleanup   - SFTP unlink of the VERIFIED originals only, then their cache files
// A cancel or an error before phase 3 deletes nothing. A copy-only plan (a
// list of paths or a sample) has no phase 3 at all: it ends after the import.

const DOWNLOAD_PARALLEL = 4;
const PROGRESS_INTERVAL_MS = 250;
const ERRORS_KEPT = 50;
const SUMMARY_SKIPS_CAP = 500;

export interface RunImportArgs {
    server: SqlDb | null;
    files: VerifiedFile[];
    groups: SelectedGroup[];
    algorithm: string;
    serverRoot: string;
    destRoot: string;
}

export interface RunDeps {
    connect(req: InternalPlan["request"]): Promise<RemoteSession>;
    fsx: TransferFs;
    platform: string;
    now(): number;
    newRunId?(): string;
    stallMs?: number;
    // Opens the local copy of the server database read/write (so SQLite can
    // apply its -wal); null when the file is not there.
    openServerDb(file: string): Promise<ClosableSqlDb | null>;
    // Writes the destination's index in one transaction (or throws).
    importDb(args: RunImportArgs): Promise<ImportResult>;
}

export type RunEvent = RemoteProgress | RemoteSummary;

export interface Runner {
    run(plan: InternalPlan, emit: (e: RunEvent) => void): Promise<RemoteSummary>;
    cancel(hard?: boolean): void;
    isRunning(): boolean;
    progress(): RemoteProgress | null;
}

class Run {
    readonly cancel = new CancelToken();
    readonly runId: string;
    private readonly started: number;
    private phase: RemotePhase = "connecting";
    private readonly inFlight = new Set<string>();
    private readonly shown: RemoteSkip[] = [];
    private filesDone = 0;
    private bytesDone = 0;
    private phaseDone = 0;
    private phaseTotal = 0;
    private lastEmit = 0;
    readonly verified: VerifiedFile[] = [];
    readonly errors: RemoteSkip[] = [];
    readonly notes: string[] = [];
    readonly warnings: string[] = [];
    imported: ImportResult | null = null;
    cacheCopied = 0;
    cacheDeleted = 0;
    deleted = 0;
    cleanupStarted = false;
    gone = 0;
    fatal: RemoteError | undefined;

    constructor(readonly plan: InternalPlan, readonly deps: RunDeps, private readonly emit: (e: RunEvent) => void) {
        this.runId = deps.newRunId ? deps.newRunId() : `run-${deps.now()}`;
        this.started = deps.now();
    }

    get stallMs(): number { return this.deps.stallMs ?? STALL_MS; }

    // Only the resolver's own plans may delete originals; anything else copies.
    get deletesOriginals(): boolean { return this.plan.plan.source === "algorithm"; }

    snapshot(): RemoteProgress {
        return {
            runId: this.runId, source: this.plan.plan.source, phase: this.phase, filesTotal: this.plan.files.length, filesDone: this.filesDone,
            filesVerified: this.verified.length, bytesTotal: this.plan.plan.totalBytes, bytesDone: this.bytesDone,
            current: [...this.inFlight].slice(0, 4), phaseDone: this.phaseDone, phaseTotal: this.phaseTotal,
            skippedCount: this.errors.length + this.plan.plan.skippedTotal, errors: [...this.shown], cancelRequested: this.cancel.soft,
        };
    }

    setPhase(phase: RemotePhase, total = 0): void {
        this.phase = phase;
        this.phaseDone = 0;
        this.phaseTotal = total;
        this.tick(true);
    }

    tick(force = false): void {
        const now = this.deps.now();
        if (!force && now - this.lastEmit < PROGRESS_INTERVAL_MS) return;
        this.lastEmit = now;
        this.emit(this.snapshot());
    }

    // Database bytes count only for the database phase: bytesTotal is the files' size.
    addBytes(n: number): void {
        if (this.phase === "database") this.phaseDone += n; else this.bytesDone += n;
        this.tick();
    }

    step(): void { this.phaseDone++; this.tick(); }

    fileStart(rel: string): void { this.inFlight.add(rel); this.tick(); }

    fileEnd(rel: string): void { this.inFlight.delete(rel); this.filesDone++; this.phaseDone++; this.tick(); }

    record(e: RemoteSkip): void {
        this.errors.push(e);
        this.shown.push(e);
        if (this.shown.length > ERRORS_KEPT) this.shown.shift();
    }

    summary(outcome: RemoteOutcome): RemoteSummary {
        const all = [...this.plan.plan.skipped, ...this.errors];
        const result: RemoteSummary = {
            runId: this.runId, source: this.plan.plan.source, outcome, destFolder: this.plan.request.destFolder, groups: this.plan.plan.groups,
            filesVerified: this.verified.length, bytesVerified: this.verified.reduce((s, v) => s + v.size, 0),
            mediaRowsImported: this.imported?.mediaRows ?? 0, cacheFilesCopied: this.cacheCopied, cacheDeleted: this.cacheDeleted,
            serverDeleted: this.deleted, serverKept: this.plan.files.length - this.deleted - this.gone,
            skipped: all.slice(0, SUMMARY_SKIPS_CAP), skippedTotal: this.plan.plan.skippedTotal + this.errors.length,
            notes: this.notes, warnings: [...new Set(this.warnings)], durationMs: this.deps.now() - this.started,
        };
        if (this.fatal) result.error = this.fatal;
        return result;
    }
}

const asSkip = (e: unknown): { reason: RemoteSkip["reason"]; detail: string } => {
    if (e instanceof RemoteSkipError) return { reason: e.reason, detail: e.message };
    if (e instanceof RemoteFailure) return { reason: e.code === "timeout" ? "timeout" : "network", detail: e.message };
    return { reason: "download-failed", detail: (e as Error)?.message ?? String(e) };
};

const downloadAll = async (run: Run, session: RemoteSession): Promise<void> => {
    const files = run.plan.files;
    run.setPhase("download", files.length);
    const worker = async (file: SelectedFile): Promise<void> => {
        run.fileStart(file.relPath);
        try {
            const dest = destPathFor(run.plan.request.destFolder, file.relPath, run.deps.platform);
            if (dest === null) throw new RemoteSkipError("write-failed", "The destination path would leave the destination folder");
            run.verified.push(await downloadVerified(session, run.deps.fsx, { ...file, localFinal: dest }, { signal: run.cancel, stallMs: run.stallMs }, (n) => run.addBytes(n)));
        } catch (e) {
            run.record({ relPath: file.relPath, ...asSkip(e) });
        } finally {
            run.fileEnd(file.relPath);
        }
    };
    await runPool(files, DOWNLOAD_PARALLEL, worker, () => run.cancel.soft);
};

const importRows = async (run: Run, dbPath: string | null): Promise<void> => {
    run.setPhase("import", run.verified.length);
    const server = dbPath !== null ? await run.deps.openServerDb(dbPath) : null;
    try {
        run.imported = await run.deps.importDb({
            // A listed file that is no media gets no row: the app could not show it.
            server, files: run.deletesOriginals ? run.verified : run.verified.filter(f => f.kind !== ""),
            groups: run.plan.groups, algorithm: run.plan.plan.algorithm ?? "",
            serverRoot: run.plan.serverRoot, destRoot: run.plan.request.destFolder,
        });
        run.warnings.push(...run.imported.warnings);
    } finally {
        server?.close();
    }
};

const copyCacheFiles = async (run: Run, session: RemoteSession): Promise<CacheCopyResult | null> => {
    const jobs = run.imported?.cacheJobs ?? [];
    if (jobs.length === 0) return null;
    run.setPhase("import", jobs.length);
    try {
        const r = await copyCache(session, run.deps.fsx, run.plan.serverRoot, run.plan.request.destFolder, jobs,
            { signal: run.cancel, stallMs: run.stallMs }, () => run.step());
        run.cacheCopied = r.copied;
        run.warnings.push(...r.warnings);
        const expected = jobs.reduce((n, j) => n + j.names.length, 0);
        const found = [...r.localOk.values()].reduce((n, set) => n + set.size, 0);
        if (expected > 0 && found === 0 && !run.cancel.soft) run.warnings.push("No thumbnail or frame files were found on the server for the copied media; they are regenerated when needed.");
        return r;
    } catch (e) {
        run.warnings.push(`Copying the thumbnails failed: ${(e as Error).message}`);
        return null;
    }
};

// Reconnects once when the connection dropped before phase 3.
const liveSession = async (run: Run, session: RemoteSession): Promise<RemoteSession | null> => {
    try {
        await session.lstat(run.plan.serverRoot);
        return session;
    } catch {
        try { return await run.deps.connect(run.plan.request); } catch { return null; }
    }
};

// A server original may go only when a verified copy is confirmed where the
// import left it: at its own path (indexed), or, for a file whose content
// the folder already held, at the tmp/R copy. A copy that could not be moved
// there is unindexed and never counts.
const splitByFinalCopy = (run: Run): { safe: VerifiedFile[]; refused: RemoteSkip[] } => {
    const placements = new Map((run.imported?.placements ?? []).map(p => [p.serverPath, p]));
    const safe: VerifiedFile[] = [];
    const refused: RemoteSkip[] = [];
    for (const v of run.verified) {
        const p = placements.get(v.serverPath);
        const finalPath = p?.kind === "duplicate" ? p.movedTo : v.localPath;
        if (finalPath !== null && run.deps.fsx.statSize(finalPath) === v.size) safe.push(v);
        else refused.push({ relPath: v.relPath, reason: "delete-refused", detail: "no verified copy at its final location in the destination" });
    }
    return { safe, refused };
};

const IGNORED_KEPT = ["cancelled", "the LSR CLI started on the server"];

const cleanup = async (run: Run, session: RemoteSession, cache: CacheCopyResult | null, sessions: RemoteSession[]): Promise<void> => {
    run.setPhase("cleanup", run.verified.length);
    run.cleanupStarted = true;
    const live = await liveSession(run, session);
    if (live === null) { run.notes.push("The connection was lost before the cleanup: the originals were kept on the server."); return; }
    if (live !== session) sessions.push(live);
    const root = run.plan.serverRoot;
    const lockCheck = async (): Promise<boolean> => (await checkLock(live, root)).state !== "busy";
    if (!(await lockCheck())) { run.notes.push("Originals kept: the LSR CLI started on the server."); return; }
    const { safe, refused } = splitByFinalCopy(run);
    for (const r of refused) run.record(r);
    const out = await deleteVerified(live, root, new Set(run.plan.files.map(f => f.serverPath)), safe,
        { signal: run.cancel, lockCheck, onEach: () => run.step() });
    run.deleted = out.deleted.length;
    run.gone = out.alreadyGone;
    for (const k of out.kept) if (!IGNORED_KEPT.includes(k.detail ?? "")) run.record(k);
    if (out.kept.some(k => k.detail === "the LSR CLI started on the server")) run.notes.push("Some originals were kept: the LSR CLI started on the server.");
    if (!run.cancel.soft) await cleanupCache(run, live, cache, new Set([...out.deleted, ...out.goneList]));
};

const cleanupCache = async (run: Run, session: RemoteSession, cache: CacheCopyResult | null, removed: Set<string>): Promise<void> => {
    const jobs = (run.imported?.cacheJobs ?? []).filter(j => removed.has(j.serverPath)).map(j => ({
        oldId: j.oldId, names: j.names.map(n => n.server), localOk: cache?.localOk.get(j.serverPath) ?? new Set<string>(),
    }));
    if (jobs.length === 0) return;
    const r = await deleteCacheFiles(session, run.plan.serverRoot, jobs, { signal: run.cancel });
    run.cacheDeleted = r.deleted;
    run.warnings.push(...r.warnings);
};

// The local copy of the server database to read the rows from: the plan's own
// (copy-only plans), or the one saved next to the destination's index.
const databasePath = async (run: Run, session: RemoteSession): Promise<string | null> => {
    const { deps, plan } = run;
    if (plan.serverDbPath !== undefined) return plan.serverDbPath;
    run.setPhase("database", plan.plan.serverDbBytes ?? 0);
    const savedPath = savedServerDbPathOf(plan.request.destFolder, plan.request.host, plan.serverRoot);
    const db = await provideServerDb(session, deps.fsx, { root: plan.serverRoot, savedPath, reload: plan.request.reloadServerDb === true },
        run.cancel, run.stallMs, (n) => run.addBytes(n));
    if (db.path === null) run.warnings.push("The server has no index.db: files were copied without database rows.");
    else run.notes.push(db.reused
        ? `Server database: the saved copy ${path.basename(db.path)} was reused (delete it, or tick "download it again", when the server changed).`
        : `Server database: downloaded and saved as ${path.basename(db.path)} in tmp/hashIndex; later runs reuse it.`);
    return db.path;
};

const execute = async (run: Run, sessions: RemoteSession[]): Promise<RemoteOutcome> => {
    const { deps, plan } = run;
    const session = await deps.connect(plan.request);
    sessions.push(session);
    if (run.deletesOriginals && (await checkLock(session, plan.serverRoot)).state === "busy") {
        throw new RemoteFailure("lock-busy", "The LSR CLI is running on the server. Wait for it to finish and retry.");
    }
    const dbPath = await databasePath(run, session);
    if (run.cancel.soft) return "cancelled";

    await downloadAll(run, session);
    if (run.cancel.soft) return "cancelled";

    try { await importRows(run, dbPath); } catch (e) {
        const known = e instanceof RemoteFailure ? e : null;
        run.fatal = known ? known.toError() : { code: "db-import", message: `Importing the database rows failed: ${(e as Error).message}` };
        run.notes.push("Nothing was deleted on the server.");
        return "failed";
    }
    const cache = await copyCacheFiles(run, session);
    if (run.cancel.soft) return "cancelled";
    const skipped = plan.plan.skippedTotal + run.errors.length;
    if (!run.deletesOriginals) return skipped > 0 ? "completed-with-errors" : "completed";

    await cleanup(run, session, cache, sessions);
    if (run.cancel.soft) return "cancelled";
    const keptOriginals = plan.files.length - run.deleted - run.gone > 0;
    return plan.plan.skippedTotal + run.errors.length > 0 || keptOriginals ? "completed-with-errors" : "completed";
};

export const createRunner = (deps: RunDeps): Runner => {
    let current: Run | null = null;
    return {
        isRunning: () => current !== null,
        progress: () => (current ? current.snapshot() : null),
        cancel(hard = false) {
            if (!current) return;
            if (current.cancel.soft || hard) current.cancel.requestHard(); else current.cancel.requestSoft();
            current.tick(true);
        },
        async run(plan, emit) {
            if (current) throw new RemoteFailure("busy", "A remote transfer is already running");
            const run = new Run(plan, deps, emit);
            current = run;
            const sessions: RemoteSession[] = [];
            let outcome: RemoteOutcome = "failed";
            try {
                outcome = await execute(run, sessions);
            } catch (e) {
                if (run.cancel.soft) outcome = "cancelled";
                else {
                    run.fatal = toRemoteError(e);
                    run.notes.push(run.cleanupStarted ? "The run stopped during the cleanup: originals not listed as deleted were kept on the server." : "Nothing was deleted on the server.");
                }
            } finally {
                if (outcome === "cancelled") {
                    run.notes.push(run.deletesOriginals ? "Cancelled: originals that were not yet removed stay on the server."
                        : "Cancelled: the files copied so far stay in the destination. Nothing was changed on the server.");
                }
                run.setPhase("finishing");
                for (const s of sessions) s.close();
                current = null;
            }
            const summary = run.summary(outcome);
            emit(summary);
            return summary;
        },
    };
};
