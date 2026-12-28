/**
 * @jest-environment node
 */
// objectDetection/decodePlan.ts: JPEG header/EXIF parsing and the ffmpeg
// letterbox plan that must match onnxDetector's Jimp path (EXIF-rotated,
// fitted onto a grey square).
import { displayedSize, letterboxPlan, parseJpegHeader, stretchFilter } from "../../objectDetection/decodePlan"

const u16 = (n: number, little: boolean): number[] => little ? [n & 0xff, n >> 8] : [n >> 8, n & 0xff]
const u32 = (n: number, little: boolean): number[] => little
    ? [n & 0xff, (n >> 8) & 0xff, (n >> 16) & 0xff, n >>> 24]
    : [n >>> 24, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]

// APP1 "Exif" segment whose IFD0 holds an unrelated tag, then Orientation.
const exifSegment = (orientation: number, little = true): number[] => {
    const tiff = [
        ...(little ? [0x49, 0x49] : [0x4d, 0x4d]), ...u16(42, little), ...u32(8, little),
        ...u16(2, little),
        ...u16(0x010f, little), ...u16(2, little), ...u32(4, little), 0x41, 0x42, 0x43, 0x00, // Make "ABC"
        ...u16(0x0112, little), ...u16(3, little), ...u32(1, little), ...u16(orientation, little), 0, 0,
        ...u32(0, little),
    ]
    const payload = [0x45, 0x78, 0x69, 0x66, 0, 0, ...tiff]
    return [0xff, 0xe1, ...u16(payload.length + 2, false), ...payload]
}

const sof = (width: number, height: number, marker = 0xc0): number[] =>
    [0xff, marker, 0x00, 0x11, 0x08, ...u16(height, false), ...u16(width, false), 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]

const jfif = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]

const jpeg = (...segments: number[][]): Uint8Array => Uint8Array.from([0xff, 0xd8, ...segments.flat(), 0xff, 0xda, 0x00, 0x02])

describe("parseJpegHeader", () => {
    it("reads the size from the SOF and the orientation from EXIF (little and big endian)", () => {
        expect(parseJpegHeader(jpeg(jfif, exifSegment(6), sof(4032, 3024)))).toEqual({ width: 4032, height: 3024, orientation: 6 })
        expect(parseJpegHeader(jpeg(exifSegment(8, false), sof(800, 600)))).toEqual({ width: 800, height: 600, orientation: 8 })
    })

    it("defaults to orientation 1 without EXIF, or with an out-of-range value", () => {
        expect(parseJpegHeader(jpeg(jfif, sof(640, 480)))).toEqual({ width: 640, height: 480, orientation: 1 })
        expect(parseJpegHeader(jpeg(exifSegment(9), sof(640, 480)))?.orientation).toBe(1)
    })

    it("accepts progressive (SOF2) frames and skips DHT, which shares the C0-CF range", () => {
        const dht = [0xff, 0xc4, 0x00, 0x04, 0x00, 0x00]
        expect(parseJpegHeader(jpeg(dht, sof(100, 50, 0xc2)))).toEqual({ width: 100, height: 50, orientation: 1 })
    })

    it("only the first EXIF segment counts", () => {
        expect(parseJpegHeader(jpeg(exifSegment(3), exifSegment(6), sof(10, 20)))?.orientation).toBe(3)
    })

    it("returns null for non-JPEG data or a header cut before the SOF", () => {
        expect(parseJpegHeader(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeNull()
        expect(parseJpegHeader(jpeg(jfif, sof(640, 480)).subarray(0, 24))).toBeNull()
        expect(parseJpegHeader(Uint8Array.from([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]))).toBeNull()
    })
})

describe("letterboxPlan", () => {
    it("fits a landscape image, centred with whole-pixel pads, on the grey square", () => {
        const { filter, geometry } = letterboxPlan({ width: 4000, height: 3000, orientation: 1 }, 640)
        expect(geometry).toEqual({ scale: 0.16, padX: 0, padY: 80, origWidth: 4000, origHeight: 3000 })
        expect(filter).toBe("scale=640:480:flags=bilinear,format=rgb24,pad=640:640:0:80:color=0x727272")
    })

    it("rotates first and reports the displayed size for EXIF 5-8", () => {
        const header = { width: 4000, height: 3000, orientation: 6 }
        expect(displayedSize(header)).toEqual({ width: 3000, height: 4000 })
        const { filter, geometry } = letterboxPlan(header, 640)
        expect(geometry).toEqual({ scale: 0.16, padX: 80, padY: 0, origWidth: 3000, origHeight: 4000 })
        expect(filter.startsWith("transpose=1,scale=480:640:")).toBe(true)
    })

    it("maps every EXIF orientation to its ffmpeg transform", () => {
        // Whatever comes before the scale step.
        const transform = (orientation: number): string => {
            const { filter } = letterboxPlan({ width: 10, height: 10, orientation }, 64)
            return filter.slice(0, filter.indexOf("scale=")).replace(/,$/, "")
        }
        expect([1, 2, 3, 4, 5, 6, 7, 8].map(transform)).toEqual([
            "", "hflip", "hflip,vflip", "vflip", "transpose=0", "transpose=1", "transpose=3", "transpose=2",
        ])
    })

    it("keeps tiny and extreme images at least one pixel and inside the square", () => {
        const { geometry, filter } = letterboxPlan({ width: 10000, height: 3, orientation: 1 }, 640)
        expect(filter).toContain("scale=640:1:")
        expect(geometry.padY).toBe(319)
    })
})

describe("stretchFilter", () => {
    it("rotates, then stretches to the classifier size", () => {
        expect(stretchFilter({ width: 300, height: 200, orientation: 3 }, 224)).toBe("hflip,vflip,scale=224:224:flags=bicubic,format=rgb24")
    })
})
