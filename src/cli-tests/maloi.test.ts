// .maloi parsing/applying (objectDetection/maloi.ts) - pure, loads under jest.
import fs from "fs"
import os from "os"
import path from "path"
import { applyMaloi, DetectionSet, LoadedMaloi, MaloiDetector, MaloiStore, parseMaloiFocus, readDetectionSet, saveDetectionSet, parseMaloiGroups, parseMaloiUnfocus, parseNormalization, parseReshape, readMaloi, RESHAPE_MAX, RESHAPE_MIN, splitClassNames } from "../../objectDetection/maloi"

let dir: string
const write = (name: string, content: string): string => {
    const p = path.join(dir, name)
    fs.writeFileSync(p, content)
    return p
}

beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "maloi-test-")) })
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }) })

let warn: jest.SpyInstance
beforeEach(() => { warn = jest.spyOn(console, "warn").mockImplementation(() => undefined) })
afterEach(() => { warn.mockRestore() })

describe("splitClassNames", () => {
    it("trims and drops empties", () => {
        expect(splitClassNames(" a, b ,,c , ")).toEqual(["a", "b", "c"])
        expect(splitClassNames("")).toEqual([])
    })
})

describe("readMaloi", () => {
    it("resolves a relative onnx path against the .maloi's folder", () => {
        fs.mkdirSync(path.join(dir, "sub"), { recursive: true })
        const p = write("sub/rel.maloi", JSON.stringify({ onnx: "models/m.onnx", classes: "a,b" }))
        expect(readMaloi(p).onnxPath).toBe(path.join(dir, "sub", "models", "m.onnx"))
    })
    it("keeps an absolute onnx path", () => {
        const p = write("abs.maloi", JSON.stringify({ onnx: "/opt/x/m.onnx", classes: "a" }))
        expect(readMaloi(p).onnxPath).toBe("/opt/x/m.onnx")
    })
    it("resolves relative to the .maloi even when the cwd differs", () => {
        const p = write("cwd.maloi", JSON.stringify({ onnx: "m.onnx" }))
        const cwd = process.cwd()
        try {
            process.chdir(os.tmpdir())
            expect(readMaloi(path.relative(process.cwd(), p)).onnxPath).toBe(path.join(dir, "m.onnx"))
        } finally { process.chdir(cwd) }
    })
    it("parses reshape only when it is a number", () => {
        expect(readMaloi(write("r1.maloi", JSON.stringify({ onnx: "m.onnx", reshape: 1280 }))).reshape).toBe(1280)
        expect(readMaloi(write("r4.maloi", JSON.stringify({ onnx: "m.onnx", reshape: null }))).reshape).toBeNull()
        expect(readMaloi(write("r2.maloi", JSON.stringify({ onnx: "m.onnx", reshape: "1280" }))).reshape).toBeNull()
        expect(readMaloi(write("r3.maloi", JSON.stringify({ onnx: "m.onnx" }))).reshape).toBeNull()
    })
    it("trims class names; missing or non-string classes give []", () => {
        expect(readMaloi(write("c1.maloi", JSON.stringify({ onnx: "m.onnx", classes: " cat , dog,, " }))).classNames).toEqual(["cat", "dog"])
        expect(readMaloi(write("c2.maloi", JSON.stringify({ onnx: "m.onnx" }))).classNames).toEqual([])
        expect(readMaloi(write("c3.maloi", JSON.stringify({ onnx: "m.onnx", classes: ["a"] }))).classNames).toEqual([])
    })
    it("parses groups against the class count", () => {
        const p = write("g.maloi", JSON.stringify({ onnx: "m.onnx", classes: "a,b,c", group: [{ name: "g1", expr: "0 && !2" }, { name: "bad", expr: "7" }] }))
        const r = readMaloi(p)
        expect(r.groups.map(g => g.name)).toEqual(["g1"])
        expect(r.groups[0].ast).toEqual({ op: "and", args: [{ op: "class", id: 0 }, { op: "not", arg: { op: "class", id: 2 } }] })
    })
    it("throws a clear error for an unreadable file", () => {
        expect(() => readMaloi(path.join(dir, "nope.maloi"))).toThrow(/Cannot read \.maloi file/)
    })
    it("throws a clear error for bad JSON", () => {
        expect(() => readMaloi(write("bad.maloi", "{ not json"))).toThrow(/Invalid JSON in \.maloi file/)
    })
    it("throws when the JSON is not an object", () => {
        for (const [n, c] of [["n.maloi", "null"], ["a.maloi", "[1,2]"], ["s.maloi", "\"x\""], ["num.maloi", "3"]]) {
            expect(() => readMaloi(write(n, c))).toThrow(/must contain a JSON object/)
        }
    })
    it("throws when onnx is missing, empty or not a string", () => {
        expect(() => readMaloi(write("o1.maloi", JSON.stringify({ classes: "a" })))).toThrow(/has no "onnx" model path/)
        expect(() => readMaloi(write("o2.maloi", JSON.stringify({ onnx: "   " })))).toThrow(/has no "onnx"/)
        expect(() => readMaloi(write("o3.maloi", JSON.stringify({ onnx: 5 })))).toThrow(/has no "onnx"/)
    })
})

