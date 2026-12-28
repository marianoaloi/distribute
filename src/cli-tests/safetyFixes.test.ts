/**
 * @jest-environment node
 */
// Regression tests for the review findings on duplicate moves and the content
// id conversion: junctions out of the root, inode comparison, the conversion's
// preconditions and backup, lone duplicate groups, the remote destination's
// real file handling, and path lookups that must not return a filed row.
import fs from "fs"
import os from "os"
import path from "path"
import Database from "better-sqlite3"
import * as HashStore from "../../compareImg/HashStore"
import { migrateToContentIds, BACKUP_NAME } from "../../mediaDb/contentIdMigration"
import { freeTarget, moveDuplicate, reallyInside, relation, sameInode } from "../../mediaDb/duplicateMove"
import { rekeyMedia } from "../../mediaDb/rekeyMedia"
import { realLocalFiles } from "../../remote/destFiles"
import { idAtPath, mediaColumns } from "../../remote/contentIdentity"
import { findMediaByPath } from "../../remote/mediaQuery"
import { Folder, md5 } from "./identityFixtures"

jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").ShimDatabase)

let f: Folder
let outside: string
beforeEach(() => {
    jest.spyOn(console, "log").mockImplementation(() => undefined)
    jest.spyOn(console, "warn").mockImplementation(() => undefined)
    jest.spyOn(console, "error").mockImplementation(() => undefined)
    f = new Folder()
    outside = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "lsr-outside-"))
})
afterEach(() => {
    jest.restoreAllMocks()
    f.destroy()
    fs.rmSync(outside, { recursive: true, force: true })
})

const junction = (target: string, link: string): void => fs.symlinkSync(target, link, "junction")

describe("duplicateMove", () => {
    it("never moves a file reached through a junction to a folder outside the root", () => {
        fs.writeFileSync(path.join(outside, "x.jpg"), "X")
        junction(outside, f.abs("link"))
        expect(reallyInside(f.root, f.abs("link/x.jpg"))).toBe(false)
        expect(moveDuplicate(f.abs("link/x.jpg"))).toBeNull()
        expect(fs.readFileSync(path.join(outside, "x.jpg"), "utf8")).toBe("X")
        expect(f.exists("tmp/R")).toBe(false)
    })

    it("moves a real file in a real subfolder, keeping the folder", () => {
        f.write("a/x.jpg", "X")
        expect(reallyInside(f.root, f.abs("a/x.jpg"))).toBe(true)
        expect(moveDuplicate(f.abs("a/x.jpg"))).toBe(f.abs("tmp/R/a/x.jpg"))
        expect(f.read("tmp/R/a/x.jpg")).toBe("X")
    })

    it("never overwrites: a taken name gets (1), (2)", () => {
        f.write("x.jpg", "new")
        f.write("tmp/R/x.jpg", "old")
        f.write("tmp/R/x (1).jpg", "older")
        expect(moveDuplicate(f.abs("x.jpg"))).toBe(f.abs("tmp/R/x (2).jpg"))
        expect(f.read("tmp/R/x.jpg")).toBe("old")
        expect(f.read("tmp/R/x (1).jpg")).toBe("older")
        expect(f.read("tmp/R/x (2).jpg")).toBe("new")
    })

    it("freeTarget skips names promised to moves still in flight", () => {
        const t = f.abs("tmp/L/a.jpg")
        const reserved = new Set([t, f.abs("tmp/L/a (1).jpg")])
        expect(freeTarget(t, reserved)).toBe(f.abs("tmp/L/a (2).jpg"))
        expect(freeTarget(t)).toBe(t)
    })

    it("tells two distinct identical files from a hard link, by BigInt inode", () => {
        f.write("a.jpg", "same")
        f.write("b.jpg", "same")
        fs.linkSync(f.abs("a.jpg"), f.abs("c.jpg"))
        expect(sameInode(f.abs("a.jpg"), f.abs("b.jpg"))).toBe(false)
        expect(relation(f.abs("a.jpg"), f.abs("b.jpg"))).toBe(false)
        expect(sameInode(f.abs("a.jpg"), f.abs("c.jpg"))).toBe(true)
        expect(relation(f.abs("a.jpg"), f.abs("c.jpg"))).toBe("alias")
    })
})

