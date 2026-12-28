/**
 * @jest-environment node
 */
// remote/fetchPlanner.ts + runner.ts - the two copy-only downloads of the
// Remote menu: a list of absolute server paths, and a random sample of the
// media matching a class/type query. Both read a copy of the server database
// already on this PC. The one thing they must never do is change the server.
jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").default)

import fs from "fs"
import path from "path"
import Database from "better-sqlite3"
import { readServerDbInfo } from "../../remote/fetchPlanner"
import { createRunner } from "../../remote/runner"
import type { InternalPlan } from "../../remote/plan"
import type { RemoteFetchQuery } from "../../types/remote"
import { md5, POSITIONS } from "./remoteDbFixtures"
import { contentOf, filesUnder, makeScenario, MediaSpec, ROOT, Scenario } from "./remoteScenario"

let scn: Scenario
afterEach(() => scn?.cleanup())

const on = (media: MediaSpec[], platform?: string) => { scn = makeScenario({ media, groups: [], platform }) }
const abs = (rel: string) => `${ROOT}/${rel}`
const list = (...paths: string[]): RemoteFetchQuery => ({ kind: "list", paths })
type Sample = Extract<RemoteFetchQuery, { kind: "sample" }>
const sample = (o: Partial<Sample> = {}): Sample => ({ kind: "sample", mediaType: "all", classFilter: [], classPresence: "", size: 100, ...o })
const rels = (p: InternalPlan) => p.files.map(f => f.relPath).sort()
const sampled = async (o: Partial<Sample> = {}) => rels((await scn.fetchPlan(sample(o))).internal)
const run = (plan: InternalPlan) => createRunner(scn.runDeps()).run(plan, () => undefined)
const failure = async (p: Promise<unknown>) => { try { await p } catch (e) { return e as { code: string; message: string } } throw new Error("expected a failure") }
const editDb = (fn: (db: Database.Database) => void) => { const db = new Database(scn.localDb); fn(db); db.close() }

const CLIP = "clips/it's a clip.mp4"
const MEDIA: MediaSpec[] = [
    { rel: "cats/1.jpg", classId: 0 }, { rel: "cats/2.jpg", classId: 0 }, { rel: "dogs/1.jpg", classId: 1 }, { rel: CLIP, video: true, classId: 1 },
]

