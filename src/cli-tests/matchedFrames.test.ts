/**
 * @jest-environment node
 */
// compareImg/matchedFramesMath.ts + matchedFrames.ts: which frames made each
// duplicate group (the duplicates grid's frame highlight). The rules are the
// ones that formed the groups; the index reads run on the real schema
// (sqliteShim, node:sqlite).
jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").default)

import Database from "better-sqlite3"
import { createSchema } from "../../compareImg/HashStore"
import { compareBucket, ComparableRow, framesMatch, MEAN_DIFF_THRESHOLD } from "../../compareImg/duplicateMath"
import {
    allFrames, blurMatchedFrames, BlurFrameRow, BoxRow, MatchedFrames, objectMatchedFrames, parseMatchedFramesRequest,
    pixelMatchedFrames, PixelFrameRow, toPositionLists,
} from "../../compareImg/matchedFramesMath"
import { matchedFramesForGroups } from "../../compareImg/matchedFrames"

let mockDb: Database.Database
jest.mock("../../compareImg/HashStore", () => ({
    ...jest.requireActual("../../compareImg/HashStore"),
    ensureReady: () => undefined,
    getDb: () => mockDb,
}))

const POSITIONS = ["start10s", "end10s", "pct50", "pct10"]
const grey = (value: number) => new Uint8Array(16).fill(value)
const asLists = (matched: MatchedFrames) => toPositionLists(matched)

const pixel = (mediaId: string, position: string, value: number, blur: string | null = `b${value}`, o: Partial<PixelFrameRow> = {}): PixelFrameRow =>
    ({ mediaId, position, baseGrey: grey(value), baseMd5: `g${value}`, blur, contentMd5: `file-${mediaId}`, ...o })

describe("framesMatch (shared with the scan)", () => {
    it("is the rule compareBucket applies to each pair", () => {
        const rows: ComparableRow[] = [
            { mediaId: "a", baseGrey: grey(0), contentMd5: "x", baseMd5: "p" },
            { mediaId: "b", baseGrey: grey(200), contentMd5: "x", baseMd5: "q" },
            { mediaId: "c", baseGrey: grey(90), contentMd5: null, baseMd5: "p" },
            { mediaId: "d", baseGrey: grey(90 + MEAN_DIFF_THRESHOLD), contentMd5: null, baseMd5: null },
            { mediaId: "e", baseGrey: grey(150), contentMd5: null, baseMd5: null },
        ]
        const pairs: string[] = []
        compareBucket(rows, (a, b) => pairs.push(`${a}+${b}`))
        const expected: string[] = []
        rows.forEach((a, i) => rows.slice(i + 1).forEach(b => { if (framesMatch(a, b)) expected.push(`${a.mediaId}+${b.mediaId}`) }))
        expect(pairs).toEqual(expected)
        expect(pairs).toEqual(["a+b", "a+c", "c+d"])
    })
})

describe("pixel", () => {
    it("marks only the black frame two videos share", () => {
        const rows = [
            ...POSITIONS.map((p, i) => pixel("A", p, p === "start10s" ? 0 : 10 + i * 40)),
            ...POSITIONS.map((p, i) => pixel("B", p, p === "start10s" ? 0 : 30 + i * 40)),
        ]
        expect(asLists(pixelMatchedFrames(rows))).toEqual({ A: ["start10s"], B: ["start10s"] })
    })

    it("never matches two frames of the same media", () => {
        const rows = [pixel("A", "start10s", 0), pixel("A", "end10s", 0), pixel("B", "start10s", 120)]
        expect(asLists(pixelMatchedFrames(rows))).toEqual({})
    })

    it("matches near frames of the same bucket, like the scan", () => {
        const rows = [pixel("A", "pct50", 100, "k"), pixel("B", "pct10", 100 + MEAN_DIFF_THRESHOLD, "k", { baseMd5: "other" })]
        expect(asLists(pixelMatchedFrames(rows))).toEqual({ A: ["pct50"], B: ["pct10"] })
    })

    it("does not compare frames of different buckets, like the scan", () => {
        const rows = [pixel("A", "pct50", 100, "k1"), pixel("B", "pct50", 100, "k2")]
        expect(asLists(pixelMatchedFrames(rows))).toEqual({})
    })

    it("an identical file matches on every frame; an image counts but is not listed", () => {
        const rows = [
            ...POSITIONS.map((p, i) => pixel("A", p, 10 + i * 50, `k${i}`, { contentMd5: "same" })),
            ...POSITIONS.map((p, i) => pixel("B", p, 10 + i * 50, `k${i}`, { contentMd5: "same" })),
            pixel("IMG", "", 60, "k1"),
        ]
        expect(asLists(pixelMatchedFrames(rows))).toEqual({ A: POSITIONS.slice().sort(), B: POSITIONS.slice().sort() })
    })

    it("marks every frame of a big all-black group", () => {
        const rows = Array.from({ length: 300 }, (_, i) => pixel(`m${i}`, "start10s", 0, "black"))
        expect(Object.keys(asLists(pixelMatchedFrames(rows)))).toHaveLength(300)
    })
})