// A database that looks like an old one (no idFormat) holding the given rows.
const openAsOld = (rows: Array<{ rel: string; content: string }>): Database.Database => {
    HashStore.getDb()
    for (const r of rows) {
        const st = { size: r.content.length, mtimeMs: 1000 }
        f.write(r.rel, r.content)
        HashStore.getDb().prepare("INSERT INTO media (id, localPath, pathMd5, filename, kind, size, mtimeMs, contentMd5) VALUES (?, ?, ?, ?, 'image', ?, ?, ?)")
            .run(md5(r.rel), r.rel, md5(r.rel), path.posix.basename(r.rel), st.size, st.mtimeMs, md5(r.content))
    }
    HashStore.getDb().prepare("DELETE FROM folder_meta WHERE key = 'idFormat'").run()
    return HashStore.getDb()
}

describe("content id conversion", () => {
    it("refuses to run unless the paths are converted to relative ones", () => {
        const db = openAsOld([{ rel: "a.jpg", content: "A" }])
        db.prepare("DELETE FROM folder_meta WHERE key = 'pathFormat'").run()
        expect(() => migrateToContentIds(db, f.root)).toThrow(/relative/)
        expect(db.prepare("SELECT id FROM media").all()).toEqual([{ id: md5("a.jpg") }])
        expect(f.exists(`tmp/hashIndex/${BACKUP_NAME}`)).toBe(false)
    })

    it("does not trust a partial backup left by an interrupted run", () => {
        const db = openAsOld([{ rel: "a.jpg", content: "A" }])
        f.write(`tmp/hashIndex/${BACKUP_NAME}.tmp`, "half a database")
        migrateToContentIds(db, f.root)
        const backup = new Database(f.abs(`tmp/hashIndex/${BACKUP_NAME}`), { readonly: true })
        expect(backup.prepare("SELECT id FROM media").all()).toEqual([{ id: md5("a.jpg") }])
        backup.close()
        expect(f.exists(`tmp/hashIndex/${BACKUP_NAME}.tmp`)).toBe(false)
    })

    it("drops duplicate groups left with one member", () => {
        const db = openAsOld([{ rel: "a.jpg", content: "A" }, { rel: "b.jpg", content: "A" }, { rel: "c.jpg", content: "C" }, { rel: "d.jpg", content: "D" }])
        f.seedGroup("lonely", md5("a.jpg"), md5("b.jpg"))
        f.seedGroup("kept", md5("c.jpg"), md5("d.jpg"))
        migrateToContentIds(db, f.root)
        expect(f.all("SELECT groupId, mediaId FROM items_duplicated ORDER BY mediaId").map(r => r.groupId)).toEqual(["kept", "kept"])
    })

    it("a merge by rekeyMedia drops the group it leaves with one member", () => {
        const db = HashStore.getDb()
        for (const id of ["a", "b", "c"]) {
            db.prepare("INSERT INTO media (id, localPath, filename, kind) VALUES (?, ?, ?, 'image')").run(id.repeat(32), id, id)
        }
        f.seedGroup("g1", "a".repeat(32), "b".repeat(32))
        f.seedGroup("g2", "a".repeat(32), "b".repeat(32), "c".repeat(32))
        rekeyMedia(db, "a".repeat(32), "b".repeat(32))
        expect(f.all("SELECT groupId, mediaId FROM items_duplicated ORDER BY groupId, mediaId"))
            .toEqual([{ groupId: "g2", mediaId: "b".repeat(32) }, { groupId: "g2", mediaId: "c".repeat(32) }])
    })
})

