import path from "path";
import fs from "fs";

import * as mime from "mime-types";
import * as cache from "./thumbnails/cache";
import { getPlaceholderPath } from "./thumbnails/providers/placeholder";
import { extractFramesAndProbe } from "./compareImg/videoFrames";
import * as MediaStore from "./mediaDb/MediaStore";
import { backfillContentMd5, type IdChanges } from "./mediaDb/backfill";
import { inTransaction } from "./mediaDb/mediaPages";
import * as inFlight from "./system/inFlight";
import { forEachConcurrent, parallelJobs } from "./system/concurrency";
import { fileMd5, FILE_HASH_CONCURRENCY } from "./hashing/fileHash";
import { cachedIdentity, isInsideRoot, resolveIdentity, type Identity } from "./mediaDb/mediaIdentity";

import type { MediaKind, MediaRow, StreamMediaItem } from "./types/domain";

const kindFor = (itemMime: string | false): MediaKind => {
    if (itemMime && itemMime.includes('gif')) return 'gif';
    if (itemMime && itemMime.includes('video')) return 'video';
    return 'image';
};

const upsertMediaSafe = (item: StreamMediaItem): void => {
    // Cross-folder "fake" items from compareImg/dbImport.js live outside the
    // opened folder and have no business in THIS folder's media table - a
    // row here would make the content-MD5 backfill read an external file in
    // full on every subsequent open of the actual folder.
    if (item.imported || untouched.has(item) || !isInsideRoot(item.item)) return;
    try {
        MediaStore.upsertMedia({
            id: item.id,
            localPath: item.item,
            filename: item.filename,
            mime: item.mime,
            kind: item.kind,
            size: item.size,
            mtimeMs: item.mtimeMs,
            hasAudio: item.hasAudio,
            // Until its frames are extracted fileName is still the video itself.
            thumbPath: item.kind === 'image' || item.fileName === item.item ? null : item.fileName,
            contentMd5: item.contentMd5 ?? null,
        });
    } catch (error) {
        console.error("upsertMedia failed for", item.item, "-", (error as Error).message);
    }
};

// One commit for a whole slice instead of one per row. upsertMediaSafe
// catches per-row failures, so one bad row never rolls back the others; if
// the transaction itself cannot run, fall back to plain per-row writes.
const upsertAllSafe = (items: StreamMediaItem[]): void => {
    if (items.length === 0) return;
    try {
        inTransaction(() => { for (const item of items) upsertMediaSafe(item); });
    } catch (error) {
        console.error("upsertMedia batch failed, retrying row by row -", (error as Error).message);
        for (const item of items) upsertMediaSafe(item);
    }
};

// A raw item mid-pipeline: mime hasn't been confirmed present/relevant yet
// (mime.lookup can return false), unlike the StreamMediaItem the renderer
// ultimately receives.
interface RawStreamItem extends Omit<StreamMediaItem, "mime"> {
    mime: string | false;
}

const hasUsableMime = (item: RawStreamItem): item is RawStreamItem & { mime: string } =>
    Boolean(item.mime && (item.mime.includes('image') || item.mime.includes('video')));

// The id a file is indexed under, decided from its content (mediaDb/
// mediaIdentity.ts). Files that take no part in the index - imported items from
// other folders, anything outside the opened folder - keep the MD5 of their
// absolute path, which cannot collide with a content id.
const externalId = (item: RawStreamItem): string => cache.hashFor(item.item);

// Told about every duplicate the slice found (moved to tmp/R, or left in place).
export type DuplicateHook = (duplicate: { path: string; movedTo: string | null; keptPath: string }) => void;

interface Entry { raw: RawStreamItem; stat: fs.Stats; external: boolean; md5: string | null; known: boolean }

// How often an otherwise silent hashing pass tells the caller it is alive (the
// headless run's stall watchdog listens to the batches onReadyGo reports).
const ALIVE_MS = 1000;

// Items whose existing row must stay exactly as it is (the file could not be
// read this time): never re-upserted.
const untouched = new WeakSet<object>();

// Hashes, concurrently, every file the index does not already know unchanged.
// A file whose row is still at its path with the same size+mtime is taken from
// the row without reading it.
const hashEntries = async (entries: Entry[], alive: () => void): Promise<void> => {
    const todo: Entry[] = [];
    for (const entry of entries) {
        if (entry.external) continue;
        let known: { id: string; contentMd5: string } | null = null;
        try { known = cachedIdentity(entry.raw.item, entry.stat); } catch (error) {
            console.error("transformDataStreaming: identity lookup failed for", entry.raw.item, "-", (error as Error).message);
        }
        if (known) {
            entry.raw.id = known.id;
            entry.raw.contentMd5 = known.contentMd5;
            entry.md5 = known.contentMd5;
            entry.known = true;
        } else {
            todo.push(entry);
        }
    }
    let last = Date.now();
    await forEachConcurrent(todo, FILE_HASH_CONCURRENCY, async (entry) => {
        entry.md5 = await inFlight.track(entry.raw.item, () => fileMd5(entry.raw.item));
        if (Date.now() - last >= ALIVE_MS) { last = Date.now(); alive(); }
    });
};

