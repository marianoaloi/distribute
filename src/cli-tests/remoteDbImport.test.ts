/**
 * @jest-environment node
 */
// remote/dbImport.ts (+ dbRows.ts) - the server's index.db rows of the
// VERIFIED files merged into the destination's index.db: relative paths,
// ids = MD5 of the verified bytes (the real server DB is from an older CLI:
// absolute paths, ids = MD5 of the absolute path; a current one has content
// ids), every derived id remapped, local size/mtime, one transaction, never
// wiping what the destination has; content already in the folder is a
// duplicate (the fetched copy goes to tmp/R, the existing row stays).
jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").default)

import { createSchema } from "../../compareImg/HashStore"
import { importIntoDest } from "../../remote/dbImport"
import type { ImportArgs } from "../../remote/dbImport"
import { commonColumns, transformDetections, transformItems, transformMedia } from "../../remote/dbRows"
import type { SelectedGroup } from "../../remote/reportSelect"
import {
    addServerMedia, all, contentMd5Of, count, DEST, fakeLocal, localStat, makeDestDb, makeOpenedDestDb, makeServerDb, md5, newIdOf, POSITIONS, ROOT, serverIdOf, verifiedOf,
} from "./remoteDbFixtures"

const VIDEO = "videos/2019/it's a clip.mp4"
const PHOTO = "fotos/a b.jpg"

const run = (server: ReturnType<typeof makeServerDb> | null, dest: ReturnType<typeof makeDestDb>, files = [verifiedOf(VIDEO, { video: true }), verifiedOf(PHOTO)], o: Partial<ImportArgs> = {}) =>
    importIntoDest({
        server: server ? server.db : null, dest: dest.db, ensureSchema: dest.ensureSchema, files, serverRoot: ROOT, destRoot: DEST,
        now: () => 4242, localStat, local: fakeLocal(), ...o,
    })

const oldFormat = () => {
    const server = makeServerDb()
    addServerMedia(server.raw, VIDEO, { video: true })
    addServerMedia(server.raw, PHOTO)
    addServerMedia(server.raw, "not/selected.jpg")
    return server
}

