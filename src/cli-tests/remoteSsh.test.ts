/**
 * @jest-environment node
 */
// remote/knownHosts.ts, remote/sshErrors.ts and remote/sshSession.ts: the
// host key must be on file in ~/.ssh/known_hosts (hashed entries included),
// an unknown or changed key is refused with a clear message, auth is a key
// from ~/.ssh or an agent - never a password. ssh2 is mocked: no network.
import crypto from "crypto"
import { EventEmitter } from "events"
import path from "path"
import { Readable } from "stream"

jest.mock("ssh2", () => ({ Client: jest.fn(), utils: { parseKey: jest.fn() } }))
// eslint-disable-next-line import/first
import { utils } from "ssh2"
import {
    checkHostKey, entryMatchesHost, hostLabel, keyTypeOfBlob, parseKnownHosts, serverHostKeyAlgorithms,
} from "../../remote/knownHosts"
import { mapSshError } from "../../remote/sshErrors"
import { connect, loadAuth, SshDeps } from "../../remote/sshSession"
import { RemoteFailure } from "../../remote/errors"

const sshString = (s: string | Buffer): Buffer => {
    const b = Buffer.isBuffer(s) ? s : Buffer.from(s, "latin1")
    const len = Buffer.alloc(4)
    len.writeUInt32BE(b.length)
    return Buffer.concat([len, b])
}
const blob = (type: string, seed: string): Buffer => Buffer.concat([sshString(type), sshString(crypto.createHash("sha256").update(seed).digest())])
const b64 = (b: Buffer) => b.toString("base64")
const hashed = (label: string, salt = crypto.randomBytes(20)) =>
    `|1|${b64(salt)}|${b64(crypto.createHmac("sha1", salt).update(label).digest())}`

const ED = blob("ssh-ed25519", "server-ed")
const ED_OTHER = blob("ssh-ed25519", "attacker-ed")
const RSA = blob("ssh-rsa", "server-rsa")
const line = (hosts: string, key: Buffer, marker = "") => `${marker ? marker + " " : ""}${hosts} ${keyTypeOfBlob(key)} ${b64(key)}`

describe("keyTypeOfBlob / hostLabel", () => {
    it("reads the type from the SSH wire string", () => {
        expect(keyTypeOfBlob(ED)).toBe("ssh-ed25519")
        expect(keyTypeOfBlob(RSA)).toBe("ssh-rsa")
    })
    it.each([Buffer.alloc(0), Buffer.from([0, 0]), Buffer.from([0, 0, 0, 0]), Buffer.from([0, 0, 0, 50, 65])])("is null for a malformed blob %#", (b) => {
        expect(keyTypeOfBlob(b)).toBeNull()
    })
    it("names port 22 bare and others as [host]:port, like OpenSSH", () => {
        expect(hostLabel("192.168.1.21", 22)).toBe("192.168.1.21")
        expect(hostLabel("nas", 2222)).toBe("[nas]:2222")
    })
})

describe("parseKnownHosts", () => {
    it("skips comments, blank and broken lines; reads markers", () => {
        const text = [
            "# comment", "", "   ", line("nas", ED), "nas ssh-ed25519", "nas ssh-ed25519 ====",
            line("old", RSA, "@revoked"), line("*.corp", ED, "@cert-authority"), "\r",
        ].join("\r\n")
        const entries = parseKnownHosts(text)
        expect(entries.map(e => [e.marker, e.hosts, e.keyType])).toEqual([
            [null, "nas", "ssh-ed25519"], ["revoked", "old", "ssh-rsa"], ["cert-authority", "*.corp", "ssh-ed25519"],
        ])
        expect(entries[0].key.equals(ED)).toBe(true)
    })
})

