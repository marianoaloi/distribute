/**
 * @jest-environment node
 */
// remote/shellQuote.ts + remote/lock.ts - the only two commands ever sent to
// the server (md5sum of one file, ps of the CLI lock's pid) and how they are
// quoted: media paths contain spaces, quotes, $ and backticks.
import { spawnSync } from "child_process"
import crypto from "crypto"
import fs from "fs"
import os from "os"
import path from "path"
import { md5sumCommand, parseMd5sum, psCommand, shellQuote } from "../../remote/shellQuote"
import { assertLockFree, checkLock, lockPathOf, parseLockPid } from "../../remote/lock"
import { RemoteFailure } from "../../remote/errors"
import type { RemoteSession } from "../../remote/sshSession"

const NASTY = [
    "a b", "it's", "a'b'c", "'", "''", "$(touch pwned)", "`id`", "a;b", "a && b", "a|b", "a\nb", "a\\b", "\"q\"",
    "-rf", "--", "*", "~", "$HOME", "!!", "%s", "\t", "ação", "",
]

describe("shellQuote", () => {
    it.each([
        ["a b", "'a b'"],
        ["it's", "'it'\\''s'"],
        ["'", "''\\'''"],
        ["$(touch pwned)", "'$(touch pwned)'"],
        ["`id`", "'`id`'"],
        ["a;b", "'a;b'"],
        ["a\nb", "'a\nb'"],
        ["-rf", "'-rf'"],
        ["", "''"],
    ])("%p -> %p", (input, quoted) => {
        expect(shellQuote(input)).toBe(quoted)
    })
    it("outside the quotes there is nothing but the escaped single quote", () => {
        for (const s of NASTY) {
            const q = shellQuote(s)
            expect(q.startsWith("'") && q.endsWith("'")).toBe(true)
            // Removing every '\'' sequence must leave one plain quoted string.
            expect(q.split("'\\''").join("").slice(1, -1)).not.toContain("'")
        }
    })
    it("refuses a NUL (cannot be passed to a shell at all)", () => {
        expect(() => shellQuote("a\0b")).toThrow()
        expect(() => md5sumCommand("/x/a\0b")).toThrow()
    })
})

describe("md5sumCommand", () => {
    it("quotes the path and ends options with --", () => {
        expect(md5sumCommand("/srv/My Photos/it's.jpg")).toBe("md5sum -- '/srv/My Photos/it'\\''s.jpg'")
        expect(md5sumCommand("/srv/-n.jpg")).toBe("md5sum -- '/srv/-n.jpg'")
    })
})

describe("parseMd5sum", () => {
    const H = "d41d8cd98f00b204e9800998ecf8427e"
    it.each([
        [`${H}  /srv/a.jpg\n`, H],
        [`${H}  /srv/a b.jpg`, H],
        [`${H} */srv/a.jpg\n`, H],
        [`${H}\t/srv/a.jpg\n`, H],
        // GNU md5sum prefixes the line with "\" when the name holds a backslash or newline.
        [`\\${H}  /srv/a\\nb.jpg\n`, H],
    ])("reads %p", (stdout, md5) => {
        expect(parseMd5sum(stdout)).toBe(md5)
    })
    it.each([
        ["empty output", ""],
        ["an error message", "md5sum: /srv/a.jpg: No such file or directory\n"],
        ["uppercase hex", `${H.toUpperCase()}  /srv/a.jpg`],
        ["a short hash", `${H.slice(1)}  /srv/a.jpg`],
        ["a long hash", `${H}0  /srv/a.jpg`],
        ["no separator", `${H}/srv/a.jpg`],
        ["the hash only on a later line", `garbage\n${H}  /srv/a.jpg`],
        ["leading spaces", ` ${H}  /srv/a.jpg`],
        ["a literal ? prefix", `?${H}  /srv/a.jpg`],
    ])("refuses %s", (_why, stdout) => {
        expect(parseMd5sum(stdout)).toBeNull()
    })
})

describe("psCommand", () => {
    it("asks only whether that pid exists", () => {
        expect(psCommand(4242)).toBe("ps -p 4242 -o pid=")
    })
    it.each([0, -1, 1.5, NaN, Infinity, "42; rm -rf /" as unknown as number])("refuses %p", (pid) => {
        expect(() => psCommand(pid)).toThrow()
    })
})

// A real POSIX shell, when the machine has one (Git Bash on Windows, any
// Linux/macOS): the quoted argument must come out byte-for-byte unchanged.
const sh = spawnSync("sh", ["-c", "printf ok"], { encoding: "utf8" })
const hasShell = sh.status === 0 && sh.stdout === "ok"
const hasMd5sum = hasShell && spawnSync("sh", ["-c", "md5sum --version"], { encoding: "utf8" }).status === 0
const shellIt = hasShell ? it : it.skip
const md5It = hasMd5sum ? it : it.skip

