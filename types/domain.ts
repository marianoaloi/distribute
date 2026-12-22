// Shared shapes used across the Electron main-process modules (compareImg/,
// mediaDb/, objectDetection/, thumbnails/, app.ts, util.ts). Kept in one
// place so the same media/detection shape isn't redeclared slightly
// differently in every file that touches it.

export type MediaKind = "image" | "video" | "gif";

/**
 * Row shape from the `media` table (mediaDb/mediaSchema.ts). Paths are
 * absolute here: the table stores them relative to the opened folder, and
 * MediaStore/mediaPages resolve them on read (mediaDb/relativePaths.ts).
 */
export interface MediaRow {
    id: string;
    localPath: string;
    contentMd5: string | null;
    size: number;
    mtimeMs: number;
    hasAudio: number; // stored as 0/1 in sqlite
    thumbPath: string | null;
    mime: string | null;
    kind: MediaKind;
    /**
     * Absolute path the file was MOVED to once the move succeeded on disk,
     * or null while it still sits at localPath. localPath always stays the
     * origin, so the two together say where the file is now and where it came
     * from - see mediaDb/mediaSchema.ts.
     */
    futurePosition: string | null;
}

/** Input to MediaStore.upsertMedia - one media file's metadata. */
export interface UpsertMediaInput {
    id: string;
    localPath: string;
    filename: string;
    mime?: string | null;
    kind: MediaKind;
    size: number;
    mtimeMs: number;
    hasAudio?: boolean;
    thumbPath?: string | null;
    /** The file's content MD5 (= id) when it was hashed; null/absent keeps what is stored. */
    contentMd5?: string | null;
}

export interface MediaMissingMd5Row {
    rowid: number;
    id: string;
    localPath: string;
    kind: MediaKind;
    /** Where the file is when it was filed away (the row then owns no path). */
    futurePosition: string | null;
}

/**
 * A media that has been filed into a destination folder (futurePosition is
 * set) and can be sent back into a per-kind folder beside its origin - see
 * organize/sortMediaByKind.ts.
 */
export interface MediaAwaitingSortRow {
    id: string;
    localPath: string;
    filename: string;
    kind: MediaKind;
    hasAudio: number; // stored as 0/1 in sqlite
    futurePosition: string;
}

/** A single ONNX detection box, normalized 0-1 against the source image. */
export interface DetectionBox {
    classId: number;
    className: string;
    score: number;
    x: number;
    y: number;
    w: number;
    h: number;
}

export interface DetectionRow extends DetectionBox {
    modelPath?: string | null;
}

export interface ItemDetectionState extends DetectionBox {
    itemId: string;
}

/** Item produced by util.ts's transformDataStreaming and sent to the renderer. */
export interface StreamMediaItem {
    item: string;
    mime: string;
    fileName: string;
    filename: string;
    size: number;
    mtimeMs: number;
    hasAudio: boolean;
    kind: MediaKind;
    id: string;
    contentMd5?: string;
    imported?: boolean;
}

/** A single extracted video frame (compareImg/videoFrames.ts). */
export interface VideoFrame {
    position: string;
    path: string;
    /**
     * Frame's timestamp within the source video/GIF, in seconds (fractional).
     * Only known when duration was probed - frameSetForMedia's read-only,
     * no-ffmpeg lookup leaves it undefined.
     */
    seconds?: number;
}

/** Generic async concurrency limiter shape, reused by fileHash/videoFrames. */
export interface Semaphore {
    acquire: () => Promise<void>;
    release: () => void;
}

/** Shape a thumbnails/providers/* module must implement (see ThumbnailService.ts). */
export interface ThumbnailProvider {
    name: string;
    isAvailable: () => boolean;
    generate: (input: string, output: string) => Promise<void>;
    generateSync: (input: string, output: string) => void;
}


export interface DetectMediaRef {
    id: string;
    itemId: string;
    media: string;
    mime: string | null;
    kind: MediaKind;
    contentMd5: string | null;
    framePosition: string | null;
}

export interface DetectObjectsPayload {
    medias?: DetectMediaRef[];
}