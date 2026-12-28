import type { RemoteAlgorithm, RemoteSkip } from "../types/remote";
import { RemoteFailure } from "./errors";
import { relativeMemberPath } from "./pathMap";

// Reading the CLI's report (reporting/report.ts) and choosing which groups
// and files a run brings. Pure: what the server really holds is answered by
// the injected check.

export interface ReportMember {
    id: string;
    path: string;
    size: number;
    kind: string;
    mime: string;
    hasAudio: boolean;
    contentMd5: string | null;
    missing: boolean;
    role: string;
}

export interface ReportGroup { algorithm: string; groupId: string; members: ReportMember[] }
export interface ParsedReport { root: string; groups: ReportGroup[] }

const invalid = (why: string): RemoteFailure => new RemoteFailure("report-invalid", `The report is not a valid LSR report: ${why}`);

const toMember = (raw: unknown, where: string): ReportMember => {
    const m = raw as Record<string, unknown> | null;
    if (typeof m !== "object" || m === null) throw invalid(`${where} is not an object`);
    if (typeof m.id !== "string" || typeof m.path !== "string") throw invalid(`${where} lacks id or path`);
    return {
        id: m.id,
        path: m.path,
        size: typeof m.size === "number" ? m.size : 0,
        kind: typeof m.kind === "string" ? m.kind : "",
        mime: typeof m.mime === "string" ? m.mime : "",
        hasAudio: m.hasAudio === true,
        contentMd5: typeof m.contentMd5 === "string" ? m.contentMd5 : null,
        missing: m.missing === true,
        role: typeof m.role === "string" ? m.role : "",
    };
};

const toGroup = (raw: unknown, index: number): ReportGroup => {
    const g = raw as Record<string, unknown> | null;
    if (typeof g !== "object" || g === null) throw invalid(`group ${index} is not an object`);
    if (typeof g.algorithm !== "string" || typeof g.groupId !== "string") throw invalid(`group ${index} lacks algorithm or groupId`);
    if (!Array.isArray(g.members)) throw invalid(`group ${index} has no members list`);
    return {
        algorithm: g.algorithm,
        groupId: g.groupId,
        members: g.members.map((m, i) => toMember(m, `group ${index} member ${i}`)),
    };
};

export const parseReport = (text: string): ParsedReport => {
    let json: unknown;
    try { json = JSON.parse(text); } catch { throw invalid("it is not JSON"); }
    const r = json as Record<string, unknown> | null;
    if (typeof r !== "object" || r === null) throw invalid("it is not an object");
    if (typeof r.root !== "string" || !r.root.startsWith("/")) throw invalid("root is missing or not an absolute path");
    if (!Array.isArray(r.groups)) throw invalid("groups is missing");
    return { root: r.root, groups: r.groups.map(toGroup) };
};

// What the planner learned about one member on the server.
export type MemberVerdict =
    | { kind: "ok"; size: number; mtimeSec: number }
    | { kind: "gone" }
    | { kind: "skip"; skip: RemoteSkip };

export interface SelectedFile {
    serverPath: string;
    relPath: string;
    size: number;
    mtimeSec: number;
    memberIds: string[];
    groupIds: string[];
    // Report facts, used when the server database has no row for the file.
    kind: string;
    mime: string;
    hasAudio: boolean;
    contentMd5: string | null;
}

// A selected group: the report ids of ALL its members and where each one
// lands (null when its path is outside the root), so a pixel group can be
// rebuilt in the destination from members brought by earlier runs too.
export interface SelectedGroup { groupId: string; memberIds: string[]; memberRels: Array<string | null> }

export interface Selection {
    groupsAvailable: number;
    groups: number;
    selectedGroups: SelectedGroup[];
    files: SelectedFile[];
    skipped: RemoteSkip[];
    alreadyGone: number;
}

export type MemberCheck = (member: ReportMember) => Promise<MemberVerdict>;

const LOOKAHEAD_GROUPS = 8;

// A verdict is asked once per server path; a member in several groups reuses it.
const memoize = (ask: MemberCheck): MemberCheck => {
    const cache = new Map<string, Promise<MemberVerdict>>();
    return (m) => {
        let v = cache.get(m.path);
        if (!v) { v = ask(m); cache.set(m.path, v); }
        return v;
    };
};

interface Acc {
    out: Selection;
    byPath: Map<string, SelectedFile>;
    reported: Set<string>;
    root: string;
}

const consumeGroup = (g: ReportGroup, verdicts: MemberVerdict[], acc: Acc): void => {
    let brought = 0;
    g.members.forEach((m, k) => {
        const v = verdicts[k];
        if (v.kind === "gone") { if (!acc.reported.has(m.path)) { acc.reported.add(m.path); acc.out.alreadyGone++; } return; }
        if (v.kind === "skip") { if (!acc.reported.has(m.path)) { acc.reported.add(m.path); acc.out.skipped.push(v.skip); } return; }
        brought++;
        const known = acc.byPath.get(m.path);
        if (known) {
            known.groupIds.push(g.groupId);
            if (!known.memberIds.includes(m.id)) known.memberIds.push(m.id);
            return;
        }
        const file: SelectedFile = {
            serverPath: m.path, relPath: relativeMemberPath(acc.root, m.path) ?? m.path, size: v.size, mtimeSec: v.mtimeSec,
            memberIds: [m.id], groupIds: [g.groupId], kind: m.kind, mime: m.mime, hasAudio: m.hasAudio, contentMd5: m.contentMd5,
        };
        acc.byPath.set(m.path, file);
        acc.out.files.push(file);
    });
    if (brought === 0) return;
    acc.out.groups++;
    acc.out.selectedGroups.push({
        groupId: g.groupId, memberIds: g.members.map(m => m.id), memberRels: g.members.map(m => relativeMemberPath(acc.root, m.path)),
    });
};

// Walks the groups of `algorithm` in report order; a group counts only when
// it still has a file to bring, so the next run continues where this stopped.
// Members flagged missing in the report are never asked about.
export const selectGroups = async (
    report: ParsedReport, algorithm: RemoteAlgorithm, maxGroups: number, check: MemberCheck,
): Promise<Selection> => {
    const ask = memoize(check);
    const all = report.groups.filter(g => g.algorithm === algorithm);
    const acc: Acc = {
        out: { groupsAvailable: all.length, groups: 0, selectedGroups: [], files: [], skipped: [], alreadyGone: 0 },
        byPath: new Map(), reported: new Set(), root: report.root,
    };
    const verdictsOf = (g: ReportGroup): Promise<MemberVerdict[]> =>
        Promise.all(g.members.map(m => (m.missing ? Promise.resolve<MemberVerdict>({ kind: "gone" }) : ask(m))));
    for (let i = 0; i < all.length && acc.out.groups < maxGroups; i += LOOKAHEAD_GROUPS) {
        const batch = all.slice(i, i + LOOKAHEAD_GROUPS);
        const verdicts = await Promise.all(batch.map(verdictsOf));
        for (let b = 0; b < batch.length && acc.out.groups < maxGroups; b++) consumeGroup(batch[b], verdicts[b], acc);
    }
    return acc.out;
};
