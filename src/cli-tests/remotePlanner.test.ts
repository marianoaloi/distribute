/**
 * @jest-environment node
 */
// remote/planner.ts - the dry run behind "Send": reads the report, checks
// the CLI lock and every member, and decides what a run would bring.
// Read-only: no unlink, no command but `ps` for a lock, nothing written
// locally. Windows names, paths outside the root, symlinks and the app's own
// tmp/ are skipped here so they can never reach the copy or the deletion.
jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").default)

import fs from "fs"
import path from "path"
import Database from "better-sqlite3"
import { buildPlan } from "../../remote/planner"
import type { PlanFs } from "../../remote/planner"
import { filesUnder, makeScenario, MTIME, REPORT, ROOT, Scenario } from "./remoteScenario"

let scn: Scenario
afterEach(() => scn?.cleanup())

const photos = (...names: string[]) => names.map(rel => ({ rel }))
const pairs = (...rels: string[][]) => rels.map((members, i) => ({ id: `G${i + 1}`, members }))
const SAVED_DB = "server_nas_opt.huge.maloi.db"
const saveDbCopy = (s: Scenario, text = "SAVED") => {
    fs.mkdirSync(path.join(s.dest, "tmp", "hashIndex"), { recursive: true })
    fs.writeFileSync(path.join(s.dest, "tmp", "hashIndex", SAVED_DB), text)
}
const failure = async (p: Promise<unknown>) => { try { await p } catch (e) { return e as { code: string; message: string } } throw new Error("expected a failure") }