describe("importIntoDest - old-version server DB (absolute paths, md5(absolute) ids)", () => {
    it("writes relative paths, recomputed ids, local size/mtime and the remapped thumbnail", () => {
        const dest = makeDestDb()
        const result = run(oldFormat(), dest)
        expect(dest.ensureSchema).toHaveBeenCalledTimes(1)
        const media = all(dest.raw, "SELECT * FROM media ORDER BY localPath")
        expect(media.map(m => [m.id, m.localPath, m.filename, m.size, m.mtimeMs])).toEqual([
            [newIdOf(PHOTO), PHOTO, "a b.jpg", localStat(PHOTO).size, localStat(PHOTO).mtimeMs],
            [newIdOf(VIDEO), VIDEO, "it's a clip.mp4", localStat(VIDEO).size, localStat(VIDEO).mtimeMs],
        ])
        const video = media[1]
        expect(video).toMatchObject({ kind: "video", mime: "video/mp4", hasAudio: 1, contentMd5: md5(`content of ${VIDEO}`), thumbPath: `tmp/frames/${newIdOf(VIDEO)}_end10s.jpg`, futurePosition: null })
        expect(media[0].thumbPath).toBeNull()
        expect(result).toMatchObject({ mediaRows: 2, detectionsSkipped: false })
    })
    it("re-keys items, media_item, detections and their model path", () => {
        const dest = makeDestDb()
        const result = run(oldFormat(), dest)
        const v = newIdOf(VIDEO)
        const p = newIdOf(PHOTO)
        const items = all(dest.raw, "SELECT id, framePosition, baseMd5, baseGrey FROM items ORDER BY id")
        expect(items.map(i => i.id).sort()).toEqual([p, ...POSITIONS.map(pos => `${v}_${pos}`)].sort())
        const old = serverIdOf(VIDEO)
        expect(items.find(i => i.id === `${v}_pct50`)).toMatchObject({ framePosition: "pct50", baseMd5: md5(`grey ${old}_pct50`), baseGrey: Buffer.from([1, 2, 3, 2]) })
        expect(all(dest.raw, "SELECT mediaId, itemId FROM media_item ORDER BY itemId")).toEqual(
            [...POSITIONS.map(pos => ({ mediaId: v, itemId: `${v}_${pos}` })), { mediaId: p, itemId: p }].sort((a, b) => a.itemId.localeCompare(b.itemId)))
        const modelId = (dest.raw.prepare("SELECT id FROM model_path WHERE path = '/models/yolo26.onnx'").get() as { id: number }).id
        const dets = all(dest.raw, "SELECT itemId, classId, modelPathId FROM item_detection ORDER BY itemId")
        expect(dets).toHaveLength(5)
        expect(dets.every(d => typeof d.itemId === "string" && (d.itemId === p || String(d.itemId).startsWith(`${v}_`)))).toBe(true)
        expect(new Set(dets.map(d => d.modelPathId))).toEqual(new Set([modelId]))
        expect(all(dest.raw, "SELECT itemId, modelPathId, classList FROM item_detection_state WHERE itemId = ?", `${v}_end10s`))
            .toEqual([{ itemId: `${v}_end10s`, modelPathId: modelId, classList: "cat,dog" }])
        expect(result).toMatchObject({ itemRows: 5, detectionRows: 5 })
        // Nothing keyed by an old id survives anywhere.
        for (const t of ["media", "items"]) expect(all(dest.raw, `SELECT id FROM ${t} WHERE id LIKE ?`, `${old}%`)).toEqual([])
        for (const t of ["media_item", "item_detection", "item_detection_state"]) expect(all(dest.raw, `SELECT itemId FROM ${t} WHERE itemId LIKE ?`, `${old}%`)).toEqual([])
    })
    it("names each cache file under its server (old) id and its local (new) id", () => {
        const result = run(oldFormat(), makeDestDb())
        const old = serverIdOf(VIDEO)
        const v = newIdOf(VIDEO)
        expect(result.cacheJobs).toEqual([expect.objectContaining({ serverPath: `${ROOT}/${VIDEO}`, oldId: old, newId: v })])
        expect(result.cacheJobs[0].names.sort((a, b) => a.server.localeCompare(b.server))).toEqual(
            POSITIONS.map(pos => ({ server: `${old}_${pos}.jpg`, local: `${v}_${pos}.jpg` })).sort((a, b) => a.server.localeCompare(b.server)))
    })
    it("records the destination's own root and the relative path format", () => {
        const dest = makeDestDb()
        run(oldFormat(), dest)
        expect(all(dest.raw, "SELECT key, value FROM folder_meta ORDER BY key")).toEqual([{ key: "idFormat", value: "content" }, { key: "pathFormat", value: "relative" }, { key: "rootPath", value: DEST }])
    })
    it("imports only the verified files", () => {
        const dest = makeDestDb()
        run(oldFormat(), dest, [verifiedOf(PHOTO)])
        expect(all(dest.raw, "SELECT localPath FROM media")).toEqual([{ localPath: PHOTO }])
        expect(count(dest.raw, "items")).toBe(1)
    })
    it("a placeholder thumbnail (not the media's own frame) is dropped", () => {
        const server = makeServerDb()
        addServerMedia(server.raw, VIDEO, { video: true, thumbPath: "/usr/share/app/video-placeholder.svg" })
        const dest = makeDestDb()
        run(server, dest, [verifiedOf(VIDEO, { video: true })])
        expect(all(dest.raw, "SELECT thumbPath FROM media")).toEqual([{ thumbPath: null }])
    })
})

