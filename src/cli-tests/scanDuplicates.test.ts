/**
 * @jest-environment node
 */
// The folder load (util.transformDataStreaming) with content ids: what a
// scan indexes, adopts, moves to tmp/R and shows, on real files.
import fs from "fs"
import path from "path"
import * as fileHash from "../../hashing/fileHash"
import * as MediaStore from "../../mediaDb/MediaStore"
import { hashFor } from "../../thumbnails/cache"
import * as undoStack from "../../undo/UndoStack"
import { transformDataStreaming } from "../../util"
import { expectHealthyDb, expectSameContents, Folder, indexed, md5 } from "./identityFixtures"

jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").ShimDatabase)

let f: Folder
beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined)
    jest.spyOn(console, "warn").mockImplementation(() => undefined)
    f = new Folder()
})
afterEach(() => { jest.restoreAllMocks(); f.destroy() })

describe("new and unchanged files", () => {
    it("indexes a new file under its content MD5 and records its path MD5", async () => {
        f.write("family/a.jpg", "A")
        const items = await f.scan("family/a.jpg")
        expect(items.map(i => [i.id, i.item])).toEqual([[md5("A"), f.abs("family/a.jpg")]])
        expect(f.rows()).toMatchObject([{ id: md5("A"), contentMd5: md5("A"), localPath: "family/a.jpg", pathMd5: md5("family/a.jpg"), filename: "a.jpg" }])
        expectHealthyDb(f)
    })

    it("reloads an unchanged file without reading it", async () => {
        f.write("a.jpg", "A", 1_600_000_500)
        await f.scan("a.jpg")
        // Same size and mtime, other bytes: only a re-read would notice.
        f.write("a.jpg", "B", 1_600_000_500)
        const spies = [jest.spyOn(fileHash, "fileMd5"), jest.spyOn(fileHash, "fileMd5Sync")]
        const items = await f.scan("a.jpg")
        expect(items.map(i => i.id)).toEqual([md5("A")])
        expect(f.rows()).toHaveLength(1)
        for (const s of spies) expect(s).not.toHaveBeenCalled()
    })

    it("only refreshes the stats when the file was touched", async () => {
        f.write("a.jpg", "A")
        await f.scan("a.jpg")
        f.seedIndex(md5("A"))
        f.write("a.jpg", "A", 1_700_000_000)
        expect((await f.scan("a.jpg")).map(i => i.id)).toEqual([md5("A")])
        expect(f.rows()).toMatchObject([{ id: md5("A"), mtimeMs: 1_700_000_000_000 }])
        expect(f.indexOf(md5("A"))).toEqual(indexed())
    })
})

describe("renamed files", () => {
    it("adopts the row: same id, new path, detections and groups kept, nothing moved", async () => {
        f.write("old/a.jpg", "A")
        f.write("b.jpg", "B")
        await f.scan("old/a.jpg", "b.jpg")
        f.seedIndex(md5("A"))
        f.seedGroup("g", md5("A"), md5("B"))
        f.move("old/a.jpg", "new/z.jpg")
        const before = f.contents()
        expect((await f.scan("new/z.jpg")).map(i => [i.id, i.item])).toEqual([[md5("A"), f.abs("new/z.jpg")]])
        expect(f.row(md5("A"))).toMatchObject({ localPath: "new/z.jpg", pathMd5: md5("new/z.jpg"), filename: "z.jpg" })
        expect(f.rows()).toHaveLength(2)
        expect(f.indexOf(md5("A"))).toEqual(indexed())
        expect(f.all("SELECT mediaId FROM items_duplicated")).toHaveLength(2)
        expect(f.exists("tmp/R")).toBe(false)
        expectHealthyDb(f)
        expectSameContents(before, f)
    })
})

