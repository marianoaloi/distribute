/**
 * @jest-environment node
 */
// objectDetection/yoloExport.ts: box conversion, file naming, and a whole
// export into a temp folder, read back the way VideoEditor's Recognition
// screen does.
import fs from "fs"
import os from "os"
import path from "path"
import { exportStems, exportYoloDataset, parseYoloExportRequest, toYoloLabel, toYoloLine, YoloBox, YoloExportMedia } from "../../objectDetection/yoloExport"

const box = (x: number, y: number, w: number, h: number, classId = 0, className = "a"): YoloBox => ({ classId, className, x, y, w, h })
const media = (id: string, filename: string, boxes: YoloBox[] | null = null, source = filename): YoloExportMedia => ({ id, filename, source, boxes })

describe("toYoloLine", () => {
    it("turns top-left + size into class, center and size", () => {
        expect(toYoloLine(box(0.1, 0.2, 0.4, 0.2, 3))).toBe("3 0.300000 0.300000 0.400000 0.200000")
    })
    it("clips a box reaching past the image", () => {
        expect(toYoloLine(box(0.9, 0.5, 0.2, 0.5))).toBe("0 0.950000 0.750000 0.100000 0.500000")
    })
    it("drops a box with no area", () => {
        expect(toYoloLine(box(0.5, 0.5, 0, 0.1))).toBeNull()
        expect(toYoloLine(box(1, 0.5, 0.2, 0.1))).toBeNull()
    })
})

describe("toYoloLabel", () => {
    it("is one line per box, or a lone newline without any", () => {
        expect(toYoloLabel([box(0, 0, 1, 1), box(0, 0, 0.5, 0.5, 1)])).toBe("0 0.500000 0.500000 1.000000 1.000000\n1 0.250000 0.250000 0.500000 0.500000\n")
        expect(toYoloLabel([])).toBe("\n")
    })
})

describe("exportStems", () => {
    it("keeps a unique name and adds the id to every media sharing one", () => {
        const medias = [media("11111111aa", "a.jpg"), media("22222222bb", "A.png"), media("33333333cc", "b.v2.jpg")]
        const expected = { "11111111aa": "a_11111111", "22222222bb": "A_22222222", "33333333cc": "b.v2" }
        expect(Object.fromEntries(exportStems(medias))).toEqual(expected)
        expect(Object.fromEntries(exportStems([...medias].reverse()))).toEqual(expected)
    })
})

describe("parseYoloExportRequest", () => {
    it("rejects a message without media", () => {
        expect(() => parseYoloExportRequest(undefined)).toThrow("No media to export")
    })
    it("drops malformed media and boxes, and repeated ids", () => {
        const good = media("1", "a.jpg", [box(0, 0, 1, 1)])
        const request = parseYoloExportRequest({
            medias: [null, { id: "2" }, good, { ...good, boxes: [...good.boxes!, box(NaN, 0, 1, 1), box(0, 0, 1, 1, -1), null] }],
            classNames: ["a"],
        })
        expect(request).toEqual({ medias: [good], classNames: ["a"] })
    })
})

describe("exportYoloDataset", () => {
    let root: string
    let out: string
    const source = (name: string): string => {
        const file = path.join(root, name)
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, `bytes of ${name}`)
        return file
    }
    const read = (...parts: string[]): string => fs.readFileSync(path.join(out, ...parts), "utf8")
    const config = (): any => JSON.parse(read("config.config"))

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "yolo-export-"))
        out = path.join(root, "tmp", "detection")
    })
    afterEach(() => {
        jest.restoreAllMocks()
        fs.rmSync(root, { recursive: true, force: true })
    })

    it("writes a label next to each detected image and leaves the sources alone", async () => {
        const medias = [
            media("1", "a.jpg", [box(0.1, 0.2, 0.4, 0.2, 1, "b")], source("a.jpg")),
            media("2", "empty.png", [], source("empty.png")),
            media("3", "never.jpg", null, source("never.jpg")),
            // A video: its boxes belong to the extracted frame.
            media("4", "clip.mp4", [box(0, 0, 1, 1)], source("tmp/frames/4_end10s.jpg")),
            media("5", "broken.mp4", null, source("tmp/frames/video-placeholder.svg")),
        ]
        const result = await exportYoloDataset({ medias, classNames: ["a", "b"] }, out)

        expect(result).toEqual({ dir: out, images: 4, labels: 3, skipped: 1, failed: 0 })
        expect(fs.readdirSync(path.join(out, "images")).sort()).toEqual(["a.jpg", "clip.jpg", "empty.png", "never.jpg"])
        expect(fs.readdirSync(path.join(out, "labels")).sort()).toEqual(["a.txt", "clip.txt", "empty.txt"])
        expect(read("images", "clip.jpg")).toBe("bytes of tmp/frames/4_end10s.jpg")
        expect(read("labels", "a.txt")).toBe("1 0.300000 0.300000 0.400000 0.200000\n")
        expect(read("labels", "empty.txt")).toBe("\n")
        expect(config()).toEqual({ classes: [{ id: 0, class: "a" }, { id: 1, class: "b" }] })
        expect(fs.existsSync(path.join(root, "a.jpg"))).toBe(true)
    })

    it("counts a missing source as failed and exports the rest", async () => {
        const logged = jest.spyOn(console, "error").mockImplementation(() => {})
        const medias = [media("1", "gone.jpg", [], path.join(root, "gone.jpg")), media("2", "a.jpg", [], source("a.jpg"))]
        expect(await exportYoloDataset({ medias, classNames: ["a"] }, out)).toMatchObject({ images: 1, labels: 1, failed: 1 })
        expect(logged).toHaveBeenCalledTimes(1)
        expect(fs.readdirSync(path.join(out, "labels"))).toEqual(["a.txt"])
    })

    it("lists every class a box uses, without gaps", async () => {
        const medias = [media("1", "a.jpg", [box(0, 0, 1, 1, 3, "d")], source("a.jpg"))]
        await exportYoloDataset({ medias, classNames: ["a"] }, out)
        expect(config().classes).toEqual([{ id: 0, class: "a" }, { id: 1, class: "class 1" }, { id: 2, class: "class 2" }, { id: 3, class: "d" }])
    })

    it("keeps what the user added to an earlier config.config", async () => {
        fs.mkdirSync(out, { recursive: true })
        fs.writeFileSync(path.join(out, "config.config"), JSON.stringify({ onnxModel: "C:\\m.onnx", classes: [{ id: 0, class: "b", key: "x" }] }))
        await exportYoloDataset({ medias: [], classNames: ["a", "b"] }, out)
        expect(config()).toEqual({ onnxModel: "C:\\m.onnx", classes: [{ id: 0, class: "a" }, { id: 1, class: "b", key: "x" }] })
    })

    it("refuses to overwrite a config.config it cannot read", async () => {
        fs.mkdirSync(out, { recursive: true })
        fs.writeFileSync(path.join(out, "config.config"), "{ oops")
        await expect(exportYoloDataset({ medias: [], classNames: ["a"] }, out)).rejects.toThrow("is not valid JSON")
        expect(read("config.config")).toBe("{ oops")
    })
})