describe("blur frames", () => {
    const frame = (mediaId: string, position: string, seconds: number, blur: string): BlurFrameRow => ({ mediaId, position, seconds, blur })
    const video = (mediaId: string, length: number, blurs: Record<string, string>, shift = 0): BlurFrameRow[] => [
        frame(mediaId, "start10s", 10 + shift, blurs.start10s ?? `${mediaId}-s`),
        frame(mediaId, "end10s", length - 10 + shift, blurs.end10s ?? `${mediaId}-e`),
        frame(mediaId, "pct50", length / 2, blurs.pct50 ?? `${mediaId}-m`),
        frame(mediaId, "pct10", length / 10 + shift, blurs.pct10 ?? `${mediaId}-t`),
    ]

    it("marks the frames shared by a pair of the same length", () => {
        const rows = [...video("A", 100, { start10s: "logo", end10s: "logo-end" }), ...video("B", 100.05, { start10s: "logo", end10s: "logo-end" })]
        expect(asLists(blurMatchedFrames(rows))).toEqual({ A: ["end10s", "start10s"], B: ["end10s", "start10s"] })
    })

    it("needs at least 2 shared frames", () => {
        const rows = [...video("A", 100, { start10s: "logo" }), ...video("B", 100, { start10s: "logo" })]
        expect(asLists(blurMatchedFrames(rows))).toEqual({})
    })

    it("ignores media of other lengths and frames too far apart in time", () => {
        const shared = { start10s: "logo", end10s: "logo-end" }
        expect(asLists(blurMatchedFrames([...video("A", 100, shared), ...video("B", 100.5, shared)]))).toEqual({})
        expect(asLists(blurMatchedFrames([...video("A", 100, shared), ...video("B", 100, shared, 0.2)]))).toEqual({})
    })
})

describe("objects", () => {
    const box = (mediaId: string, position: string, classId: number, x: number, w = 0.4): BoxRow =>
        ({ mediaId, position, classId, x, y: 0.1, w, h: 0.4 })

    it("marks frames holding the same object (same class, IoU >= 0.6)", () => {
        const rows = [box("A", "pct50", 1, 0.1), box("A", "start10s", 2, 0.5), box("B", "pct10", 1, 0.12), box("B", "end10s", 3, 0.5)]
        expect(asLists(objectMatchedFrames(rows))).toEqual({ A: ["pct50"], B: ["pct10"] })
    })

    it("ignores another class or a box that overlaps too little", () => {
        expect(asLists(objectMatchedFrames([box("A", "pct50", 1, 0.1), box("B", "pct50", 2, 0.1)]))).toEqual({})
        expect(asLists(objectMatchedFrames([box("A", "pct50", 1, 0.1), box("B", "pct50", 1, 0.3)]))).toEqual({})
    })
})

describe("frames (signature)", () => {
    it("every frame counts", () => {
        const rows = ["A", "B"].flatMap(mediaId => POSITIONS.map(position => ({ mediaId, position })))
        expect(asLists(allFrames(rows))).toEqual({ A: POSITIONS.slice().sort(), B: POSITIONS.slice().sort() })
    })
})