describe("importIntoDest - merging into an existing destination", () => {
    it("is idempotent: a second run leaves the same rows", () => {
        const dest = makeDestDb()
        run(oldFormat(), dest)
        const before = ["media", "items", "media_item", "item_detection", "item_detection_state", "model_path", "detection_class"].map(t => count(dest.raw, t))
        run(oldFormat(), dest)
        expect(["media", "items", "media_item", "item_detection", "item_detection_state", "model_path", "detection_class"].map(t => count(dest.raw, t))).toEqual(before)
    })
    it("never wipes other rows, and keeps a filed file's futurePosition when its content is already filed there", () => {
        const dest = makeOpenedDestDb()
        dest.raw.prepare("INSERT INTO media (id, localPath, filename, kind, size, mtimeMs) VALUES ('keepme', 'mine/x.jpg', 'x.jpg', 'image', 1, 1)").run()
        dest.raw.prepare("INSERT INTO media (id, localPath, filename, kind, size, mtimeMs, futurePosition, movedAt) VALUES (?, ?, 'a b.jpg', 'image', 1, 1, 'sorted/a b.jpg', 77)")
            .run(newIdOf(PHOTO), PHOTO)
        const local = fakeLocal({ onDisk: ["sorted/a b.jpg"] })
        run(oldFormat(), dest, undefined, { local })
        expect(local.moved).toEqual([PHOTO])
        expect(all(dest.raw, "SELECT id FROM media WHERE id = 'keepme'")).toHaveLength(1)
        expect(all(dest.raw, "SELECT futurePosition, movedAt, size FROM media WHERE id = ?", newIdOf(PHOTO)))
            .toEqual([{ futurePosition: "sorted/a b.jpg", movedAt: 77, size: 1 }])
    })
    it("replaces a row holding the same path under another id", () => {
        const dest = makeOpenedDestDb()
        dest.raw.prepare("INSERT INTO media (id, localPath, filename, kind) VALUES ('stale-id', ?, 'a b.jpg', 'image')").run(PHOTO)
        run(oldFormat(), dest)
        expect(all(dest.raw, "SELECT id FROM media WHERE localPath = ?", PHOTO)).toEqual([{ id: newIdOf(PHOTO) }])
    })
    it("a relative-path server DB (ids = md5(relative path)) is re-keyed to the content id", () => {
        const server = makeServerDb()
        addServerMedia(server.raw, PHOTO, { format: "relative" })
        const dest = makeDestDb()
        run(server, dest, [verifiedOf(PHOTO, { format: "relative" })])
        expect(all(dest.raw, "SELECT id, localPath FROM media")).toEqual([{ id: newIdOf(PHOTO), localPath: PHOTO }])
        expect(all(dest.raw, "SELECT itemId FROM media_item")).toEqual([{ itemId: newIdOf(PHOTO) }])
    })
    it("a content-id server DB keeps its ids and cache names", () => {
        const server = makeServerDb()
        addServerMedia(server.raw, VIDEO, { format: "content", video: true })
        const dest = makeDestDb()
        const r = run(server, dest, [verifiedOf(VIDEO, { format: "content", video: true })])
        const v = newIdOf(VIDEO)
        expect(all(dest.raw, "SELECT id, contentMd5 FROM media")).toEqual([{ id: v, contentMd5: v }])
        expect(all(dest.raw, "SELECT itemId FROM media_item ORDER BY itemId").map(i => i.itemId)).toEqual(POSITIONS.map(p => `${v}_${p}`).sort())
        expect(r.cacheJobs[0].names.map(n => n.server === n.local)).toEqual([true, true, true, true])
    })
    it("the id is the verified bytes' MD5, never a stale server column; items of other bytes are not imported", () => {
        const server = makeServerDb()
        addServerMedia(server.raw, PHOTO, { contentMd5: md5("an older version of the file") })
        const dest = makeDestDb()
        const r = run(server, dest, [verifiedOf(PHOTO)])
        expect(all(dest.raw, "SELECT id, contentMd5 FROM media")).toEqual([{ id: newIdOf(PHOTO), contentMd5: newIdOf(PHOTO) }])
        expect(count(dest.raw, "items")).toBe(0)
        expect(count(dest.raw, "item_detection")).toBe(0)
        expect(r.cacheJobs).toEqual([])
        expect(r.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/changed on the server after it was indexed/)]))
    })
    it("a server fingerprint version other than 2 skips items (warning), media still imported", () => {
        const server = makeServerDb({ userVersion: 1 })
        addServerMedia(server.raw, PHOTO)
        const dest = makeDestDb()
        const r = run(server, dest, [verifiedOf(PHOTO)])
        expect(count(dest.raw, "media")).toBe(1)
        expect(count(dest.raw, "items")).toBe(0)
        expect(r.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/fingerprint/i)]))
    })
    it("a file the server DB does not know still gets a media row from the report facts", () => {
        const dest = makeDestDb()
        run(makeServerDb(), dest, [verifiedOf(PHOTO)])
        expect(all(dest.raw, "SELECT id, localPath, kind, mime, contentMd5 FROM media")).toEqual([
            { id: newIdOf(PHOTO), localPath: PHOTO, kind: "image", mime: "image/jpeg", contentMd5: newIdOf(PHOTO) },
        ])
    })
    it("no server DB at all: media rows from the report, nothing else", () => {
        const dest = makeDestDb()
        const r = run(null, dest, [verifiedOf(PHOTO)])
        expect(r).toMatchObject({ mediaRows: 1, itemRows: 0, detectionRows: 0, cacheJobs: [] })
    })
})