describe("parseMaloiGroups", () => {
    const c = (id: number) => ({ op: "class", id })
    it("returns [] for non-array input", () => {
        expect(parseMaloiGroups(undefined, 3)).toEqual([])
        expect(parseMaloiGroups({ name: "x", expr: "0" }, 3)).toEqual([])
        expect(parseMaloiGroups("0", 3)).toEqual([])
    })
    it("parses expr groups, trims names and normalises expr text", () => {
        const g = parseMaloiGroups([{ name: "  people ", expr: "(0||1) && !2" }], 3)
        expect(g).toHaveLength(1)
        expect(g[0].name).toBe("people")
        expect(g[0].ast).toEqual({ op: "and", args: [{ op: "or", args: [c(0), c(1)] }, { op: "not", arg: c(2) }] })
        expect(typeof g[0].expr).toBe("string")
    })
    it("skips groups without a name", () => {
        expect(parseMaloiGroups([{ expr: "0" }, { name: "  ", expr: "0" }, { name: 3, expr: "0" }], 3)).toEqual([])
        expect(warn).toHaveBeenCalled()
    })
    it("keeps the first of duplicate names", () => {
        const g = parseMaloiGroups([{ name: "x", expr: "0" }, { name: "x", expr: "1" }], 3)
        expect(g).toHaveLength(1)
        expect(g[0].ast).toEqual(c(0))
    })
    it("an invalid first entry does not block a later valid one of the same name", () => {
        const g = parseMaloiGroups([{ name: "x", expr: "9" }, { name: "x", expr: "1" }], 3)
        expect(g.map(x => x.ast)).toEqual([c(1)])
    })
    it("skips a group with neither expr nor legacy fields", () => {
        expect(parseMaloiGroups([{ name: "x" }], 3)).toEqual([])
    })
    it("skips an out-of-range expr", () => {
        expect(parseMaloiGroups([{ name: "x", expr: "3" }], 3)).toEqual([])
    })
    it("accepts legacy classes + OR join", () => {
        const g = parseMaloiGroups([{ name: "x", classes: [0, 2], join: "or" }], 3)
        expect(g[0].ast).toEqual({ op: "or", args: [c(0), c(2)] })
    })
    it("accepts legacy classes + AND join with a negative id meaning NOT", () => {
        const g = parseMaloiGroups([{ name: "x", classes: [1, -2], join: " AND " }], 3)
        expect(g[0].ast).toEqual({ op: "and", args: [c(1), { op: "not", arg: c(2) }] })
    })
    it("rejects legacy groups with out-of-range, non-integer or empty ids, or a bad join", () => {
        expect(parseMaloiGroups([{ name: "a", classes: [0, 3], join: "OR" }], 3)).toEqual([])
        expect(parseMaloiGroups([{ name: "b", classes: [-3], join: "OR" }], 3)).toEqual([])
        expect(parseMaloiGroups([{ name: "c", classes: [0.5], join: "OR" }], 3)).toEqual([])
        expect(parseMaloiGroups([{ name: "d", classes: [], join: "OR" }], 3)).toEqual([])
        expect(parseMaloiGroups([{ name: "e", classes: [0], join: "XOR" }], 3)).toEqual([])
        expect(parseMaloiGroups([{ name: "f", classes: [0] }], 3)).toEqual([])
    })
    it("never throws on junk entries", () => {
        expect(() => parseMaloiGroups([null, 1, "x", [], { name: "ok", expr: "0" }], 3)).not.toThrow()
        expect(parseMaloiGroups([null, 1, "x", [], { name: "ok", expr: "0" }], 3).map(g => g.name)).toEqual(["ok"])
    })
})

