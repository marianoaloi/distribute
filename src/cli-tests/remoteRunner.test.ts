/**
 * @jest-environment node
 */
// remote/runner.ts end to end (plan -> run) against remoteFakeServer.ts with
// the production deps (realDeps.ts; SQLite through sqliteShim): files land
// at <dest>/<rel>, rows in <dest>/tmp/hashIndex/index.db, cache files under
// their new ids, and exactly the verified originals (+ their cache files)
// are unlinked on the server - nothing else, ever.
jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").default)

import fs from "fs"
import path from "path"
import { createRunner } from "../../remote/runner"
import type { RunEvent } from "../../remote/runner"
import type { RemoteProgress, RemoteRequest, RemoteSummary } from "../../types/remote"
import { md5, POSITIONS } from "./remoteDbFixtures"
import { contentOf, filesUnder, makeScenario, MTIME, oldIdOf, ROOT, Scenario } from "./remoteScenario"

let scn: Scenario
afterEach(() => scn?.cleanup())

const VIDEO = "clips/it's a clip.mp4"
const standard = () => makeScenario({
    media: [{ rel: "a b/1.jpg" }, { rel: "a b/2.jpg" }, { rel: VIDEO, video: true }, { rel: "x/3.jpg" }, { rel: "x/4.jpg" }],
    groups: [{ id: "G1", members: ["a b/1.jpg", "a b/2.jpg"] }, { id: "G2", members: [VIDEO, "x/3.jpg"] }, { id: "G3", members: ["x/4.jpg", "x/missing.jpg"] }],
})
const runPlan = async (s: Scenario, o: { maxGroups?: number; request?: Partial<RemoteRequest>; deps?: Parameters<Scenario["runDeps"]>[0]; onEvent?: (e: RunEvent, runner: ReturnType<typeof createRunner>) => void } = {}) => {
    const { internal } = await s.plan({ maxGroups: o.maxGroups ?? 100, ...o.request })
    const runner = createRunner(s.runDeps(o.deps))
    const events: RunEvent[] = []
    const summary = await runner.run(internal, (e) => { events.push(e); o.onEvent?.(e, runner) })
    return { summary, events, internal, runner }
}
const progressOf = (events: RunEvent[]) => events.filter((e): e is RemoteProgress => !("outcome" in e))
// The destination id is the MD5 of the file bytes (what the fake server holds).
const newId = (rel: string) => md5(contentOf(scn.media.get(rel)!))
const SERVER_DB = `${ROOT}/tmp/hashIndex/index.db`
const savedDb = (s: Scenario) => path.join(s.dest, "tmp", "hashIndex", "server_nas_opt.huge.maloi.db")
const dbDownloads = (s: Scenario) => s.server.streamsOpened.filter(p => p === SERVER_DB).length

