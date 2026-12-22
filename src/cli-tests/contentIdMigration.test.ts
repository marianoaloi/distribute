/**
 * @jest-environment node
 */
// Opening a database from before content ids (media.id = MD5 of the path).
// The old schema is spelled out here, frozen, so the test does not follow
// later schema changes.
import fs from "fs"
import path from "path"
import Database from "better-sqlite3"
import * as HashStore from "../../compareImg/HashStore"
import { backfillContentMd5 } from "../../mediaDb/backfill"
import * as MediaStore from "../../mediaDb/MediaStore"
import { expectHealthyDb, expectSameContents, Folder, indexed, md5, NOT_INDEXED, POSITIONS } from "./identityFixtures"

jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").ShimDatabase)

const OLD_SCHEMA = `
CREATE TABLE media (id TEXT PRIMARY KEY, localPath TEXT NOT NULL, filename TEXT NOT NULL, mime TEXT, kind TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0, mtimeMs REAL NOT NULL DEFAULT 0, contentMd5 TEXT, hasAudio INTEGER NOT NULL DEFAULT 0,
    thumbPath TEXT, futurePosition TEXT, movedAt INTEGER, moveBatchId TEXT, updatedAt INTEGER NOT NULL DEFAULT 0);
CREATE UNIQUE INDEX idx_media_localPath ON media(localPath);
CREATE INDEX idx_media_contentMd5 ON media(contentMd5);
CREATE TABLE folder_meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE items (id TEXT PRIMARY KEY, framePosition TEXT NOT NULL DEFAULT '', framePositionSeconds REAL, baseMd5 TEXT, baseGrey BLOB, baseMd5Blur TEXT);
CREATE TABLE media_item (mediaId TEXT NOT NULL, itemId TEXT NOT NULL, PRIMARY KEY (mediaId, itemId));
CREATE TABLE items_duplicated (groupId TEXT NOT NULL, mediaId TEXT NOT NULL, createdAt INTEGER, PRIMARY KEY (groupId, mediaId));
CREATE TABLE item_detection (itemId TEXT NOT NULL, classId INTEGER NOT NULL, score REAL NOT NULL, x REAL NOT NULL, y REAL NOT NULL,
    w REAL NOT NULL, h REAL NOT NULL, modelPathId INTEGER, detectedAt INTEGER NOT NULL DEFAULT 0);
CREATE TABLE item_detection_state (itemId TEXT PRIMARY KEY, detectionClasses TEXT, detectionAt INTEGER, modelPathId INTEGER, classList TEXT);
PRAGMA user_version = 2;`

const BACKUP = "tmp/hashIndex/index.before-content-id.db"
const DB = "tmp/hashIndex/index.db"
let f: Folder

interface OldMedia { rel: string; content?: string; hashed?: boolean; onDisk?: boolean; index?: boolean; video?: boolean; filedTo?: string; group?: string; storedContent?: string; absolute?: boolean }

// Writes the files and an old index.db describing them. storedContent: what
// the row was hashed from, when the file has changed since.
const oldDb = (medias: OldMedia[]): void => {
    fs.mkdirSync(f.abs("tmp/hashIndex"), { recursive: true })
    const db = new Database(f.abs(DB))
    db.exec(OLD_SCHEMA)
    if (!medias.some(m => m.absolute)) db.prepare("INSERT INTO folder_meta VALUES ('rootPath', ?), ('pathFormat', 'relative')").run(f.root)
    for (const m of medias) {
        const content = m.content ?? m.rel
        const where = m.filedTo ?? m.rel
        let stat = { size: content.length, mtimeMs: 1000 }
        if (m.onDisk !== false) {
            if (m.storedContent !== undefined) { f.write(where, m.storedContent); const s = fs.statSync(f.abs(where)); stat = { size: s.size, mtimeMs: s.mtimeMs } }
            f.write(where, content)
            if (m.storedContent === undefined) { const s = fs.statSync(f.abs(where)); stat = { size: s.size, mtimeMs: s.mtimeMs } }
        }
        const stored = m.absolute ? f.abs(m.rel) : m.rel
        const id = md5(stored)
        db.prepare("INSERT INTO media (id, localPath, filename, mime, kind, size, mtimeMs, contentMd5, futurePosition, movedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
            .run(id, stored, path.posix.basename(m.rel), m.video ? "video/mp4" : "image/jpeg", m.video ? "video" : "image", stat.size, stat.mtimeMs,
                m.hashed === false ? null : md5(m.storedContent ?? content), m.filedTo ?? null, m.filedTo ? 5 : null)
        if (m.index) f.seedIndex(id, m.video, db)
        if (m.group) db.prepare("INSERT INTO items_duplicated VALUES (?, ?, 1)").run(m.group, id)
    }
    db.close()
}
const reopen = (): void => { HashStore.closeConnection(); MediaStore.ensureReady() }

beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined)
    jest.spyOn(console, "warn").mockImplementation(() => undefined)
    jest.spyOn(console, "error").mockImplementation(() => undefined)
    f = new Folder()
})
afterEach(() => { jest.restoreAllMocks(); f.destroy() })