describe("entryMatchesHost", () => {
    const e = (hosts: string) => parseKnownHosts(line(hosts, ED))[0]
    it("plain names, comma lists and IPs", () => {
        expect(entryMatchesHost(e("nas,192.168.1.21"), "192.168.1.21", 22)).toBe(true)
        expect(entryMatchesHost(e("nas,192.168.1.21"), "nas", 22)).toBe(true)
        expect(entryMatchesHost(e("nas"), "nas2", 22)).toBe(false)
        expect(entryMatchesHost(e("192.168.1.2"), "192.168.1.21", 22)).toBe(false)
    })
    it("a dot is literal, not a regex wildcard", () => {
        expect(entryMatchesHost(e("192.168.1.21"), "192x168x1x21", 22)).toBe(false)
    })
    it("non-default ports must be written [host]:port", () => {
        expect(entryMatchesHost(e("[nas]:2222"), "nas", 2222)).toBe(true)
        expect(entryMatchesHost(e("[nas]:2222"), "nas", 22)).toBe(false)
        expect(entryMatchesHost(e("nas"), "nas", 2222)).toBe(false)
    })
    it("* and ? wildcards; !negation wins over a positive match", () => {
        expect(entryMatchesHost(e("*.local"), "nas.local", 22)).toBe(true)
        expect(entryMatchesHost(e("nas?"), "nas1", 22)).toBe(true)
        expect(entryMatchesHost(e("nas?"), "nas12", 22)).toBe(false)
        expect(entryMatchesHost(e("192.168.1.*,!192.168.1.21"), "192.168.1.21", 22)).toBe(false)
        expect(entryMatchesHost(e("192.168.1.*,!192.168.1.21"), "192.168.1.22", 22)).toBe(true)
        expect(entryMatchesHost(e("!nas"), "other", 22)).toBe(false)
    })
    it("hashed |1|salt|hash entries, for port 22 and [host]:port", () => {
        expect(entryMatchesHost(e(hashed("192.168.1.21")), "192.168.1.21", 22)).toBe(true)
        expect(entryMatchesHost(e(hashed("[nas]:2222")), "nas", 2222)).toBe(true)
        expect(entryMatchesHost(e(hashed("192.168.1.21")), "192.168.1.22", 22)).toBe(false)
        expect(entryMatchesHost(e(hashed("nas")), "nas", 2222)).toBe(false)
    })
    it("a hashed entry matches the host name in any case (OpenSSH hashes it lowercased)", () => {
        expect(entryMatchesHost(e(hashed("nas.local")), "NAS.Local", 22)).toBe(true)
        expect(entryMatchesHost(e(hashed("[nas]:2222")), "NAS", 2222)).toBe(true)
    })
    it("a hashed entry with another salt, version or a truncated hash does not match", () => {
        const good = hashed("nas")
        const [, , salt, hash] = good.split("|")
        expect(entryMatchesHost(e(`|1|${b64(crypto.randomBytes(20))}|${hash}`), "nas", 22)).toBe(false)
        expect(entryMatchesHost(e(`|2|${salt}|${hash}`), "nas", 22)).toBe(false)
        expect(entryMatchesHost(e(`|1|${salt}|${b64(Buffer.from(hash, "base64").subarray(0, 10))}`), "nas", 22)).toBe(false)
        expect(entryMatchesHost(e("|1|"), "nas", 22)).toBe(false)
    })
})

describe("checkHostKey", () => {
    const entries = (...lines: string[]) => parseKnownHosts(lines.join("\n"))

    it("match: same type and identical key bytes", () => {
        expect(checkHostKey(entries(line("nas", ED)), "nas", 22, ED)).toEqual({ status: "match", knownTypes: ["ssh-ed25519"] })
        expect(checkHostKey(entries(line(hashed("192.168.1.21"), ED)), "192.168.1.21", 22, ED).status).toBe("match")
    })
    it("unknown: no entry for the host (other hosts, other port)", () => {
        expect(checkHostKey(entries(line("other", ED)), "nas", 22, ED)).toEqual({ status: "unknown", knownTypes: [] })
        expect(checkHostKey(entries(line("nas", ED)), "nas", 2222, ED).status).toBe("unknown")
        expect(checkHostKey([], "nas", 22, ED).status).toBe("unknown")
    })
    it("changed: the host is on file but with another key", () => {
        expect(checkHostKey(entries(line("nas", ED)), "nas", 22, ED_OTHER).status).toBe("changed")
        // Same bytes declared under another type do not count.
        const mislabeled = `nas ssh-rsa ${b64(ED)}`
        expect(checkHostKey(entries(mislabeled), "nas", 22, ED).status).toBe("changed")
    })
    it("any matching entry with the key is enough (several key types on file)", () => {
        const v = checkHostKey(entries(line("nas", RSA), line("nas", ED)), "nas", 22, ED)
        expect(v.status).toBe("match")
        expect(v.knownTypes.sort()).toEqual(["ssh-ed25519", "ssh-rsa"])
    })
    it("@revoked wins even when a normal line has the same key", () => {
        expect(checkHostKey(entries(line("nas", ED), line("nas", ED, "@revoked")), "nas", 22, ED).status).toBe("revoked")
        // A revoked OTHER key does not affect this one.
        expect(checkHostKey(entries(line("nas", ED), line("nas", ED_OTHER, "@revoked")), "nas", 22, ED).status).toBe("match")
    })
    it("@cert-authority lines are ignored (no certificates here)", () => {
        expect(checkHostKey(entries(line("nas", ED, "@cert-authority")), "nas", 22, ED).status).toBe("unknown")
    })
})