describe("buildPlan", () => {
    it("plans the selected groups' files and touches nothing", async () => {
        scn = makeScenario({ media: photos("a/1.jpg", "a/2.jpg", "b/3.jpg", "b/4.jpg"), groups: pairs(["a/1.jpg", "a/2.jpg"], ["b/3.jpg", "b/4.jpg"]) })
        const before = filesUnder(scn.tmpRoot)
        const { plan, internal } = await scn.plan({ maxGroups: 1 })
        expect(plan).toMatchObject({
            planId: "plan-1", algorithm: "pixel", serverRoot: ROOT, destFolder: scn.dest, groupsAvailable: 2, groups: 1, files: 2,
            overwrites: 0, alreadyGone: 0, skipped: [], skippedTotal: 0, sample: ["a/1.jpg", "a/2.jpg"], lock: "free", warnings: [],
        })
        expect(plan.totalBytes).toBe(internal.files.reduce((n, f) => n + f.size, 0))
        expect(plan.serverDbBytes).toBe(scn.server.files.get(`${ROOT}/tmp/hashIndex/index.db`)!.data.length)
        expect(plan).toMatchObject({ serverDbAction: "download", serverDbFile: SAVED_DB, serverDbSavedBytes: null })
        expect(internal.files.map(f => [f.serverPath, f.relPath, f.mtimeSec])).toEqual([[`${ROOT}/a/1.jpg`, "a/1.jpg", MTIME], [`${ROOT}/a/2.jpg`, "a/2.jpg", MTIME]])
        // Read-only: no deletion, no command, no stream, nothing written locally.
        expect(scn.server.unlinked).toEqual([])
        expect(scn.server.commands).toEqual([])
        expect(scn.server.streamsOpened).toEqual([])
        expect(filesUnder(scn.tmpRoot)).toEqual(before)
    })
    it("on Windows, invalid names and case clashes are skipped (with the reason) and never stat'ed", async () => {
        scn = makeScenario({
            media: photos("ok/a.jpg", "bad/b:c.jpg", "bad/CON.jpg", "bad/trailing.", "Case/X.jpg", "case/x.JPG"),
            groups: pairs(["ok/a.jpg", "bad/b:c.jpg"], ["bad/CON.jpg", "bad/trailing."], ["Case/X.jpg", "case/x.JPG"]), platform: "win32",
        })
        const { plan, internal } = await scn.plan()
        expect(internal.files.map(f => f.relPath)).toEqual(["ok/a.jpg", "Case/X.jpg"])
        expect(plan.skipped).toEqual([
            expect.objectContaining({ relPath: "bad/b:c.jpg", reason: "invalid-windows-name" }),
            expect.objectContaining({ relPath: "bad/CON.jpg", reason: "invalid-windows-name" }),
            expect.objectContaining({ relPath: "bad/trailing.", reason: "invalid-windows-name" }),
            expect.objectContaining({ relPath: "case/x.JPG", reason: "case-collision" }),
        ])
        for (const rel of ["bad/b:c.jpg", "bad/CON.jpg", "bad/trailing."]) expect(scn.server.lstatsOf(`${ROOT}/${rel}`)).toBe(0)
        // The group of only invalid names does not count.
        expect(plan.groups).toBe(2)
    })
    it("on Linux the same names are fine", async () => {
        scn = makeScenario({ media: photos("bad/b:c.jpg", "bad/CON.jpg"), groups: pairs(["bad/b:c.jpg", "bad/CON.jpg"]) })
        expect((await scn.plan({}, "linux")).internal.files).toHaveLength(2)
    })
    it("members outside the root or in a tmp folder are skipped and never stat'ed", async () => {
        scn = makeScenario({ media: photos("a.jpg", "tmp/frames/x.jpg", "deep/tmp/y.jpg"), groups: pairs(["a.jpg", "tmp/frames/x.jpg", "deep/tmp/y.jpg"]) })
        // Members of the report pointing outside the root.
        const report = JSON.parse(scn.server.files.get(REPORT)!.data.toString())
        const extra = (p: string) => ({ ...report.groups[0].members[0], id: p, path: p })
        report.groups[0].members.push(extra(`${ROOT}/../etc/passwd`), extra("/opt/huge/maloi2/z.jpg"), extra("/etc/shadow"))
        scn.server.addFile(REPORT, JSON.stringify(report))
        for (const p of ["/opt/huge/etc/passwd", "/opt/huge/maloi2/z.jpg", "/etc/shadow"]) scn.server.addFile(p, "secret")
        const { plan, internal } = await scn.plan()
        expect(internal.files.map(f => f.relPath)).toEqual(["a.jpg"])
        expect(plan.skipped.map(s => [s.reason, s.relPath])).toEqual([
            ["app-tmp-folder", "tmp/frames/x.jpg"], ["app-tmp-folder", "deep/tmp/y.jpg"],
            ["outside-root", "/opt/huge/etc/passwd"], ["outside-root", "/opt/huge/maloi2/z.jpg"], ["outside-root", "/etc/shadow"],
        ])
        for (const p of ["/opt/huge/etc/passwd", "/opt/huge/maloi2/z.jpg", "/etc/shadow", `${ROOT}/tmp/frames/x.jpg`]) expect(scn.server.lstatsOf(p)).toBe(0)
    })
    it("a member reached through a linked parent folder is outside the root: skipped, never planned", async () => {
        scn = makeScenario({ media: photos("a.jpg", "b.jpg"), groups: pairs(["a.jpg", "b.jpg", "link/secret.jpg"]) })
        scn.server.addFile("/etc/keys/secret.jpg", "private", MTIME)
        scn.server.dirLinks.set(`${ROOT}/link`, "/etc/keys")
        const report = JSON.parse(scn.server.files.get(REPORT)!.data.toString())
        for (const m of report.groups[0].members) m.missing = false
        scn.server.addFile(REPORT, JSON.stringify(report))
        const { plan, internal } = await scn.plan()
        expect(internal.files.map(f => f.relPath)).toEqual(["a.jpg", "b.jpg"])
        expect(plan.skipped).toEqual([{ relPath: "link/secret.jpg", reason: "outside-root", detail: "the path leaves the root through a link" }])
    })
    it("a root that is itself a link plans normally", async () => {
        scn = makeScenario({ media: photos("a.jpg", "b.jpg"), groups: pairs(["a.jpg", "b.jpg"]) })
        for (const [p, e] of [...scn.server.files]) { scn.server.files.delete(p); scn.server.files.set(p.replace(ROOT, "/mnt/disk1/maloi"), e) }
        scn.server.dirLinks.set(ROOT, "/mnt/disk1/maloi")
        const { plan } = await scn.plan()
        expect(plan).toMatchObject({ files: 2, skippedTotal: 0, serverRoot: ROOT })
    })
    it("symlinks and directories are skipped", async () => {
        scn = makeScenario({ media: photos("a.jpg"), groups: pairs(["a.jpg", "link.jpg", "dir.jpg"]) })
        scn.server.addSymlink(`${ROOT}/link.jpg`).addDir(`${ROOT}/dir.jpg`)
        const report = JSON.parse(scn.server.files.get(REPORT)!.data.toString())
        for (const m of report.groups[0].members) m.missing = false
        scn.server.addFile(REPORT, JSON.stringify(report))
        const { plan } = await scn.plan()
        expect(plan.skipped.map(s => [s.reason, s.relPath])).toEqual([["symlink", "link.jpg"], ["not-regular-file", "dir.jpg"]])
        expect(plan.files).toBe(1)
    })
    it("members flagged missing in the report and files already gone count as gone; the next run continues", async () => {
        scn = makeScenario({ media: photos("a.jpg", "b.jpg", "c.jpg", "d.jpg"), groups: pairs(["a.jpg", "b.jpg", "never.jpg"], ["c.jpg", "d.jpg"]) })
        const first = await scn.plan({ maxGroups: 1 })
        expect(first.internal.files.map(f => f.relPath)).toEqual(["a.jpg", "b.jpg"])
        expect(first.plan.alreadyGone).toBe(1)
        expect(scn.server.lstatsOf(`${ROOT}/never.jpg`)).toBe(0)
        // A run moved them away.
        scn.server.files.delete(`${ROOT}/a.jpg`)
        scn.server.files.delete(`${ROOT}/b.jpg`)
        const next = await scn.plan({ maxGroups: 1 })
        expect(next.internal.files.map(f => f.relPath)).toEqual(["c.jpg", "d.jpg"])
        expect(next.plan.groupsAvailable).toBe(2)
        expect(next.plan.alreadyGone).toBe(3)
    })
    it("counts local files that would be overwritten", async () => {
        scn = makeScenario({ media: photos("a/1.jpg", "a/2.jpg"), groups: pairs(["a/1.jpg", "a/2.jpg"]) })
        fs.mkdirSync(path.join(scn.dest, "a"))
        fs.writeFileSync(path.join(scn.dest, "a", "1.jpg"), "old")
        expect((await scn.plan()).plan.overwrites).toBe(1)
    })
    it("caps the skipped list at 200 and the sample at 10, with the full totals", async () => {
        const bad = Array.from({ length: 250 }, (_, i) => `bad/f${i}:x.jpg`)
        const good = Array.from({ length: 15 }, (_, i) => `ok/g${i}.jpg`)
        scn = makeScenario({ media: photos(...bad, ...good), groups: pairs([...bad, ...good]), platform: "win32" })
        const { plan, internal } = await scn.plan()
        expect(plan.skipped).toHaveLength(200)
        expect(plan.skippedTotal).toBe(250)
        expect(internal.allSkipped).toHaveLength(250)
        expect(plan.sample).toHaveLength(10)
        expect(plan.files).toBe(15)
    })
    it("warns when the server has no index.db, or the destination looks too small", async () => {
        scn = makeScenario({ media: photos("a.jpg", "b.jpg"), groups: pairs(["a.jpg", "b.jpg"]), serverDb: false })
        const { plan } = await scn.plan()
        expect(plan.serverDbBytes).toBeNull()
        expect(plan.warnings).toEqual([expect.stringMatching(/no index\.db/)])
        const tiny: PlanFs = { ...scn.plannerDeps().fsx, freeBytes: () => 1 }
        const small = await buildPlan(scn.server, scn.request(), { fsx: tiny, platform: "linux", newId: () => "p" })
        expect(small.plan.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/enough free space/)]))
    })
})