describe("parseMatchedFramesRequest", () => {
    it("accepts a well-formed request", () => {
        expect(parseMatchedFramesRequest({ algorithm: "blurFrames", groups: [["a", "b"]], requestId: 3 }))
            .toEqual({ algorithm: "blurFrames", groups: [["a", "b"]], requestId: 3 })
    })

    it.each([
        ["no object", null],
        ["an unknown algorithm", { algorithm: "md5", groups: [], requestId: 1 }],
        ["a fractional request id", { algorithm: "pixel", groups: [], requestId: 1.5 }],
        ["a group that is not a list", { algorithm: "pixel", groups: ["a"], requestId: 1 }],
        ["an empty or non-string id", { algorithm: "pixel", groups: [["a", ""]], requestId: 1 }],
        ["too many media", { algorithm: "pixel", groups: [Array.from({ length: 100_001 }, (_, i) => `m${i}`)], requestId: 1 }],
    ])("refuses %s", (_why, raw) => {
        expect(parseMatchedFramesRequest(raw)).toBeNull()
    })
})

describe("matchedFramesForGroups on the index", () => {
    beforeEach(() => {
        mockDb = new Database(":memory:")
        createSchema(mockDb as never)
        mockDb.prepare("INSERT INTO detection_class (classId, name, updatedAt) VALUES (1, 'cat', 1)").run()
    })

    // A video whose start10s is black (the same for every video) when asked.
    const addVideo = (id: string, o: { blackStart?: boolean; length?: number; boxAt?: string } = {}): void => {
        const length = o.length ?? 100
        mockDb.prepare(`INSERT INTO media (id, localPath, filename, mime, kind, size, mtimeMs, contentMd5, hasAudio, thumbPath, updatedAt)
                        VALUES (?, ?, ?, 'video/mp4', 'video', 1, 1, ?, 0, NULL, 1)`).run(id, `v/${id}.mp4`, `${id}.mp4`, `file-${id}`)
        const seconds: Record<string, number> = { start10s: 10, end10s: length - 10, pct50: length / 2, pct10: length / 10 }
        POSITIONS.forEach((position, i) => {
            const itemId = `${id}_${position}`
            const black = o.blackStart && position === "start10s"
            mockDb.prepare("INSERT INTO items (id, framePosition, framePositionSeconds, baseMd5, baseGrey, baseMd5Blur) VALUES (?, ?, ?, ?, ?, ?)")
                .run(itemId, position, seconds[position], black ? "black" : `g-${itemId}`,
                    Buffer.from(grey(black ? 0 : 20 + i * 50 + id.charCodeAt(0))), black ? "blur-black" : `blur-${itemId}`)
            mockDb.prepare("INSERT INTO media_item (mediaId, itemId) VALUES (?, ?)").run(id, itemId)
            if (o.boxAt === position) {
                mockDb.prepare("INSERT INTO item_detection (itemId, classId, score, x, y, w, h, modelPathId, detectedAt) VALUES (?, 1, 0.9, 0.1, 0.1, 0.4, 0.4, NULL, 1)").run(itemId)
            }
        })
    }

    it("pixel: only the shared black frame; a media missing from the index is left out", async () => {
        addVideo("A", { blackStart: true })
        addVideo("B", { blackStart: true })
        addVideo("C")
        expect(await matchedFramesForGroups("pixel", [["A", "B", "imported-1"], ["C", "A"]]))
            .toEqual({ A: ["start10s"], B: ["start10s"] })
    })

    it("objects, frames and blur frames read their own rows", async () => {
        addVideo("A", { blackStart: true, boxAt: "pct50" })
        addVideo("B", { blackStart: true, boxAt: "pct50" })
        expect(await matchedFramesForGroups("objects", [["A", "B"]])).toEqual({ A: ["pct50"], B: ["pct50"] })
        expect(await matchedFramesForGroups("frames", [["A", "B"]])).toEqual({ A: POSITIONS.slice().sort(), B: POSITIONS.slice().sort() })
        // One shared blur frame is below the blur algorithm's minimum of 2.
        expect(await matchedFramesForGroups("blurFrames", [["A", "B"]])).toEqual({})
    })

    it("stops when a newer request replaces it", async () => {
        addVideo("A", { blackStart: true })
        addVideo("B", { blackStart: true })
        expect(await matchedFramesForGroups("pixel", [["A", "B"]], () => true)).toBeNull()
    })
})
