// Test helper (not a test): an in-memory stand-in for the SSH server behind
// remote/sshSession.ts's RemoteSession. No network. It records every
// command and every unlink so tests can assert exactly what would have been
// executed or deleted on the real server, and it injects the faults the
// transfer must survive (wrong md5sum, short or broken streams, a file that
// changes between checks, a dropped connection, a swapped symlink).
import crypto from "crypto"
import path from "path"
import { Readable } from "stream"
import { RemoteFailure } from "../../remote/errors"
import type { RemoteSession, RemoteStat } from "../../remote/sshSession"

export interface FakeEntry { data: Buffer; mtimeSec: number; type: "file" | "symlink" | "dir" }
export type StreamFault = "error" | "short" | "stall" | "extra"

// Strict POSIX single-quote parser: the input must be nothing but '...'
// segments and \' escapes - an unquoted character means the code under test
// sent a path the real shell would have interpreted.
export const shellUnquote = (s: string): string => {
    let out = ""
    let i = 0
    while (i < s.length) {
        if (s[i] === "'") {
            const end = s.indexOf("'", i + 1)
            if (end < 0) throw new Error(`fake shell: unterminated quote in ${JSON.stringify(s)}`)
            out += s.slice(i + 1, end)
            i = end + 1
        } else if (s[i] === "\\" && s[i + 1] === "'") {
            out += "'"
            i += 2
        } else {
            throw new Error(`fake shell: unquoted character ${JSON.stringify(s[i])} in ${JSON.stringify(s)}`)
        }
    }
    return out
}

const md5 = (b: Buffer) => crypto.createHash("md5").update(b).digest("hex")

export class FakeServer implements RemoteSession {
    readonly files = new Map<string, FakeEntry>()
    // Directory symlinks: link path -> target. Entries live at their real
    // (resolved) paths; a path through a linked folder resolves to them.
    readonly dirLinks = new Map<string, string>()
    readonly unlinked: string[] = []
    readonly commands: string[] = []
    readonly streamsOpened: string[] = []
    readonly alivePids = new Set<number>()
    closed = 0
    dropped = false
    // Faults.
    readonly md5Override = new Map<string, string>()
    readonly md5Fail = new Set<string>()
    readonly streamFault = new Map<string, StreamFault>()
    readonly unlinkFail = new Set<string>()
    // Called after every lstat of a path (count = how many lstats of it so far).
    onLstat?: (path: string, count: number) => void
    // Called when a stream of a path has delivered all its bytes.
    onStreamEnd?: (path: string) => void
    private readonly lstatCount = new Map<string, number>()
    chunkSize = 4

    addFile(p: string, content: string | Buffer, mtimeSec = 1_700_000_000): this {
        this.files.set(p, { data: Buffer.isBuffer(content) ? content : Buffer.from(content), mtimeSec, type: "file" })
        return this
    }
    addSymlink(p: string): this { this.files.set(p, { data: Buffer.from("target"), mtimeSec: 1, type: "symlink" }); return this }
    addDir(p: string): this { this.files.set(p, { data: Buffer.alloc(0), mtimeSec: 1, type: "dir" }); return this }
    has(p: string): boolean { return this.files.has(p) }
    lstatsOf(p: string): number { return this.lstatCount.get(p) ?? 0 }

    private live(): void {
        if (this.dropped) throw new RemoteFailure("network", "connection lost")
    }

    // Follows every linked folder in p (like the kernel does for parents).
    resolve(p: string): string {
        let cur = path.posix.normalize(p)
        for (let hops = 0; hops < 20; hops++) {
            const link = [...this.dirLinks.keys()].find(l => cur === l || cur.startsWith(`${l}/`))
            if (!link) break
            cur = path.posix.normalize(this.dirLinks.get(link)! + cur.slice(link.length))
        }
        return cur
    }
    private entry(p: string): FakeEntry | undefined { return this.files.get(this.resolve(p)) }
    private existsResolved(r: string): boolean {
        return this.files.has(r) || [...this.files.keys()].some(k => k.startsWith(`${r}/`))
    }