describe("a full run", () => {
    it("moves the files: verified local copies, imported rows and cache, then only those originals are deleted", async () => {
        scn = standard()
        const { summary, events, internal, runner } = await runPlan(scn)
        const planned = internal.files.map(f => f.serverPath)
        expect(planned.length).toBe(5)

        // Local files, byte-identical, with the server mtime.
        for (const f of internal.files) {
            const local = path.join(scn.dest, ...f.relPath.split("/"))
            expect(fs.readFileSync(local, "utf8")).toBe(contentOf(scn.media.get(f.relPath)!))
            expect(Math.round(fs.statSync(local).mtimeMs / 1000)).toBe(MTIME)
        }
        // Cache files under the NEW ids.
        const frames = POSITIONS.map(p => `tmp/frames/${newId(VIDEO)}_${p}.jpg`)
        for (const [i, f] of frames.entries()) expect(fs.readFileSync(path.join(scn.dest, f), "utf8")).toBe(`frame ${POSITIONS[i]} of ${VIDEO}`)

        // Rows: relative paths, new ids, local size/mtime.
        const db = scn.destDb()
        const media = db.prepare("SELECT id, localPath, size, mtimeMs, thumbPath FROM media ORDER BY localPath").all() as Array<Record<string, unknown>>
        db.close()
        expect(media.map(m => [m.id, m.localPath])).toEqual(internal.files.map(f => [newId(f.relPath), f.relPath]).sort((a, b) => String(a[1]).localeCompare(String(b[1]))))
        for (const m of media) {
            const st = fs.statSync(path.join(scn.dest, ...String(m.localPath).split("/")))
            expect([m.size, m.mtimeMs]).toEqual([st.size, st.mtimeMs])
        }
        expect(media.find(m => m.localPath === VIDEO)!.thumbPath).toBe(`tmp/frames/${newId(VIDEO)}_end10s.jpg`)

        // Server: exactly the originals and the video's 4 cache files, via SFTP; index.db untouched.
        const cacheOnServer = POSITIONS.map(p => `${ROOT}/tmp/frames/${oldIdOf(VIDEO)}_${p}.jpg`)
        expect([...scn.server.unlinked].sort()).toEqual([...planned, ...cacheOnServer].sort())
        expect(scn.server.has(`${ROOT}/tmp/hashIndex/index.db`)).toBe(true)
        expect(scn.server.commands.every(c => c.startsWith("md5sum -- '"))).toBe(true)
        expect(scn.server.commands).toHaveLength(5)

        expect(summary).toMatchObject({
            outcome: "completed", groups: 3, filesVerified: 5, serverDeleted: 5, serverKept: 0, mediaRowsImported: 5,
            cacheFilesCopied: 4, cacheDeleted: 4, skipped: [], skippedTotal: 0, destFolder: scn.dest,
        })
        expect(summary.bytesVerified).toBe(internal.files.reduce((n, f) => n + f.size, 0))
        // Phases in safety order, the summary last.
        const phases = progressOf(events).map(p => p.phase).filter((p, i, a) => a[i - 1] !== p)
        expect(phases).toEqual(["database", "download", "import", "cleanup", "finishing"])
        expect(events[events.length - 1]).toEqual(summary)
        // Everything closed and cleaned.
        expect(scn.server.closed).toBe(1)
        // The server database stays saved next to the destination index, for later runs.
        expect(fs.statSync(savedDb(scn)).size).toBeGreaterThan(0)
        expect(summary.notes).toEqual(expect.arrayContaining([expect.stringMatching(/downloaded and saved as server_nas_opt\.huge\.maloi\.db/)]))
        expect(filesUnder(scn.dest).filter(f => f.endsWith(".part"))).toEqual([])
        expect(runner.isRunning()).toBe(false)
    })
    it("the destination then works as a normal folder: the pixel groups are in items_duplicated", async () => {
        scn = standard()
        await runPlan(scn)
        const db = scn.destDb()
        const rows = db.prepare("SELECT groupId, mediaId FROM items_duplicated ORDER BY groupId, mediaId").all()
        db.close()
        expect(rows).toEqual([
            ...[newId("a b/1.jpg"), newId("a b/2.jpg")].sort().map(mediaId => ({ groupId: "G1", mediaId })),
            ...[newId(VIDEO), newId("x/3.jpg")].sort().map(mediaId => ({ groupId: "G2", mediaId })),
        ])
    })
    it("a re-run continues with the next groups and overwrites a half-done local file", async () => {
        scn = standard()
        await runPlan(scn, { maxGroups: 1 })
        fs.mkdirSync(path.join(scn.dest, "x"), { recursive: true })
        fs.writeFileSync(path.join(scn.dest, "x", "3.jpg"), "half")
        const second = await runPlan(scn, { maxGroups: 1 })
        expect(second.internal.files.map(f => f.relPath)).toEqual([VIDEO, "x/3.jpg"])
        expect(fs.readFileSync(path.join(scn.dest, "x", "3.jpg"), "utf8")).toBe(contentOf({ rel: "x/3.jpg" }))
        const db = scn.destDb()
        expect((db.prepare("SELECT COUNT(*) AS n FROM media").get() as { n: number }).n).toBe(4)
        db.close()
        // The second run reused the saved server database.
        expect(dbDownloads(scn)).toBe(1)
        expect(second.summary.notes).toEqual(expect.arrayContaining([expect.stringMatching(/saved copy server_nas_opt\.huge\.maloi\.db was reused/)]))
    })
    it("the saved server database is trusted as it is, even after the server's one is gone", async () => {
        scn = standard()
        await runPlan(scn, { maxGroups: 1 })
        scn.server.files.delete(SERVER_DB)
        const second = await runPlan(scn, { maxGroups: 1 })
        expect(second.summary).toMatchObject({ outcome: "completed", mediaRowsImported: 2 })
        expect(second.summary.warnings).toEqual([])
    })
    it("a reload downloads the server database again and replaces the saved copy", async () => {
        scn = standard()
        await runPlan(scn, { maxGroups: 1 })
        fs.writeFileSync(savedDb(scn), "not a database")
        const second = await runPlan(scn, { maxGroups: 1, request: { reloadServerDb: true } })
        expect(second.summary).toMatchObject({ outcome: "completed", mediaRowsImported: 2 })
        expect(dbDownloads(scn)).toBe(2)
        expect(fs.readFileSync(savedDb(scn), "utf8")).not.toBe("not a database")
    })
    it("database bytes are not counted as file bytes", async () => {
        scn = standard()
        const { events, internal } = await runPlan(scn)
        const total = internal.files.reduce((n, f) => n + f.size, 0)
        const db = progressOf(events).filter(p => p.phase === "database")
        expect(db[db.length - 1].bytesDone).toBe(0)
        expect(progressOf(events).every(p => p.bytesDone <= total)).toBe(true)
    })
})

