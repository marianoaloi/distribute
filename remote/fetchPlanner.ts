import path from "path";
import * as mimeTypes from "mime-types";
import { describeClassFilter, groupResolver, hasClass, matchesClassFilter, matchesClassPresence, normalizeClassFilter } from "../src/lib/classMatch";
import type { ClassFilterGroup } from "../src/entity/FilterMedia";
import type { RemoteDbInfo, RemoteDbInfoResult, RemoteFetchQuery, RemoteFetchRequest, RemotePassedOver, RemotePlan, RemoteSkip } from "../types/remote";
import { RemoteFailure, toRemoteError } from "./errors";
import { classesByMedia, findMediaByPath, mediaByRowids, mediaRowids, readDbInfo } from "./mediaQuery";
import type { DbMedia } from "./mediaQuery";
import { buildRemotePlan } from "./plan";
import type { InternalPlan } from "./plan";
import { absoluteMemberPath, destPathFor, posixInside } from "./pathMap";
import { checkDestDb, checkDestination, countOverwrites, memberChecker } from "./planner";
import type { PlannerDeps } from "./planner";
import type { MemberVerdict, SelectedFile } from "./reportSelect";
import type { ClosableSqlDb, SqlDb } from "./sqlDb";
import type { RemoteSession } from "./sshSession";

// The dry run of the two copy-only downloads: a list of absolute server paths,
// or a random sample of the media matching a class/type query. Both read a
// copy of the server database that is already on this PC. Nothing is written,
// and the LSR lock is not checked: the run only reads media files and frames
// that a finished index already knows.

export interface FetchPlannerDeps extends PlannerDeps {
    // null when the file does not exist.
    openServerDb(file: string): Promise<ClosableSqlDb | null>;
    random(): number; // [0, 1)
}

const CHECK_PARALLEL = 8;
const QUERY_BATCH = 200;

const withDb = async <T>(deps: FetchPlannerDeps, file: string, use: (db: SqlDb, info: RemoteDbInfo) => Promise<T>): Promise<T> => {
    let db: ClosableSqlDb | null = null;
    let info: RemoteDbInfo;
    try {
        db = await deps.openServerDb(file);
        if (db === null) throw new RemoteFailure("db-open", "The server database file was not found on this PC.");
        info = readDbInfo(db, file);
    } catch (e) {
        db?.close();
        throw e instanceof RemoteFailure ? e : new RemoteFailure("db-open", `The server database could not be read: ${(e as Error).message}`);
    }
    try { return await use(db, info); } finally { db.close(); }
};

export const readServerDbInfo = async (deps: FetchPlannerDeps, file: string): Promise<RemoteDbInfoResult> => {
    try { return { ok: true, info: await withDb(deps, file, async (_db, info) => info) }; } catch (e) {
        return { ok: false, path: file, error: toRemoteError(e) };
    }
};

type Check = (serverPath: string) => Promise<MemberVerdict>;
type Facts = Pick<SelectedFile, "kind" | "mime" | "hasAudio" | "contentMd5" | "memberIds">;

interface Picked { files: SelectedFile[]; skipped: RemoteSkip[]; passedOver: RemotePassedOver | null; query: string | null; warnings: string[] }

// A file the server database does not know (added since): what its name says.
// kind "" means it is no media, so it is copied without a database row.
const factsFromName = (rel: string): Facts => {
    const mime = mimeTypes.lookup(rel) || "";
    const kind = mime === "image/gif" ? "gif" : mime.startsWith("video/") ? "video" : mime.startsWith("image/") ? "image" : "";
    return { kind, mime, hasAudio: false, contentMd5: null, memberIds: [] };
};

const factsOf = (m: DbMedia): Facts => ({ kind: m.kind, mime: m.mime, hasAudio: m.hasAudio, contentMd5: m.contentMd5, memberIds: [m.id] });

const toFile = (serverPath: string, relPath: string, v: { size: number; mtimeSec: number }, facts: Facts): SelectedFile =>
    ({ serverPath, relPath, size: v.size, mtimeSec: v.mtimeSec, groupIds: [], ...facts });

const pickList = async (db: SqlDb, root: string, paths: readonly string[], check: Check): Promise<Picked> => {
    const out: Picked = { files: [], skipped: [], passedOver: null, query: null, warnings: [] };
    const wanted = [...new Set(paths.map(p => path.posix.normalize(p)))];
    let unknown = 0;
    for (let i = 0; i < wanted.length; i += CHECK_PARALLEL) {
        const batch = wanted.slice(i, i + CHECK_PARALLEL);
        const verdicts = await Promise.all(batch.map(check));
        batch.forEach((serverPath, k) => {
            const v = verdicts[k];
            const rel = posixInside(root, serverPath);
            if (v.kind === "skip") { out.skipped.push(v.skip); return; }
            if (v.kind === "gone" || rel === null) { out.skipped.push({ relPath: rel ?? serverPath, reason: "not-found" }); return; }
            const known = findMediaByPath(db, root, rel);
            if (!known) unknown++;
            out.files.push(toFile(serverPath, rel, v, known ? factsOf(known) : factsFromName(rel)));
        });
    }
    if (unknown > 0) out.warnings.push(`${unknown} file(s) are not in the saved server database: they are copied without fingerprints, detections or thumbnails.`);
    return out;
};

type SampleQuery = Extract<RemoteFetchQuery, { kind: "sample" }>;