describe("converting a path-id database", () => {
    it("re-keys hashed rows with all their data, leaves unhashed ones provisional", () => {
        oldDb([
            { rel: "a.jpg", content: "A", index: true, group: "g" },
            { rel: "s/v.mp4", content: "V", index: true, video: true, group: "g" },
            { rel: "n.jpg", content: "N", hashed: false, index: true },
            { rel: "filed.jpg", content: "F", filedTo: "tmp/L/filed.jpg" },
        ])
        const before = f.files()
        reopen()
        expect(f.row(md5("A"))).toMatchObject({ localPath: "a.jpg" })
        expect(f.row(md5("V"))).toMatchObject({ localPath: "s/v.mp4", thumbPath: `tmp/frames/${md5("V")}_end10s.jpg` })
        expect(f.row(md5("n.jpg"))).toMatchObject({ localPath: "n.jpg", contentMd5: null })
        expect(f.row(md5("F"))).toMatchObject({ localPath: "filed.jpg", futurePosition: "tmp/L/filed.jpg" })
        expect(f.indexOf(md5("A"))).toEqual(indexed())
        expect(f.indexOf(md5("V"))).toEqual(indexed(true))
        expect(f.indexOf(md5("n.jpg"))).toEqual(indexed())
        expect(f.all("SELECT mediaId FROM items_duplicated").map(r => r.mediaId).sort()).toEqual([md5("A"), md5("V")].sort())
        for (const p of POSITIONS) expect(f.read(`tmp/frames/${md5("V")}_${p}.jpg`)).toBe(`frame ${p}`)
        expect(f.files()).toEqual(before)
        expectHealthyDb(f)
    })

    it("the hash stage converts provisional rows, moving copies to tmp/R", async () => {
        oldDb([
            { rel: "a.jpg", content: "A", index: true },
            { rel: "b.jpg", content: "A", hashed: false },
            { rel: "c.jpg", content: "C", hashed: false, index: true },
        ])
        const before = f.contents()
        reopen()
        expect((await backfillContentMd5()).ok).toBe(true)
        expect(f.files()).toEqual({ "a.jpg": md5("A"), "c.jpg": md5("C"), "tmp/R/b.jpg": md5("A") })
        expect(f.row(md5("C"))).toMatchObject({ localPath: "c.jpg" })
        expect(f.indexOf(md5("C"))).toEqual(indexed())
        expect(f.indexOf(md5("A"))).toEqual(indexed())
        expect(MediaStore.countMediaMissingContentMd5()).toBeLessThanOrEqual(1)
        expectHealthyDb(f)
        expectSameContents(before, f)
    })

    it("also converts a database that still has absolute paths", () => {
        oldDb([{ rel: "s/a.jpg", content: "A", index: true, absolute: true }])
        reopen()
        expect(f.rows()).toMatchObject([{ id: md5("A"), localPath: "s/a.jpg" }])
        expect(f.indexOf(md5("A"))).toEqual(indexed())
        expectHealthyDb(f)
    })

    it("a path can be taken again by a new file after its old file was filed", async () => {
        oldDb([{ rel: "a.jpg", content: "A", filedTo: "tmp/L/a.jpg" }])
        f.write("a.jpg", "NEW")
        reopen()
        expect((await f.scan("a.jpg")).map(i => i.id)).toEqual([md5("NEW")])
        expect(f.rows()).toHaveLength(2)
        expectHealthyDb(f)
    })
})