describe("importIntoDest - one transaction", () => {
    it("rolls everything back when one write fails, and reports it", () => {
        const dest = makeOpenedDestDb()
        dest.raw.prepare("INSERT INTO media (id, localPath, filename, kind) VALUES ('keepme', 'mine/x.jpg', 'x.jpg', 'image')").run()
        dest.raw.exec("CREATE TRIGGER boom BEFORE INSERT ON item_detection BEGIN SELECT RAISE(ABORT, 'disk on fire'); END;")
        expect(() => run(oldFormat(), dest)).toThrow(/disk on fire/)
        expect(all(dest.raw, "SELECT id FROM media")).toEqual([{ id: "keepme" }])
        for (const t of ["items", "media_item", "item_detection", "item_detection_state"]) expect(count(dest.raw, t)).toBe(0)
        expect(dest.raw.prepare("SELECT 1").get()).toBeDefined() // connection still usable, no open transaction
    })
})

describe("importIntoDest - destination format guard (before any schema change)", () => {
    const withRows = (userVersion: number, pathFormat: string | null, idFormat: string | null = "content") => makeDestDb(raw => {
        raw.exec("CREATE TABLE media (id TEXT PRIMARY KEY, localPath TEXT NOT NULL UNIQUE, filename TEXT NOT NULL, kind TEXT NOT NULL)")
        raw.exec("INSERT INTO media VALUES ('x', '/old/abs/x.jpg', 'x.jpg', 'image')")
        raw.pragma(`user_version = ${userVersion}`)
        if (pathFormat !== null) raw.exec(`CREATE TABLE folder_meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO folder_meta VALUES ('pathFormat', '${pathFormat}')`)
        if (pathFormat !== null && idFormat !== null) raw.exec(`INSERT INTO folder_meta VALUES ('idFormat', '${idFormat}')`)
    })
    it.each([
        ["an older fingerprint version", 1, "relative", "content"],
        ["no version at all", 0, "relative", "content"],
        ["absolute paths (never opened since the upgrade)", 2, null, "content"],
        ["an unknown path format", 2, "absolute", "content"],
        ["ids still hashed from the paths (not converted to content ids)", 2, "relative", null],
        ["an unknown id format", 2, "relative", "path"],
    ])("a destination index with rows and %s is refused with dest-db-format; the schema is never touched", (_why, uv, pf, idf) => {
        const dest = withRows(uv as number, pf as string | null, idf as string | null)
        expect(() => run(oldFormat(), dest)).toThrow(expect.objectContaining({ code: "dest-db-format" }))
        expect(dest.ensureSchema).not.toHaveBeenCalled()
        expect(all(dest.raw, "SELECT id FROM media")).toEqual([{ id: "x" }])
        expect(dest.raw.pragma("user_version", { simple: true })).toBe(uv)
    })
    it("an empty new file (no tables) is fine", () => {
        const dest = makeDestDb()
        expect(() => run(oldFormat(), dest)).not.toThrow()
        expect(dest.raw.pragma("user_version", { simple: true })).toBe(2)
    })
    it("an opened current-format destination is fine", () => {
        const dest = makeOpenedDestDb()
        dest.raw.prepare("INSERT INTO media (id, localPath, filename, kind) VALUES ('keepme', 'mine/x.jpg', 'x.jpg', 'image')").run()
        expect(() => run(oldFormat(), dest)).not.toThrow()
    })
})