describe("serverHostKeyAlgorithms", () => {
    it("offers only the key types on file; rsa as its SHA-2 signature algorithms first", () => {
        expect(serverHostKeyAlgorithms(["ssh-ed25519"])).toEqual(["ssh-ed25519"])
        expect(serverHostKeyAlgorithms(["ecdsa-sha2-nistp256", "ssh-rsa"])).toEqual(["ecdsa-sha2-nistp256", "rsa-sha2-512", "rsa-sha2-256", "ssh-rsa"])
        expect(serverHostKeyAlgorithms(["ssh-rsa", "ssh-rsa"])).toEqual(["rsa-sha2-512", "rsa-sha2-256", "ssh-rsa"])
        expect(serverHostKeyAlgorithms([])).toEqual([])
    })
})

describe("mapSshError", () => {
    const ctx = { host: "nas", port: 22, username: "maloi", keyPath: "/home/me/.ssh/id_ed25519" }
    const map = (err: unknown, verdict: Parameters<typeof mapSshError>[1] = null) => mapSshError(err, verdict, ctx)

    it("the host-key verdict explains a failed handshake (not ssh2's generic text)", () => {
        const denied = new Error("Handshake failed: host denied")
        const unknown = map(denied, { status: "unknown", knownTypes: [] })
        expect(unknown.code).toBe("host-unknown")
        expect(unknown.message).toContain("ssh maloi@nas")
        expect(map(denied, { status: "changed", knownTypes: ["ssh-ed25519"] })).toMatchObject({ code: "host-changed", message: expect.stringMatching(/HOST KEY CHANGED/) })
        expect(map(denied, { status: "revoked", knownTypes: [] }).code).toBe("host-changed")
    })
    it.each([
        [{ code: "ECONNREFUSED", message: "connect ECONNREFUSED" }, "network"],
        [{ code: "EHOSTUNREACH", message: "x" }, "network"],
        [{ code: "ENOTFOUND", message: "getaddrinfo ENOTFOUND nas" }, "network"],
        [{ code: "EAI_AGAIN", message: "x" }, "network"],
        [{ code: "ETIMEDOUT", message: "x" }, "timeout"],
        [{ message: "Timed out while waiting for handshake" }, "timeout"],
        [{ message: "All configured authentication methods failed" }, "auth-failed"],
        [{ code: 3, message: "Permission denied" }, "permission"],
        [{ message: "(SSH) Channel open failure: open failed" }, "sftp-unavailable"],
        [{ message: "something odd" }, "internal"],
    ])("%p -> %p", (err, code) => {
        expect(map(Object.assign(new Error(err.message), err)).code).toBe(code)
    })
    it("auth failure names the key that was refused and user@host only", () => {
        const e = map(new Error("All configured authentication methods failed"), { status: "match", knownTypes: [] })
        expect(e.message).toBe("key /home/me/.ssh/id_ed25519 not accepted for maloi@nas")
    })
    it("without a key path (agent auth) it says so", () => {
        expect(mapSshError(new Error("All configured authentication methods failed"), null, { host: "nas", port: 22, username: "maloi" }).message)
            .toBe("the available key or agent not accepted for maloi@nas")
    })
    it("passes a RemoteFailure's code and message through", () => {
        expect(map(new RemoteFailure("key-not-found", "x"))).toEqual({ code: "key-not-found", message: "x" })
    })
})

