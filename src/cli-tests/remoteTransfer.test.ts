/**
 * @jest-environment node
 */
// remote/transfer.ts + remote/deleter.ts - the two halves of the real move.
// A copy is only "verified" after size + local MD5 == server md5sum + an
// unchanged second lstat; the deleter accepts nothing else and re-checks
// every path (member of the plan, inside the root, regular file, same
// size/mtime) right before an SFTP unlink. Real local fs in a temp dir; the
// server is remoteFakeServer.ts.
jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").default)

import crypto from "crypto"
import fs from "fs"
import os from "os"
import path from "path"
import { CancelToken } from "../../remote/cancel"
import { RemoteSkipError } from "../../remote/errors"
import { deleteCacheFiles, deleteVerified } from "../../remote/deleter"
import { downloadPlain, downloadVerified, markVerified } from "../../remote/transfer"
import type { DownloadJob, VerifiedFile } from "../../remote/transfer"
import { realTransferFs } from "../../remote/realDeps"
import { FakeServer } from "./remoteFakeServer"

const ROOT = "/srv/media"
const MTIME = 1_700_000_000
let dest: string
beforeEach(() => { dest = fs.mkdtempSync(path.join(os.tmpdir(), "remote-transfer-")) })
afterEach(() => fs.rmSync(dest, { recursive: true, force: true }))

const fsx = realTransferFs()
const opts = (signal = new CancelToken(), stallMs = 2000) => ({ signal, stallMs })
const md5 = (s: string) => crypto.createHash("md5").update(s).digest("hex")

const serverWith = (files: Record<string, string>) => {
    const s = new FakeServer()
    for (const [rel, content] of Object.entries(files)) s.addFile(`${ROOT}/${rel}`, content, MTIME)
    return s
}
const job = (rel: string, size: number, o: Partial<DownloadJob> = {}): DownloadJob => ({
    serverPath: `${ROOT}/${rel}`, localFinal: path.join(dest, ...rel.split("/")), size, mtimeSec: MTIME, relPath: rel, memberIds: [`id-${rel}`], ...o,
})
const failure = async (p: Promise<unknown>): Promise<RemoteSkipError> => {
    try { await p } catch (e) { return e as RemoteSkipError }
    throw new Error("expected a failure")
}
const leftovers = () => {
    const out: string[] = []
    const walk = (d: string) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) e.isDirectory() ? walk(path.join(d, e.name)) : out.push(path.relative(dest, path.join(d, e.name))) }
    walk(dest)
    return out
}