describe("dbRows (pure transforms)", () => {
    const file = verifiedOf(VIDEO, { video: true })
    const oldId = serverIdOf(VIDEO)
    it("transformMedia: server row -> destination row", () => {
        const t = transformMedia({ id: oldId, localPath: `${ROOT}/${VIDEO}`, mime: "video/mp4", kind: "video", hasAudio: 1, contentMd5: newIdOf(VIDEO), thumbPath: `${ROOT}/tmp/frames/${oldId}_end10s.jpg` }, file, ROOT)
        expect(t).toMatchObject({ oldId, newId: newIdOf(VIDEO), warnings: [] })
        expect(t.row).toMatchObject({ id: newIdOf(VIDEO), localPath: VIDEO, filename: "it's a clip.mp4", kind: "video", hasAudio: 1, contentMd5: newIdOf(VIDEO), pathMd5: md5(VIDEO), thumbPath: `tmp/frames/${newIdOf(VIDEO)}_end10s.jpg` })
    })
    it("transformMedia: another media's thumbnail is dropped with a warning", () => {
        const t = transformMedia({ id: oldId, thumbPath: `${ROOT}/tmp/frames/${md5("other")}_end10s.jpg` }, file, ROOT)
        expect(t.row.thumbPath).toBeNull()
        expect(t.warnings).toHaveLength(1)
    })
    it("transformItems: links remapped, unknown id formats reported", () => {
        const t = transformItems(oldId, "NEW", [{ id: `${oldId}_end10s`, framePosition: "end10s" }], [`${oldId}_end10s`, "weird-id", `${oldId}_pct50`])
        expect(t.items).toEqual([{ id: "NEW_end10s", framePosition: "end10s" }])
        expect(t.links).toEqual([["NEW", "NEW_end10s"]])
        expect(t.skippedIds).toEqual(["weird-id"])
        expect([...t.idMap]).toEqual([[`${oldId}_end10s`, "NEW_end10s"]])
    })
    it("transformDetections: itemId and modelPathId remapped, unknown items dropped", () => {
        const rows = [{ itemId: "o1", classId: 3, modelPathId: 7 }, { itemId: "o2", classId: 1, modelPathId: 99 }, { itemId: "gone", classId: 1 }]
        expect(transformDetections(rows, new Map([["o1", "n1"], ["o2", "n2"]]), new Map([[7, 1]]))).toEqual([
            { itemId: "n1", classId: 3, modelPathId: 1 }, { itemId: "n2", classId: 1, modelPathId: null },
        ])
    })
    it("commonColumns keeps the first list's order", () => {
        expect(commonColumns(["id", "a", "futurePosition", "b"], ["b", "id", "a"])).toEqual(["id", "a", "b"])
    })
})

// The destination as core's schema has it: pathMd5 present (added when the
// schema in this checkout predates it).
const withPathMd5 = () => {
    const dest = makeDestDb()
    dest.ensureSchema.mockImplementation(() => {
        createSchema(dest.raw as never)
        if (!all(dest.raw, "PRAGMA table_info(media)").some(c => c.name === "pathMd5")) dest.raw.exec("ALTER TABLE media ADD COLUMN pathMd5 TEXT")
    })
    return dest
}
const copyOf = (rels: string[], content: string) => rels.map(rel => ({ ...verifiedOf(rel), md5: md5(content) }))

