/**
 * @jest-environment node
 */
// remote/runner.ts - cancel, the CLI lock and connection loss. Cancel before
// the cleanup phase deletes nothing; cancel during it stops after the
// current file. A CLI run starting on the server keeps every original. A
// lost connection never deletes a file that was not verified, and the
// summary must say what really happened on the server.
jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").default)

import fs from "fs"
import path from "path"
import { createRunner } from "../../remote/runner"
import type { RemoteSummary } from "../../types/remote"
import { filesUnder, makeScenario, oldIdOf, ROOT, Scenario } from "./remoteScenario"

let scn: Scenario
afterEach(() => scn?.cleanup())

const VIDEO = "v/clip.mp4"
const media = () => [{ rel: "a/1.jpg" }, { rel: "a/2.jpg" }, { rel: VIDEO, video: true }, { rel: "b/3.jpg" }, { rel: "b/4.jpg" }, { rel: "b/5.jpg" }]
const standard = () => makeScenario({
    media: media(),
    groups: [{ id: "G1", members: ["a/1.jpg", "a/2.jpg"] }, { id: "G2", members: [VIDEO, "b/3.jpg"] }, { id: "G3", members: ["b/4.jpg", "b/5.jpg"] }],
})
const start = async (s: Scenario, deps: Parameters<Scenario["runDeps"]>[0] = {}) => {
    const { internal } = await s.plan()
    const runner = createRunner(s.runDeps(deps))
    return { internal, runner, go: () => runner.run(internal, () => undefined) }
}
const originalsLeft = (s: Scenario) => media().filter(m => s.server.has(`${ROOT}/${m.rel}`)).length
const noParts = (s: Scenario) => expect(filesUnder(s.dest).filter(f => f.endsWith(".part"))).toEqual([])
const destDbExists = (s: Scenario) => fs.existsSync(path.join(s.dest, "tmp", "hashIndex", "index.db"))

describe("cancel", () => {
    it("during the downloads: the files in flight finish, nothing is imported, nothing is deleted", async () => {
        scn = standard()
        const { runner, go } = await start(scn)
        let first = true
        scn.server.onStreamEnd = (p) => { if (first && !p.includes("index.db")) { first = false; runner.cancel() } }
        const summary = await go()
        expect(summary.outcome).toBe("cancelled")
        expect(scn.server.unlinked).toEqual([])
        expect(originalsLeft(scn)).toBe(6)
        expect(destDbExists(scn)).toBe(false)
        expect(summary.filesVerified).toBeGreaterThanOrEqual(1)
        expect(summary.filesVerified).toBeLessThan(6)
        expect(summary.notes).toEqual(expect.arrayContaining([expect.stringMatching(/stay on the server/)]))
        noParts(scn)
    })
    it("pressed twice (or app quit) destroys the streams in flight and still deletes nothing", async () => {
        scn = standard()
        for (const m of media()) scn.server.streamFault.set(`${ROOT}/${m.rel}`, "stall")
        const { runner, go } = await start(scn, { stallMs: 60_000 })
        const running = go()
        await new Promise(r => setTimeout(r, 100))
        runner.cancel()
        runner.cancel()
        const summary = await running
        expect(summary.outcome).toBe("cancelled")
        expect(summary.filesVerified).toBe(0)
        expect(scn.server.unlinked).toEqual([])
        noParts(scn)
    })
    it("during the database download: nothing is copied", async () => {
        scn = standard()
        const { runner, go } = await start(scn)
        scn.server.onStreamEnd = (p) => { if (p.endsWith("index.db")) runner.cancel() }
        const summary = await go()
        expect(summary.outcome).toBe("cancelled")
        expect(scn.server.streamsOpened.filter(p => !p.includes("index.db"))).toEqual([])
        expect(scn.server.unlinked).toEqual([])
    })
    it("during the cache copy: rows are in, but nothing is deleted", async () => {
        scn = standard()
        const { runner, go } = await start(scn)
        scn.server.onStreamEnd = (p) => { if (p.includes("/tmp/frames/")) runner.cancel() }
        const summary = await go()
        expect(summary.outcome).toBe("cancelled")
        expect(scn.server.unlinked).toEqual([])
        expect(destDbExists(scn)).toBe(true)
    })
    it("during the cleanup: stops after the current file, and the cache of the rest is kept", async () => {
        scn = standard()
        const { runner, go } = await start(scn)
        const unlink = scn.server.unlink.bind(scn.server)
        scn.server.unlink = async (p: string) => { await unlink(p); runner.cancel() }
        const summary = await go()
        expect(summary.outcome).toBe("cancelled")
        expect(scn.server.unlinked).toHaveLength(1)
        expect(summary).toMatchObject({ serverDeleted: 1, serverKept: 5, cacheDeleted: 0 })
        expect(scn.server.unlinked.some(p => p.includes("/tmp/frames/"))).toBe(false)
    })
    it("cancel with no run is harmless", () => {
        scn = standard()
        expect(() => createRunner(scn.runDeps()).cancel()).not.toThrow()
    })
})