describe("the saved copy of the server database", () => {
    const serverDb = `${ROOT}/tmp/hashIndex/index.db`
    it("is reused without looking at the server's database; nothing downloads", async () => {
        scn = makeScenario({ media: photos("a.jpg", "b.jpg"), groups: pairs(["a.jpg", "b.jpg"]) })
        saveDbCopy(scn)
        const { plan } = await scn.plan()
        expect(plan).toMatchObject({ serverDbAction: "reuse", serverDbFile: SAVED_DB, serverDbSavedBytes: 5, serverDbBytes: null, warnings: [] })
        expect(scn.server.lstatsOf(serverDb)).toBe(0)
    })
    it("is reused even when the server has no database any more", async () => {
        scn = makeScenario({ media: photos("a.jpg", "b.jpg"), groups: pairs(["a.jpg", "b.jpg"]), serverDb: false })
        saveDbCopy(scn)
        expect((await scn.plan()).plan).toMatchObject({ serverDbAction: "reuse", warnings: [] })
    })
    it("a reload plans a new download that replaces it (and the plan writes nothing)", async () => {
        scn = makeScenario({ media: photos("a.jpg", "b.jpg"), groups: pairs(["a.jpg", "b.jpg"]) })
        saveDbCopy(scn)
        const { plan } = await scn.plan({ reloadServerDb: true })
        expect(plan).toMatchObject({ serverDbAction: "reload", serverDbSavedBytes: 5, serverDbBytes: scn.server.files.get(serverDb)!.data.length })
        expect(fs.readFileSync(path.join(scn.dest, "tmp", "hashIndex", SAVED_DB), "utf8")).toBe("SAVED")
    })
    it("a reload with no database on the server is 'none', with the warning", async () => {
        scn = makeScenario({ media: photos("a.jpg", "b.jpg"), groups: pairs(["a.jpg", "b.jpg"]), serverDb: false })
        saveDbCopy(scn)
        const { plan } = await scn.plan({ reloadServerDb: true })
        expect(plan).toMatchObject({ serverDbAction: "none", serverDbSavedBytes: 5, serverDbBytes: null })
        expect(plan.warnings).toEqual([expect.stringMatching(/no index\.db/)])
    })
})