describe("importIntoDest - content ids", () => {
    it("fills pathMd5 with the MD5 of the stored path", () => {
        const dest = withPathMd5()
        run(oldFormat(), dest)
        expect(all(dest.raw, "SELECT localPath, pathMd5 FROM media ORDER BY localPath")).toEqual([
            { localPath: PHOTO, pathMd5: md5(PHOTO) }, { localPath: VIDEO, pathMd5: md5(VIDEO) },
        ])
    })
    it("content already in the folder at another path: the existing row stays, the fetched copy goes to tmp/R, nothing of it is imported", () => {
        const dest = makeOpenedDestDb()
        dest.raw.prepare("INSERT INTO media (id, localPath, filename, kind, size, mtimeMs, contentMd5) VALUES (?, 'mine/here.jpg', 'here.jpg', 'image', 7, 8, ?)")
            .run(newIdOf(PHOTO), newIdOf(PHOTO))
        const local = fakeLocal({ onDisk: ["mine/here.jpg"] })
        const r = run(oldFormat(), dest, [verifiedOf(PHOTO)], { local })
        expect(all(dest.raw, "SELECT id, localPath, size, mtimeMs FROM media")).toEqual([{ id: newIdOf(PHOTO), localPath: "mine/here.jpg", size: 7, mtimeMs: 8 }])
        expect(count(dest.raw, "items")).toBe(0)
        expect(local.moved).toEqual([PHOTO])
        expect(r).toMatchObject({ mediaRows: 0, itemRows: 0, cacheJobs: [] })
        expect(r.placements).toEqual([{ serverPath: `${ROOT}/${PHOTO}`, relPath: PHOTO, kind: "duplicate", id: newIdOf(PHOTO), movedTo: `${DEST}\\tmp\\R\\fotos\\a b.jpg` }])
        expect(r.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/tmp\/R/)]))
    })
    it("the move happens after the commit: a failed import moves nothing", () => {
        const dest = makeOpenedDestDb()
        dest.raw.exec("CREATE TRIGGER boom BEFORE INSERT ON items BEGIN SELECT RAISE(ABORT, 'disk on fire'); END;")
        dest.raw.prepare("INSERT INTO media (id, localPath, filename, kind, size, mtimeMs) VALUES (?, 'mine/here.jpg', 'here.jpg', 'image', 7, 8)").run(newIdOf(PHOTO))
        const local = fakeLocal({ onDisk: ["mine/here.jpg"] })
        expect(() => run(oldFormat(), dest, [verifiedOf(PHOTO), verifiedOf(VIDEO, { video: true })], { local })).toThrow(/disk on fire/)
        expect(local.moved).toEqual([])
    })
    it("a move that fails is reported: placement without movedTo, warning, row of the other file untouched", () => {
        const dest = makeOpenedDestDb()
        dest.raw.prepare("INSERT INTO media (id, localPath, filename, kind, size, mtimeMs) VALUES (?, 'mine/here.jpg', 'here.jpg', 'image', 7, 8)").run(newIdOf(PHOTO))
        const r = run(oldFormat(), dest, [verifiedOf(PHOTO)], { local: fakeLocal({ onDisk: ["mine/here.jpg"], failMoves: true }) })
        expect(r.placements).toEqual([expect.objectContaining({ kind: "duplicate", movedTo: null })])
        expect(r.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/could not be moved/)]))
        expect(all(dest.raw, "SELECT localPath FROM media")).toEqual([{ localPath: "mine/here.jpg" }])
    })
    it("an existing row whose file is gone, or no longer holds that content, is adopted: its path becomes the fetched file's", () => {
        for (const local of [fakeLocal(), fakeLocal({ onDisk: ["mine/here.jpg"], changed: ["mine/here.jpg"] })]) {
            const dest = makeOpenedDestDb()
            dest.raw.prepare("INSERT INTO media (id, localPath, filename, kind, size, mtimeMs) VALUES (?, 'mine/here.jpg', 'here.jpg', 'image', 7, 8)").run(newIdOf(PHOTO))
            const r = run(oldFormat(), dest, [verifiedOf(PHOTO)], { local })
            expect(all(dest.raw, "SELECT id, localPath, filename, futurePosition FROM media")).toEqual([{ id: newIdOf(PHOTO), localPath: PHOTO, filename: "a b.jpg", futurePosition: null }])
            expect(local.moved).toEqual([])
            expect(r.placements).toEqual([expect.objectContaining({ kind: "kept", id: newIdOf(PHOTO) })])
        }
    })
    it("adopting a path owned by another row gives that row the adopted row's old path", () => {
        const dest = makeOpenedDestDb()
        dest.raw.prepare("INSERT INTO media (id, localPath, filename, kind, size, mtimeMs) VALUES (?, 'mine/here.jpg', 'here.jpg', 'image', 7, 8)").run(newIdOf(PHOTO))
        dest.raw.prepare("INSERT INTO media (id, localPath, filename, kind, size, mtimeMs) VALUES ('other', ?, 'a b.jpg', 'image', 1, 1)").run(PHOTO)
        run(oldFormat(), dest, [verifiedOf(PHOTO)])
        expect(all(dest.raw, "SELECT id, localPath FROM media ORDER BY localPath")).toEqual([{ id: newIdOf(PHOTO), localPath: PHOTO }, { id: "other", localPath: "mine/here.jpg" }])
    })
    it("two fetched files with the same bytes: the first is indexed, the second is a duplicate of it", () => {
        const server = makeServerDb()
        addServerMedia(server.raw, "a/one.jpg", { contentMd5: md5("same") })
        addServerMedia(server.raw, "b/two.jpg", { contentMd5: md5("same") })
        const dest = makeDestDb()
        const local = fakeLocal({ onDisk: ["a/one.jpg", "b/two.jpg"] })
        const r = run(server, dest, copyOf(["a/one.jpg", "b/two.jpg"], "same"), { local })
        expect(all(dest.raw, "SELECT id, localPath FROM media")).toEqual([{ id: md5("same"), localPath: "a/one.jpg" }])
        expect(local.moved).toEqual(["b/two.jpg"])
        expect(r.placements!.map(p => [p.relPath, p.kind, p.id])).toEqual([["a/one.jpg", "kept", md5("same")], ["b/two.jpg", "duplicate", md5("same")]])
        expect(count(dest.raw, "media_item")).toBe(1)
    })
    it("a fetched path already owned by other content: the row is re-keyed and keeps its data; the server's items replace the old ones", () => {
        const dest = makeOpenedDestDb()
        const oldItem = `stale-id`
        dest.raw.prepare("INSERT INTO media (id, localPath, filename, kind) VALUES ('stale-id', ?, 'a b.jpg', 'image')").run(PHOTO)
        dest.raw.prepare("INSERT INTO items (id) VALUES (?)").run(oldItem)
        dest.raw.prepare("INSERT INTO media_item (mediaId, itemId) VALUES ('stale-id', ?)").run(oldItem)
        dest.raw.prepare("INSERT INTO item_detection (itemId, classId, score, x, y, w, h, detectedAt) VALUES (?, 1, 0.5, 0, 0, 1, 1, 1)").run(oldItem)
        const local = fakeLocal()
        // No server rows for it: the old data survives under the new id.
        run(makeServerDb(), dest, [verifiedOf(PHOTO)], { local })
        expect(all(dest.raw, "SELECT id, localPath FROM media")).toEqual([{ id: newIdOf(PHOTO), localPath: PHOTO }])
        expect(all(dest.raw, "SELECT itemId, classId FROM item_detection")).toEqual([{ itemId: newIdOf(PHOTO), classId: 1 }])
        expect(local.renamedFrames).toEqual([new Map([["stale-id", newIdOf(PHOTO)]])])
        // The server brings its own: the old detections are replaced.
        const dest2 = makeOpenedDestDb()
        dest2.raw.prepare("INSERT INTO media (id, localPath, filename, kind) VALUES ('stale-id', ?, 'a b.jpg', 'image')").run(PHOTO)
        dest2.raw.prepare("INSERT INTO items (id) VALUES (?)").run(oldItem)
        dest2.raw.prepare("INSERT INTO media_item (mediaId, itemId) VALUES ('stale-id', ?)").run(oldItem)
        dest2.raw.prepare("INSERT INTO item_detection (itemId, classId, score, x, y, w, h, detectedAt) VALUES (?, 1, 0.5, 0, 0, 1, 1, 1)").run(oldItem)
        run(oldFormat(), dest2, [verifiedOf(PHOTO)])
        expect(all(dest2.raw, "SELECT itemId, classId FROM item_detection")).toEqual([{ itemId: newIdOf(PHOTO), classId: 0 }])
        expect(count(dest2.raw, "media")).toBe(1)
    })
    it("a file filed away (futurePosition) leaves its original path free for a fetched file", () => {
        const dest = makeOpenedDestDb()
        dest.raw.prepare("INSERT INTO media (id, localPath, filename, kind, futurePosition) VALUES ('filed', ?, 'a b.jpg', 'image', 'sorted/x.jpg')").run(PHOTO)
        run(oldFormat(), dest, [verifiedOf(PHOTO)])
        expect(all(dest.raw, "SELECT id, localPath, futurePosition FROM media ORDER BY futurePosition IS NULL")).toEqual([
            { id: "filed", localPath: PHOTO, futurePosition: "sorted/x.jpg" }, { id: newIdOf(PHOTO), localPath: PHOTO, futurePosition: null },
        ])
    })
})

