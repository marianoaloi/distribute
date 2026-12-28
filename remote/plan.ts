import path from "path";
import type {
    RemoteAlgorithm, RemoteConnection, RemotePassedOver, RemotePlan, RemoteServerDbAction, RemoteSkip, RemoteSource,
} from "../types/remote";
import type { ParsedReport, SelectedFile, SelectedGroup } from "./reportSelect";

// Pure bookkeeping around a plan: what the main process keeps under planId
// (never sent to the renderer: it holds the server paths a run may touch)
// and the numbers the confirmation step shows.

export const PLAN_SKIP_CAP = 200;
export const PLAN_SAMPLE_SIZE = 10;

export interface InternalPlan {
    plan: RemotePlan;
    request: RemoteConnection & { destFolder: string; reloadServerDb?: boolean };
    serverRoot: string;
    files: SelectedFile[];
    groups: SelectedGroup[];
    // The copy of the server database to read the rows from. Unset: the run
    // provides its own (the saved copy next to the destination, or a download).
    serverDbPath?: string;
    // Every skip found while planning (plan.skipped is the capped copy).
    allSkipped: RemoteSkip[];
}

export const capList = <T>(list: readonly T[], n: number): T[] => list.slice(0, n);

export const totalBytesOf = (files: readonly SelectedFile[]): number => files.reduce((sum, f) => sum + f.size, 0);

// Every member path made absolute and normalized, so "root/../x" is seen
// for what it is (outside the root) and a relative path is read from the root.
export const normalizeReportPaths = (report: ParsedReport): ParsedReport => ({
    root: path.posix.normalize(report.root).replace(/(.)\/+$/, "$1"),
    groups: report.groups.map(g => ({
        ...g,
        members: g.members.map(m => ({
            ...m,
            path: path.posix.normalize(m.path.startsWith("/") ? m.path : `${report.root}/${m.path}`),
        })),
    })),
});

export interface PlanInput {
    planId: string;
    source: RemoteSource;
    algorithm: RemoteAlgorithm | null;
    query: string | null;
    passedOver: RemotePassedOver | null;
    destFolder: string;
    serverRoot: string;
    groupsAvailable: number;
    groups: number;
    files: SelectedFile[];
    skipped: RemoteSkip[];
    alreadyGone: number;
    overwrites: number;
    serverDbBytes: number | null;
    serverDbFile: string;
    serverDbAction: RemoteServerDbAction;
    serverDbSavedBytes: number | null;
    freeBytes: number | null;
    lock: "free" | "stale";
    warnings: string[];
}

export const buildRemotePlan = (i: PlanInput): RemotePlan => {
    const totalBytes = totalBytesOf(i.files);
    const warnings = [...i.warnings];
    if (i.freeBytes !== null && i.freeBytes < totalBytes + (i.serverDbBytes ?? 0)) {
        warnings.push("The destination may not have enough free space for the files and the server database copy.");
    }
    if (i.lock === "stale") warnings.push("A stale LSR lock file was found on the server (its process is not running).");
    return {
        planId: i.planId, source: i.source, algorithm: i.algorithm, query: i.query, passedOver: i.passedOver,
        serverRoot: i.serverRoot, destFolder: i.destFolder,
        groupsAvailable: i.groupsAvailable, groups: i.groups, files: i.files.length, totalBytes,
        overwrites: i.overwrites, alreadyGone: i.alreadyGone,
        skipped: capList(i.skipped, PLAN_SKIP_CAP), skippedTotal: i.skipped.length,
        sample: i.files.slice(0, PLAN_SAMPLE_SIZE).map(f => f.relPath),
        serverDbBytes: i.serverDbBytes, serverDbFile: i.serverDbFile, serverDbAction: i.serverDbAction,
        serverDbSavedBytes: i.serverDbSavedBytes, freeBytes: i.freeBytes, lock: i.lock, warnings,
    };
};
