/**
 * @jest-environment node
 */
// resolveIdentity / moveDuplicate / rekeyMedia on real files and a real
// index.db: which row a file belongs to, and when a file may be moved.
import fs from "fs"
import path from "path"
import * as HashStore from "../../compareImg/HashStore"
import { cachedIdentity, moveDuplicate, resolveIdentity } from "../../mediaDb/mediaIdentity"
import { rekeyMedia, renameFrameFiles } from "../../mediaDb/rekeyMedia"
import { expectHealthyDb, expectSameContents, Folder, indexed, md5, NOT_INDEXED, POSITIONS } from "./identityFixtures"

jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").ShimDatabase)

let f: Folder
beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined)
    jest.spyOn(console, "warn").mockImplementation(() => undefined)
    f = new Folder()
})
afterEach(() => { jest.restoreAllMocks(); f.destroy() })

const frames = (id: string): string[] => POSITIONS.filter(p => f.exists(`tmp/frames/${id}_${p}.jpg`))

describe("cachedIdentity", () => {
    it("answers only for an unchanged, hashed file at its own path", async () => {
        const a = f.write("a.jpg", "A"); await f.scan("a.jpg")
        const { size, mtimeMs } = fs.statSync(a)
        expect(cachedIdentity(a, { size, mtimeMs })).toEqual({ id: md5("A"), contentMd5: md5("A") })
        expect(cachedIdentity(a, { size: size + 1, mtimeMs })).toBeNull()
        expect(cachedIdentity(a, { size, mtimeMs: mtimeMs + 1000 })).toBeNull()
        expect(cachedIdentity(f.abs("b.jpg"), { size, mtimeMs })).toBeNull()
    })

    it("does not answer for a filed row's old path", async () => {
        const a = f.write("a.jpg", "A", 1_600_000_500); await f.scan("a.jpg"); f.file("a.jpg")
        f.write("a.jpg", "B", 1_600_000_500)
        const { size, mtimeMs } = fs.statSync(a)
        expect(cachedIdentity(a, { size, mtimeMs })).toBeNull()
    })
})

describe("a file transformed in place", () => {
    it("gets the new id and keeps its old data, re-keyed", async () => {
        f.write("a.jpg", "A"); f.write("b.jpg", "B"); await f.scan("a.jpg", "b.jpg")
        f.seedIndex(md5("A"))
        f.seedGroup("g", md5("A"), md5("B"))
        f.write("a.jpg", "A cropped")
        const before = f.contents()
        expect((await f.scan("a.jpg")).map(i => i.id)).toEqual([md5("A cropped")])
        expect(f.row(md5("A"))).toBeUndefined()
        expect(f.at("a.jpg")).toMatchObject({ id: md5("A cropped"), contentMd5: md5("A cropped") })
        expect(f.indexOf(md5("A cropped"))).toEqual(indexed())
        expect(f.indexOf(md5("A"))).toEqual(NOT_INDEXED)
        expect(f.all("SELECT mediaId FROM items_duplicated WHERE groupId = 'g'").map(r => r.mediaId).sort()).toEqual([md5("A cropped"), md5("B")].sort())
        expectHealthyDb(f)
        expectSameContents(before, f)
    })

    it("renames a video's frame files and its thumbPath with it", async () => {
        jest.spyOn(console, "error").mockImplementation(() => undefined)
        f.write("v.mp4", "V"); await f.scan("v.mp4")
        f.seedIndex(md5("V"), true)
        f.write("v.mp4", "V rotated")
        expect(await f.resolve("v.mp4")).toMatchObject({ action: "use", id: md5("V rotated"), contentMd5: md5("V rotated") })
        expect(f.indexOf(md5("V rotated"))).toEqual(indexed(true))
        expect(frames(md5("V"))).toEqual([])
        expect(frames(md5("V rotated"))).toEqual(POSITIONS)
        expect(f.read(`tmp/frames/${md5("V rotated")}_end10s.jpg`)).toBe("frame end10s")
        expect(f.row(md5("V rotated"))!.thumbPath).toBe(`tmp/frames/${md5("V rotated")}_end10s.jpg`)
        expectHealthyDb(f)
    })

    it("into content that exists elsewhere is a duplicate: it moves, the other file and both rows stay", async () => {
        f.write("a.jpg", "A"); f.write("b.jpg", "B"); await f.scan("a.jpg", "b.jpg")
        f.seedIndex(md5("A")); f.seedIndex(md5("B"))
        f.write("a.jpg", "B")
        const before = f.contents()
        const r = await f.resolve("a.jpg")
        expect(r).toMatchObject({ action: "duplicate", movedTo: f.abs("tmp/R/a.jpg") })
        expect((r as any).keptPath.endsWith("b.jpg")).toBe(true)
        expect(f.files()).toEqual({ "b.jpg": md5("B"), "tmp/R/a.jpg": md5("B") })
        expect(f.indexOf(md5("B"))).toEqual(indexed())
        // a.jpg's row only lost its file: A coming back finds its data.
        expect(f.indexOf(md5("A"))).toEqual(indexed())
        expectSameContents(before, f)
        f.write("restored.jpg", "A")
        expect((await f.scan("restored.jpg")).map(i => i.id)).toEqual([md5("A")])
        expect(f.rows()).toHaveLength(2)
        expectHealthyDb(f)
    })
})