describe("importIntoDest - pixel groups through the destination rows", () => {
    const group = (rels: Array<string | null>): SelectedGroup => ({ groupId: "G", memberIds: rels.map(r => String(r)), memberRels: rels })
    it("a member that was a duplicate maps to the row that stays; a member of an earlier run is found by its path", () => {
        const dest = makeOpenedDestDb()
        dest.raw.prepare("INSERT INTO media (id, localPath, filename, kind, size, mtimeMs) VALUES (?, 'mine/here.jpg', 'here.jpg', 'image', 7, 8)").run(newIdOf(PHOTO))
        dest.raw.prepare("INSERT INTO media (id, localPath, filename, kind) VALUES ('early', 'early/e.jpg', 'e.jpg', 'image')").run()
        const local = fakeLocal({ onDisk: ["mine/here.jpg"] })
        const r = run(oldFormat(), dest, [verifiedOf(PHOTO)], { local, algorithm: "pixel", groups: [group([PHOTO, "early/e.jpg", null])] })
        expect(r.groupsWritten).toBe(1)
        expect(all(dest.raw, "SELECT mediaId FROM items_duplicated ORDER BY mediaId").map(x => x.mediaId)).toEqual(["early", newIdOf(PHOTO)].sort())
    })
    it("a group whose members are the same content is not written", () => {
        const server = makeServerDb()
        addServerMedia(server.raw, "a/one.jpg", { contentMd5: md5("same") })
        addServerMedia(server.raw, "b/two.jpg", { contentMd5: md5("same") })
        const dest = makeDestDb()
        const r = run(server, dest, copyOf(["a/one.jpg", "b/two.jpg"], "same"), { local: fakeLocal({ onDisk: ["a/one.jpg", "b/two.jpg"] }), algorithm: "pixel", groups: [group(["a/one.jpg", "b/two.jpg"])] })
        expect(r.groupsWritten).toBe(0)
        expect(count(dest.raw, "items_duplicated")).toBe(0)
    })
})
