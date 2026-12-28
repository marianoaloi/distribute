/**
 * @jest-environment node
 */
// remote/dbImport.ts, folder-wide parts: detections are imported only under
// the same object-class list (a different list in the destination skips
// them, with one exact warning), and the pixel algorithm rebuilds its
// persisted groups (items_duplicated) per groupId - never table-wide.
jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").default)

import { importIntoDest } from "../../remote/dbImport"
import type { ImportArgs } from "../../remote/dbImport"
import type { SelectedGroup } from "../../remote/reportSelect"
import {
    addServerMedia, all, count, DEST, fakeLocal, localStat, makeDestDb, makeOpenedDestDb, makeServerDb, newIdOf, ROOT, serverIdOf, verifiedOf,
} from "./remoteDbFixtures"

const CONFLICT = "the destination folder uses a different object-class list; detections were not imported - run detection in the app"
const PHOTOS = ["p/a.jpg", "p/b.jpg", "p/c.jpg", "p/d.jpg", "p/e.jpg", "p/f.jpg"]

const serverWith = (rels: string[], classId = 0) => {
    const server = makeServerDb()
    for (const r of rels) addServerMedia(server.raw, r, { classId })
    return server
}
const run = (server: ReturnType<typeof makeServerDb>, dest: ReturnType<typeof makeDestDb>, rels: string[], o: Partial<ImportArgs> = {}) =>
    importIntoDest({
        server: server.db, dest: dest.db, ensureSchema: dest.ensureSchema, files: rels.map(r => verifiedOf(r)), serverRoot: ROOT, destRoot: DEST,
        now: () => 4242, localStat, local: fakeLocal(), ...o,
    })
const destWithClasses = (classes: Array<[number, string]>) => {
    const dest = makeOpenedDestDb()
    for (const [id, name] of classes) dest.raw.prepare("INSERT INTO detection_class (classId, name, updatedAt) VALUES (?, ?, 1)").run(id, name)
    return dest
}
const classes = (raw: ReturnType<typeof makeDestDb>["raw"]) => all(raw, "SELECT classId, name FROM detection_class ORDER BY classId")

