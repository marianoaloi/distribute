/**
 * @jest-environment node
 */
// remote/cacheCopy.ts, remote/serverDb.ts and remote/pool.ts - thumbnails and
// frames are fetched under their server (old) names and stored under the
// destination (new) names, never by listing the huge frames folder; the
// server index.db is copied with its -wal/-shm; work runs a few at a time.
jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").default)

import fs from "fs"
import os from "os"
import path from "path"
import { CancelToken } from "../../remote/cancel"
import { copyCache } from "../../remote/cacheCopy"
import { fetchServerDb } from "../../remote/serverDb"
import { runPool } from "../../remote/pool"
import { realTransferFs } from "../../remote/realDeps"
import { FakeServer } from "./remoteFakeServer"

const ROOT = "/srv/media"
const OLD = "0123456789abcdef0123456789abcdef"
const NEW = "fedcba9876543210fedcba9876543210"
let dest: string
beforeEach(() => { dest = fs.mkdtempSync(path.join(os.tmpdir(), "remote-cache-")) })
afterEach(() => fs.rmSync(dest, { recursive: true, force: true }))
const fsx = realTransferFs()
const opts = (signal = new CancelToken()) => ({ signal, stallMs: 2000 })
const frames = (name: string) => `${ROOT}/tmp/frames/${name}`
const localFrame = (name: string) => path.join(dest, "tmp", "frames", name)
const job = (names: string[], serverPath = `${ROOT}/v.mp4`) => ({ serverPath, oldId: OLD, newId: NEW, names: names.map(n => ({ server: `${OLD}${n}`, local: `${NEW}${n}` })) })

describe("copyCache", () => {
    it("reads the old names on the server and writes the new names locally", async () => {
        const s = new FakeServer().addFile(frames(`${OLD}_end10s.jpg`), "END").addFile(frames(`${OLD}_pct50.jpg`), "MID")
        const r = await copyCache(s, fsx, ROOT, dest, [job(["_end10s.jpg", "_pct50.jpg", "_pct10.jpg"])], opts())
        expect(fs.readFileSync(localFrame(`${NEW}_end10s.jpg`), "utf8")).toBe("END")
        expect(fs.readFileSync(localFrame(`${NEW}_pct50.jpg`), "utf8")).toBe("MID")
        expect(fs.existsSync(localFrame(`${OLD}_end10s.jpg`))).toBe(false)
        expect(r.copied).toBe(2)
        // A file the server does not have is silently skipped (regenerable).
        expect(r.warnings).toEqual([])
        expect([...r.localOk.get(`${ROOT}/v.mp4`)!].sort()).toEqual([`${OLD}_end10s.jpg`, `${OLD}_pct50.jpg`])
        expect(s.unlinked).toEqual([])
    })
    it("skips a local copy that already has the server's size, but still counts it as confirmed", async () => {
        const s = new FakeServer().addFile(frames(`${OLD}_end10s.jpg`), "END")
        fs.mkdirSync(path.join(dest, "tmp", "frames"), { recursive: true })
        fs.writeFileSync(localFrame(`${NEW}_end10s.jpg`), "XYZ")
        const r = await copyCache(s, fsx, ROOT, dest, [job(["_end10s.jpg"])], opts())
        expect(r.copied).toBe(0)
        expect(s.streamsOpened).toEqual([])
        expect(r.localOk.get(`${ROOT}/v.mp4`)!.has(`${OLD}_end10s.jpg`)).toBe(true)
    })
    it("never uses an unsafe name, a symlink or a directory", async () => {
        const s = new FakeServer().addSymlink(frames(`${OLD}_end10s.jpg`)).addDir(frames(`${OLD}_pct50.jpg`))
        const bad = { serverPath: `${ROOT}/v.mp4`, oldId: OLD, newId: NEW, names: [
            { server: `../../etc/passwd`, local: `${NEW}_x.jpg` }, { server: `${OLD}_a.jpg`, local: `../../escape.jpg` },
            { server: `${OLD}_end10s.jpg`, local: `${NEW}_end10s.jpg` }, { server: `${OLD}_pct50.jpg`, local: `${NEW}_pct50.jpg` },
        ] }
        const r = await copyCache(s, fsx, ROOT, dest, [bad], opts())
        expect(r.copied).toBe(0)
        expect(s.streamsOpened).toEqual([])
        expect(fs.existsSync(path.join(dest, "..", "escape.jpg"))).toBe(false)
        expect(s.lstatsOf("/etc/passwd")).toBe(0)
    })
    it("a failed copy is a warning, never an error", async () => {
        const s = new FakeServer().addFile(frames(`${OLD}_end10s.jpg`), "END!END!END!")
        s.streamFault.set(frames(`${OLD}_end10s.jpg`), "error")
        const r = await copyCache(s, fsx, ROOT, dest, [job(["_end10s.jpg"])], opts())
        expect(r.copied).toBe(0)
        expect(r.warnings).toEqual([expect.stringMatching(/could not be copied/)])
        expect(r.localOk.get(`${ROOT}/v.mp4`)!.size).toBe(0)
    })
    it("stops taking new media once cancelled", async () => {
        const s = new FakeServer()
        const jobs = Array.from({ length: 10 }, (_, i) => job(["_end10s.jpg"], `${ROOT}/v${i}.mp4`))
        const signal = new CancelToken()
        signal.requestSoft()
        await copyCache(s, fsx, ROOT, dest, jobs, opts(signal))
        expect(s.lstatsOf(frames(`${OLD}_end10s.jpg`))).toBe(0)
    })
})

