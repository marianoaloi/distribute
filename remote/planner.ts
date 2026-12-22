import path from "path";
import type { RemoteRequest, RemoteSkip } from "../types/remote";
import { RemoteFailure } from "./errors";
import { assertLockFree } from "./lock";
import { buildRemotePlan, normalizeReportPaths } from "./plan";
import type { InternalPlan } from "./plan";
import { createCaseCollisionGuard, destPathFor, isAppTmpPath, posixInside, windowsPathProblem } from "./pathMap";
import { parseReport, selectGroups } from "./reportSelect";
import type { MemberVerdict, SelectedFile } from "./reportSelect";
import type { RemotePlan, RemoteServerDbAction } from "../types/remote";
import { savedServerDbPathOf, serverDbPathOf } from "./serverDb";
import type { RemoteSession } from "./sshSession";

// The dry run: reads the report and decides what a run would bring. Nothing
// is written anywhere (no mkdir, no temp file, no DB write).

const REPORT_MAX_BYTES = 256 * 1024 * 1024;
export const FINGERPRINT_VERSION = 2;

// What the planner may know about an existing destination index.db.
export interface DestDbState { userVersion: number; hasRows: boolean; pathFormat: string | null; idFormat: string | null }

export interface PlanFs {
    exists(p: string): boolean;
    isDirectory(p: string): boolean;
    isWritable(p: string): boolean;
    freeBytes(p: string): number | null;
    // Size of a regular file, null when there is none.
    fileSize(p: string): number | null;
    // null when the file does not exist; read-only, never creates anything.
    destDbState(dbPath: string): DestDbState | null;
}

export interface PlannerDeps { fsx: PlanFs; platform: string; newId: () => string }

export const destDbPathOf = (dest: string): string => path.join(dest, "tmp", "hashIndex", "index.db");

// The nearest existing ancestor of the destination must be a writable
// folder (the run creates the rest); the destination is never created here.
export const checkDestination = (dest: string, f: PlanFs): string => {
    let existing = path.resolve(dest);
    while (!f.exists(existing)) {
        const parent = path.dirname(existing);
        if (parent === existing) break;
        existing = parent;
    }
    if (!f.isDirectory(existing)) throw new RemoteFailure("dest-invalid", "The destination is not a folder");
    if (!f.isWritable(existing)) throw new RemoteFailure("dest-invalid", "The destination folder is not writable");
    return existing;
};

// An existing index with rows must already be in the current format: the
// schema setup would wipe the fingerprints of an older version.
export const checkDestDb = (dest: string, f: PlanFs): void => {
    const state = f.destDbState(destDbPathOf(dest));
    if (!state || !state.hasRows) return;
    if (state.userVersion !== FINGERPRINT_VERSION || state.pathFormat !== "relative" || state.idFormat !== "content") {
        throw new RemoteFailure("dest-db-format", "Open the destination folder once in the app so its index is converted to the current format, then retry.");
    }
};

// Files of the plan whose local path is already taken.
export const countOverwrites = (files: readonly SelectedFile[], destFolder: string, deps: PlannerDeps): number => files.filter(f => {
    const dest = destPathFor(destFolder, f.relPath, deps.platform);
    return dest !== null && deps.fsx.exists(dest);
}).length;

// Everything a planner asks about one server file, in the order that keeps a
// rejected file from ever reaching the server.
export const memberChecker = (root: string, destFolder: string, session: RemoteSession, deps: PlannerDeps) => {
    const guard = createCaseCollisionGuard(deps.platform);
    const skip = (relPath: string, reason: RemoteSkip["reason"], detail?: string): MemberVerdict => ({ kind: "skip", skip: { relPath, reason, detail } });
    let realRoot: Promise<string | null> | null = null;
    // A link in a parent folder can lead out of the root: the real path must stay below the real root.
    const staysInside = async (serverPath: string, rel: string): Promise<boolean> => {
        realRoot = realRoot ?? session.realpath(root);
        const base = await realRoot;
        return base !== null && (await session.realpath(serverPath)) === path.posix.join(base, rel);
    };
    return async (m: { path: string }): Promise<MemberVerdict> => {
        const rel = posixInside(root, m.path);
        if (rel === null) return skip(m.path, "outside-root");
        if (isAppTmpPath(rel)) return skip(rel, "app-tmp-folder");
        const problem = windowsPathProblem(rel, destFolder, deps.platform);
        if (problem) return skip(rel, problem.reason, problem.detail);
        const st = await session.lstat(m.path);
        if (st === null) return { kind: "gone" };
        if (st.isSymlink) return skip(rel, "symlink");
        if (!st.isFile) return skip(rel, "not-regular-file");
        if (!(await staysInside(m.path, rel))) return skip(rel, "outside-root", "the path leaves the root through a link");
        if (!guard.claim(rel)) return skip(rel, "case-collision");
        return { kind: "ok", size: st.size, mtimeSec: st.mtimeSec };
    };
};

export const buildPlan = async (
    session: RemoteSession, req: RemoteRequest, deps: PlannerDeps,
): Promise<{ plan: RemotePlan; internal: InternalPlan }> => {
    const freeAt = checkDestination(req.destFolder, deps.fsx);
    checkDestDb(req.destFolder, deps.fsx);
    const report = normalizeReportPaths(parseReport((await session.readFile(req.reportPath, REPORT_MAX_BYTES)).toString("utf8")));
    if (report.root === "/") throw new RemoteFailure("report-invalid", "The report root cannot be the server's root folder");
    const lock = await assertLockFree(session, report.root);
    const sel = await selectGroups(report, req.algorithm, req.maxGroups, memberChecker(report.root, req.destFolder, session, deps));
    // A saved copy of the server database is reused unless a reload was asked.
    const savedPath = savedServerDbPathOf(req.destFolder, req.host, report.root);
    const savedBytes = deps.fsx.fileSize(savedPath);
    const reuse = savedBytes !== null && req.reloadServerDb !== true;
    const db = reuse ? null : await session.lstat(serverDbPathOf(report.root));
    const dbAction: RemoteServerDbAction = reuse ? "reuse" : db === null ? "none" : savedBytes === null ? "download" : "reload";
    const plan = buildRemotePlan({
        planId: deps.newId(), source: "algorithm", algorithm: req.algorithm, query: null, passedOver: null, destFolder: req.destFolder,
        serverRoot: report.root, groupsAvailable: sel.groupsAvailable, groups: sel.groups,
        files: sel.files, skipped: sel.skipped, alreadyGone: sel.alreadyGone,
        overwrites: countOverwrites(sel.files, req.destFolder, deps), serverDbBytes: db ? db.size : null,
        serverDbFile: path.basename(savedPath), serverDbAction: dbAction, serverDbSavedBytes: savedBytes,
        freeBytes: deps.fsx.freeBytes(freeAt), lock,
        warnings: dbAction === "none" ? ["The server has no index.db: files will be copied without database rows."] : [],
    });
    const internal: InternalPlan = {
        plan, request: req, serverRoot: report.root, files: sel.files, groups: sel.selectedGroups, allSkipped: sel.skipped,
    };
    return { plan, internal };
};