describe("object classes", () => {
    it("an empty destination takes the server's class list, groups and detections", () => {
        const dest = makeOpenedDestDb()
        const r = run(serverWith(["p/a.jpg"]), dest, ["p/a.jpg"])
        expect(classes(dest.raw)).toEqual([{ classId: 0, name: "cat" }, { classId: 1, name: "dog" }])
        expect(all(dest.raw, "SELECT name, expr FROM detection_group")).toEqual([{ name: "pets", expr: "0 || 1" }])
        expect(count(dest.raw, "item_detection")).toBe(1)
        expect(count(dest.raw, "item_detection_state")).toBe(1)
        expect(r).toMatchObject({ detectionsSkipped: false, detectionRows: 1 })
        expect(r.warnings).not.toContain(CONFLICT)
    })
    it("the same names in the destination: detections imported, its list untouched", () => {
        const dest = destWithClasses([[0, "cat"], [1, "dog"], [2, "bird"]])
        const r = run(serverWith(["p/a.jpg"]), dest, ["p/a.jpg"])
        expect(classes(dest.raw)).toEqual([{ classId: 0, name: "cat" }, { classId: 1, name: "dog" }, { classId: 2, name: "bird" }])
        expect(count(dest.raw, "item_detection")).toBe(1)
        expect(r.detectionsSkipped).toBe(false)
    })
    it.each([
        ["a used class with another name", [[0, "kitten"], [1, "dog"]]],
        ["a used class missing", [[1, "dog"], [2, "bird"]]],
    ] as Array<[string, Array<[number, string]>]>)("%s: no detections, the destination's classes/models/groups untouched, one exact warning", (_why, destClasses) => {
        const dest = destWithClasses(destClasses)
        dest.raw.prepare("INSERT INTO detection_group (position, name, expr) VALUES (0, 'mine', '1')").run()
        const before = classes(dest.raw)
        const r = run(serverWith(["p/a.jpg", "p/b.jpg"]), dest, ["p/a.jpg", "p/b.jpg"])
        expect(count(dest.raw, "item_detection")).toBe(0)
        expect(count(dest.raw, "item_detection_state")).toBe(0)
        expect(count(dest.raw, "model_path")).toBe(0)
        expect(classes(dest.raw)).toEqual(before)
        expect(all(dest.raw, "SELECT name FROM detection_group")).toEqual([{ name: "mine" }])
        expect(r.warnings.filter(w => w === CONFLICT)).toHaveLength(1)
        expect(r).toMatchObject({ detectionsSkipped: true, detectionRows: 0, mediaRows: 2, itemRows: 2 })
        // Media, items and their links are still imported.
        expect(count(dest.raw, "media")).toBe(2)
        expect(count(dest.raw, "media_item")).toBe(2)
    })
    it("an unused class differing does not block the import", () => {
        const dest = destWithClasses([[0, "cat"], [1, "hound"]])
        const r = run(serverWith(["p/a.jpg"], 0), dest, ["p/a.jpg"])
        expect(r.detectionsSkipped).toBe(false)
        expect(count(dest.raw, "item_detection")).toBe(1)
    })
    it("groups and focus lists are only copied into empty destination tables", () => {
        const dest = makeOpenedDestDb()
        dest.raw.prepare("INSERT INTO detection_group (position, name, expr) VALUES (0, 'mine', '1')").run()
        run(serverWith(["p/a.jpg"]), dest, ["p/a.jpg"])
        expect(all(dest.raw, "SELECT name FROM detection_group")).toEqual([{ name: "mine" }])
    })
})

const group = (groupId: string, rels: string[]): SelectedGroup => ({ groupId, memberIds: rels.map(r => serverIdOf(r)), memberRels: rels })
const dupRows = (raw: ReturnType<typeof makeDestDb>["raw"]) =>
    all(raw, "SELECT groupId, mediaId, createdAt FROM items_duplicated ORDER BY groupId, mediaId")
const rowsOf = (groupId: string, rels: string[], createdAt = 4242) =>
    rels.map(r => ({ groupId, mediaId: newIdOf(r), createdAt })).sort((a, b) => a.mediaId.localeCompare(b.mediaId))