describe("downloadVerified", () => {
    const CONTENT = "hello, this is a photo"

    it("copies, proves the copy and stamps the server mtime", async () => {
        const s = serverWith({ "a b/it's.jpg": CONTENT })
        let bytes = 0
        const v = await downloadVerified(s, fsx, job("a b/it's.jpg", CONTENT.length), opts(), (n) => { bytes += n })
        const local = path.join(dest, "a b", "it's.jpg")
        expect(fs.readFileSync(local, "utf8")).toBe(CONTENT)
        expect(Math.round(fs.statSync(local).mtimeMs / 1000)).toBe(MTIME)
        expect(v).toMatchObject({ serverPath: `${ROOT}/a b/it's.jpg`, relPath: "a b/it's.jpg", size: CONTENT.length, mtimeSec: MTIME, md5: md5(CONTENT), localPath: local })
        expect(v.localMtimeMs).toBe(fs.statSync(local).mtimeMs)
        expect(bytes).toBe(CONTENT.length)
        expect(s.commands).toEqual(["md5sum -- '/srv/media/a b/it'\\''s.jpg'"])
        expect(s.lstatsOf(`${ROOT}/a b/it's.jpg`)).toBe(2) // before and after the copy
        expect(leftovers()).toEqual([path.join("a b", "it's.jpg")])
        expect(s.unlinked).toEqual([])
    })
    it("overwrites an existing local file (the spec allows it)", async () => {
        fs.writeFileSync(path.join(dest, "a.jpg"), "old content that is longer")
        await downloadVerified(serverWith({ "a.jpg": CONTENT }), fsx, job("a.jpg", CONTENT.length), opts())
        expect(fs.readFileSync(path.join(dest, "a.jpg"), "utf8")).toBe(CONTENT)
    })
    it("handles md5sum's escaped output for a name with a backslash", async () => {
        const s = serverWith({ "x\\y.jpg": CONTENT })
        await expect(downloadVerified(s, fsx, job("x\\y.jpg", CONTENT.length, { localFinal: path.join(dest, "xy.jpg") }), opts())).resolves.toBeDefined()
    })

    describe("never verifies a bad copy (nothing to delete, .part removed, no final file)", () => {
        const expectNothingLeft = (local = "a.jpg") => {
            expect(fs.existsSync(path.join(dest, local))).toBe(false)
            expect(leftovers()).toEqual([])
        }
        it("md5 mismatch", async () => {
            const s = serverWith({ "a.jpg": CONTENT })
            s.md5Override.set(`${ROOT}/a.jpg`, md5("something else"))
            expect((await failure(downloadVerified(s, fsx, job("a.jpg", CONTENT.length), opts()))).reason).toBe("md5-mismatch")
            expectNothingLeft()
        })
        it("a stream shorter than the planned size", async () => {
            const s = serverWith({ "a.jpg": CONTENT })
            s.streamFault.set(`${ROOT}/a.jpg`, "short")
            expect((await failure(downloadVerified(s, fsx, job("a.jpg", CONTENT.length), opts()))).reason).toBe("size-mismatch")
            expectNothingLeft()
        })
        it("a stream longer than the planned size", async () => {
            const s = serverWith({ "a.jpg": CONTENT })
            s.streamFault.set(`${ROOT}/a.jpg`, "extra")
            expect((await failure(downloadVerified(s, fsx, job("a.jpg", CONTENT.length), opts()))).reason).toBe("size-mismatch")
            expectNothingLeft()
        })
        it("a stream error mid-file", async () => {
            const s = serverWith({ "a.jpg": CONTENT })
            s.streamFault.set(`${ROOT}/a.jpg`, "error")
            expect((await failure(downloadVerified(s, fsx, job("a.jpg", CONTENT.length), opts()))).reason).toBe("download-failed")
            expectNothingLeft()
        })
        it("a stalled stream times out", async () => {
            const s = serverWith({ "a.jpg": CONTENT })
            s.streamFault.set(`${ROOT}/a.jpg`, "stall")
            expect((await failure(downloadVerified(s, fsx, job("a.jpg", CONTENT.length), opts(new CancelToken(), 50)))).reason).toBe("timeout")
            expectNothingLeft()
        })
        it("md5sum failing or timing out on the server", async () => {
            const s = serverWith({ "a.jpg": CONTENT })
            s.md5Fail.add(`${ROOT}/a.jpg`)
            expect((await failure(downloadVerified(s, fsx, job("a.jpg", CONTENT.length), opts()))).reason).toBe("timeout")
            expectNothingLeft()
        })
        it("md5sum printing nothing usable", async () => {
            const s = serverWith({ "a.jpg": CONTENT })
            s.md5Override.set(`${ROOT}/a.jpg`, "NOT-A-HASH")
            expect((await failure(downloadVerified(s, fsx, job("a.jpg", CONTENT.length), opts()))).reason).toBe("download-failed")
            expectNothingLeft()
        })
        it("the file changed since the plan (size or mtime)", async () => {
            const s = serverWith({ "a.jpg": CONTENT })
            expect((await failure(downloadVerified(s, fsx, job("a.jpg", CONTENT.length + 1), opts()))).reason).toBe("changed-since-plan")
            expect((await failure(downloadVerified(s, fsx, job("a.jpg", CONTENT.length, { mtimeSec: MTIME - 1 }), opts()))).reason).toBe("changed-since-plan")
            expect(s.streamsOpened).toEqual([])
            expectNothingLeft()
        })
        it("the file changed on the server while it was copied (second lstat differs)", async () => {
            const s = serverWith({ "a.jpg": CONTENT })
            s.onStreamEnd = (p) => { s.files.get(p)!.mtimeSec = MTIME + 5 }
            expect((await failure(downloadVerified(s, fsx, job("a.jpg", CONTENT.length), opts()))).reason).toBe("changed-since-plan")
            expectNothingLeft()
        })
        it("the file became a symlink before the copy", async () => {
            const s = new FakeServer().addSymlink(`${ROOT}/a.jpg`)
            expect((await failure(downloadVerified(s, fsx, job("a.jpg", 6), opts()))).reason).toBe("changed-since-plan")
        })
        it("the connection dropped", async () => {
            const s = serverWith({ "a.jpg": CONTENT })
            s.dropped = true
            expect((await failure(downloadVerified(s, fsx, job("a.jpg", CONTENT.length), opts()))).reason).toBe("network")
        })
        it("the local write fails", async () => {
            const s = serverWith({ "a.jpg": CONTENT })
            const broken = { ...fsx, createWriteStream: (p: string) => fs.createWriteStream(path.join(p, "no", "such", "dir")) }
            expect((await failure(downloadVerified(s, broken, job("a.jpg", CONTENT.length), opts()))).reason).toBe("write-failed")
            expect(fs.existsSync(path.join(dest, "a.jpg"))).toBe(false)
        })
        it("a local file that differs from what was received (same size) is not verified - the proof is the MD5 of the LOCAL file", async () => {
            const s = serverWith({ "a.jpg": CONTENT })
            const { Transform } = jest.requireActual("stream")
            const corrupting = {
                ...fsx,
                createWriteStream: (p: string) => {
                    const out = fs.createWriteStream(p)
                    const t = new Transform({ transform(chunk: Buffer, _e: string, cb: (e: null, c: Buffer) => void) { cb(null, Buffer.from(chunk.toString().toUpperCase())) } })
                    t.pipe(out)
                    // Behaves like the file's stream for the caller (finish once the file is written).
                    const origEnd = t.end.bind(t)
                    t.end = ((cb?: () => void) => { origEnd(); out.once("finish", () => cb?.()); return t }) as typeof t.end
                    return t
                },
            }
            const err = await failure(downloadVerified(s, corrupting, job("a.jpg", CONTENT.length), opts()))
            expect(err.reason).toBe("md5-mismatch")
            expect(fs.existsSync(path.join(dest, "a.jpg"))).toBe(false)
        })
        it("a hard cancel destroys the stream in flight", async () => {
            const s = serverWith({ "a.jpg": CONTENT })
            s.streamFault.set(`${ROOT}/a.jpg`, "stall")
            const signal = new CancelToken()
            const p = downloadVerified(s, fsx, job("a.jpg", CONTENT.length), opts(signal, 60_000))
            setTimeout(() => signal.requestHard(), 20)
            expect((await failure(p)).reason).toBe("download-failed")
            expectNothingLeft()
        })
    })
    it("keeps an existing local file when the new copy fails", async () => {
        fs.writeFileSync(path.join(dest, "a.jpg"), "previous good copy")
        const s = serverWith({ "a.jpg": CONTENT })
        s.md5Override.set(`${ROOT}/a.jpg`, md5("x"))
        await failure(downloadVerified(s, fsx, job("a.jpg", CONTENT.length), opts()))
        expect(fs.readFileSync(path.join(dest, "a.jpg"), "utf8")).toBe("previous good copy")
    })
})