describe("duplicates", () => {
    it("moves the new copy to tmp/R keeping its subfolder; the indexed file and its row stay; the scan goes on", async () => {
        f.write("a.jpg", "A")
        await f.scan("a.jpg")
        f.write("trips/2006/copy.jpg", "A")
        f.write("trips/2006/other.jpg", "C")
        const before = f.contents()
        const items = await f.scan("a.jpg", "trips/2006/copy.jpg", "trips/2006/other.jpg")
        expect(items.map(i => i.id).sort()).toEqual([md5("A"), md5("C")].sort())
        expect(items.map(i => i.item)).not.toContain(f.abs("trips/2006/copy.jpg"))
        expect(f.files()).toEqual({ "a.jpg": md5("A"), "tmp/R/trips/2006/copy.jpg": md5("A"), "trips/2006/other.jpg": md5("C") })
        expect(f.rows().map(r => r.localPath)).toEqual(["a.jpg", "trips/2006/other.jpg"])
        expectHealthyDb(f)
        expectSameContents(before, f)
    })

    it("never overwrites in tmp/R: takes the next free name", async () => {
        f.write("a.jpg", "A")
        await f.scan("a.jpg")
        f.write("tmp/R/s/copy.jpg", "precious")
        f.write("tmp/R/s/copy (1).jpg", "precious too")
        f.write("s/copy.jpg", "A")
        const before = f.contents()
        await f.scan("s/copy.jpg")
        expect(f.files()).toEqual({
            "a.jpg": md5("A"), "tmp/R/s/copy.jpg": md5("precious"),
            "tmp/R/s/copy (1).jpg": md5("precious too"), "tmp/R/s/copy (2).jpg": md5("A"),
        })
        expectSameContents(before, f)
    })

    it("detects identical new files inside one slice and keeps exactly one", async () => {
        f.write("a.jpg", "A"); f.write("b.jpg", "A"); f.write("c.jpg", "A")
        const before = f.contents()
        const items = await f.scan("a.jpg", "b.jpg", "c.jpg")
        expect(items).toHaveLength(1)
        expect(f.rows()).toHaveLength(1)
        const names = Object.keys(f.files())
        expect(names.filter(n => n.startsWith("tmp/R/"))).toHaveLength(2)
        expect(f.abs(f.rows()[0].localPath)).toBe(items[0].item)
        expect(fs.existsSync(items[0].item)).toBe(true)
        expectHealthyDb(f)
        expectSameContents(before, f)
    })

    it("logs every move with from, to and the kept path", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg")
        f.write("b.jpg", "A"); await f.scan("b.jpg")
        const lines = [...(console.log as jest.Mock).mock.calls, ...(console.warn as jest.Mock).mock.calls].map(c => c.join(" "))
        expect(lines.some(l => l.includes(f.abs("b.jpg")) && l.includes(f.abs("tmp/R/b.jpg")) && l.includes(f.abs("a.jpg")))).toBe(true)
    })

    it("a scan cannot lose content when a copy is dropped for the third time", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg")
        const before = [md5("A")]
        for (let i = 0; i < 3; i++) {
            f.write("copy.jpg", "A")
            before.push(md5("A"))
            await f.scan("copy.jpg")
            expectSameContents(before, f)
        }
        expect(f.rows()).toHaveLength(1)
    })
})

describe("filed media", () => {
    it("treats a copy of a file already in tmp/L as a duplicate", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg"); f.file("a.jpg")
        f.write("again/a.jpg", "A")
        const before = f.contents()
        expect(await f.scan("again/a.jpg")).toEqual([])
        expect(f.files()).toEqual({ "tmp/L/a.jpg": md5("A"), "tmp/R/again/a.jpg": md5("A") })
        expect(f.rows()).toMatchObject([{ localPath: "a.jpg", futurePosition: "tmp/L/a.jpg" }])
        expectSameContents(before, f)
    })

    it("adopts the row when the filed file is gone and a copy reappears", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg"); f.seedIndex(md5("A")); f.file("a.jpg")
        fs.unlinkSync(f.abs("tmp/L/a.jpg"))
        f.write("back.jpg", "A")
        expect((await f.scan("back.jpg")).map(i => i.id)).toEqual([md5("A")])
        expect(f.rows()).toMatchObject([{ localPath: "back.jpg", futurePosition: null, movedAt: null, moveBatchId: null }])
        expect(f.indexOf(md5("A"))).toEqual(indexed())
        expect(f.exists("back.jpg")).toBe(true)
        expectHealthyDb(f)
    })

    it("lets a new file take a filed file's old path, and the undo that follows does not crash or lose anything", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg"); const filed = f.file("a.jpg")
        f.write("a.jpg", "NEW")
        const before = f.contents()
        expect((await f.scan("a.jpg")).map(i => i.id)).toEqual([md5("NEW")])
        expect(f.rows()).toHaveLength(2)
        expect(f.row(filed)).toMatchObject({ localPath: "a.jpg", futurePosition: "tmp/L/a.jpg" })
        expectHealthyDb(f)
        // The real undo refuses: the original path is occupied.
        undoStack.recordMove("b0", "L", { mediaId: filed, from: f.abs("a.jpg"), to: f.abs("tmp/L/a.jpg"), previousFuturePosition: null })
        expect(undoStack.undoLast(() => { throw new Error("must not be restored") })).toMatchObject({ restored: 0, skipped: [{ mediaId: filed }] })
        expect(f.read("a.jpg")).toBe("NEW")
        // Clearing it all the same must not crash on the taken path or lose a row.
        expect(() => MediaStore.setFuturePosition(filed, null, null)).not.toThrow()
        expect(f.rows()).toHaveLength(2)
        expectHealthyDb(f)
        // Whatever the undo recorded, the next scan sorts it out.
        expect((await f.scan("a.jpg")).map(i => i.id)).toEqual([md5("NEW")])
        expect(f.at("a.jpg")).toMatchObject({ id: md5("NEW") })
        expectHealthyDb(f)
        expectSameContents(before, f)
    })
})

