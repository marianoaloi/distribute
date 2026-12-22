import fs from "fs";
import { fileMd5, FILE_HASH_CONCURRENCY } from "../hashing/fileHash";
import * as HashStore from "../compareImg/HashStore";
import * as MediaStore from "./MediaStore";
import { inTransaction } from "./mediaPages";
import { resolveIdentity } from "./mediaIdentity";
import { rekeyMedia, renameFrameFiles } from "./rekeyMedia";
import * as inFlight from "../system/inFlight";
import { pushCapped } from "../system/failedPaths";
import type { MediaMissingMd5Row } from "../types/domain";

const BATCH_SIZE = 200;

// Fire-and-forget pass over the PROVISIONAL rows (contentMd5 NULL, id = the
// path MD5): files that could not be read when they were scanned, and rows
// from an older database not hashed yet. Each is hashed, then asked of
// mediaIdentity.resolveIdentity what it is now - so a row can get its content
// id, merge into a media already indexed, or disappear because its file was an
// exact duplicate and was moved to tmp/R. Every file is hashed once; later loads
// find it by content.
// onProgress (attempted, total) - total is snapshotted once up front (see
// MediaStore.countMediaMissingContentMd5); attempted counts every row this
// pass touches, success or failure, so a caller tracking a progress bar
// (pipeline/PipelineRun.js's "hash" stage) always sees it reach total
// instead of stalling on rows that fail to hash.
// shouldStop is polled between batches: the batch in flight finishes (and is
// written) first, and the next pass resumes from the rows still NULL.
// onIdsChanged is told, per batch, which ids no longer exist (re-keyed or
// merged) so a caller holding them in memory can follow.
// Resolves the pass's outcome counts; ok is false when the pass itself
// aborted (a DB failure, not a per-file one). Fire-and-forget callers ignore
// it, the LSR "hash" stage does not.
export interface BackfillResult {
    ok: boolean;
    hashed: number;
    // The file is there but could not be read/hashed.
    failed: number;
    // The file is gone (moved/deleted since it was scanned) - not a failure.
    missing: number;
    // Exact duplicates found while hashing and moved to tmp/R.
    duplicatesMoved: number;
    // The first FAILED_PATHS_CAP files that failed.
    failedPaths: string[];
}

export interface IdChanges {
    renamed: Array<{ id: string; newId: string }>;
    removed: string[];
}

interface Hashed { row: MediaMissingMd5Row; md5: string; size: number; mtimeMs: number }

// A provisional row whose file sits where the user filed it: it owns no path,
// so only its id changes (merging into the row of that content when there is one).
const rekeyFiled = (row: MediaMissingMd5Row, md5: string, changes: IdChanges): void => {
    const merged = inTransaction(() => {
        const existing = MediaStore.findMediaByIds([md5]).has(md5);
        rekeyMedia(HashStore.getDb(), row.id, md5);
        if (!existing) MediaStore.setContentMd5(md5, md5);
        return existing;
    });
    renameFrameFiles(new Map([[row.id, md5]]));
    if (merged) changes.removed.push(row.id); else changes.renamed.push({ id: row.id, newId: md5 });
};

// One hashed row, decided and written. Returns whether it counts as hashed.
const settle = (item: Hashed, result: BackfillResult, changes: IdChanges): boolean => {
    const { row, md5 } = item;
    if (row.futurePosition) { rekeyFiled(row, md5, changes); return true; }
    const identity = resolveIdentity(row.localPath, { size: item.size, mtimeMs: item.mtimeMs }, md5);
    if (identity.action === "duplicate") {
        if (identity.movedTo) {
            result.duplicatesMoved++;
            // The provisional row stood for the file that was just moved away.
            inTransaction(() => rekeyMedia(HashStore.getDb(), row.id, md5));
            renameFrameFiles(new Map([[row.id, md5]]));
            changes.removed.push(row.id);
        }
        return identity.movedTo !== null;
    }
    if (identity.id !== row.id) changes.renamed.push({ id: row.id, newId: identity.id });
    return true;
};

export const backfillContentMd5 = async (
    onProgress?: (attempted: number, total: number) => void,
    shouldStop?: () => boolean,
    onIdsChanged?: (changes: IdChanges) => void,
): Promise<BackfillResult> => {
    const result: BackfillResult = { ok: true, hashed: 0, failed: 0, missing: 0, duplicatesMoved: 0, failedPaths: [] };
    const fail = (filePath: string): void => {
        result.failed++;
        pushCapped(result.failedPaths, filePath);
    };
    try {
        MediaStore.ensureReady();
        const total = MediaStore.countMediaMissingContentMd5();
        let attempted = 0;
        if (onProgress) onProgress(0, total);
        // Rows that fail (e.g. file moved/deleted mid-scan) stay
        // contentMd5-NULL - the rowid cursor walks past them so they're tried
        // once per pass and never block the rows behind them.
        let afterRowid = 0;
        for (;;) {
            if (shouldStop?.()) break;
            const batch = MediaStore.mediaMissingContentMd5(BATCH_SIZE, afterRowid);
            if (batch.length === 0) break;
            afterRowid = batch[batch.length - 1].rowid;

            // Files are hashed concurrently; the decisions about them are made
            // afterwards, one at a time, so they see each other's changes.
            const hashed: Hashed[] = [];
            let cursor = 0;
            const runWorker = async (): Promise<void> => {
                while (cursor < batch.length) {
                    const row = batch[cursor++];
                    try {
                        const where = row.futurePosition ?? row.localPath;
                        const stat = fs.statSync(where);
                        const md5 = await inFlight.track(where, () => fileMd5(where));
                        if (md5) hashed.push({ row, md5, size: stat.size, mtimeMs: stat.mtimeMs });
                        else { fail(where); console.error("backfillContentMd5: cannot read", where, "- left unhashed"); }
                    } catch (error) {
                        if (!fs.existsSync(row.futurePosition ?? row.localPath)) { result.missing++; console.log("backfillContentMd5: skipping", row.localPath, "- no longer exists"); }
                        else { fail(row.localPath); console.error("backfillContentMd5 failed for", row.localPath, "-", (error as Error).message); }
                    } finally {
                        attempted++;
                        if (onProgress) onProgress(attempted, total);
                    }
                }
            };
            const workerCount = Math.min(FILE_HASH_CONCURRENCY, batch.length);
            await Promise.all(Array.from({ length: workerCount }, runWorker));

            const changes: IdChanges = { renamed: [], removed: [] };
            for (const item of hashed) {
                try {
                    if (settle(item, result, changes)) result.hashed++;
                } catch (error) {
                    // This row stays provisional for the next pass; nothing was moved.
                    fail(item.row.localPath);
                    console.error("backfillContentMd5: cannot store hash for", item.row.localPath, "-", (error as Error).message);
                }
            }
            if (onIdsChanged && (changes.renamed.length > 0 || changes.removed.length > 0)) onIdsChanged(changes);
        }
    } catch (error) {
        console.error("backfillContentMd5 aborted:", (error as Error).message);
        result.ok = false;
    }
    return result;
};