describe("a list of paths", () => {
    it("copies exactly those files with their rows and frames, and changes nothing on the server", async () => {
        on(MEDIA)
        const before = [...scn.server.files.keys()].sort()
        const { plan, internal } = await scn.fetchPlan(list(abs("cats/2.jpg"), abs(CLIP), abs("cats/2.jpg")))
        expect(plan).toMatchObject({ source: "list", algorithm: null, serverRoot: ROOT, files: 2, skippedTotal: 0, warnings: [] })
        const summary = await run(internal)

        expect(summary).toMatchObject({ source: "list", outcome: "completed", filesVerified: 2, mediaRowsImported: 2, cacheFilesCopied: 4, serverDeleted: 0, cacheDeleted: 0 })
        for (const rel of ["cats/2.jpg", CLIP]) expect(fs.readFileSync(path.join(scn.dest, rel), "utf8")).toBe(contentOf(scn.media.get(rel)!))
        for (const pos of POSITIONS) expect(fs.existsSync(path.join(scn.dest, "tmp", "frames", `${md5(contentOf(scn.media.get(CLIP)!))}_${pos}.jpg`))).toBe(true)
        const db = scn.destDb()
        expect(db.prepare("SELECT id, localPath, kind FROM media ORDER BY localPath").all()).toEqual([
            { id: md5(contentOf(scn.media.get("cats/2.jpg")!)), localPath: "cats/2.jpg", kind: "image" }, { id: md5(contentOf(scn.media.get(CLIP)!)), localPath: CLIP, kind: "video" },
        ])
        db.close()

        expect(scn.server.unlinked).toEqual([])
        expect([...scn.server.files.keys()].sort()).toEqual(before)
        // The database was already here: not downloaded, not copied next to the destination's.
        expect(scn.server.streamsOpened.filter(p => p.endsWith("index.db"))).toEqual([])
        expect(filesUnder(path.join(scn.dest, "tmp", "hashIndex"))).toEqual(["index.db"])
    })
    it("says which paths were not found or are outside the server folder, and copies the rest", async () => {
        on(MEDIA)
        scn.server.addFile("/etc/shadow", "secret")
        const { plan, internal } = await scn.fetchPlan(list(abs("cats/1.jpg"), abs("cats/none.jpg"), "/etc/shadow", abs("tmp/hashIndex/index.db")))
        expect(rels(internal)).toEqual(["cats/1.jpg"])
        expect(plan.skipped).toEqual([
            { relPath: "cats/none.jpg", reason: "not-found" },
            expect.objectContaining({ relPath: "/etc/shadow", reason: "outside-root" }),
            expect.objectContaining({ reason: "app-tmp-folder" }),
        ])
        expect(scn.server.lstatsOf("/etc/shadow")).toBe(0)
        expect((await run(internal)).outcome).toBe("completed-with-errors")
    })
    it("a file newer than the database is copied too; only media get a row", async () => {
        on(MEDIA)
        scn.server.addFile(abs("new/late.gif"), "late gif").addFile(abs("new/notes.txt"), "notes")
        const { plan, internal } = await scn.fetchPlan(list(abs("new/late.gif"), abs("new/notes.txt")))
        expect(plan.warnings).toEqual([expect.stringMatching(/^2 file\(s\) are not in the saved server database/)])
        expect(await run(internal)).toMatchObject({ outcome: "completed", filesVerified: 2, mediaRowsImported: 1 })
        expect(fs.readFileSync(path.join(scn.dest, "new", "notes.txt"), "utf8")).toBe("notes")
        const db = scn.destDb()
        expect(db.prepare("SELECT localPath, kind, mime FROM media").all()).toEqual([{ localPath: "new/late.gif", kind: "gif", mime: "image/gif" }])
        db.close()
    })
    it("runs while the LSR CLI holds its lock: it reads nothing the CLI is writing", async () => {
        on(MEDIA)
        scn.server.addFile(abs("tmp/lsr.lock"), "42")
        scn.server.alivePids.add(42)
        const { internal } = await scn.fetchPlan(list(abs("cats/1.jpg")))
        expect((await run(internal)).outcome).toBe("completed")
    })
})