// ---- sshSession with a fake ssh2 Client ------------------------------------

const parseKey = utils.parseKey as unknown as jest.Mock
const HOME = path.join("C:", "home", "me")
const sshPath = (name: string) => path.join(HOME, ".ssh", name)

class FakeSftp {
    files = new Map<string, { data: Buffer; mode: "file" | "symlink" | "dir"; mtime: number }>()
    unlinked: string[] = []
    lstat(p: string, cb: (err: any, st?: any) => void) {
        const f = this.files.get(p)
        if (!f) return cb(Object.assign(new Error("No such file"), { code: 2 }))
        if (p.includes("denied")) return cb(Object.assign(new Error("Permission denied"), { code: 3 }))
        cb(null, { size: f.data.length, mtime: f.mtime, isFile: () => f.mode === "file", isSymbolicLink: () => f.mode === "symlink", isDirectory: () => f.mode === "dir" })
    }
    createReadStream(p: string) {
        const f = this.files.get(p)
        if (!f) {
            const r = new Readable({ read() { this.destroy(Object.assign(new Error("No such file"), { code: 2 })) } })
            return r
        }
        return Readable.from([f.data])
    }
    unlink(p: string, cb: (err?: any) => void) { this.unlinked.push(p); this.files.delete(p); cb() }
}

class FakeClient extends EventEmitter {
    config: any
    ended = false
    destroyed = false
    sftpImpl = new FakeSftp()
    execs: string[] = []
    constructor(private readonly serverKey: Buffer, private readonly afterVerify: (accepted: boolean, c: FakeClient) => void) { super() }
    connect(config: any) {
        this.config = config
        setImmediate(() => this.afterVerify(config.hostVerifier(this.serverKey), this))
    }
    sftp(cb: (err: any, s?: any) => void) { cb(null, this.sftpImpl) }
    exec(cmd: string, cb: (err: any, stream?: any) => void) {
        this.execs.push(cmd)
        const stream: any = new EventEmitter()
        stream.stderr = new EventEmitter()
        stream.stderr.resume = () => undefined
        stream.close = () => undefined
        cb(null, stream)
        if (cmd.startsWith("sleep")) return
        setImmediate(() => { stream.emit("data", Buffer.from("out\n")); stream.emit("close", cmd.startsWith("false") ? 1 : 0) })
    }
    end() { this.ended = true }
    destroy() { this.destroyed = true }
}

// The real ssh2 refuses the handshake when hostVerifier returns false.
const handshake = (accepted: boolean, c: FakeClient) => (accepted ? c.emit("ready") : c.emit("error", new Error("Handshake failed: host denied (verification failed)")))

const makeDeps = (o: {
    keys?: Record<string, string>, knownHosts?: string | null, env?: Record<string, string>, platform?: string,
    pipe?: boolean, client?: () => FakeClient,
} = {}): SshDeps & { clients: FakeClient[] } => {
    const files = new Map<string, Buffer>()
    for (const [name, content] of Object.entries(o.keys ?? { id_ed25519: "ED-KEY" })) files.set(sshPath(name), Buffer.from(content))
    if (o.knownHosts !== null) files.set(sshPath("known_hosts"), Buffer.from(o.knownHosts ?? line("nas", ED)))
    const clients: FakeClient[] = []
    return {
        clients,
        homedir: () => HOME,
        env: (o.env ?? {}) as unknown as NodeJS.ProcessEnv,
        platform: o.platform ?? "linux",
        readFile: (p: string) => files.get(p) ?? null,
        exists: (p: string) => !!o.pipe && p === "\\\\.\\pipe\\openssh-ssh-agent",
        createClient: () => { const c = o.client ? o.client() : new FakeClient(ED, handshake); clients.push(c); return c as any },
    }
}

const req = { algorithm: "pixel" as const, username: "maloi", host: "nas", reportPath: "/srv/r.json", maxGroups: 1, destFolder: "C:\\d" }

beforeEach(() => {
    parseKey.mockReset()
    parseKey.mockImplementation((b: Buffer) => (b.toString().startsWith("ENC") ? new Error("Encrypted private OpenSSH key detected, but no passphrase given") : { type: "ok" }))
})