describe("parseMaloiFocus", () => {
    it("returns [] when absent, without warning", () => {
        expect(parseMaloiFocus(undefined, 3)).toEqual([])
        expect(warn).not.toHaveBeenCalled()
    })
    it("ignores a non-array with a warning", () => {
        expect(parseMaloiFocus(2, 3)).toEqual([])
        expect(parseMaloiFocus("1,2", 3)).toEqual([])
        expect(warn).toHaveBeenCalled()
    })
    it("keeps valid ids in file order, without repeats", () => {
        expect(parseMaloiFocus([2, 0, 2, 1], 3)).toEqual([2, 0, 1])
    })
    it("skips out-of-range, negative, fractional and non-number ids", () => {
        expect(parseMaloiFocus([3, -1, 0.5, "1", null, 1], 3)).toEqual([1])
        expect(warn).toHaveBeenCalled()
    })
    it("is read from a .maloi file against its class count", () => {
        const p = write("f.maloi", JSON.stringify({ onnx: "m.onnx", classes: "a,b,c,d", focus: [3, 2, 1, 9] }))
        expect(readMaloi(p).focus).toEqual([3, 2, 1])
        expect(readMaloi(write("f2.maloi", JSON.stringify({ onnx: "m.onnx", classes: "a" }))).focus).toEqual([])
    })
})

describe("parseMaloiUnfocus", () => {
    it("returns [] when absent, without warning", () => {
        expect(parseMaloiUnfocus(undefined, 3, [])).toEqual([])
        expect(warn).not.toHaveBeenCalled()
    })
    it("validates like focus: in-range integers, file order, no repeats", () => {
        expect(parseMaloiUnfocus([2, 0, 2, 3, -1, "1"], 3, [])).toEqual([2, 0])
        expect(warn).toHaveBeenCalled()
    })
    it("drops ids already in focus, with a warning", () => {
        expect(parseMaloiUnfocus([0, 1, 2], 3, [1])).toEqual([0, 2])
        expect(warn).toHaveBeenCalled()
    })
    it("is read from a .maloi file against its class count and focus", () => {
        const p = write("u.maloi", JSON.stringify({ onnx: "m.onnx", classes: "a,b,c,d", focus: [1], unfocus: [3, 1, 2, 9] }))
        expect(readMaloi(p).unfocus).toEqual([3, 2])
        expect(readMaloi(write("u2.maloi", JSON.stringify({ onnx: "m.onnx", classes: "a" }))).unfocus).toEqual([])
    })
})

describe("applyMaloi", () => {
    const setup = () => {
        const calls: string[] = []
        const args: Record<string, unknown> = {}
        const rec = (name: string) => (a?: unknown) => { calls.push(name); args[name] = a; return 1 }
        const detector: MaloiDetector = { setModelPath: rec("setModelPath"), setClassNames: rec("setClassNames"), setModelSize: rec("setModelSize"), setNormalization: rec("setNormalization") }
        const store: MaloiStore = { ensureReady: rec("ensureReady"), getOrCreateModelPath: rec("getOrCreateModelPath") as any, saveDetectionClasses: rec("saveDetectionClasses"), saveDetectionGroups: rec("saveDetectionGroups"), saveDetectionFocus: rec("saveDetectionFocus"), saveDetectionUnfocus: rec("saveDetectionUnfocus") }
        return { calls, args, detector, store }
    }
    const loaded: LoadedMaloi = { onnxPath: "/m/x.onnx", classNames: ["a", "b"], groups: [], focus: [1], unfocus: [0], reshape: null, normalization: null }

    it("calls store.ensureReady first and applies everything", () => {
        const { calls, args, detector, store } = setup()
        applyMaloi(loaded, detector, store)
        expect(calls[0]).toBe("ensureReady")
        expect(new Set(calls)).toEqual(new Set(["ensureReady", "setModelPath", "getOrCreateModelPath", "saveDetectionClasses", "saveDetectionGroups", "saveDetectionFocus", "saveDetectionUnfocus", "setClassNames", "setModelSize", "setNormalization"]))
        expect(args.setModelPath).toBe("/m/x.onnx")
        expect(args.getOrCreateModelPath).toBe("/m/x.onnx")
        expect(args.saveDetectionClasses).toEqual(["a", "b"])
        expect(args.setClassNames).toEqual(["a", "b"])
        expect(args.saveDetectionGroups).toEqual([])
        expect(args.saveDetectionFocus).toEqual([1])
        expect(args.saveDetectionUnfocus).toEqual([0])
    })
    it("calls setModelSize(null) when there is no reshape", () => {
        const { calls, args, detector, store } = setup()
        applyMaloi(loaded, detector, store)
        expect(calls).toContain("setModelSize")
        expect(args.setModelSize).toBeNull()
    })
    it("passes reshape through when set", () => {
        const { args, detector, store } = setup()
        applyMaloi({ ...loaded, reshape: 1280 }, detector, store)
        expect(args.setModelSize).toBe(1280)
    })
    it("calls setNormalization(null) when there is no mean/std", () => {
        const { calls, args, detector, store } = setup()
        applyMaloi(loaded, detector, store)
        expect(calls).toContain("setNormalization")
        expect(args.setNormalization).toBeNull()
    })
    it("passes mean/std through when set", () => {
        const { args, detector, store } = setup()
        const normalization = { mean: [0.5, 0.5, 0.5], std: [0.5, 0.5, 0.5] }
        applyMaloi({ ...loaded, normalization }, detector, store)
        expect(args.setNormalization).toEqual(normalization)
    })
    it("does not touch the detector if ensureReady throws", () => {
        const { calls, detector, store } = setup()
        store.ensureReady = () => { throw new Error("db down") }
        expect(() => applyMaloi(loaded, detector, store)).toThrow("db down")
        expect(calls).toEqual([])
    })
})