describe("a sample", () => {
    it("takes the asked number of random media, each once", async () => {
        on(Array.from({ length: 30 }, (_, i) => ({ rel: `p/${i}.jpg` })))
        const picks = [await sampled({ size: 10 }), await sampled({ size: 10 }), await sampled({ size: 10 })]
        for (const p of picks) expect(new Set(p).size).toBe(10)
        expect(new Set(picks.map(p => p.join())).size).toBeGreaterThan(1)
    })
    it("no query and all types means every media can be picked", async () => {
        on(MEDIA)
        const { plan, internal } = await scn.fetchPlan(sample({ size: 4 }))
        expect(rels(internal)).toEqual(MEDIA.map(m => m.rel).sort())
        expect(plan).toMatchObject({ source: "sample", query: "all media", files: 4, warnings: [] })
    })
    it.each<[string, Partial<Sample>, string[]]>([
        ["media type", { mediaType: "video" }, [CLIP]],
        ["a class", { classFilter: [[{ className: "cat", negate: false }]] }, ["cats/1.jpg", "cats/2.jpg"]],
        ["NOT a class", { classFilter: [[{ className: "cat", negate: true }]] }, [CLIP, "dogs/1.jpg"]],
        ["class AND type", { mediaType: "image", classFilter: [[{ className: "dog", negate: false }]] }, ["dogs/1.jpg"]],
        ["a score the detections (0.9) reach", { classFilter: [[{ className: "dog", negate: false, score: 90 }]] }, [CLIP, "dogs/1.jpg"]],
        ["a score they do not reach", { classFilter: [[{ className: "dog", negate: false, score: 95 }]] }, []],
        ["a .maloi group", { classFilter: [[{ className: "", group: "pets", negate: false }]] }, MEDIA.map(m => m.rel).sort()],
        ["OR", { classFilter: [[{ className: "cat", negate: false }], [{ className: "dog", negate: false }]] }, MEDIA.map(m => m.rel).sort()],
        ["without class", { classPresence: "without" }, []],
        ["a row still empty in the form", { classFilter: [[{ className: "", negate: false }]] }, MEDIA.map(m => m.rel).sort()],
    ])("filters by %s", async (_why, query, expected) => {
        on(MEDIA)
        expect(await sampled(query)).toEqual(expected)
    })
    it("refuses a condition the database cannot answer instead of ignoring it", async () => {
        on(MEDIA)
        for (const term of [{ className: "horse", negate: false }, { className: "", group: "stale", negate: false }]) {
            expect(await failure(scn.fetchPlan(sample({ classFilter: [[term]] })))).toMatchObject({ code: "invalid-request" })
        }
    })
    it("replaces media gone from the server, already here or not storable, and says so when too few are left", async () => {
        on([...MEDIA, { rel: "bad/CON.jpg" }], "win32")
        scn.server.files.delete(abs("cats/1.jpg"))
        fs.mkdirSync(path.join(scn.dest, "dogs"))
        fs.writeFileSync(path.join(scn.dest, "dogs", "1.jpg"), "mine")
        const { plan, internal } = await scn.fetchPlan(sample({ size: 3 }))
        expect(rels(internal)).toEqual(["cats/2.jpg", CLIP].sort())
        expect(plan).toMatchObject({ overwrites: 0, skippedTotal: 0, passedOver: { inDestination: 1, gone: 1, unusable: 1 } })
        expect(plan.warnings).toEqual(["Only 2 of the 3 requested media were found for this query."])
        expect((await run(internal)).outcome).toBe("completed")
        expect(fs.readFileSync(path.join(scn.dest, "dogs", "1.jpg"), "utf8")).toBe("mine")
    })
    it("a second sample continues with other media, and the server keeps everything", async () => {
        on(MEDIA)
        const first = (await scn.fetchPlan(sample({ size: 2 }))).internal
        await run(first)
        const second = (await scn.fetchPlan(sample({ size: 2 }))).internal
        await run(second)
        expect([...rels(first), ...rels(second)].sort()).toEqual(MEDIA.map(m => m.rel).sort())
        expect(scn.server.unlinked).toEqual([])
    })
})

describe("the picked database", () => {
    const info = () => readServerDbInfo(scn.plannerDeps(), scn.localDb)

    it("gives the server folder, the counts, the classes and the usable groups", async () => {
        on(MEDIA)
        expect(await info()).toEqual({
            ok: true, info: {
                path: scn.localDb, serverRoot: ROOT, media: { image: 3, gif: 0, video: 1 }, classNames: ["cat", "dog"],
                groups: [{ name: "pets", expr: "0 || 1", ast: { op: "or", args: [{ op: "class", id: 0 }, { op: "class", id: 1 }] } }],
            },
        })
    })
    it("an older one without folder_meta still shows its root in the thumbnail paths", async () => {
        on(MEDIA)
        editDb(db => db.exec("DROP TABLE folder_meta"))
        expect(await info()).toMatchObject({ ok: true, info: { serverRoot: ROOT } })
    })
    it("works with relative paths (the current format)", async () => {
        on(MEDIA)
        editDb(db => db.prepare("UPDATE media SET localPath = substr(localPath, ?)").run(ROOT.length + 2))
        expect(await sampled({ mediaType: "image" })).toEqual(["cats/1.jpg", "cats/2.jpg", "dogs/1.jpg"])
        expect((await scn.fetchPlan(list(abs("cats/1.jpg")))).plan.warnings).toEqual([])
    })
    it("refuses this PC's own index, a file that is no database, and a missing one", async () => {
        on(MEDIA)
        editDb(db => db.prepare("UPDATE folder_meta SET value = ? WHERE key = 'rootPath'").run("C:\\photos"))
        expect(await info()).toMatchObject({ ok: false, error: { code: "db-open", message: expect.stringMatching(/not of a server/) } })
        fs.writeFileSync(scn.localDb, "not a database, just some text that is long enough to have a header".repeat(20))
        expect(await info()).toMatchObject({ ok: false, error: { code: "db-open" } })
        fs.unlinkSync(scn.localDb)
        expect(await info()).toMatchObject({ ok: false, error: { code: "db-open" } })
        expect(fs.existsSync(scn.localDb)).toBe(false)
    })
})
