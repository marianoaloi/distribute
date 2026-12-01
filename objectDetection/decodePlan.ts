// Pure planning for onnxDetector's ffmpeg decode path (ffmpegDecode.ts):
// reads a JPEG's size and EXIF orientation from its header bytes and builds
// the ffmpeg filter that produces exactly the tensor input the Jimp path
// makes - EXIF-rotated (Jimp applies it on load), then letterboxed onto a
// grey 0x727272 square or stretched for a classifier. No I/O; loads under
// plain node and Jest.
import type { LetterboxGeometry } from "./yoloDecode";

export interface JpegHeader {
    width: number;
    height: number;
    // EXIF orientation 1-8 (1 = as stored, also used for missing/invalid).
    orientation: number;
}

const u16be = (b: Uint8Array, p: number): number => (b[p] << 8) | b[p + 1];

// Start-of-frame markers carry the image size: C0-CF except DHT (C4),
// JPG (C8) and DAC (CC).
const isSof = (marker: number): boolean => marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;

const EXIF_ID = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00]; // "Exif\0\0"
const ORIENTATION_TAG = 0x0112;

// Orientation from an APP1 segment's bytes [start, end), or null if it is
// not an EXIF segment or has no valid orientation tag in IFD0.
const exifOrientation = (b: Uint8Array, start: number, end: number): number | null => {
    if (end - start < EXIF_ID.length + 8) return null;
    for (let i = 0; i < EXIF_ID.length; i++) if (b[start + i] !== EXIF_ID[i]) return null;
    const tiff = start + EXIF_ID.length;
    const little = b[tiff] === 0x49 && b[tiff + 1] === 0x49; // "II"
    if (!little && !(b[tiff] === 0x4d && b[tiff + 1] === 0x4d)) return null; // "MM"
    const u16 = (p: number): number => little ? b[p] | (b[p + 1] << 8) : u16be(b, p);
    const u32 = (p: number): number => little
        ? (b[p] | (b[p + 1] << 8) | (b[p + 2] << 16)) + b[p + 3] * 0x1000000
        : b[p] * 0x1000000 + ((b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]);
    if (u16(tiff + 2) !== 42) return null;
    const ifd = tiff + u32(tiff + 4);
    if (ifd + 2 > end) return null;
    const count = u16(ifd);
    for (let i = 0; i < count; i++) {
        const entry = ifd + 2 + i * 12;
        if (entry + 12 > end) return null;
        if (u16(entry) !== ORIENTATION_TAG) continue;
        const value = u16(entry + 8); // SHORT, left-justified in the value field
        return value >= 1 && value <= 8 ? value : null;
    }
    return null;
};

// Walks the marker segments up to the first SOF. Returns null when the
// bytes are not a JPEG or the SOF is not inside them (the caller then uses
// the Jimp path). Only the first EXIF APP1 counts, as in Jimp's exif-parser.
export const parseJpegHeader = (b: Uint8Array): JpegHeader | null => {
    if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
    let orientation: number | null = null;
    let pos = 2;
    while (pos + 4 <= b.length) {
        if (b[pos] !== 0xff) return null;
        const marker = b[pos + 1];
        if (marker === 0xff) { pos++; continue; } // fill byte
        pos += 2;
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue; // no length
        if (marker === 0xd9 || marker === 0xda) return null; // EOI/SOS before any SOF
        const length = u16be(b, pos);
        if (length < 2) return null;
        const start = pos + 2;
        const end = pos + length;
        if (isSof(marker)) {
            if (start + 5 > b.length) return null;
            const height = u16be(b, start + 1);
            const width = u16be(b, start + 3);
            if (width === 0 || height === 0) return null;
            return { width, height, orientation: orientation ?? 1 };
        }
        if (marker === 0xe1 && orientation === null && end <= b.length) {
            const found = exifOrientation(b, start, end);
            if (found !== null) orientation = found;
        }
        pos = end;
    }
    return null;
};

// ffmpeg filters that turn the stored pixels into the displayed image, per
// EXIF orientation (transpose: 0 = transpose, 1 = 90° clockwise,
// 2 = 90° counter-clockwise, 3 = anti-transpose).
const ORIENTATION_FILTERS: Record<number, string[]> = {
    2: ["hflip"],
    3: ["hflip", "vflip"],
    4: ["vflip"],
    5: ["transpose=0"],
    6: ["transpose=1"],
    7: ["transpose=3"],
    8: ["transpose=2"],
};

// Width/height of the image as displayed (5-8 swap the axes).
export const displayedSize = (header: JpegHeader): { width: number; height: number } =>
    header.orientation >= 5 ? { width: header.height, height: header.width } : { width: header.width, height: header.height };

// Same background as onnxDetector's Jimp letterbox (0x727272).
export const LETTERBOX_COLOR = "0x727272";

export interface DecodePlan {
    // ffmpeg -vf value; the output is size x size rgb24.
    filter: string;
    geometry: LetterboxGeometry;
}

// YOLO letterbox: fit inside size x size keeping the aspect ratio, centred
// on the grey square. Pads are whole pixels and the geometry reports
// exactly those, so boxes map back without the half-pixel guess of the
// Jimp path.
export const letterboxPlan = (header: JpegHeader, size: number): DecodePlan => {
    const { width, height } = displayedSize(header);
    const scale = Math.min(size / width, size / height);
    const newWidth = Math.min(size, Math.max(1, Math.round(width * scale)));
    const newHeight = Math.min(size, Math.max(1, Math.round(height * scale)));
    const padX = Math.floor((size - newWidth) / 2);
    const padY = Math.floor((size - newHeight) / 2);
    const filter = [
        ...(ORIENTATION_FILTERS[header.orientation] ?? []),
        `scale=${newWidth}:${newHeight}:flags=bilinear`,
        // rgb24 before pad: in a subsampled YUV format pad would round the
        // offsets to even pixels.
        "format=rgb24",
        `pad=${size}:${size}:${padX}:${padY}:color=${LETTERBOX_COLOR}`,
    ].join(",");
    return { filter, geometry: { scale, padX, padY, origWidth: width, origHeight: height } };
};

// Classifier input: a plain bicubic stretch to size x size (as onnxDetector's
// resizeNormalize does with Jimp); normalization stays in JS.
export const stretchFilter = (header: JpegHeader, size: number): string => [
    ...(ORIENTATION_FILTERS[header.orientation] ?? []),
    `scale=${size}:${size}:flags=bicubic`,
    "format=rgb24",
].join(",");