// "Load super recursive" picks the model before the folder: the set is read
// from the folder open then and saved into the scanned one.
describe("readDetectionSet / saveDetectionSet", () => {
    const group = { name: "pets", expr: "0 | 1", ast: { kind: "or", items: [] } } as any
    const set: DetectionSet = { classNames: ["cat", "dog", "car"], groups: [group], focus: [0, 1], unfocus: [2] }

    it("reads the groups, focus and unfocus of the active store with the given classes", () => {
        const names = ["cat", "dog", "car"]
        const read = readDetectionSet(names, { getDetectionGroups: () => [group], getDetectionFocus: () => [0, 1], getDetectionUnfocus: () => [2] })
        expect(read).toEqual(set)
        names.push("later")
        expect(read.classNames).toEqual(["cat", "dog", "car"])
    })
    it("saves the whole set into the store, after ensureReady", () => {
        const calls: Array<[string, unknown]> = []
        const rec = (name: string) => (a?: unknown) => { calls.push([name, a]); return 1 }
        const store: MaloiStore = { ensureReady: rec("ensureReady"), getOrCreateModelPath: rec("getOrCreateModelPath") as any, saveDetectionClasses: rec("saveDetectionClasses"), saveDetectionGroups: rec("saveDetectionGroups"), saveDetectionFocus: rec("saveDetectionFocus"), saveDetectionUnfocus: rec("saveDetectionUnfocus") }
        saveDetectionSet(set, store)
        expect(calls).toEqual([
            ["ensureReady", undefined],
            ["saveDetectionClasses", ["cat", "dog", "car"]],
            ["saveDetectionGroups", [group]],
            ["saveDetectionFocus", [0, 1]],
            ["saveDetectionUnfocus", [2]],
        ])
    })
    it("clears focus and unfocus in the scanned folder when the run had none", () => {
        const saved: Record<string, unknown> = {}
        const rec = (name: string) => (a?: unknown) => { saved[name] = a; return 1 }
        const store: MaloiStore = { ensureReady: rec("ensureReady"), getOrCreateModelPath: rec("getOrCreateModelPath") as any, saveDetectionClasses: rec("saveDetectionClasses"), saveDetectionGroups: rec("saveDetectionGroups"), saveDetectionFocus: rec("saveDetectionFocus"), saveDetectionUnfocus: rec("saveDetectionUnfocus") }
        saveDetectionSet({ classNames: ["a"], groups: [], focus: [], unfocus: [] }, store)
        expect(saved.saveDetectionFocus).toEqual([])
        expect(saved.saveDetectionUnfocus).toEqual([])
    })
})