describe("through a real shell", () => {
    shellIt("every nasty argument round-trips unchanged and runs nothing", () => {
        const marker = path.join(os.tmpdir(), `pwned-${process.pid}`)
        for (const s of [...NASTY, `$(touch ${marker.replace(/\\/g, "/")})`]) {
            const r = spawnSync("sh", ["-c", `printf '%s' ${shellQuote(s)}`], { encoding: "utf8" })
            expect([s, r.stdout]).toEqual([s, s])
        }
        expect(fs.existsSync(marker)).toBe(false)
    })
    md5It("md5sumCommand hashes a file whose name has spaces, quotes, $ and backticks", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-md5-"))
        try {
            const name = "it's a $(x) `y` file.jpg"
            const file = path.join(dir, name)
            fs.writeFileSync(file, "content of the file")
            const posix = file.replace(/\\/g, "/")
            const r = spawnSync("sh", ["-c", md5sumCommand(posix)], { encoding: "utf8" })
            expect(r.status).toBe(0)
            expect(parseMd5sum(r.stdout)).toBe(crypto.createHash("md5").update("content of the file").digest("hex"))
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })
})

type LockSession = Pick<RemoteSession, "readSmallFile" | "exec">
const lockSession = (content: string | null, ps?: { code: number; stdout: string } | Error) => {
    const s = {
        reads: [] as string[],
        commands: [] as string[],
        readSmallFile: jest.fn(async (p: string) => { s.reads.push(p); return content }),
        exec: jest.fn(async (cmd: string) => {
            s.commands.push(cmd)
            if (ps instanceof Error) throw ps
            return ps ?? { code: 1, stdout: "" }
        }),
    }
    return s as typeof s & LockSession
}
const asSession = (s: LockSession) => s as unknown as RemoteSession

describe("parseLockPid", () => {
    it.each([["1234", 1234], ["1234\n", 1234], ["  77  ", 77]])("%p -> %p", (content, pid) => {
        expect(parseLockPid(content)).toBe(pid)
    })
    it.each(["", "0", "-5", "12a", "1; rm -rf /", "$(id)", "1.5", "abc"])("%p is not a pid", (content) => {
        expect(parseLockPid(content)).toBeNull()
    })
})

describe("checkLock / assertLockFree (the CLI's <root>/tmp/lsr.lock)", () => {
    const ROOT = "/opt/huge/maloi"

    it("reads the CLI's lock path", async () => {
        expect(lockPathOf(ROOT)).toBe(`${ROOT}/tmp/lsr.lock`)
        const s = lockSession(null)
        await checkLock(asSession(s), ROOT)
        expect(s.reads).toEqual([`${ROOT}/tmp/lsr.lock`])
    })
    it("no lock file: free, and no command is run", async () => {
        const s = lockSession(null)
        expect(await checkLock(asSession(s), ROOT)).toEqual({ state: "free", pid: null })
        expect(await assertLockFree(asSession(s), ROOT)).toBe("free")
        expect(s.commands).toEqual([])
    })
    it("a live pid: busy, and the plan/run is refused with lock-busy naming the pid", async () => {
        const s = lockSession("4242\n", { code: 0, stdout: " 4242\n" })
        expect(await checkLock(asSession(s), ROOT)).toEqual({ state: "busy", pid: 4242 })
        await expect(assertLockFree(asSession(s), ROOT)).rejects.toMatchObject({ code: "lock-busy", message: expect.stringContaining("4242") })
        expect(s.commands).toEqual(["ps -p 4242 -o pid=", "ps -p 4242 -o pid="])
    })
    it("a dead pid: stale (warning only)", async () => {
        expect(await checkLock(asSession(lockSession("4242", { code: 1, stdout: "" })), ROOT)).toEqual({ state: "stale", pid: 4242 })
        expect(await checkLock(asSession(lockSession("4242", { code: 0, stdout: "  \n" })), ROOT)).toEqual({ state: "stale", pid: 4242 })
        expect(await assertLockFree(asSession(lockSession("4242", { code: 1, stdout: "" })), ROOT)).toBe("stale")
    })
    it.each(["", "garbage", "0", "1; rm -rf /", "$(reboot)"])("unparseable lock content %p is treated as busy, and nothing is executed", async (content) => {
        const s = lockSession(content, { code: 1, stdout: "" })
        expect((await checkLock(asSession(s), ROOT)).state).toBe("busy")
        await expect(assertLockFree(asSession(s), ROOT)).rejects.toBeInstanceOf(RemoteFailure)
        expect(s.commands).toEqual([])
    })
    it("a ps that cannot run is treated as busy (fail safe)", async () => {
        const s = lockSession("4242", new Error("channel closed"))
        expect(await checkLock(asSession(s), ROOT)).toEqual({ state: "busy", pid: 4242 })
    })
})