describe("downloadPlain (database and cache files)", () => {
    it("copies with the expected size and refuses a different one", async () => {
        const s = serverWith({ "tmp/hashIndex/index.db": "SQLITE" })
        const local = path.join(dest, "index.db")
        expect(await downloadPlain(s, fsx, `${ROOT}/tmp/hashIndex/index.db`, local, opts(), undefined, 6)).toBe(6)
        expect(fs.readFileSync(local, "utf8")).toBe("SQLITE")
        const err = await failure(downloadPlain(s, fsx, `${ROOT}/tmp/hashIndex/index.db`, path.join(dest, "b.db"), opts(), undefined, 7))
        expect(err.reason).toBe("size-mismatch")
        expect(fs.existsSync(path.join(dest, "b.db"))).toBe(false)
        expect(s.commands).toEqual([])
    })
})

// ---- deleter ----------------------------------------------------------------

const verified = (rel: string, size = 5, o: Partial<VerifiedFile> = {}): VerifiedFile => markVerified({
    serverPath: `${ROOT}/${rel}`, relPath: rel, memberIds: [`id-${rel}`], size, mtimeSec: MTIME, md5: "x".repeat(32),
    localPath: path.join(dest, rel), localMtimeMs: MTIME * 1000, contentMd5: null, kind: "image", mime: "image/jpeg", hasAudio: false,
    ...o,
} as never)
const del = (s: FakeServer, files: VerifiedFile[], planned = files.map(f => f.serverPath), o: { signal?: CancelToken; lockFree?: () => Promise<boolean> } = {}) =>
    deleteVerified(s, ROOT, new Set(planned), files, { signal: o.signal ?? new CancelToken(), lockCheck: o.lockFree ?? (async () => true) })