describe("fetchServerDb", () => {
    const tmp = () => fs.mkdtempSync(path.join(dest, "db-"))
    it("copies index.db and its -wal/-shm into the private temp dir, writing nothing on the server", async () => {
        const s = new FakeServer()
            .addFile(`${ROOT}/tmp/hashIndex/index.db`, "MAIN").addFile(`${ROOT}/tmp/hashIndex/index.db-wal`, "WAL").addFile(`${ROOT}/tmp/hashIndex/index.db-shm`, "SHM")
        const dir = tmp()
        let bytes = 0
        expect(await fetchServerDb(s, fsx, ROOT, dir, new CancelToken(), 2000, (n) => { bytes += n })).toBe(path.join(dir, "index.db"))
        expect(fs.readdirSync(dir).sort()).toEqual(["index.db", "index.db-shm", "index.db-wal"])
        expect(fs.readFileSync(path.join(dir, "index.db-wal"), "utf8")).toBe("WAL")
        expect(bytes).toBe(10)
        expect(s.unlinked).toEqual([])
        expect(s.commands).toEqual([])
    })
    it("is null without a server index.db; side files are optional", async () => {
        expect(await fetchServerDb(new FakeServer(), fsx, ROOT, tmp(), new CancelToken(), 2000, () => undefined)).toBeNull()
        const dir = tmp()
        await fetchServerDb(new FakeServer().addFile(`${ROOT}/tmp/hashIndex/index.db`, "MAIN"), fsx, ROOT, dir, new CancelToken(), 2000, () => undefined)
        expect(fs.readdirSync(dir)).toEqual(["index.db"])
    })
    it("a failed download is db-download", async () => {
        const s = new FakeServer().addFile(`${ROOT}/tmp/hashIndex/index.db`, "MAIN-MAIN-MAIN")
        s.streamFault.set(`${ROOT}/tmp/hashIndex/index.db`, "short")
        await expect(fetchServerDb(s, fsx, ROOT, tmp(), new CancelToken(), 2000, () => undefined)).rejects.toMatchObject({ code: "db-download" })
    })
})

describe("runPool", () => {
    it("never runs more than the limit at once and visits every item once", async () => {
        let active = 0
        let peak = 0
        const seen: number[] = []
        await runPool(Array.from({ length: 20 }, (_, i) => i), 4, async (n) => {
            active++
            peak = Math.max(peak, active)
            await new Promise(r => setTimeout(r, 2))
            seen.push(n)
            active--
        })
        expect(peak).toBe(4)
        expect(seen.sort((a, b) => a - b)).toEqual(Array.from({ length: 20 }, (_, i) => i))
    })
    it("stops taking new items once told to, letting the ones in flight finish", async () => {
        let stop = false
        const done: number[] = []
        await runPool([0, 1, 2, 3, 4, 5, 6, 7], 2, async (n) => { await new Promise(r => setTimeout(r, 2)); done.push(n); if (n === 1) stop = true }, () => stop)
        expect(done.length).toBeLessThanOrEqual(3)
        expect(done).toEqual(expect.arrayContaining([0, 1]))
    })
})
