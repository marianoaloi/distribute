/**
 * @jest-environment node
 */
// "Load super recursive" picks the .maloi before the folder, so applyMaloi
// saves into the folder open then. The run carries the classes, groups,
// focus and unfocus into the scanned folder's own index.db (app.ts's
// notifyMediaLoadComplete) - checked here against real index.db files.
jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").default)

import fs from "fs"
import os from "os"
import path from "path"
import * as HashStore from "../../compareImg/HashStore"
import * as MediaStore from "../../mediaDb/MediaStore"
import { setActiveFolder } from "../../DirectorioCache"
import { applyMaloi, LoadedMaloi, MaloiDetector, readDetectionSet, saveDetectionSet } from "../../objectDetection/maloi"

let base: string
const openFolder = (name: string): string => {
    const folder = path.join(base, name)
    fs.mkdirSync(folder, { recursive: true })
    HashStore.closeConnection()
    setActiveFolder(folder)
    MediaStore.ensureReady()
    return folder
}

beforeEach(() => { base = fs.mkdtempSync(path.join(os.tmpdir(), "maloi-set-")) })
afterEach(() => {
    HashStore.closeConnection()
    fs.rmSync(base, { recursive: true, force: true })
})

const detector: MaloiDetector = { setModelPath: () => undefined, setClassNames: () => undefined, setModelSize: () => undefined, setNormalization: () => undefined }
const loaded: LoadedMaloi = {
    onnxPath: "/m/x.onnx", classNames: ["cat", "dog", "car", "tree"], reshape: null, normalization: null,
    groups: [], focus: [0, 1], unfocus: [3],
}

describe("the detection set of a super run", () => {
    it("reaches the scanned folder, not only the folder open at the model pick", () => {
        openFolder("before")
        applyMaloi(loaded, detector, MediaStore)
        const set = readDetectionSet(loaded.classNames, MediaStore)

        openFolder("scanned")
        expect(MediaStore.getDetectionFocus()).toEqual([])
        saveDetectionSet(set, MediaStore)

        expect(MediaStore.getDetectionClasses()).toEqual(["cat", "dog", "car", "tree"])
        expect(MediaStore.getDetectionFocus()).toEqual([0, 1])
        expect(MediaStore.getDetectionUnfocus()).toEqual([3])
    })
    it("replaces the focus and unfocus the scanned folder had from another model", () => {
        openFolder("scanned")
        MediaStore.saveDetectionFocus([2])
        MediaStore.saveDetectionUnfocus([0, 1])

        saveDetectionSet({ classNames: ["a", "b"], groups: [], focus: [1], unfocus: [] }, MediaStore)

        expect(MediaStore.getDetectionFocus()).toEqual([1])
        expect(MediaStore.getDetectionUnfocus()).toEqual([])
    })
})
