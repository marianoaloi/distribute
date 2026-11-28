import path from "path";
import type { RemoteSkip } from "../types/remote";
import type { CancelToken } from "./cancel";
import { SAFE_CACHE_NAME } from "./cacheCopy";
import { posixInside } from "./pathMap";
import type { RemoteSession } from "./sshSession";
import type { VerifiedFile } from "./transfer";

// Phase 3: the only code that removes anything on the server. It accepts
// nothing but VerifiedFile values, and re-checks each one right before the
// SFTP unlink (no shell involved).

export interface DeleteOptions {
    signal: CancelToken;
    // True when the CLI lock is free; asked before the first delete and
    // again every LOCK_RECHECK_EVERY files. False stops everything.
    lockCheck: () => Promise<boolean>;
    onEach?: () => void;
}

export interface DeleteOutcome {
    deleted: string[]; // server paths removed
    kept: RemoteSkip[]; // originals left on the server, with the reason
    alreadyGone: number;
    goneList: string[]; // server paths that no longer existed
}

const LOCK_RECHECK_EVERY = 200;

const refuse = (v: VerifiedFile, reason: RemoteSkip["reason"], detail: string): RemoteSkip => ({ relPath: v.relPath, reason, detail });

// null when v may be removed, else the reason it may not.
const staticProblem = (v: VerifiedFile, root: string, planned: ReadonlySet<string>): RemoteSkip | null => {
    if (!planned.has(v.serverPath)) return refuse(v, "delete-refused", "not a member of the plan");
    if (v.serverPath !== path.posix.normalize(v.serverPath) || posixInside(root, v.serverPath) === null) {
        return refuse(v, "delete-refused", "outside the report root");
    }
    return null;
};

const deleteOne = async (
    session: RemoteSession, v: VerifiedFile, root: string, realRoot: string, planned: ReadonlySet<string>, out: DeleteOutcome,
): Promise<void> => {
    const problem = staticProblem(v, root, planned);
    if (problem) { out.kept.push(problem); return; }
    try {
        const st = await session.lstat(v.serverPath);
        if (st === null) { out.alreadyGone++; out.goneList.push(v.serverPath); return; }
        if (st.isSymlink || !st.isFile) { out.kept.push(refuse(v, "delete-refused", "not a regular file")); return; }
        if (st.size !== v.size || st.mtimeSec !== v.mtimeSec) {
            out.kept.push(refuse(v, "delete-refused-changed", "the file changed after it was verified"));
            return;
        }
        // A link in a parent folder must not lead the unlink out of the root.
        const rel = posixInside(root, v.serverPath) as string;
        if ((await session.realpath(v.serverPath)) !== path.posix.join(realRoot, rel)) {
            out.kept.push(refuse(v, "delete-refused", "path leaves the root through a link"));
            return;
        }
        await session.unlink(v.serverPath);
        out.deleted.push(v.serverPath);
    } catch (e) {
        out.kept.push(refuse(v, "delete-failed", (e as Error).message));
    }
};

// A lock check that cannot be answered counts as busy: stop, keep the rest.
const lockFree = async (opts: DeleteOptions): Promise<boolean> => {
    try { return await opts.lockCheck(); } catch { return false; }
};

export const deleteVerified = async (
    session: RemoteSession, root: string, plannedPaths: ReadonlySet<string>, verified: readonly VerifiedFile[], opts: DeleteOptions,
): Promise<DeleteOutcome> => {
    const out: DeleteOutcome = { deleted: [], kept: [], alreadyGone: 0, goneList: [] };
    const keepRest = (from: number, detail: string): void => {
        for (let j = from; j < verified.length; j++) out.kept.push(refuse(verified[j], "delete-refused", detail));
    };
    let realRoot: string | null = null;
    try { realRoot = await session.realpath(root); } catch { realRoot = null; }
    if (realRoot === null) { keepRest(0, "the root folder could not be resolved"); return out; }
    for (let i = 0; i < verified.length; i++) {
        if (opts.signal.soft) { keepRest(i, "cancelled"); break; }
        if (i % LOCK_RECHECK_EVERY === 0 && !(await lockFree(opts))) { keepRest(i, "the LSR CLI started on the server"); break; }
        await deleteOne(session, verified[i], root, realRoot, plannedPaths, out);
        opts.onEach?.();
    }
    return out;
};

export interface CacheDeleteJob { oldId: string; names: string[]; localOk: ReadonlySet<string> }

// Phase 3b: cache files of media whose original is gone. Failures are
// warnings only; a name is removed only when its local copy is confirmed.
export const deleteCacheFiles = async (
    session: RemoteSession, root: string, jobs: readonly CacheDeleteJob[], opts: { signal: CancelToken },
): Promise<{ deleted: number; warnings: string[] }> => {
    let deleted = 0;
    let failed = 0;
    // tmp/frames could itself be a link out of the root: check it once.
    let framesOk = false;
    try {
        const realRoot = await session.realpath(root);
        framesOk = realRoot !== null && (await session.realpath(`${root}/tmp/frames`)) === path.posix.join(realRoot, "tmp", "frames");
    } catch { framesOk = false; }
    if (!framesOk) return { deleted: 0, warnings: jobs.length > 0 ? ["The server cache folder could not be verified inside the root: its files were kept."] : [] };
    for (const job of jobs) {
        for (const name of job.names) {
            if (opts.signal.soft) return { deleted, warnings: failed > 0 ? [`${failed} cache file(s) could not be removed on the server.`] : [] };
            if (!job.localOk.has(name) || !SAFE_CACHE_NAME.test(name) || !name.startsWith(`${job.oldId}_`) && name !== `${job.oldId}.jpg`) continue;
            const p = `${root}/tmp/frames/${name}`;
            if (posixInside(root, p) !== `tmp/frames/${name}`) continue;
            try {
                const st = await session.lstat(p);
                if (st === null) continue;
                if (st.isSymlink || !st.isFile) { failed++; continue; }
                await session.unlink(p);
                deleted++;
            } catch {
                failed++;
            }
        }
    }
    return { deleted, warnings: failed > 0 ? [`${failed} cache file(s) could not be removed on the server.`] : [] };
};