describe("swapped and stale rows", () => {
    it("two files that swapped names keep their own ids and data, and nothing moves", async () => {
        f.write("a.jpg", "AAA"); f.write("b.jpg", "BB"); await f.scan("a.jpg", "b.jpg")
        f.seedIndex(md5("AAA")); f.seedIndex(md5("BB"))
        f.move("a.jpg", "t.jpg"); f.move("b.jpg", "a.jpg"); f.move("t.jpg", "b.jpg")
        const before = f.files()
        const items = await f.scan("a.jpg", "b.jpg")
        expect(items.map(i => [i.id, i.filename]).sort()).toEqual([[md5("AAA"), "b.jpg"], [md5("BB"), "a.jpg"]].sort())
        expect(f.files()).toEqual(before)
        expect(f.at("a.jpg")).toMatchObject({ id: md5("BB"), filename: "a.jpg" })
        expect(f.at("b.jpg")).toMatchObject({ id: md5("AAA"), filename: "b.jpg" })
        expect(f.indexOf(md5("AAA"))).toEqual(indexed())
        expect(f.indexOf(md5("BB"))).toEqual(indexed())
        expectHealthyDb(f)
    })

    it("a three-way rotation keeps all data too", async () => {
        f.write("a.jpg", "A"); f.write("b.jpg", "BB"); f.write("c.jpg", "CCC"); await f.scan("a.jpg", "b.jpg", "c.jpg")
        for (const c of ["A", "BB", "CCC"]) f.seedIndex(md5(c))
        f.move("c.jpg", "t.jpg"); f.move("b.jpg", "c.jpg"); f.move("a.jpg", "b.jpg"); f.move("t.jpg", "a.jpg")
        const before = f.files()
        await f.scan("a.jpg", "b.jpg", "c.jpg")
        expect(f.files()).toEqual(before)
        expect(f.rows().map(r => r.id)).toEqual([md5("CCC"), md5("A"), md5("BB")])
        for (const c of ["A", "BB", "CCC"]) expect(f.indexOf(md5(c))).toEqual(indexed())
        expectHealthyDb(f)
    })

    it("a stale row (indexed file changed, not rescanned) never causes a move", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg"); f.seedIndex(md5("A"))
        f.write("a.jpg", "edited since")
        f.write("b.jpg", "A") // the only remaining file with content A
        const before = f.files()
        expect(await f.resolve("b.jpg")).toMatchObject({ action: "use", id: md5("A") })
        expect(f.files()).toEqual(before)
        expect(f.at("b.jpg")).toMatchObject({ id: md5("A") })
        expect(f.indexOf(md5("A"))).toEqual(indexed())
        expect((await f.scan("a.jpg", "b.jpg")).map(i => i.id).sort()).toEqual([md5("A"), md5("edited since")].sort())
        expect(f.files()).toEqual(before)
        expectHealthyDb(f)
    })

    it("a stale filed row never causes a move either", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg"); f.file("a.jpg")
        f.write("tmp/L/a.jpg", "edited since")
        f.write("b.jpg", "A")
        const before = f.files()
        expect(await f.resolve("b.jpg")).toMatchObject({ action: "use", id: md5("A") })
        expect(f.files()).toEqual(before)
        expect(f.row(md5("A"))).toMatchObject({ localPath: "b.jpg", futurePosition: null })
    })
})