describe("parseReshape", () => {
    it("has bounds 32..4096", () => {
        expect(RESHAPE_MIN).toBe(32)
        expect(RESHAPE_MAX).toBe(4096)
    })
    it("ignores non-numbers (null = detector default)", () => {
        for (const v of [undefined, null, "640", true, {}, [640]]) expect(parseReshape(v, "x.maloi")).toBeNull()
    })
    it("accepts integers within bounds, inclusive", () => {
        expect(parseReshape(32, "x.maloi")).toBe(32)
        expect(parseReshape(640, "x.maloi")).toBe(640)
        expect(parseReshape(4096, "x.maloi")).toBe(4096)
    })
    it.each([31, 4097, 0, -640, 640.5, NaN, Infinity, -Infinity, 1e9])("rejects %p with a message naming reshape and the file", (v) => {
        expect(() => parseReshape(v, "/p/x.maloi")).toThrow(/x\.maloi.*"reshape"/)
    })
})

describe("readMaloi reshape validation", () => {
    it("throws on an out-of-range or fractional reshape", () => {
        expect(() => readMaloi(write("rb1.maloi", JSON.stringify({ onnx: "m.onnx", reshape: 8192 })))).toThrow(/reshape/)
        expect(() => readMaloi(write("rb2.maloi", JSON.stringify({ onnx: "m.onnx", reshape: 16 })))).toThrow(/reshape/)
        expect(() => readMaloi(write("rb3.maloi", JSON.stringify({ onnx: "m.onnx", reshape: 640.5 })))).toThrow(/reshape/)
    })
    it("accepts the bounds", () => {
        expect(readMaloi(write("rb4.maloi", JSON.stringify({ onnx: "m.onnx", reshape: 32 }))).reshape).toBe(32)
        expect(readMaloi(write("rb5.maloi", JSON.stringify({ onnx: "m.onnx", reshape: 4096 }))).reshape).toBe(4096)
    })
    it("a huge reshape in exponent notation is rejected", () => {
        expect(() => readMaloi(write("rb6.maloi", '{"onnx":"m.onnx","reshape":1e6}'))).toThrow(/reshape/)
    })
})

describe("parseNormalization", () => {
    it("is null when neither mean nor std is given (detector default)", () => {
        expect(parseNormalization(undefined, undefined, "x.maloi")).toBeNull()
        expect(parseNormalization(null, null, "x.maloi")).toBeNull()
    })
    it("accepts two RGB triples with positive std", () => {
        expect(parseNormalization([0.5, 0.5, 0.5], [0.5, 0.5, 0.5], "x.maloi")).toEqual({ mean: [0.5, 0.5, 0.5], std: [0.5, 0.5, 0.5] })
        expect(parseNormalization([-1, 0, 2], [0.229, 0.224, 0.225], "x.maloi")).toEqual({ mean: [-1, 0, 2], std: [0.229, 0.224, 0.225] })
    })
    it.each([
        ["only mean", [0.5, 0.5, 0.5], undefined],
        ["only std", undefined, [0.5, 0.5, 0.5]],
        ["too few values", [0.5, 0.5], [0.5, 0.5, 0.5]],
        ["too many values", [0.5, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]],
        ["a string value", ["0.5", 0.5, 0.5], [0.5, 0.5, 0.5]],
        ["a non-finite value", [0.5, NaN, 0.5], [0.5, 0.5, Infinity]],
        ["a zero std", [0.5, 0.5, 0.5], [0.5, 0, 0.5]],
        ["a negative std", [0.5, 0.5, 0.5], [0.5, -0.5, 0.5]],
        ["a scalar", 0.5, 0.5],
    ])("rejects %s with a message naming mean/std and the file", (_label, mean, std) => {
        expect(() => parseNormalization(mean, std, "/p/x.maloi")).toThrow(/x\.maloi.*"mean"\/"std"/)
    })
})

describe("readMaloi mean/std", () => {
    it("reads them, and is null without them", () => {
        const p = write("n1.maloi", JSON.stringify({ onnx: "m.onnx", mean: [0.5, 0.5, 0.5], std: [0.5, 0.5, 0.5] }))
        expect(readMaloi(p).normalization).toEqual({ mean: [0.5, 0.5, 0.5], std: [0.5, 0.5, 0.5] })
        expect(readMaloi(write("n2.maloi", JSON.stringify({ onnx: "m.onnx" }))).normalization).toBeNull()
    })
    it("throws on an invalid one", () => {
        expect(() => readMaloi(write("n3.maloi", JSON.stringify({ onnx: "m.onnx", mean: [0.5, 0.5, 0.5] })))).toThrow(/"mean"\/"std"/)
    })
})