    async realpath(p: string): Promise<string | null> {
        this.live()
        const r = this.resolve(p)
        return this.existsResolved(r) ? r : null
    }

    async lstat(p: string): Promise<RemoteStat | null> {
        this.live()
        const n = (this.lstatCount.get(p) ?? 0) + 1
        this.lstatCount.set(p, n)
        this.onLstat?.(p, n)
        // lstat does not follow the last component: a linked folder is a symlink.
        const parent = path.posix.dirname(path.posix.normalize(p))
        const last = `${this.resolve(parent)}/${path.posix.basename(p)}`.replace(/^\/\//, "/")
        if (this.dirLinks.has(last) || this.dirLinks.has(path.posix.normalize(p))) return { size: 6, mtimeSec: 1, isFile: false, isSymlink: true, isDir: false }
        const f = this.entry(p)
        if (!f) return null
        return { size: f.data.length, mtimeSec: f.mtimeSec, isFile: f.type === "file", isSymlink: f.type === "symlink", isDir: f.type === "dir" }
    }

    async readFile(p: string, maxBytes: number): Promise<Buffer> {
        this.live()
        const f = this.entry(p)
        if (!f) throw new RemoteFailure("report-missing", "The report file was not found on the server")
        if (f.data.length > maxBytes) throw new RemoteFailure("report-invalid", "The report file is too large")
        return f.data
    }

    async readSmallFile(p: string): Promise<string | null> {
        this.live()
        const f = this.entry(p)
        return f ? f.data.toString("utf8") : null
    }

    createReadStream(p: string): NodeJS.ReadableStream {
        this.live()
        this.streamsOpened.push(p)
        const f = this.entry(p)
        const fault = this.streamFault.get(p)
        const data = f ? f.data : Buffer.alloc(0)
        const chunks: Buffer[] = []
        for (let i = 0; i < data.length; i += this.chunkSize) chunks.push(data.subarray(i, i + this.chunkSize))
        if (fault === "short") chunks.pop()
        if (fault === "extra") chunks.push(Buffer.from("!"))
        let k = 0
        const server = this
        return new Readable({
            read() {
                if (!f) { this.destroy(Object.assign(new Error("No such file"), { code: 2 })); return }
                if (fault === "error" && k === 1) { this.destroy(new Error("connection reset while reading")); return }
                if (fault === "stall" && k === 1) return // never pushes again
                if (k < chunks.length) { this.push(chunks[k++]); return }
                server.onStreamEnd?.(p)
                this.push(null)
            },
        })
    }

    async exec(cmd: string, _timeoutMs: number): Promise<{ code: number; stdout: string }> {
        this.live()
        this.commands.push(cmd)
        if (cmd.startsWith("md5sum -- ")) {
            const p = shellUnquote(cmd.slice("md5sum -- ".length))
            if (this.md5Fail.has(p)) throw new RemoteFailure("timeout", "A server command timed out")
            const f = this.entry(p)
            if (!f || f.type !== "file") return { code: 1, stdout: "" }
            const sum = this.md5Override.get(p) ?? md5(f.data)
            // GNU md5sum escapes the name and prefixes the line with "\" for \ or newline.
            const escaped = /[\\\n]/.test(p)
            return { code: 0, stdout: `${escaped ? "\\" : ""}${sum}  ${escaped ? p.replace(/\\/g, "\\\\").replace(/\n/g, "\\n") : p}\n` }
        }
        const ps = /^ps -p (\d+) -o pid=$/.exec(cmd)
        if (ps) {
            const pid = Number(ps[1])
            return this.alivePids.has(pid) ? { code: 0, stdout: ` ${pid}\n` } : { code: 1, stdout: "" }
        }
        throw new Error(`fake server: unexpected command ${JSON.stringify(cmd)}`)
    }

    async unlink(p: string): Promise<void> {
        this.live()
        this.unlinked.push(p)
        if (this.unlinkFail.has(p)) throw new RemoteFailure("permission", "Permission denied on the server")
        this.files.delete(this.resolve(p))
    }

    close(): void { this.closed++ }
}