describe("files changing while they are scanned", () => {
    it("a file edited between its hash and the decision is not moved on the old hash", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg")
        const copy = f.write("copy.jpg", "A")
        const { size, mtimeMs } = fs.statSync(copy)
        f.write("copy.jpg", "edited meanwhile")
        resolveIdentity(copy, { size, mtimeMs }, md5("A"))
        expect(f.read("copy.jpg")).toBe("edited meanwhile")
        expect(f.exists("tmp/R")).toBe(false)
    })

    it("a file that vanished before the decision does not throw", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg")
        const copy = f.write("copy.jpg", "A")
        const { size, mtimeMs } = fs.statSync(copy)
        fs.unlinkSync(copy)
        jest.spyOn(console, "error").mockImplementation(() => undefined)
        expect(() => resolveIdentity(copy, { size, mtimeMs }, md5("A"))).not.toThrow()
        expect(f.files()).toEqual({ "a.jpg": md5("A") })
        expect(f.row(md5("A"))).toMatchObject({ localPath: "a.jpg" })
    })
})

describe("the same physical file", () => {
    it("resolved again is refreshed, never moved onto or away from itself", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg")
        for (let i = 0; i < 2; i++) expect(await f.resolve("a.jpg")).toMatchObject({ action: "use", id: md5("A"), contentMd5: md5("A") })
        expect(f.files()).toEqual({ "a.jpg": md5("A") })
        expect(f.rows()).toHaveLength(1)
    })

    it("at its filed position is the same file", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg"); f.file("a.jpg")
        expect(await f.resolve("tmp/L/a.jpg")).toMatchObject({ action: "use", id: md5("A") })
        expect(f.files()).toEqual({ "tmp/L/a.jpg": md5("A") })
        // Only the stats are refreshed: it stays filed, its origin survives.
        expect(f.rows()).toMatchObject([{ id: md5("A"), localPath: "a.jpg", futurePosition: "tmp/L/a.jpg", moveBatchId: "batch" }])
    })

    // Another NAME of the indexed file: whether it is used or skipped is the
    // implementation's choice, moving it is not.
    const expectNotMoved = (r: any): void => {
        if (r.action === "use") expect(r.id).toBe(md5("A"))
        else expect(r.movedTo).toBeNull()
    }

    it("through a hard link is never lost: one name is left in place", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg")
        fs.linkSync(f.abs("a.jpg"), f.abs("link.jpg"))
        expectNotMoved(await f.resolve("link.jpg"))
        expect(f.read("a.jpg")).toBe("A")
        expect(f.read("link.jpg")).toBe("A")
        expect(f.exists("tmp/R")).toBe(false)
        expect(f.rows()).toHaveLength(1)
        await f.scan("a.jpg", "link.jpg")
        expect(Object.keys(f.files()).sort()).toEqual(["a.jpg", "link.jpg"])
        expectHealthyDb(f)
    })

    it("through a linked folder (junction) is never moved", async () => {
        f.write("real/a.jpg", "A"); await f.scan("real/a.jpg")
        fs.symlinkSync(f.abs("real"), f.abs("alias"), "junction")
        expectNotMoved(await f.resolve("alias/a.jpg"))
        expect(f.read("real/a.jpg")).toBe("A")
        expect(f.exists("tmp/R")).toBe(false)
    })

    const caseInsensitive = process.platform === "win32" || process.platform === "darwin"
    ;(caseInsensitive ? it : it.skip)("under another letter case (case-insensitive disk) is never moved", async () => {
        f.write("Photos/a.jpg", "A"); await f.scan("Photos/a.jpg")
        expect(await f.resolve("photos/A.JPG")).toMatchObject({ action: "use", id: md5("A") })
        expect(f.read("Photos/a.jpg")).toBe("A")
        expect(f.exists("tmp/R")).toBe(false)
        expect(f.rows()).toHaveLength(1)
    })

    // Creating a file symlink needs a privilege Windows does not give by default.
    ;(process.platform === "win32" ? it.skip : it)("a file symlink is never moved", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg")
        fs.symlinkSync(f.abs("a.jpg"), f.abs("sym.jpg"))
        await f.resolve("sym.jpg")
        expect(fs.lstatSync(f.abs("sym.jpg")).isSymbolicLink()).toBe(true)
        expect(f.read("a.jpg")).toBe("A")
    })
})

