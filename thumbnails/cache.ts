import path from "path";
import fs from "fs";
import crypto from "crypto";
import { getTmpRoot, toStoredPath } from "../DirectorioCache";

export const getCacheDir = (): string => path.join(getTmpRoot(), "frames");

export const ensureCacheDir = (): void => {
    fs.mkdirSync(getCacheDir(), { recursive: true });
};

export const hashFor = (videoPath: string): string => crypto.createHash("md5").update(videoPath).digest("hex");

// MD5 of a media's STORED path (relative to the opened folder - see
// DirectorioCache's toStoredPath), so it survives the folder moving. It is the
// media.pathMd5 column, the lookup key for "which row owns this path", and the
// PROVISIONAL id of a file whose content could not be hashed yet. The real id
// is the file's content MD5 (mediaDb/mediaIdentity.ts).
export const pathMd5For = (absolutePath: string): string => hashFor(toStoredPath(absolutePath));

// A media's thumbnail is its end10s frame file, named after the media id (see
// videoFrames' framePathFor), so the id is needed, not the path.
export const thumbnailPathFor = (mediaId: string): string =>
    path.join(getCacheDir(), `${mediaId}_end10s.jpg`);

// Directory for the hard-link retry: fs.linkSync requires the link to be on
// the same volume as the source video, which the ffmpeg cache dir now is,
// since both live under the folder the user opened.
export const getLinkDir = (): string => getCacheDir();