// Decides, one file at a time (each decision sees the rows the previous ones
// wrote), what each unknown file is. Returns the files to show; duplicates are
// dropped (already moved to tmp/R). A DB failure never moves a file: the file
// is then shown under the id it would have had.
const resolveEntries = (entries: Entry[], onDuplicate?: DuplicateHook): RawStreamItem[] => {
    const kept: RawStreamItem[] = [];
    for (const entry of entries) {
        const { raw } = entry;
        if (entry.external) { raw.id = externalId(raw); kept.push(raw); continue; }
        if (entry.known) { kept.push(raw); continue; }
        let identity: Identity;
        try {
            identity = resolveIdentity(raw.item, entry.stat, entry.md5);
        } catch (error) {
            console.error("transformDataStreaming: could not resolve the identity of", raw.item, "-", (error as Error).message);
            identity = { action: "use", id: entry.md5 ?? cache.pathMd5For(raw.item), contentMd5: entry.md5 };
        }
        if (identity.action === "duplicate") { onDuplicate?.({ path: raw.item, movedTo: identity.movedTo, keptPath: identity.keptPath }); continue; }
        raw.id = identity.id;
        if (identity.contentMd5) raw.contentMd5 = identity.contentMd5;
        if (identity.untouched) untouched.add(raw);
        else upsertMediaSafe(raw as StreamMediaItem);
        kept.push(raw);
    }
    return kept;
};

// One PATH_SLICE_SIZE-sized slice of transformDataStreaming's path list run
// through the full business pipeline: stat/mime detection, identity (content
// hash, duplicates moved to tmp/R), image vs video/gif split, cache-hit check
// against the media rows already stored for exactly this slice's ids (one
// indexed IN lookup per slice - never the whole media table, which on a big
// library is millions of rows per folder opened), and - for whatever isn't
// already cached - frame extraction. onReadyGo maps to the "loadMedias"
// channel, which appends (addListinActualArray) rather than replacing - safe to
// call multiple times per slice, and once per slice. Nothing but keep-alive
// empty batches is emitted before every file of the slice has been hashed and
// resolved, so a duplicate is never shown.
const processPathsSlice = async (
    paths: string[],
    onReadyGo: (items: StreamMediaItem[]) => void,
    extraFields: Partial<StreamMediaItem>,
    onDuplicate?: DuplicateHook,
): Promise<void> => {
    const entries: Entry[] = paths
        .map(item => { try { return { item, stat: fs.statSync(item) }; } catch { return { item, stat: null }; } })
        .filter((entry): entry is { item: string; stat: fs.Stats } => entry.stat !== null && entry.stat.isFile())
        .map(({ item, stat }) => {
            const itemMime = mime.lookup(item);
            const raw = {
                item,
                mime: itemMime,
                fileName: item,
                filename: path.basename(item),
                size: stat.size,
                mtimeMs: stat.mtimeMs,
                hasAudio: false,
                kind: kindFor(itemMime),
                id: "",
                ...extraFields,
            } as RawStreamItem;
            return { raw, stat, external: Boolean(extraFields.imported) || !isInsideRoot(item), md5: null, known: false } as Entry;
        })
        .filter(({ raw }) => hasUsableMime(raw));

    try {
        await hashEntries(entries, () => onReadyGo([]));
    } catch (error) {
        // Unhashed files fall back to the provisional id below; never stop the load.
        console.error("transformDataStreaming: hashing failed:", (error as Error).message);
    }
    const withMeta = resolveEntries(entries, onDuplicate);

    // Any DB failure here must never stop the folder from opening - fall
    // through to the slow path (frame extraction) for every framed item.
    let cached = new Map<string, MediaRow>();
    try {
        cached = MediaStore.findMediaByIds(withMeta.filter(i => i.kind !== 'image').map(i => i.id));
    } catch (error) {
        console.error("transformDataStreaming: media DB lookup failed, falling back to slow path:", (error as Error).message);
    }

    // GIFs are many-frame media like video (see compareImg/mediaIndexer.js),
    // not a single still like a plain image, so they're routed through the
    // thumbnail pipeline instead of being emitted as-is.
    const images = withMeta.filter(i => i.kind === 'image') as StreamMediaItem[];
    const framed = withMeta.filter(i => i.kind === 'video' || i.kind === 'gif') as StreamMediaItem[];

    upsertAllSafe(images);
    onReadyGo(images);

    const ready: StreamMediaItem[] = [];
    const pending: StreamMediaItem[] = [];
    for (const item of framed) {
        const row = cached.get(item.id);
        // The row was just refreshed for this file, so what matters is whether
        // the frames of this id are already there.
        const thumbPath = row && row.contentMd5 ? cache.thumbnailPathFor(row.id) : null;
        if (row && thumbPath && fs.existsSync(thumbPath)) {
            item.fileName = thumbPath;
            item.hasAudio = Boolean(row.hasAudio);
            item.contentMd5 = row.contentMd5 as string;
            ready.push(item);
        } else {
            pending.push(item);
        }
    }

    upsertAllSafe(ready);
    onReadyGo(ready);

    // Videos of a group are probed/extracted in parallel when a job count is
    // configured (the headless CLI's LSR_JOBS); the GUI keeps one at a time.
    // Each ffmpeg run is still bounded by videoFrames' own limiter.
    const concurrency = parallelJobs(1);
    const groupSize = Math.max(10, concurrency * 2);
    for (let i = 0; i < pending.length; i += groupSize) {
        const group = pending.slice(i, i + groupSize);
        await forEachConcurrent(group, concurrency, async (item) => {
            // One probe gives the frame timestamps and the audio flag.
            const { frames, hasAudio } = await inFlight.track(item.item, () => extractFramesAndProbe(item.item, item.id));
            item.fileName = frames.find((f) => f.position === "end10s")?.path || getPlaceholderPath();
            item.hasAudio = hasAudio;
            upsertMediaSafe(item);
        });
        onReadyGo(group);
    }
};