describe("deleteVerified", () => {
    it("unlinks exactly the verified planned files over SFTP", async () => {
        const s = serverWith({ "a.jpg": "aaaaa", "b c/it's.jpg": "bbbbb", "other.jpg": "ooooo" })
        const out = await del(s, [verified("a.jpg"), verified("b c/it's.jpg")])
        expect(s.unlinked).toEqual([`${ROOT}/a.jpg`, `${ROOT}/b c/it's.jpg`])
        expect(out).toMatchObject({ deleted: [`${ROOT}/a.jpg`, `${ROOT}/b c/it's.jpg`], kept: [], alreadyGone: 0 })
        expect(s.has(`${ROOT}/other.jpg`)).toBe(true)
        expect(s.commands).toEqual([])
    })
    it("refuses a path that is not a member of the plan", async () => {
        const s = serverWith({ "a.jpg": "aaaaa" })
        const out = await del(s, [verified("a.jpg")], [])
        expect(s.unlinked).toEqual([])
        expect(out.kept).toEqual([expect.objectContaining({ relPath: "a.jpg", reason: "delete-refused" })])
    })
    it.each([
        ["a parent escape", `${ROOT}/../etc/passwd`],
        ["an unnormalized escape", `${ROOT}/a/../../etc/passwd`],
        ["a sibling of the root", "/srv/media2/a.jpg"],
        ["the root itself", ROOT],
        ["a dot segment", `${ROOT}/./a.jpg`],
        ["an unrelated absolute path", "/etc/passwd"],
    ])("refuses %s even when it is (tampered into) the plan", async (_why, serverPath) => {
        const s = new FakeServer().addFile(serverPath, "aaaaa", MTIME).addFile("/srv/media/a.jpg", "aaaaa", MTIME)
        const v = verified("a.jpg", 5, { serverPath })
        const out = await del(s, [v], [serverPath])
        expect(s.unlinked).toEqual([])
        expect(s.lstatsOf(serverPath)).toBe(0)
        expect(out.kept).toEqual([expect.objectContaining({ reason: "delete-refused" })])
    })
    it("refuses a file swapped for a symlink or a directory after it was verified", async () => {
        const s = new FakeServer().addSymlink(`${ROOT}/a.jpg`).addDir(`${ROOT}/b.jpg`)
        const out = await del(s, [verified("a.jpg"), verified("b.jpg")])
        expect(s.unlinked).toEqual([])
        expect(out.kept.map(k => k.reason)).toEqual(["delete-refused", "delete-refused"])
    })
    it("refuses a file whose size or mtime changed after it was verified", async () => {
        const s = serverWith({ "a.jpg": "aaaaaa", "b.jpg": "bbbbb" })
        s.files.get(`${ROOT}/b.jpg`)!.mtimeSec = MTIME + 1
        const out = await del(s, [verified("a.jpg", 5), verified("b.jpg", 5)])
        expect(s.unlinked).toEqual([])
        expect(out.kept.map(k => k.reason)).toEqual(["delete-refused-changed", "delete-refused-changed"])
    })
    it("counts a file that is already gone, without an unlink", async () => {
        const out = await del(serverWith({ "other.jpg": "x" }), [verified("a.jpg")])
        expect(out).toMatchObject({ deleted: [], alreadyGone: 1, goneList: [`${ROOT}/a.jpg`] })
    })
    it("refuses a file reached through a linked parent folder (it is outside the root)", async () => {
        // <root>/link -> /elsewhere: <root>/link/a.jpg is really /elsewhere/a.jpg.
        const s = serverWith({ "b.jpg": "bbbbb" }).addFile("/elsewhere/a.jpg", "aaaaa", MTIME)
        s.dirLinks.set(`${ROOT}/link`, "/elsewhere")
        const out = await del(s, [verified("link/a.jpg"), verified("b.jpg")])
        expect(s.unlinked).toEqual([`${ROOT}/b.jpg`])
        expect(s.has("/elsewhere/a.jpg")).toBe(true)
        expect(out.kept).toEqual([expect.objectContaining({ relPath: "link/a.jpg", reason: "delete-refused", detail: "path leaves the root through a link" })])
    })
    it("a root that is itself a link works (paths resolve below the real root)", async () => {
        const s = new FakeServer().addFile("/mnt/disk1/media/a.jpg", "aaaaa", MTIME)
        s.dirLinks.set(ROOT, "/mnt/disk1/media")
        const out = await del(s, [verified("a.jpg")])
        expect(out.deleted).toEqual([`${ROOT}/a.jpg`])
        expect(s.has("/mnt/disk1/media/a.jpg")).toBe(false)
    })
    it("a root that cannot be resolved keeps everything", async () => {
        const gone = await del(new FakeServer(), [verified("a.jpg")])
        expect(gone.kept).toEqual([expect.objectContaining({ reason: "delete-refused", detail: expect.stringMatching(/root folder could not be resolved/) })])
        const s = serverWith({ "a.jpg": "aaaaa" })
        s.realpath = async () => { throw new Error("SFTP realpath failed") }
        const failed = await del(s, [verified("a.jpg")])
        expect(s.unlinked).toEqual([])
        expect(failed.kept).toHaveLength(1)
    })
    it("an unlink error keeps that original and goes on with the next", async () => {
        const s = serverWith({ "a.jpg": "aaaaa", "b.jpg": "bbbbb" })
        s.unlinkFail.add(`${ROOT}/a.jpg`)
        const out = await del(s, [verified("a.jpg"), verified("b.jpg")])
        expect(out.deleted).toEqual([`${ROOT}/b.jpg`])
        expect(out.kept).toEqual([expect.objectContaining({ relPath: "a.jpg", reason: "delete-failed" })])
    })
    it("a cancel stops before the next file; the rest is kept", async () => {
        const s = serverWith({ "a.jpg": "aaaaa", "b.jpg": "bbbbb", "c.jpg": "ccccc" })
        const signal = new CancelToken()
        const files = [verified("a.jpg"), verified("b.jpg"), verified("c.jpg")]
        const origUnlink = s.unlink.bind(s)
        s.unlink = async (p: string) => { await origUnlink(p); signal.requestSoft() }
        const out = await del(s, files, undefined, { signal })
        expect(s.unlinked).toEqual([`${ROOT}/a.jpg`])
        expect(out.kept.map(k => k.relPath)).toEqual(["b.jpg", "c.jpg"])
    })
    it("a cancel before the first file deletes nothing", async () => {
        const s = serverWith({ "a.jpg": "aaaaa" })
        const signal = new CancelToken()
        signal.requestSoft()
        await del(s, [verified("a.jpg")], undefined, { signal })
        expect(s.unlinked).toEqual([])
    })
    it("the CLI lock is checked before the first delete; busy deletes nothing", async () => {
        const s = serverWith({ "a.jpg": "aaaaa" })
        const lockFree = jest.fn(async () => false)
        const out = await del(s, [verified("a.jpg")], undefined, { lockFree })
        expect(lockFree).toHaveBeenCalledTimes(1)
        expect(s.unlinked).toEqual([])
        expect(out.kept).toEqual([expect.objectContaining({ reason: "delete-refused", detail: expect.stringMatching(/LSR CLI/) })])
    })
    it("the lock is re-checked during a long cleanup", async () => {
        const files: VerifiedFile[] = []
        const s = new FakeServer()
        for (let i = 0; i < 450; i++) { s.addFile(`${ROOT}/f${i}.jpg`, "aaaaa", MTIME); files.push(verified(`f${i}.jpg`)) }
        let calls = 0
        const out = await del(s, files, undefined, { lockFree: async () => ++calls < 3 })
        expect(calls).toBe(3)
        expect(s.unlinked).toHaveLength(400)
        expect(out.kept).toHaveLength(50)
    })
})

