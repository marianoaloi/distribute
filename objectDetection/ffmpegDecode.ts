// JPEG decode + resize for onnxDetector in a short-lived ffmpeg child
// instead of Jimp: Jimp decodes the full image in pure JS on the main thread
// (seconds for a large photo, and the whole time the event loop - and the
// GPU feed - is blocked); ffmpeg's native decoder does it in ~0.1 s in its
// own process, so several images decode in parallel on the CPU cores while
// the model runs. Same pattern as compareImg/pixelHash.ts.
//
// JPEG only (photos and every extracted video frame): the header is parsed
// here so the EXIF orientation is applied exactly as Jimp does and the
// letterbox geometry is known before decoding. Anything else - other
// formats, a header this parser can't read - returns null and the caller
// falls back to Jimp.
import fs from "fs";
import { execFile } from "child_process";
import { ffmpegPath } from "../compareImg/ffmpegBinary";
import * as childProcs from "../system/childProcs";
import { createLimiter, parallelJobs } from "../system/concurrency";
import { memoryAwareLimit } from "../system/resourceLimits";
import { letterboxPlan, parseJpegHeader, stretchFilter, type JpegHeader } from "./decodePlan";
import type { LetterboxGeometry } from "./yoloDecode";

// Enough for the SOF of nearly every JPEG (after EXIF/ICC/XMP segments); a
// header past it falls back to Jimp.
const HEAD_BYTES = 256 * 1024;
const TIMEOUT_MS = 60_000;
// A worst-case ffmpeg decode of a ~50 MP JPEG (full YUV frame + process).
const DECODE_MEMORY_ESTIMATE = 160 * 1024 * 1024;
const DEFAULT_DECODE_JOBS = 4;

const limiter = createLimiter(() => memoryAwareLimit(parallelJobs(DEFAULT_DECODE_JOBS), DECODE_MEMORY_ESTIMATE));

const readHeader = async (input: string): Promise<JpegHeader | null> => {
    const handle = await fs.promises.open(input, "r");
    try {
        const buffer = Buffer.alloc(HEAD_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, HEAD_BYTES, 0);
        return parseJpegHeader(buffer.subarray(0, bytesRead));
    } finally {
        await handle.close();
    }
};

// rgb24 bytes of `filter`'s size x size output.
const runDecode = (input: string, filter: string, size: number): Promise<Buffer> => new Promise((resolve, reject) => {
    if (!ffmpegPath) { reject(new Error("ffmpeg binary unavailable")); return; }
    const expected = size * size * 3;
    childProcs.track(execFile(
        ffmpegPath,
        // -noautorotate: the orientation is applied by the filter (from the
        // EXIF parsed above), never twice whatever this ffmpeg build does.
        ["-nostdin", "-loglevel", "error", "-noautorotate", "-i", input, "-vf", filter,
            "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        { encoding: "buffer", timeout: TIMEOUT_MS, maxBuffer: expected + (1 << 20), killSignal: "SIGKILL" },
        (error, stdout) => {
            if (error) { reject(new Error(`ffmpeg decode failed: ${error.message.split("\n")[0]}`)); return; }
            if (stdout.length !== expected) { reject(new Error(`ffmpeg decode failed: expected ${expected} bytes, got ${stdout.length}`)); return; }
            resolve(stdout);
        },
    ));
});

export interface DecodedLetterbox {
    rgb: Buffer; // size*size*3, interleaved RGB
    geometry: LetterboxGeometry;
}

// null = not a JPEG this path handles (use Jimp). Rejects when ffmpeg fails.
export const letterboxJpeg = async (input: string, size: number): Promise<DecodedLetterbox | null> => {
    const header = await readHeader(input);
    if (!header) return null;
    const plan = letterboxPlan(header, size);
    const rgb = await limiter.run(() => runDecode(input, plan.filter, size));
    return { rgb, geometry: plan.geometry };
};

export const stretchJpeg = async (input: string, size: number): Promise<Buffer | null> => {
    const header = await readHeader(input);
    if (!header) return null;
    return limiter.run(() => runDecode(input, stretchFilter(header, size), size));
};