describe("exact duplicates already in the database", () => {
    it("keeps one, moves the others to tmp/R and logs each", () => {
        oldDb([
            { rel: "x/a.jpg", content: "A" }, { rel: "y/a.jpg", content: "A", index: true, group: "g" }, { rel: "z/a.jpg", content: "A" },
            { rel: "b.jpg", content: "B", group: "g" },
        ])
        const before = f.contents()
        reopen()
        // All on disk: the one with index data wins.
        expect(f.files()).toEqual({ "y/a.jpg": md5("A"), "tmp/R/x/a.jpg": md5("A"), "tmp/R/z/a.jpg": md5("A"), "b.jpg": md5("B") })
        expect(f.rows().map(r => r.localPath)).toEqual(["b.jpg", "y/a.jpg"])
        expect(f.indexOf(md5("A"))).toEqual(indexed())
        const lines = [...(console.log as jest.Mock).mock.calls, ...(console.warn as jest.Mock).mock.calls].map(c => c.join(" "))
        for (const s of ["x", "z"]) expect(lines.some(l => l.includes(f.abs(`${s}/a.jpg`)) && l.includes(f.abs(`tmp/R/${s}/a.jpg`)))).toBe(true)
        expectHealthyDb(f)
        expectSameContents(before, f)
    })

    it("without index data anywhere the lowest rowid stays", () => {
        oldDb([{ rel: "z.jpg", content: "A" }, { rel: "a.jpg", content: "A" }])
        reopen()
        expect(f.files()).toEqual({ "z.jpg": md5("A"), "tmp/R/a.jpg": md5("A") })
    })

    it("a row whose file is missing loses to one on disk, which takes over its index data", () => {
        oldDb([{ rel: "gone.mp4", content: "V", onDisk: false, index: true, video: true, group: "g" }, { rel: "here.mp4", content: "V", video: true }])
        reopen()
        expect(f.rows()).toMatchObject([{ id: md5("V"), localPath: "here.mp4" }])
        expect(f.indexOf(md5("V"))).toEqual(indexed(true))
        expect(f.indexOf(md5("gone.mp4"))).toEqual(NOT_INDEXED)
        expect(POSITIONS.filter(p => f.exists(`tmp/frames/${md5("V")}_${p}.jpg`))).toEqual(POSITIONS)
        expect(f.files()).toEqual({ "here.mp4": md5("V") })
        expectHealthyDb(f)
    })

    it("index data of two duplicates is not doubled", () => {
        oldDb([{ rel: "a.jpg", content: "A", index: true, group: "g" }, { rel: "b.jpg", content: "A", index: true, group: "g" }])
        reopen()
        expect(f.indexOf(md5("A"))).toEqual(indexed())
        for (const t of ["items", "media_item", "item_detection", "item_detection_state"]) expect(f.all(`SELECT * FROM ${t}`)).toHaveLength(1)
        expectHealthyDb(f)
    })

    it("a filed copy counts at its filed place", () => {
        oldDb([{ rel: "a.jpg", content: "A", filedTo: "tmp/L/a.jpg", index: true }, { rel: "b.jpg", content: "A" }])
        const before = f.contents()
        reopen()
        expect(f.files()).toEqual({ "tmp/L/a.jpg": md5("A"), "tmp/R/b.jpg": md5("A") })
        expect(f.rows()).toMatchObject([{ localPath: "a.jpg", futurePosition: "tmp/L/a.jpg" }])
        expectSameContents(before, f)
    })

    it.each([["the kept file", 0], ["the other file", 1]])("%s changed since it was hashed: nothing moves", async (_, which) => {
        const medias: OldMedia[] = [{ rel: "a.jpg", content: "A", index: true }, { rel: "b.jpg", content: "A" }]
        medias[which].storedContent = "A"; medias[which].content = "edited since"
        oldDb(medias)
        const before = f.files()
        reopen()
        expect(f.files()).toEqual(before)
        expectHealthyDb(f)
        const items = await f.scan("a.jpg", "b.jpg")
        expect(items.map(i => i.id).sort()).toEqual([md5("A"), md5("edited since")].sort())
        expect(f.files()).toEqual(before)
        expectHealthyDb(f)
    })

    it("two rows naming one physical file (hard link) lose nothing", () => {
        oldDb([{ rel: "a.jpg", content: "A" }, { rel: "b.jpg", content: "A" }])
        fs.unlinkSync(f.abs("b.jpg"))
        fs.linkSync(f.abs("a.jpg"), f.abs("b.jpg"))
        reopen()
        expect(f.files()["a.jpg"]).toBe(md5("A"))
        expect(f.exists("tmp/R")).toBe(false)
        expectHealthyDb(f)
    })

    it("rows naming the kept file itself through a linked folder never move it", () => {
        oldDb([{ rel: "real/a.jpg", content: "A" }])
        fs.symlinkSync(f.abs("real"), f.abs("alias"), "junction")
        const raw = new Database(f.abs(DB))
        raw.prepare(`INSERT INTO media (id, localPath, filename, mime, kind, size, mtimeMs, contentMd5)
            SELECT ?, 'alias/a.jpg', filename, mime, kind, size, mtimeMs, contentMd5 FROM media`).run(md5("alias/a.jpg"))
        raw.close()
        reopen()
        expect(f.read("real/a.jpg")).toBe("A")
        expect(f.exists("tmp/R")).toBe(false)
        expect(f.rows()).toHaveLength(1)
        expectHealthyDb(f)
    })

    it("the hash stage also settles provisional rows of filed media without moving their files", async () => {
        oldDb([{ rel: "a.jpg", content: "A", index: true }, { rel: "b.jpg", content: "B", hashed: false, filedTo: "tmp/L/b.jpg", index: true }])
        const before = f.files()
        reopen()
        await backfillContentMd5()
        expect(f.files()).toEqual(before)
        expect(f.row(md5("B"))).toMatchObject({ localPath: "b.jpg", futurePosition: "tmp/L/b.jpg" })
        expect(f.indexOf(md5("B"))).toEqual(indexed())
        expectHealthyDb(f)
    })

    it("a failed move heals on the next scan", async () => {
        oldDb([{ rel: "a.jpg", content: "A" }, { rel: "b.jpg", content: "A" }])
        f.write("tmp/R", "not a folder")
        const before = f.contents()
        reopen()
        expect(f.exists("b.jpg")).toBe(true)
        expectSameContents(before, f)
        fs.unlinkSync(f.abs("tmp/R"))
        await f.scan("a.jpg", "b.jpg")
        expect(f.files()).toEqual({ "a.jpg": md5("A"), "tmp/R/b.jpg": md5("A") })
        expectHealthyDb(f)
    })
})

