// Which frames of each media made it join its duplicate group, for the
// duplicates grid's highlight (frameCollageTile.tsx): the matched frames stay
// opaque, the others are dimmed. A group often forms on a black or logo
// screen only, and this shows it. Each rule is the one that formed the group
// (pixel: duplicateFinder's scan, the others: HashStore's queries) applied
// inside one group. Pure - the rows come from matchedFrames.ts.
import {
    BLUR_FRAME_SECOND_TOLERANCE, BLUR_LENGTH_TOLERANCE, BLUR_MIN_SAME_FRAMES, framesMatch, OBJECT_IOU_MIN,
} from "./duplicateMath";

export const MATCH_ALGORITHMS = ["pixel", "objects", "frames", "blurFrames"] as const;
export type MatchAlgorithm = typeof MATCH_ALGORITHMS[number];

// One frame (item) of a media; position is '' for an image.
export interface FrameRow {
    mediaId: string;
    position: string;
}

export interface PixelFrameRow extends FrameRow {
    baseGrey: Uint8Array;
    baseMd5: string | null;
    blur: string | null;
    contentMd5: string | null;
}

export interface BlurFrameRow extends FrameRow {
    seconds: number;
    blur: string;
}

// One detected box of a frame (normalised coordinates).
export interface BoxRow extends FrameRow {
    classId: number;
    x: number;
    y: number;
    w: number;
    h: number;
}

// mediaId -> positions of its matched frames.
export type MatchedFrames = Map<string, Set<string>>;

const mark = (out: MatchedFrames, row: FrameRow): void => {
    const positions = out.get(row.mediaId);
    if (positions) positions.add(row.position);
    else out.set(row.mediaId, new Set([row.position]));
};

const groupBy = <T, K>(rows: readonly T[], keyOf: (row: T) => K): Map<K, T[]> => {
    const groups = new Map<K, T[]>();
    for (const row of rows) {
        const key = keyOf(row);
        const group = groups.get(key);
        if (group) group.push(row);
        else groups.set(key, [row]);
    }
    return groups;
};

// Marks every row that `same` pairs with a row of another media. A row stops
// searching at its first match, so a big group of black frames stays cheap;
// a row already matched by an earlier one does not search at all.
const markMatchedRows = <T extends FrameRow>(rows: readonly T[], same: (a: T, b: T) => boolean, out: MatchedFrames): void => {
    const matched = new Array<boolean>(rows.length).fill(false);
    for (let i = 0; i < rows.length; i++) {
        if (matched[i]) continue;
        for (let j = 0; j < rows.length; j++) {
            if (j === i || rows[j].mediaId === rows[i].mediaId) continue;
            if (same(rows[i], rows[j])) {
                matched[i] = matched[j] = true;
                break;
            }
        }
    }
    rows.forEach((row, i) => { if (matched[i]) mark(out, row); });
};

// Pixel: like the scan, frames are only compared inside their baseMd5Blur
// bucket (no key = a bucket of its own), with the scan's own framesMatch.
export const pixelMatchedFrames = (rows: readonly PixelFrameRow[]): MatchedFrames => {
    const out: MatchedFrames = new Map();
    for (const bucket of groupBy(rows, row => row.blur).values()) markMatchedRows(bucket, framesMatch, out);
    return out;
};

// Blur frames: media lengths (2 x the pct50 frame's second) within
// BLUR_LENGTH_TOLERANCE, and at least BLUR_MIN_SAME_FRAMES frames at the same
// position, within BLUR_FRAME_SECOND_TOLERANCE seconds, sharing the blur key.
// The frames of every such media pair are the matched ones.
export const blurMatchedFrames = (rows: readonly BlurFrameRow[]): MatchedFrames => {
    const out: MatchedFrames = new Map();
    const lengths = new Map<string, number>();
    for (const row of rows) if (row.position === "pct50") lengths.set(row.mediaId, row.seconds * 2);
    const byMedia = [...groupBy(rows, row => row.mediaId).entries()].filter(([id]) => lengths.has(id));
    for (let i = 0; i < byMedia.length; i++) {
        const [idA, framesA] = byMedia[i];
        for (let j = i + 1; j < byMedia.length; j++) {
            const [idB, framesB] = byMedia[j];
            if (Math.abs((lengths.get(idA) as number) - (lengths.get(idB) as number)) > BLUR_LENGTH_TOLERANCE) continue;
            const same = framesA.flatMap(a => framesB
                .filter(b => b.blur === a.blur && b.position === a.position && Math.abs(a.seconds - b.seconds) <= BLUR_FRAME_SECOND_TOLERANCE)
                .map(b => [a, b]));
            if (same.length >= BLUR_MIN_SAME_FRAMES) same.flat().forEach(row => mark(out, row));
        }
    }
    return out;
};

// IoU >= OBJECT_IOU_MIN, written like HashStore's SQL (without a division).
const sameObject = (a: BoxRow, b: BoxRow): boolean =>
    Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
    * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y))
    >= OBJECT_IOU_MIN / (1 + OBJECT_IOU_MIN) * (a.w * a.h + b.w * b.h);

// Objects: frames holding a box that matches a box of another media's frame
// (same class, IoU >= OBJECT_IOU_MIN).
export const objectMatchedFrames = (rows: readonly BoxRow[]): MatchedFrames => {
    const out: MatchedFrames = new Map();
    for (const boxes of groupBy(rows, row => row.classId).values()) markMatchedRows(boxes, sameObject, out);
    return out;
};

// Frames: the signature is made of every frame, so they all count.
export const allFrames = (rows: readonly FrameRow[]): MatchedFrames => {
    const out: MatchedFrames = new Map();
    rows.forEach(row => mark(out, row));
    return out;
};

// What goes to the renderer: frame positions only (an image's '' is left out),
// and no entry for a media without a matched frame - its tile is not dimmed.
export const toPositionLists = (matched: MatchedFrames): Record<string, string[]> => {
    const out: Record<string, string[]> = {};
    for (const [mediaId, positions] of matched) {
        const list = [...positions].filter(position => position !== "").sort();
        if (list.length > 0) out[mediaId] = list;
    }
    return out;
};

// ---- The renderer's request, checked at the IPC boundary.

export interface MatchedFramesRequest {
    algorithm: MatchAlgorithm;
    groups: string[][];
    requestId: number;
}

export const MAX_REQUEST_MEDIA = 100_000;
const MAX_ID_LENGTH = 1000;

const isId = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= MAX_ID_LENGTH;

export const parseMatchedFramesRequest = (raw: unknown): MatchedFramesRequest | null => {
    if (typeof raw !== "object" || raw === null) return null;
    const { algorithm, groups, requestId } = raw as Record<string, unknown>;
    if (!(MATCH_ALGORITHMS as readonly unknown[]).includes(algorithm)) return null;
    if (!Number.isSafeInteger(requestId)) return null;
    if (!Array.isArray(groups) || !groups.every(group => Array.isArray(group) && group.every(isId))) return null;
    if (groups.reduce((sum: number, group: string[]) => sum + group.length, 0) > MAX_REQUEST_MEDIA) return null;
    return { algorithm: algorithm as MatchAlgorithm, groups: groups as string[][], requestId: requestId as number };
};