describe("remote/destFiles on real files", () => {
    const local = () => realLocalFiles(f.root, new Database(":memory:"))

    it("moves a duplicate to tmp/R and never overwrites what is there", () => {
        f.write("x.jpg", "new")
        f.write("tmp/R/x.jpg", "old")
        expect(local().moveDuplicate("x.jpg")).toBe(f.abs("tmp/R/x (1).jpg"))
        expect(f.read("tmp/R/x.jpg")).toBe("old")
        expect(f.read("tmp/R/x (1).jpg")).toBe("new")
        expect(f.exists("x.jpg")).toBe(false)
    })

    it("leaves a file reached through a junction to an outside folder alone", () => {
        fs.writeFileSync(path.join(outside, "x.jpg"), "X")
        junction(outside, f.abs("link"))
        expect(local().moveDuplicate("link/x.jpg")).toBeNull()
        expect(fs.readFileSync(path.join(outside, "x.jpg"), "utf8")).toBe("X")
    })

    it("same() is true only for one physical file", () => {
        f.write("a.jpg", "same")
        f.write("b.jpg", "same")
        fs.linkSync(f.abs("a.jpg"), f.abs("c.jpg"))
        const l = local()
        expect(l.same("a.jpg", "b.jpg")).toBe(false)
        expect(l.same("a.jpg", "c.jpg")).toBe(true)
        expect(l.same("a.jpg", "a.jpg")).toBe(true)
    })

    it("a failed move leaves the file where it is and reports null", () => {
        f.write("x.jpg", "X")
        f.write("tmp/R", "a file where the folder should be")
        expect(local().moveDuplicate("x.jpg")).toBeNull()
        expect(f.read("x.jpg")).toBe("X")
    })

    it("never moves a symlink", () => {
        f.write("real.jpg", "R")
        try { fs.symlinkSync(f.abs("real.jpg"), f.abs("l.jpg"), "file") } catch { return }
        expect(local().moveDuplicate("l.jpg")).toBeNull()
        expect(f.read("real.jpg")).toBe("R")
    })
})

describe("path lookups prefer the row at the path", () => {
    const serverDb = (withFiled: boolean) => {
        const db = new Database(":memory:")
        db.exec(`CREATE TABLE media (id TEXT PRIMARY KEY, localPath TEXT, kind TEXT, mime TEXT, hasAudio INTEGER, contentMd5 TEXT${withFiled ? ", futurePosition TEXT" : ""})`)
        return db
    }

    it("findMediaByPath returns the unfiled row even when a filed row came from the same path", () => {
        const db = serverDb(true)
        db.prepare("INSERT INTO media VALUES ('filed', 'a.jpg', 'image', 'image/jpeg', 0, 'x', 'tmp/L/a.jpg')").run()
        db.prepare("INSERT INTO media VALUES ('there', 'a.jpg', 'image', 'image/jpeg', 0, 'y', NULL)").run()
        expect(findMediaByPath(db as any, "/srv", "a.jpg")?.id).toBe("there")
    })

    it("findMediaByPath still finds a filed row by its origin, and works on an older db", () => {
        const db = serverDb(true)
        db.prepare("INSERT INTO media VALUES ('filed', 'a.jpg', 'image', 'image/jpeg', 0, 'x', 'tmp/L/a.jpg')").run()
        expect(findMediaByPath(db as any, "/srv", "a.jpg")?.id).toBe("filed")
        const old = serverDb(false)
        old.prepare("INSERT INTO media VALUES ('o', 'a.jpg', 'image', 'image/jpeg', 0, 'x')").run()
        expect(findMediaByPath(old as any, "/srv", "a.jpg")?.id).toBe("o")
    })

    it("idAtPath: the row at the path wins over a row filed onto it", () => {
        const db = serverDb(true)
        db.prepare("INSERT INTO media VALUES ('onto', 'z.jpg', 'image', 'image/jpeg', 0, 'x', 'a.jpg')").run()
        const cols = mediaColumns(["futurePosition"])
        expect(idAtPath(db as any, cols, "a.jpg")).toBe("onto")
        db.prepare("INSERT INTO media VALUES ('at', 'a.jpg', 'image', 'image/jpeg', 0, 'y', NULL)").run()
        expect(idAtPath(db as any, cols, "a.jpg")).toBe("at")
        expect(idAtPath(db as any, cols, "nope.jpg")).toBeNull()
    })
})