describe("deleteCacheFiles", () => {
    const OLD = "0123456789abcdef0123456789abcdef"
    const frames = (name: string) => `${ROOT}/tmp/frames/${name}`
    const names = [`${OLD}_start10s.jpg`, `${OLD}_end10s.jpg`, `${OLD}_pct50.jpg`, `${OLD}_pct10.jpg`]

    it("removes only the media's own cache files whose local copy is confirmed", async () => {
        const s = new FakeServer()
        for (const n of names) s.addFile(frames(n), "jpg")
        s.addFile(frames("ffffffffffffffffffffffffffffffff_end10s.jpg"), "jpg")
        const out = await deleteCacheFiles(s, ROOT, [{ oldId: OLD, names, localOk: new Set(names.slice(0, 3)) }], { signal: new CancelToken() })
        expect(s.unlinked).toEqual(names.slice(0, 3).map(frames))
        expect(out).toEqual({ deleted: 3, warnings: [] })
    })
    it("never touches a name of another media, an unsafe name or a path outside tmp/frames", async () => {
        const s = new FakeServer()
        const bad = ["ffffffffffffffffffffffffffffffff_end10s.jpg", `../${OLD}_end10s.jpg`, `${OLD}_end10s.jpg/../../a.jpg`, `${OLD}_x y.jpg`, "index.db"]
        for (const n of bad) s.addFile(frames(n), "x")
        s.addFile(`${ROOT}/a.jpg`, "x")
        await deleteCacheFiles(s, ROOT, [{ oldId: OLD, names: bad, localOk: new Set(bad) }], { signal: new CancelToken() })
        expect(s.unlinked).toEqual([])
    })
    it("refuses a symlink or directory (warning), ignores a missing file", async () => {
        const s = new FakeServer().addSymlink(frames(names[0])).addDir(frames(names[1]))
        const out = await deleteCacheFiles(s, ROOT, [{ oldId: OLD, names, localOk: new Set(names) }], { signal: new CancelToken() })
        expect(s.unlinked).toEqual([])
        expect(out.deleted).toBe(0)
        expect(out.warnings).toEqual([expect.stringMatching(/2 cache file/)])
    })
    it("an unlink failure is a warning, not an error", async () => {
        const s = new FakeServer().addFile(frames(names[0]), "x").addFile(frames(names[1]), "x")
        s.unlinkFail.add(frames(names[0]))
        const out = await deleteCacheFiles(s, ROOT, [{ oldId: OLD, names: names.slice(0, 2), localOk: new Set(names) }], { signal: new CancelToken() })
        expect(out.deleted).toBe(1)
        expect(out.warnings).toHaveLength(1)
    })
    it("deletes nothing when tmp/frames is a link out of the root (one warning)", async () => {
        const s = new FakeServer().addFile(`${ROOT}/a.jpg`, "x")
        for (const n of names) s.addFile(`/other/cache/${n}`, "jpg")
        s.dirLinks.set(`${ROOT}/tmp/frames`, "/other/cache")
        const out = await deleteCacheFiles(s, ROOT, [{ oldId: OLD, names, localOk: new Set(names) }], { signal: new CancelToken() })
        expect(s.unlinked).toEqual([])
        expect(out).toEqual({ deleted: 0, warnings: [expect.stringMatching(/could not be verified inside the root/)] })
        for (const n of names) expect(s.has(`/other/cache/${n}`)).toBe(true)
    })
    it("a cancel stops it", async () => {
        const s = new FakeServer().addFile(frames(names[0]), "x")
        const signal = new CancelToken()
        signal.requestSoft()
        await deleteCacheFiles(s, ROOT, [{ oldId: OLD, names, localOk: new Set(names) }], { signal })
        expect(s.unlinked).toEqual([])
    })
})