// Slice size for processPathsSlice above - a folder can hold thousands of
// files, and doing stat/mime-lookup over all of them in one synchronous pass
// before the renderer sees anything would make a big folder's first paint
// take far longer than it needs to. Slicing lets results stream in
// progressively, PATH_SLICE_SIZE files at a time, same idea as the pending
// ffmpeg groupSize above.
const PATH_SLICE_SIZE = 200;

// onDone fires once every video's thumbnail has been generated and sent —
// videos are added one at a time (each awaits its own thumbnail), so the
// caller has no other way to know the grid is still being populated.
//
// extraFields is stamped onto every produced item — used by the database
// import flow to mark cross-folder "fake" items ({ imported: true }) while
// still reusing this same thumbnail/metadata pipeline. Pass an empty
// folderOpened to treat data as absolute paths (import items live outside
// the opened folder).
export const transformDataStreaming = async (
    data: string[],
    folderOpened: string,
    onReadyGo: (items: StreamMediaItem[]) => void,
    onSendOneMedia: (item: StreamMediaItem) => void,
    onDone?: () => void,
    extraFields: Partial<StreamMediaItem> = {},
    // backfill: false skips the trailing fire-and-forget content-hash pass -
    // for a caller (the headless LSR) that runs that pass itself, once,
    // instead of one overlapping pass per folder.
    options: { backfill?: boolean; onIdsChanged?: (changes: IdChanges) => void; onDuplicate?: DuplicateHook } = {},
): Promise<void> => {
    const allPaths = folderOpened ? data.map(item => path.join(folderOpened, item)) : data;
    console.log("transformDataStreaming: processing", allPaths.length, "items in", folderOpened || "absolute paths");

    try {
        MediaStore.ensureReady();
        for (let i = 0; i < allPaths.length; i += PATH_SLICE_SIZE) {
            console.log("transformDataStreaming: processing slice", i / PATH_SLICE_SIZE + 1 , "of", Math.ceil(allPaths.length / PATH_SLICE_SIZE));
            await processPathsSlice(allPaths.slice(i, i + PATH_SLICE_SIZE), onReadyGo, extraFields, options.onDuplicate);
        }
    } catch (error) {
        console.error("transformDataStreaming: failed:", (error as Error).message);
    } finally {
        if (onDone) onDone();
    }

    // Never blocks the load path: content hashing happens off to the side so
    // subsequent loads can read the memoised contentMd5 instead of touching
    // file bytes again. What it finds (normally only files that were unreadable
    // during the scan) can change an id or remove a duplicate: onIdsChanged lets
    // the caller fix the tiles it already holds.
    if (options.backfill !== false) backfillContentMd5(undefined, undefined, options.onIdsChanged);
};