describe("buildPlan refusals", () => {
    beforeEach(() => { scn = makeScenario({ media: photos("a.jpg", "b.jpg"), groups: pairs(["a.jpg", "b.jpg"]) }) })

    it("the LSR CLI running on the server (live pid) refuses the plan", async () => {
        scn.server.addFile(`${ROOT}/tmp/lsr.lock`, "4242")
        scn.server.alivePids.add(4242)
        expect(await failure(scn.plan())).toMatchObject({ code: "lock-busy", message: expect.stringContaining("4242") })
        expect(scn.server.commands).toEqual(["ps -p 4242 -o pid="])
    })
    it("a stale lock is only a warning", async () => {
        scn.server.addFile(`${ROOT}/tmp/lsr.lock`, "4242")
        const { plan } = await scn.plan()
        expect(plan.lock).toBe("stale")
        expect(plan.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/stale/i)]))
    })
    it("an unreadable lock is treated as busy", async () => {
        scn.server.addFile(`${ROOT}/tmp/lsr.lock`, "not a pid")
        expect((await failure(scn.plan())).code).toBe("lock-busy")
    })
    it("a missing or invalid report", async () => {
        expect((await failure(scn.plan({ reportPath: `${ROOT}/tmp/reports/none.json` }))).code).toBe("report-missing")
        scn.server.addFile(REPORT, "{not json")
        expect((await failure(scn.plan())).code).toBe("report-invalid")
        scn.server.addFile(REPORT, JSON.stringify({ root: "/", groups: [] }))
        expect((await failure(scn.plan())).code).toBe("report-invalid")
    })
    it("a destination that is not a writable folder is refused before the server is read", async () => {
        const readFile = jest.spyOn(scn.server, "readFile")
        const fsx: PlanFs = { ...scn.plannerDeps().fsx, isWritable: () => false }
        expect((await failure(buildPlan(scn.server, scn.request(), { fsx, platform: "linux", newId: () => "p" }))).code).toBe("dest-invalid")
        const file = path.join(scn.tmpRoot, "a-file")
        fs.writeFileSync(file, "x")
        expect((await failure(scn.plan({ destFolder: file }))).code).toBe("dest-invalid")
        expect(readFile).not.toHaveBeenCalled()
    })
    it("a destination that does not exist yet is fine and is not created", async () => {
        const missing = path.join(scn.dest, "new", "deeper")
        expect((await scn.plan({ destFolder: missing })).plan.files).toBe(2)
        expect(fs.existsSync(missing)).toBe(false)
    })
    it("an existing destination index whose ids are still hashed from the paths (no idFormat) is refused", async () => {
        const dir = path.join(scn.dest, "tmp", "hashIndex")
        fs.mkdirSync(dir, { recursive: true })
        const db = new Database(path.join(dir, "index.db"))
        db.exec("CREATE TABLE media (id TEXT PRIMARY KEY, localPath TEXT)")
        db.exec("INSERT INTO media VALUES ('x', 'x.jpg')")
        db.pragma("user_version = 2")
        db.exec("CREATE TABLE folder_meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO folder_meta VALUES ('pathFormat', 'relative')")
        db.close()
        expect((await failure(scn.plan())).code).toBe("dest-db-format")
    })
    it.each([[1, "relative"], [2, null], [0, "relative"]])("an existing destination index with rows, user_version %p and pathFormat %p is refused", async (uv, pf) => {
        const dir = path.join(scn.dest, "tmp", "hashIndex")
        fs.mkdirSync(dir, { recursive: true })
        const db = new Database(path.join(dir, "index.db"))
        db.exec("CREATE TABLE media (id TEXT PRIMARY KEY, localPath TEXT)")
        db.exec("INSERT INTO media VALUES ('x', '/abs/x.jpg')")
        db.pragma(`user_version = ${uv}`)
        if (pf) db.exec(`CREATE TABLE folder_meta (key TEXT PRIMARY KEY, value TEXT); INSERT INTO folder_meta VALUES ('pathFormat', '${pf}')`)
        db.close()
        const bytes = fs.readFileSync(path.join(dir, "index.db"))
        expect((await failure(scn.plan())).code).toBe("dest-db-format")
        expect(fs.readFileSync(path.join(dir, "index.db")).equals(bytes)).toBe(true)
    })
})