describe("safety of the conversion", () => {
    it("writes a backup of the old database next to it first", () => {
        oldDb([{ rel: "a.jpg", content: "A", index: true }, { rel: "b.jpg", content: "A" }])
        reopen()
        const backup = new Database(f.abs(BACKUP), { readonly: true })
        const ids = (backup.prepare("SELECT id FROM media ORDER BY localPath").all() as any[]).map(r => r.id)
        backup.close()
        expect(ids).toEqual([md5("a.jpg"), md5("b.jpg")])
    })

    it("keeps an existing backup", () => {
        oldDb([{ rel: "a.jpg", content: "A" }])
        f.write(BACKUP, "first backup")
        reopen()
        expect(f.read(BACKUP)).toBe("first backup")
        expect(f.row(md5("A"))).toBeDefined()
    })

    it("a new database needs no backup", () => {
        reopen()
        expectHealthyDb(f)
        expect(f.exists(BACKUP)).toBe(false)
    })

    it("a second open changes nothing", () => {
        oldDb([{ rel: "a.jpg", content: "A", index: true, group: "g" }, { rel: "b.jpg", content: "A" }, { rel: "n.jpg", hashed: false }])
        reopen()
        const dump = () => ["media", "items", "media_item", "items_duplicated", "item_detection", "item_detection_state", "folder_meta"].map(t => f.all(`SELECT * FROM ${t} ORDER BY 1, 2`))
        const first = dump()
        const files = f.files()
        const backupTime = fs.statSync(f.abs(BACKUP)).mtimeMs
        reopen()
        expect(dump()).toEqual(first)
        expect(f.files()).toEqual(files)
        expect(fs.statSync(f.abs(BACKUP)).mtimeMs).toBe(backupTime)
    })

    it("a failure rolls back, throws and moves nothing; the next open retries", () => {
        oldDb([{ rel: "a.jpg", content: "A", index: true }, { rel: "b.jpg", content: "A" }])
        const raw = new Database(f.abs(DB))
        raw.exec("CREATE TRIGGER boom BEFORE UPDATE OF id ON media BEGIN SELECT RAISE(ABORT, 'simulated failure'); END")
        raw.exec("CREATE TRIGGER boom2 BEFORE DELETE ON media BEGIN SELECT RAISE(ABORT, 'simulated failure'); END")
        raw.close()
        const before = f.files()
        expect(reopen).toThrow()
        // Still unusable on the next call: never run with mixed ids.
        expect(() => MediaStore.ensureReady()).toThrow()
        HashStore.closeConnection()
        expect(f.files()).toEqual(before)
        const check = new Database(f.abs(DB))
        expect((check.prepare("SELECT id FROM media ORDER BY localPath").all() as any[]).map(r => r.id)).toEqual([md5("a.jpg"), md5("b.jpg")])
        expect(check.prepare("SELECT value FROM folder_meta WHERE key = 'idFormat'").get()).toBeUndefined()
        expect(check.prepare("SELECT id FROM items").all()).toEqual([{ id: md5("a.jpg") }])
        check.exec("DROP TRIGGER boom; DROP TRIGGER boom2")
        check.close()
        reopen()
        expect(f.files()).toEqual({ "a.jpg": md5("A"), "tmp/R/b.jpg": md5("A") })
        expectHealthyDb(f)
    })

    it("a read-only connection never migrates", () => {
        oldDb([{ rel: "a.jpg", content: "A" }, { rel: "b.jpg", content: "A" }])
        const before = f.files()
        const db = HashStore.useReadOnlyConnection()
        expect((db.prepare("SELECT id FROM media ORDER BY localPath").all() as any[]).map(r => r.id)).toEqual([md5("a.jpg"), md5("b.jpg")])
        expect(f.files()).toEqual(before)
        expect(f.exists(BACKUP)).toBe(false)
    })
})