describe("loadAuth", () => {
    it("takes the first usable key in the order id_ed25519, id_ecdsa, id_rsa", () => {
        expect(loadAuth(makeDeps({ keys: { id_rsa: "R", id_ecdsa: "E", id_ed25519: "D" } }))).toMatchObject({ privateKey: Buffer.from("D"), keyPaths: [sshPath("id_ed25519")] })
        expect(loadAuth(makeDeps({ keys: { id_rsa: "R", id_ecdsa: "E" } }))).toMatchObject({ privateKey: Buffer.from("E"), keyPaths: [sshPath("id_ecdsa")] })
        expect(loadAuth(makeDeps({ keys: { id_rsa: "R" } }))).toMatchObject({ privateKey: Buffer.from("R") })
    })
    it("skips an encrypted key for the next usable one", () => {
        expect(loadAuth(makeDeps({ keys: { id_ed25519: "ENC", id_rsa: "R" } }))).toMatchObject({ privateKey: Buffer.from("R") })
    })
    it("an encrypted key and no agent: key-encrypted, telling to use ssh-add (no passphrase prompt)", () => {
        expect(() => loadAuth(makeDeps({ keys: { id_ed25519: "ENC" } }))).toThrow(expect.objectContaining({ code: "key-encrypted", message: expect.stringMatching(/ssh-add/) }))
    })
    it("an encrypted key with an agent: the agent is used", () => {
        expect(loadAuth(makeDeps({ keys: { id_ed25519: "ENC" }, env: { SSH_AUTH_SOCK: "/tmp/agent.sock" } }))).toEqual({ agent: "/tmp/agent.sock", keyPaths: [] })
    })
    it("the Windows OpenSSH agent pipe counts as an agent when it exists", () => {
        expect(loadAuth(makeDeps({ keys: {}, platform: "win32", pipe: true }))).toEqual({ agent: "\\\\.\\pipe\\openssh-ssh-agent", keyPaths: [] })
    })
    it("no key and no agent: key-not-found listing the paths tried", () => {
        expect(() => loadAuth(makeDeps({ keys: {} }))).toThrow(expect.objectContaining({
            code: "key-not-found", message: expect.stringContaining(sshPath("id_ecdsa")),
        }))
    })
})

describe("connect", () => {
    it("verifies the host key and never sends a password or keyboard-interactive auth", async () => {
        const deps = makeDeps()
        const session = await connect(req, deps)
        const config = deps.clients[0].config
        expect(config).toMatchObject({ host: "nas", port: 22, username: "maloi", privateKey: Buffer.from("ED-KEY"), tryKeyboard: false })
        expect(config).not.toHaveProperty("password")
        expect(config).not.toHaveProperty("passphrase")
        expect(config.algorithms.serverHostKey).toEqual(["ssh-ed25519"])
        session.close()
        expect(deps.clients[0].ended).toBe(true)
    })
    it("accepts a hashed known_hosts entry and a custom port", async () => {
        const deps = makeDeps({ knownHosts: line(hashed("[nas]:2222"), ED) })
        await expect(connect({ ...req, port: 2222 }, deps)).resolves.toBeDefined()
        expect(deps.clients[0].config.port).toBe(2222)
    })
    it("an unknown host is refused with the ssh user@host hint, not ssh2's text", async () => {
        const deps = makeDeps({ knownHosts: line("other", ED) })
        await expect(connect(req, deps)).rejects.toMatchObject({ code: "host-unknown", message: expect.stringContaining("ssh maloi@nas") })
        expect(deps.clients[0].config.algorithms).toBeUndefined()
        expect(deps.clients[0].ended).toBe(true)
    })
    it("a missing known_hosts file means unknown", async () => {
        await expect(connect(req, makeDeps({ knownHosts: null }))).rejects.toMatchObject({ code: "host-unknown" })
    })
    it("a changed key is refused as host-changed (possible man-in-the-middle)", async () => {
        const deps = makeDeps({ client: () => new FakeClient(ED_OTHER, handshake) })
        await expect(connect(req, deps)).rejects.toMatchObject({ code: "host-changed" })
    })
    it("the verifier itself says false for a wrong key, even if a broken client went on", async () => {
        let said: boolean | undefined
        const deps = makeDeps({ client: () => new FakeClient(ED_OTHER, (accepted, c) => { said = accepted; c.emit("ready") }) })
        await connect(req, deps).catch(() => undefined)
        expect(said).toBe(false)
    })
    it("network errors keep their meaning", async () => {
        const deps = makeDeps({ client: () => new FakeClient(ED, (_a, c) => c.emit("error", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))) })
        await expect(connect(req, deps)).rejects.toMatchObject({ code: "network" })
    })
    it("missing keys fail before any connection is attempted", async () => {
        const deps = makeDeps({ keys: {} })
        await expect(connect(req, deps)).rejects.toMatchObject({ code: "key-not-found" })
        expect(deps.clients).toHaveLength(0)
    })
})