describe("pixel groups (items_duplicated)", () => {
    it("writes the selected groups with the report's groupId, only members present in the destination, >= 2 members", () => {
        const dest = makeOpenedDestDb()
        const r = run(serverWith(PHOTOS), dest, ["p/a.jpg", "p/b.jpg", "p/c.jpg", "p/d.jpg", "p/f.jpg"], {
            algorithm: "pixel",
            groups: [group("G1", ["p/a.jpg", "p/b.jpg"]), group("G2", ["p/c.jpg", "p/d.jpg", "p/e.jpg"]), group("G3", ["p/f.jpg", "p/gone.jpg"])],
        })
        expect(dupRows(dest.raw)).toEqual([...rowsOf("G1", ["p/a.jpg", "p/b.jpg"]), ...rowsOf("G2", ["p/c.jpg", "p/d.jpg"])])
        expect(r.groupsWritten).toBe(2)
    })
    it("a member outside the root (memberRels null) is ignored", () => {
        const dest = makeOpenedDestDb()
        run(serverWith(["p/a.jpg", "p/b.jpg"]), dest, ["p/a.jpg", "p/b.jpg"], {
            algorithm: "pixel", groups: [{ groupId: "G1", memberIds: ["x", "y", "z"], memberRels: ["p/a.jpg", null, "p/b.jpg"] }],
        })
        expect(dupRows(dest.raw)).toEqual(rowsOf("G1", ["p/a.jpg", "p/b.jpg"]))
    })
    it("other algorithms write no rows", () => {
        for (const algorithm of ["objects", "frames", "blurFrames"]) {
            const dest = makeOpenedDestDb()
            run(serverWith(["p/a.jpg", "p/b.jpg"]), dest, ["p/a.jpg", "p/b.jpg"], { algorithm, groups: [group("G1", ["p/a.jpg", "p/b.jpg"])] })
            expect(count(dest.raw, "items_duplicated")).toBe(0)
        }
    })
    it("a re-run of the same group replaces it (no duplicates)", () => {
        const dest = makeOpenedDestDb()
        const args = { algorithm: "pixel", groups: [group("G1", ["p/a.jpg", "p/b.jpg"])] }
        run(serverWith(["p/a.jpg", "p/b.jpg"]), dest, ["p/a.jpg", "p/b.jpg"], args)
        run(serverWith(["p/a.jpg", "p/b.jpg"]), dest, ["p/a.jpg", "p/b.jpg"], { ...args, now: () => 5000 })
        expect(dupRows(dest.raw)).toEqual(rowsOf("G1", ["p/a.jpg", "p/b.jpg"], 5000))
    })
    it("two runs with different groups keep both; a re-run of A replaces only A; an unrelated group C survives", () => {
        const dest = makeOpenedDestDb()
        const ins = dest.raw.prepare("INSERT INTO items_duplicated (groupId, mediaId, createdAt) VALUES (?, ?, 1)")
        ins.run("C", "c1"); ins.run("C", "c2"); ins.run("A", "stale-member")
        run(serverWith(PHOTOS), dest, ["p/a.jpg", "p/b.jpg"], { algorithm: "pixel", groups: [group("A", ["p/a.jpg", "p/b.jpg"])] })
        run(serverWith(PHOTOS), dest, ["p/c.jpg", "p/d.jpg"], { algorithm: "pixel", groups: [group("B", ["p/c.jpg", "p/d.jpg"])], now: () => 6000 })
        const rows = dupRows(dest.raw)
        expect(rows.filter(r => r.groupId === "A")).toEqual(rowsOf("A", ["p/a.jpg", "p/b.jpg"]))
        expect(rows.filter(r => r.groupId === "B")).toEqual(rowsOf("B", ["p/c.jpg", "p/d.jpg"], 6000))
        expect(rows.filter(r => r.groupId === "C")).toEqual([{ groupId: "C", mediaId: "c1", createdAt: 1 }, { groupId: "C", mediaId: "c2", createdAt: 1 }])
        expect(rows.every(r => r.createdAt !== null)).toBe(true)
    })
    it("a group completed by a later run uses the member brought earlier", () => {
        const dest = makeOpenedDestDb()
        run(serverWith(PHOTOS), dest, ["p/a.jpg"], { algorithm: "pixel", groups: [group("G1", ["p/a.jpg", "p/b.jpg"])] })
        expect(count(dest.raw, "items_duplicated")).toBe(0) // only one member so far
        run(serverWith(PHOTOS), dest, ["p/b.jpg"], { algorithm: "pixel", groups: [group("G1", ["p/a.jpg", "p/b.jpg"])] })
        expect(dupRows(dest.raw)).toEqual(rowsOf("G1", ["p/a.jpg", "p/b.jpg"]))
    })
    it("the rows are part of the import transaction", () => {
        const dest = makeOpenedDestDb()
        dest.raw.exec("CREATE TRIGGER boom BEFORE INSERT ON items_duplicated BEGIN SELECT RAISE(ABORT, 'boom'); END;")
        expect(() => run(serverWith(["p/a.jpg", "p/b.jpg"]), dest, ["p/a.jpg", "p/b.jpg"], { algorithm: "pixel", groups: [group("G1", ["p/a.jpg", "p/b.jpg"])] })).toThrow(/boom/)
        expect(count(dest.raw, "media")).toBe(0)
    })
})