describe("no server delete unless the copy is verified", () => {
    it("an md5 mismatch keeps that original (and its cache); the others move", async () => {
        scn = standard()
        scn.server.md5Override.set(`${ROOT}/${VIDEO}`, md5("tampered"))
        const { summary } = await runPlan(scn)
        expect(scn.server.unlinked).not.toContain(`${ROOT}/${VIDEO}`)
        expect(scn.server.unlinked.some(p => p.includes(oldIdOf(VIDEO)))).toBe(false)
        expect(scn.server.has(`${ROOT}/${VIDEO}`)).toBe(true)
        expect(fs.existsSync(path.join(scn.dest, ...VIDEO.split("/")))).toBe(false)
        expect(summary).toMatchObject({ outcome: "completed-with-errors", filesVerified: 4, serverDeleted: 4, serverKept: 1 })
        expect(summary.skipped).toEqual([expect.objectContaining({ relPath: VIDEO, reason: "md5-mismatch" })])
    })
    it.each([
        ["a short stream", (s: Scenario) => s.server.streamFault.set(`${ROOT}/x/3.jpg`, "short"), "size-mismatch"],
        ["a stream error", (s: Scenario) => s.server.streamFault.set(`${ROOT}/x/3.jpg`, "error"), "download-failed"],
        ["md5sum failing", (s: Scenario) => s.server.md5Fail.add(`${ROOT}/x/3.jpg`), "timeout"],
        ["a change while copying", (s: Scenario) => { s.server.onStreamEnd = (p) => { if (p.endsWith("x/3.jpg")) s.server.files.get(p)!.mtimeSec++ } }, "changed-since-plan"],
    ] as Array<[string, (s: Scenario) => void, string]>)("%s: that original is never deleted", async (_why, fault, reason) => {
        scn = standard()
        fault(scn)
        const { summary } = await runPlan(scn)
        expect(scn.server.unlinked).not.toContain(`${ROOT}/x/3.jpg`)
        expect(scn.server.has(`${ROOT}/x/3.jpg`)).toBe(true)
        expect(summary.skipped).toEqual([expect.objectContaining({ relPath: "x/3.jpg", reason })])
        expect(summary.serverDeleted).toBe(4)
        expect(filesUnder(scn.dest).filter(f => f.endsWith(".part"))).toEqual([])
    })
    it("a file swapped for a symlink after its copy was verified is kept", async () => {
        scn = standard()
        let swapped = false
        scn.server.onLstat = (p, n) => {
            // lstats of the file: 1 plan, 2 before the copy, 3 after it, 4 the deleter's re-check - swap right before deletion.
            if (!swapped && p === `${ROOT}/x/4.jpg` && n === 4) { scn.server.addSymlink(p); swapped = true }
        }
        const { summary } = await runPlan(scn)
        expect(swapped).toBe(true)
        expect(scn.server.unlinked).not.toContain(`${ROOT}/x/4.jpg`)
        expect(summary.skipped).toEqual([expect.objectContaining({ relPath: "x/4.jpg", reason: "delete-refused" })])
    })
    it("a parent folder swapped for a link out of the root after the copy: that original is kept", async () => {
        scn = standard()
        const real = scn.server.files.get(`${ROOT}/x/4.jpg`)!
        scn.server.onLstat = (p, n) => {
            // Right before deletion, x/ becomes a link to /victim, where a file with the same bytes and mtime sits.
            if (p === `${ROOT}/x/4.jpg` && n === 4) {
                scn.server.files.set("/victim/4.jpg", real)
                scn.server.files.set("/victim/3.jpg", scn.server.files.get(`${ROOT}/x/3.jpg`)!)
                scn.server.dirLinks.set(`${ROOT}/x`, "/victim")
            }
        }
        const { summary } = await runPlan(scn)
        expect(scn.server.has("/victim/4.jpg")).toBe(true)
        expect(scn.server.unlinked).not.toContain(`${ROOT}/x/4.jpg`)
        expect(summary.skipped).toEqual(expect.arrayContaining([expect.objectContaining({ relPath: "x/4.jpg", reason: "delete-refused" })]))
    })
    it("a server root that is itself a link moves the files normally", async () => {
        scn = standard()
        for (const [p, e] of [...scn.server.files]) { scn.server.files.delete(p); scn.server.files.set(p.replace(ROOT, "/mnt/disk1/maloi"), e) }
        scn.server.dirLinks.set(ROOT, "/mnt/disk1/maloi")
        const { summary } = await runPlan(scn)
        expect(summary).toMatchObject({ outcome: "completed", serverDeleted: 5, cacheDeleted: 4 })
    })
    it("invalid Windows names stay on the server, are never downloaded, and are listed in the summary", async () => {
        scn = makeScenario({
            media: [{ rel: "ok/a.jpg" }, { rel: "bad/a:b.jpg" }, { rel: "bad/AUX.jpg" }, { rel: "ok/b.jpg" }],
            groups: [{ id: "G1", members: ["ok/a.jpg", "bad/a:b.jpg"] }, { id: "G2", members: ["bad/AUX.jpg", "ok/b.jpg"] }], platform: "win32",
        })
        const { summary } = await runPlan(scn)
        expect([...scn.server.unlinked].sort()).toEqual([`${ROOT}/ok/a.jpg`, `${ROOT}/ok/b.jpg`])
        expect(scn.server.streamsOpened.filter(p => p.includes("/bad/"))).toEqual([])
        expect(scn.server.has(`${ROOT}/bad/a:b.jpg`) && scn.server.has(`${ROOT}/bad/AUX.jpg`)).toBe(true)
        expect(summary.skipped.map(s => [s.relPath, s.reason])).toEqual([["bad/a:b.jpg", "invalid-windows-name"], ["bad/AUX.jpg", "invalid-windows-name"]])
        expect(summary.outcome).toBe("completed-with-errors")
    })
    it("a duplicate whose copy could not be moved to tmp/R, or is not where the import says, keeps its original", async () => {
        scn = standard()
        const real = scn.runDeps()
        const importDb: typeof real.importDb = async (args) => {
            const r = await real.importDb(args)
            r.placements = [
                { serverPath: `${ROOT}/a b/1.jpg`, relPath: "a b/1.jpg", kind: "duplicate", id: "x", movedTo: null },
                { serverPath: `${ROOT}/a b/2.jpg`, relPath: "a b/2.jpg", kind: "duplicate", id: "x", movedTo: path.join(scn.dest, "tmp", "R", "nowhere.jpg") },
            ]
            return r
        }
        const { summary } = await runPlan(scn, { deps: { importDb } })
        expect(scn.server.has(`${ROOT}/a b/1.jpg`) && scn.server.has(`${ROOT}/a b/2.jpg`)).toBe(true)
        expect(scn.server.unlinked).toContain(`${ROOT}/x/3.jpg`)
        expect(summary.skipped.map(k => [k.relPath, k.reason]).sort()).toEqual([["a b/1.jpg", "delete-refused"], ["a b/2.jpg", "delete-refused"]])
        expect(summary).toMatchObject({ outcome: "completed-with-errors", serverDeleted: 3, serverKept: 2 })
    })
    it("a failing database import deletes nothing", async () => {
        scn = standard()
        const { summary } = await runPlan(scn, { deps: { importDb: async () => { throw new Error("disk full") } } })
        expect(scn.server.unlinked).toEqual([])
        expect(summary).toMatchObject({ outcome: "failed", error: { code: "db-import" }, serverDeleted: 0, serverKept: 5 })
        expect(summary.notes).toEqual(expect.arrayContaining(["Nothing was deleted on the server."]))
    })
    it("a destination index in an old format fails the import and deletes nothing", async () => {
        scn = standard()
        const { internal } = await scn.plan()
        // The destination was changed between the plan and the run.
        const Database = jest.requireActual("./sqliteShim").default
        fs.mkdirSync(path.join(scn.dest, "tmp", "hashIndex"), { recursive: true })
        const db = new Database(path.join(scn.dest, "tmp", "hashIndex", "index.db"))
        db.exec("CREATE TABLE media (id TEXT PRIMARY KEY, localPath TEXT)"); db.exec("INSERT INTO media VALUES ('x', '/abs')"); db.close()
        const summary = await createRunner(scn.runDeps()).run(internal, () => undefined)
        expect(summary).toMatchObject({ outcome: "failed", error: { code: "dest-db-format" } })
        expect(scn.server.unlinked).toEqual([])
    })
    it("a server database that cannot be downloaded fails the run before any file is copied", async () => {
        scn = standard()
        scn.server.streamFault.set(`${ROOT}/tmp/hashIndex/index.db`, "error")
        const { summary } = await runPlan(scn)
        expect(summary).toMatchObject({ outcome: "failed", error: { code: "db-download" }, filesVerified: 0 })
        expect(scn.server.unlinked).toEqual([])
        expect(scn.server.streamsOpened.filter(p => !p.includes("index.db"))).toEqual([])
        expect(fs.existsSync(path.join(scn.dest, "tmp", "hashIndex")) ? fs.readdirSync(path.join(scn.dest, "tmp", "hashIndex")) : []).toEqual([])
    })
    it("without a server database the files still move (warning), with no rows", async () => {
        scn = makeScenario({ media: [{ rel: "a.jpg" }, { rel: "b.jpg" }], groups: [{ id: "G1", members: ["a.jpg", "b.jpg"] }], serverDb: false })
        const { summary } = await runPlan(scn)
        expect(summary).toMatchObject({ outcome: "completed", serverDeleted: 2 })
        expect(summary.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/no index\.db/)]))
    })
    it("a second run while one is in progress is refused", async () => {
        scn = standard()
        const { internal } = await scn.plan()
        const runner = createRunner(scn.runDeps())
        const first = runner.run(internal, () => undefined)
        expect(runner.isRunning()).toBe(true)
        await expect(runner.run(internal, () => undefined)).rejects.toMatchObject({ code: "busy" })
        await first
        expect(runner.isRunning()).toBe(false)
    })
})

describe("progress", () => {
    it("is throttled but always sent on a phase change, and counts files and bytes", async () => {
        scn = standard()
        let t = 0
        const { events, internal } = await runPlan(scn, { deps: { now: () => (t += 1) } })
        const progress = progressOf(events)
        const last = progress[progress.length - 1]
        expect(last).toMatchObject({ phase: "finishing", filesTotal: 5, filesDone: 5, filesVerified: 5 })
        expect(last.bytesDone).toBeGreaterThanOrEqual(internal.files.reduce((n, f) => n + f.size, 0))
        // A clock that never advances emits only the forced (phase change) events.
        scn.cleanup()
        scn = standard()
        const still = progressOf((await runPlan(scn, { deps: { now: () => 0 } })).events)
        expect(still.length).toBeLessThanOrEqual(12)
        expect(still.map(p => p.current.length).every(n => n <= 4)).toBe(true)
        expect((events[events.length - 1] as RemoteSummary).outcome).toBe("completed")
    })
})
