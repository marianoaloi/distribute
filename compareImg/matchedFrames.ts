// Reads a duplicate group's frames from the index and applies its algorithm's
// rule (matchedFramesMath.ts), for the groups on the duplicates grid's page.
// On demand, nothing persisted: it works on any group already found, with no
// new scan. Each read keeps the filters of the query that formed the groups.
import * as HashStore from "./HashStore";
import {
    allFrames, blurMatchedFrames, BlurFrameRow, BoxRow, FrameRow, MatchAlgorithm, MatchedFrames,
    objectMatchedFrames, pixelMatchedFrames, PixelFrameRow, toPositionLists,
} from "./matchedFramesMath";

// Well under SQLite's bound-parameter limit.
const CHUNK = 500;

const readInChunks = <T>(ids: readonly string[], sql: (marks: string) => string): T[] => {
    const rows: T[] = [];
    for (let i = 0; i < ids.length; i += CHUNK) {
        const chunk = ids.slice(i, i + CHUNK);
        rows.push(...(HashStore.getDb().prepare(sql(chunk.map(() => "?").join(","))).all(...chunk) as T[]));
    }
    return rows;
};

// Same rows as the scan's bucket reads (bucketQueries.ts).
const pixelRows = (ids: readonly string[]): PixelFrameRow[] => readInChunks<PixelFrameRow>(ids, marks => `
    SELECT media_item.mediaId AS mediaId, items.framePosition AS position, items.baseGrey AS baseGrey,
           items.baseMd5 AS baseMd5, items.baseMd5Blur AS blur, media.contentMd5 AS contentMd5
    FROM media_item
    JOIN items ON items.id = media_item.itemId
    JOIN media ON media.id = media_item.mediaId
    WHERE items.baseGrey IS NOT NULL AND media_item.mediaId IN (${marks})
`);

// Same frames as mediaIdPairsBySharedBlurFrames.
const blurRows = (ids: readonly string[]): BlurFrameRow[] => readInChunks<BlurFrameRow>(ids, marks => `
    SELECT media_item.mediaId AS mediaId, items.framePosition AS position,
           items.framePositionSeconds AS seconds, items.baseMd5Blur AS blur
    FROM media_item
    JOIN items ON items.id = media_item.itemId
    WHERE items.framePositionSeconds IS NOT NULL AND items.baseMd5Blur IS NOT NULL
      AND media_item.mediaId IN (${marks})
`);

// Same frames as mediaIdGroupsByFrameSignature.
const signatureRows = (ids: readonly string[]): FrameRow[] => readInChunks<FrameRow>(ids, marks => `
    SELECT media_item.mediaId AS mediaId, items.framePosition AS position
    FROM media_item
    JOIN items ON items.id = media_item.itemId
    WHERE items.framePositionSeconds IS NOT NULL AND media_item.mediaId IN (${marks})
`);

// Same boxes as mediaIdGroupsBySharedBox (every detection of the media's items).
const boxRows = (ids: readonly string[]): BoxRow[] => readInChunks<BoxRow>(ids, marks => `
    SELECT media_item.mediaId AS mediaId, items.framePosition AS position,
           d.classId AS classId, d.x AS x, d.y AS y, d.w AS w, d.h AS h
    FROM item_detection d
    JOIN media_item ON media_item.itemId = d.itemId
    JOIN items ON items.id = d.itemId
    WHERE media_item.mediaId IN (${marks})
`);

const RULES: Record<MatchAlgorithm, (ids: readonly string[]) => MatchedFrames> = {
    pixel: ids => pixelMatchedFrames(pixelRows(ids)),
    blurFrames: ids => blurMatchedFrames(blurRows(ids)),
    frames: ids => allFrames(signatureRows(ids)),
    objects: ids => objectMatchedFrames(boxRows(ids)),
};

// mediaId -> positions of its matched frames, for every group. Yields between
// groups so the main process keeps serving IPC; shouldStop (polled there)
// returns null when a newer request replaced this one.
export const matchedFramesForGroups = async (
    algorithm: MatchAlgorithm, groups: readonly string[][], shouldStop?: () => boolean,
): Promise<Record<string, string[]> | null> => {
    HashStore.ensureReady();
    const out: Record<string, string[]> = {};
    for (const group of groups) {
        if (shouldStop?.()) return null;
        const ids = [...new Set(group)];
        if (ids.length > 1) Object.assign(out, toPositionLists(RULES[algorithm](ids)));
        await new Promise<void>(resolve => setImmediate(resolve));
    }
    return out;
};