describe("the session over SFTP", () => {
    const open = async () => {
        const deps = makeDeps()
        const session = await connect(req, deps)
        return { session, client: deps.clients[0] }
    }
    it("lstat maps stats, ENOENT to null, permission errors to RemoteFailure", async () => {
        const { session, client } = await open()
        client.sftpImpl.files.set("/srv/a.jpg", { data: Buffer.from("abc"), mode: "file", mtime: 1700000000 })
        client.sftpImpl.files.set("/srv/link", { data: Buffer.alloc(0), mode: "symlink", mtime: 1 })
        client.sftpImpl.files.set("/srv/denied", { data: Buffer.alloc(0), mode: "file", mtime: 1 })
        expect(await session.lstat("/srv/a.jpg")).toEqual({ size: 3, mtimeSec: 1700000000, isFile: true, isSymlink: false, isDir: false })
        expect(await session.lstat("/srv/link")).toMatchObject({ isFile: false, isSymlink: true })
        expect(await session.lstat("/srv/none")).toBeNull()
        await expect(session.lstat("/srv/denied")).rejects.toMatchObject({ code: "permission" })
    })
    it("readFile reads the report, refuses a too-big one, maps a missing one", async () => {
        const { session, client } = await open()
        client.sftpImpl.files.set("/srv/r.json", { data: Buffer.from("{}"), mode: "file", mtime: 1 })
        expect((await session.readFile("/srv/r.json", 10)).toString()).toBe("{}")
        await expect(session.readFile("/srv/r.json", 1)).rejects.toMatchObject({ code: "report-invalid" })
        await expect(session.readFile("/srv/missing.json", 10)).rejects.toMatchObject({ code: "report-missing" })
        expect(await session.readSmallFile("/srv/missing.lock")).toBeNull()
    })
    it("exec returns exit code and stdout, and times out", async () => {
        const { session, client } = await open()
        expect(await session.exec("md5sum -- '/srv/a'", 1000)).toEqual({ code: 0, stdout: "out\n" })
        expect(await session.exec("false", 1000)).toEqual({ code: 1, stdout: "out\n" })
        await expect(session.exec("sleep 99", 20)).rejects.toMatchObject({ code: "timeout" })
        expect(client.execs).toEqual(["md5sum -- '/srv/a'", "false", "sleep 99"])
    })
    it("an error or close after login is never uncaught, and later calls fail as network", async () => {
        const { session, client } = await open()
        client.sftpImpl.files.set("/srv/a.jpg", { data: Buffer.from("x"), mode: "file", mtime: 1 })
        expect(() => client.emit("error", new Error("read ECONNRESET"))).not.toThrow()
        expect(() => client.emit("error", new Error("second error"))).not.toThrow()
        await expect(session.lstat("/srv/a.jpg")).rejects.toMatchObject({ code: "network" })
        await expect(session.unlink("/srv/a.jpg")).rejects.toMatchObject({ code: "network" })
        expect(client.sftpImpl.unlinked).toEqual([])
        const other = await open()
        other.client.emit("close")
        await expect(other.session.exec("md5sum -- '/srv/a'", 1000)).rejects.toMatchObject({ code: "network" })
    })
    it("unlink goes through SFTP, never a shell", async () => {
        const { session, client } = await open()
        client.sftpImpl.files.set("/srv/a.jpg", { data: Buffer.from("x"), mode: "file", mtime: 1 })
        await session.unlink("/srv/a.jpg")
        expect(client.sftpImpl.unlinked).toEqual(["/srv/a.jpg"])
        expect(client.execs).toEqual([])
    })
})