describe("moveDuplicate", () => {
    it("returns null and leaves the file when the move fails", () => {
        jest.spyOn(console, "error").mockImplementation(() => undefined)
        const a = f.write("a.jpg", "A")
        f.write("tmp/R", "not a folder")
        expect(moveDuplicate(a)).toBeNull()
        expect(f.files()).toEqual({ "a.jpg": md5("A"), "tmp/R": md5("not a folder") })
    })

    it("does not touch a file outside the opened folder", () => {
        jest.spyOn(console, "error").mockImplementation(() => undefined)
        const other = fs.mkdtempSync(`${f.root}-outside-`)
        try {
            const abs = path.join(other, "a.jpg")
            fs.writeFileSync(abs, "A")
            expect(moveDuplicate(abs)).toBeNull()
            expect(fs.readFileSync(abs, "utf8")).toBe("A")
        } finally { fs.rmSync(other, { recursive: true, force: true }) }
    })
})

describe("rekeyMedia", () => {
    it("merges safely when rows of the new id already exist", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg")
        const [from, to] = [md5("A"), md5("target")]
        f.seedIndex(from); f.seedGroup("g", from)
        const db = HashStore.getDb()
        // Left-overs under the target id, without a media row.
        f.seedIndex(to); f.seedGroup("g", to)
        db.transaction(() => rekeyMedia(db, from, to))()
        expect(f.row(from)).toBeUndefined()
        expect(f.row(to)).toMatchObject({ localPath: "a.jpg" })
        expect(f.indexOf(from)).toEqual(NOT_INDEXED)
        expect(f.indexOf(to)).toEqual(indexed())
        // The merge left the group with one member: no longer a duplicate group.
        expect(f.all("SELECT mediaId FROM items_duplicated")).toEqual([])
    })

    it("rolls back with the caller's transaction", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg"); f.seedIndex(md5("A"))
        const db = HashStore.getDb()
        expect(() => db.transaction(() => { rekeyMedia(db, md5("A"), md5("x")); throw new Error("stop") })()).toThrow("stop")
        expect(f.row(md5("A"))).toBeDefined()
        expect(f.indexOf(md5("A"))).toEqual(indexed())
    })

    it("renameFrameFiles never overwrites an existing frame", () => {
        const [from, to] = [md5("1"), md5("2")]
        f.write(`tmp/frames/${from}_end10s.jpg`, "old"); f.write(`tmp/frames/${from}_pct10.jpg`, "old10")
        f.write(`tmp/frames/${to}_end10s.jpg`, "already there")
        renameFrameFiles(new Map([[from, to]]))
        expect(f.read(`tmp/frames/${to}_end10s.jpg`)).toBe("already there")
        expect(f.read(`tmp/frames/${to}_pct10.jpg`)).toBe("old10")
    })
})