describe("undo onto a path another row still owns", () => {
    it("restores the file and its own identity when the newer file is gone from disk", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg"); f.seedIndex(md5("A"))
        const filed = f.file("a.jpg")
        undoStack.recordMove("b1", "L", { mediaId: filed, from: f.abs("a.jpg"), to: f.abs("tmp/L/a.jpg"), previousFuturePosition: null })
        f.write("a.jpg", "NEW"); await f.scan("a.jpg")
        fs.unlinkSync(f.abs("a.jpg"))
        const outcome = undoStack.undoLast(e => MediaStore.setFuturePosition(e.mediaId, e.previousFuturePosition, null))
        expect(outcome).toMatchObject({ restored: 1, skipped: [] })
        expect(f.read("a.jpg")).toBe("A")
        expect((await f.scan("a.jpg")).map(i => i.id)).toEqual([md5("A")])
        expect(f.at("a.jpg")).toMatchObject({ id: md5("A") })
        expect(f.indexOf(md5("A"))).toEqual(indexed())
        expect(f.exists("tmp/R")).toBe(false)
        expectHealthyDb(f)
    })
})

describe("files that cannot be handled", () => {
    it("a failed move loses nothing, does not index or show the file, and the scan continues", async () => {
        jest.spyOn(console, "error").mockImplementation(() => undefined)
        f.write("a.jpg", "A"); await f.scan("a.jpg")
        // tmp/R is a file: the target folder cannot be created.
        f.write("tmp/R", "not a folder")
        f.write("copy.jpg", "A"); f.write("z.jpg", "Z")
        const before = f.contents()
        const items = await f.scan("copy.jpg", "z.jpg")
        expect(items.map(i => i.id)).toEqual([md5("Z")])
        expect(f.exists("copy.jpg")).toBe(true)
        expect(f.rows().map(r => r.localPath)).toEqual(["a.jpg", "z.jpg"])
        expect((console.error as jest.Mock).mock.calls.length + (console.warn as jest.Mock).mock.calls.length).toBeGreaterThan(0)
        expectHealthyDb(f)
        expectSameContents(before, f)
    })

    it("an unreadable new file gets the provisional path id and is never moved; readable again, it converts", async () => {
        jest.spyOn(console, "error").mockImplementation(() => undefined)
        f.write("a.jpg", "A"); await f.scan("a.jpg")
        f.write("locked.jpg", "A")
        const real = fileHash.fileMd5
        const spy = jest.spyOn(fileHash, "fileMd5").mockImplementation(p => (p.endsWith("locked.jpg") ? Promise.resolve(null) : real(p)))
        const spySync = jest.spyOn(fileHash, "fileMd5Sync").mockReturnValue(null)
        expect((await f.scan("locked.jpg")).map(i => i.id)).toEqual([md5("locked.jpg")])
        expect(f.at("locked.jpg")).toMatchObject({ id: md5("locked.jpg"), contentMd5: null })
        expect(f.exists("locked.jpg")).toBe(true)
        expectHealthyDb(f)
        spy.mockRestore(); spySync.mockRestore()
        // Now it hashes, and it is a copy of a.jpg.
        const before = f.contents()
        await f.scan("locked.jpg")
        expect(f.files()).toEqual({ "a.jpg": md5("A"), "tmp/R/locked.jpg": md5("A") })
        expect(f.row(md5("A"))).toMatchObject({ localPath: "a.jpg" })
        expectHealthyDb(f)
        expectSameContents(before, f)
    })

    it("an unreadable file keeps the row it already has", async () => {
        jest.spyOn(console, "error").mockImplementation(() => undefined)
        f.write("a.jpg", "A"); await f.scan("a.jpg"); f.seedIndex(md5("A"))
        f.write("a.jpg", "changed")
        jest.spyOn(fileHash, "fileMd5").mockResolvedValue(null)
        jest.spyOn(fileHash, "fileMd5Sync").mockReturnValue(null)
        await f.scan("a.jpg")
        expect(f.rows()).toHaveLength(1)
        expect(f.rows()[0]).toMatchObject({ id: md5("A"), localPath: "a.jpg" })
        expect(f.indexOf(md5("A"))).toEqual(indexed())
    })
})

describe("imported items", () => {
    it("are never hashed for identity, moved or given rows, and keep their path-derived id", async () => {
        f.write("a.jpg", "A"); await f.scan("a.jpg")
        const other = fs.mkdtempSync(`${f.root}-import-`)
        try {
            const abs = `${other}${path.sep}a.jpg`
            fs.writeFileSync(abs, "A")
            const spy = jest.spyOn(fileHash, "fileMd5")
            const items: any[] = []
            await transformDataStreaming([abs], "", batch => { items.push(...batch) }, one => { items.push(one) }, undefined, { imported: true }, { backfill: false })
            expect(items.map(i => [i.id, i.imported])).toEqual([[hashFor(abs), true]])
            expect(fs.readFileSync(abs, "utf8")).toBe("A")
            expect(spy).not.toHaveBeenCalled()
            expect(f.rows()).toHaveLength(1)
            expect(f.exists("tmp/R")).toBe(false)
        } finally { fs.rmSync(other, { recursive: true, force: true }) }
    })
})