// A condition the database cannot answer must stop the request: dropping it
// would quietly bring media the user did not ask for.
const checkedFilter = (q: SampleQuery, info: RemoteDbInfo): ClassFilterGroup[] => {
    const filter = normalizeClassFilter(q.classFilter);
    const groups = new Set(info.groups.map(g => g.name));
    for (const term of filter.flat()) {
        const missing = term.group ? !groups.has(term.group) : !info.classNames.includes(term.className);
        if (missing) throw new RemoteFailure("invalid-request", `The server database has no ${term.group ? "group" : "class"} "${term.group ?? term.className}".`);
    }
    return filter;
};

const describeQuery = (q: SampleQuery, filter: ClassFilterGroup[]): string => [
    q.mediaType === "all" ? "all media" : `only ${q.mediaType}`,
    ...(q.classPresence === "" ? [] : [q.classPresence === "with" ? "has a class" : "without class"]),
    ...(filter.length === 0 ? [] : [describeClassFilter(filter)]),
].join("; ");

// Walks the media in random order until enough of them match, exist on the
// server and are not in the destination yet. Only the media walked are read,
// in batches, so a large database never blocks the app.
const pickSample = async (db: SqlDb, info: RemoteDbInfo, q: SampleQuery, deps: FetchPlannerDeps, destFolder: string, check: Check): Promise<Picked> => {
    const filter = checkedFilter(q, info);
    const resolve = groupResolver(info.groups, info.classNames);
    const needsClasses = filter.length > 0 || q.classPresence !== "";
    const passedOver: RemotePassedOver = { inDestination: 0, gone: 0, unusable: 0 };
    const files: SelectedFile[] = [];
    const pool = mediaRowids(db, q.mediaType);

    const consider = async (candidates: DbMedia[]): Promise<void> => {
        for (let i = 0; i < candidates.length && files.length < q.size;) {
            // Never asks about more files than are still needed.
            const batch = candidates.slice(i, i + Math.min(CHECK_PARALLEL, q.size - files.length));
            i += batch.length;
            const verdicts = await Promise.all(batch.map(m => check(absoluteMemberPath(info.serverRoot, m.relPath))));
            batch.forEach((m, k) => {
                const v = verdicts[k];
                if (v.kind === "gone") passedOver.gone++;
                else if (v.kind === "skip") passedOver.unusable++;
                else files.push(toFile(absoluteMemberPath(info.serverRoot, m.relPath), m.relPath, v, factsOf(m)));
            });
        }
    };

    for (let start = 0; start < pool.length && files.length < q.size; start += QUERY_BATCH) {
        const end = Math.min(start + QUERY_BATCH, pool.length);
        // Fisher-Yates, only as far as the walk goes.
        for (let i = start; i < end; i++) {
            const j = i + Math.floor(deps.random() * (pool.length - i));
            [pool[i], pool[j]] = [pool[j], pool[i]];
        }
        const media = mediaByRowids(db, info.serverRoot, pool.slice(start, end));
        const classes = needsClasses ? classesByMedia(db, media.map(m => m.id)) : new Map();
        const matching = media.filter(m => matchesClassPresence(hasClass(classes.get(m.id)), q.classPresence)
            && matchesClassFilter(classes.get(m.id), filter, resolve));
        const fresh = matching.filter(m => {
            const dest = destPathFor(destFolder, m.relPath, deps.platform);
            return dest === null || !deps.fsx.exists(dest);
        });
        passedOver.inDestination += matching.length - fresh.length;
        await consider(fresh);
        await new Promise<void>(r => setImmediate(r)); // let the window breathe
    }
    const warnings = files.length < q.size ? [`Only ${files.length} of the ${q.size} requested media were found for this query.`] : [];
    return { files, skipped: [], passedOver, query: describeQuery(q, filter), warnings };
};

export const buildFetchPlan = async (
    session: RemoteSession, req: RemoteFetchRequest, deps: FetchPlannerDeps,
): Promise<{ plan: RemotePlan; internal: InternalPlan }> => {
    const freeAt = checkDestination(req.destFolder, deps.fsx);
    checkDestDb(req.destFolder, deps.fsx);
    const { query } = req;
    const { picked, serverRoot } = await withDb(deps, req.dbPath, async (db, info) => {
        const ask = memberChecker(info.serverRoot, req.destFolder, session, deps);
        const check: Check = (serverPath) => ask({ path: serverPath });
        return {
            serverRoot: info.serverRoot,
            picked: query.kind === "list" ? await pickList(db, info.serverRoot, query.paths, check)
                : await pickSample(db, info, query, deps, req.destFolder, check),
        };
    });
    const plan = buildRemotePlan({
        planId: deps.newId(), source: query.kind, algorithm: null, query: picked.query, passedOver: picked.passedOver,
        destFolder: req.destFolder, serverRoot, groupsAvailable: 0, groups: 0, files: picked.files, skipped: picked.skipped, alreadyGone: 0,
        overwrites: countOverwrites(picked.files, req.destFolder, deps), serverDbBytes: null, serverDbFile: path.basename(req.dbPath),
        serverDbAction: "reuse", serverDbSavedBytes: deps.fsx.fileSize(req.dbPath), freeBytes: deps.fsx.freeBytes(freeAt), lock: "free",
        warnings: picked.warnings,
    });
    return {
        plan,
        internal: { plan, request: req, serverRoot, files: picked.files, groups: [], allSkipped: picked.skipped, serverDbPath: req.dbPath },
    };
};