describe("the CLI lock", () => {
    it("held when the run starts: refused, nothing copied or deleted", async () => {
        scn = standard()
        const { go } = await start(scn)
        scn.server.addFile(`${ROOT}/tmp/lsr.lock`, "777")
        scn.server.alivePids.add(777)
        const summary = await go()
        expect(summary).toMatchObject({ outcome: "failed", error: { code: "lock-busy" } })
        expect(scn.server.streamsOpened).toEqual([])
        expect(scn.server.unlinked).toEqual([])
    })
    it("taken while the files were copied: every original is kept, with a note", async () => {
        scn = standard()
        const { go } = await start(scn)
        scn.server.onStreamEnd = (p) => { if (p.includes("/tmp/frames/")) { scn.server.addFile(`${ROOT}/tmp/lsr.lock`, "777"); scn.server.alivePids.add(777) } }
        const summary = await go()
        expect(scn.server.unlinked).toEqual([])
        expect(summary.notes).toEqual(expect.arrayContaining([expect.stringMatching(/LSR CLI started/)]))
        expect(summary).toMatchObject({ serverDeleted: 0, serverKept: 6, filesVerified: 6 })
        // Nothing reached the server's original state: the user must see this run did not finish its job.
        expect(summary.outcome).not.toBe("completed")
    })
    it("taken during a long cleanup: deletion stops at the next re-check", async () => {
        const many = Array.from({ length: 210 }, (_, i) => ({ rel: `m/${i}.jpg` }))
        scn = makeScenario({ media: many, groups: [{ id: "G", members: many.map(m => m.rel) }] })
        const { go } = await start(scn)
        const unlink = scn.server.unlink.bind(scn.server)
        scn.server.unlink = async (p: string) => {
            await unlink(p)
            if (scn.server.unlinked.length === 150) { scn.server.addFile(`${ROOT}/tmp/lsr.lock`, "777"); scn.server.alivePids.add(777) }
        }
        const summary = await go()
        expect(scn.server.unlinked).toHaveLength(200)
        expect(summary).toMatchObject({ serverDeleted: 200, serverKept: 10 })
        expect(summary.notes).toEqual(expect.arrayContaining([expect.stringMatching(/LSR CLI started/)]))
    }, 60_000)
})

describe("connection loss", () => {
    it("mid-download: files not verified are kept and listed; after a reconnect only verified ones are deleted", async () => {
        scn = standard()
        let connects = 0
        let verifiedBeforeDrop = 0
        const { go } = await start(scn, { connect: async () => { if (++connects > 1) scn.server.dropped = false; return scn.server } })
        const exec = scn.server.exec.bind(scn.server)
        scn.server.exec = async (cmd: string, t: number) => {
            const r = await exec(cmd, t)
            if (++verifiedBeforeDrop === 2) scn.server.dropped = true
            return r
        }
        const summary: RemoteSummary = await go()
        expect(connects).toBe(2)
        const deleted = scn.server.unlinked.filter(p => !p.includes("/tmp/frames/"))
        expect(deleted.length).toBe(summary.serverDeleted)
        expect(summary.filesVerified).toBeLessThan(6)
        // Every deleted original was verified; every failure is listed and still on the server.
        expect(summary.skipped.every(s => ["network", "download-failed", "changed-since-plan", "timeout"].includes(s.reason))).toBe(true)
        for (const s of summary.skipped) expect(scn.server.has(`${ROOT}/${s.relPath}`)).toBe(true)
        expect(summary.serverDeleted + summary.skipped.length).toBe(6)
    })
    it("no reconnect possible: every original is kept, with a note", async () => {
        scn = standard()
        let connects = 0
        const { go } = await start(scn, { connect: async () => { if (++connects > 1) throw new Error("ECONNREFUSED"); return scn.server } })
        scn.server.onStreamEnd = (p) => { if (p.includes("/tmp/frames/")) scn.server.dropped = true }
        const summary = await go()
        expect(scn.server.unlinked).toEqual([])
        expect(summary.notes).toEqual(expect.arrayContaining([expect.stringMatching(/connection was lost/)]))
        expect(summary.serverDeleted).toBe(0)
    })
    it("dropped during a long cleanup: the summary reports the originals that WERE deleted", async () => {
        const many = Array.from({ length: 210 }, (_, i) => ({ rel: `m/${i}.jpg` }))
        scn = makeScenario({ media: many, groups: [{ id: "G", members: many.map(m => m.rel) }] })
        const { go } = await start(scn)
        const unlink = scn.server.unlink.bind(scn.server)
        scn.server.unlink = async (p: string) => {
            await unlink(p)
            if (scn.server.unlinked.length === 200) scn.server.dropped = true // the lock re-check after 200 then fails
        }
        const summary = await go()
        expect(scn.server.unlinked).toHaveLength(200)
        expect(summary.serverDeleted).toBe(200)
        expect(summary.notes).not.toContain("Nothing was deleted on the server.")
    }, 60_000)
})

describe("cache files of kept originals", () => {
    it("are never deleted", async () => {
        scn = standard()
        scn.server.md5Override.set(`${ROOT}/${VIDEO}`, "0".repeat(32))
        const { go } = await start(scn)
        await go()
        expect(scn.server.unlinked.some(p => p.includes(oldIdOf(VIDEO)))).toBe(false)
        expect(scn.server.unlinked).not.toContain(`${ROOT}/${VIDEO}`)
    })
})
