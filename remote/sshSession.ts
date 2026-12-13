import fs from "fs";
import os from "os";
import path from "path";
import type { Client, ConnectConfig, SFTPWrapper, Stats } from "ssh2";
import type { RemoteConnection } from "../types/remote";
import { RemoteFailure } from "./errors";
import { checkHostKey, parseKnownHosts, serverHostKeyAlgorithms } from "./knownHosts";
import type { HostKeyVerdict } from "./knownHosts";
import { mapSshError } from "./sshErrors";

export { mapSshError } from "./sshErrors";

// ssh2 is loaded on first use, so importing this file (for its types or
// mapSshError) never pulls the library in.
const ssh2 = (): typeof import("ssh2") => require("ssh2");

// The one file that imports ssh2. Everything else talks to RemoteSession,
// so the planner/runner can be driven with a fake in tests.

export interface RemoteStat { size: number; mtimeSec: number; isFile: boolean; isSymlink: boolean; isDir: boolean }

export interface RemoteSession {
    lstat(p: string): Promise<RemoteStat | null>; // null on ENOENT
    readFile(p: string, maxBytes: number): Promise<Buffer>;
    readSmallFile(p: string): Promise<string | null>; // null on ENOENT
    createReadStream(p: string): NodeJS.ReadableStream;
    exec(cmd: string, timeoutMs: number): Promise<{ code: number; stdout: string }>;
    unlink(p: string): Promise<void>;
    // The absolute path with every link resolved; null when it does not exist.
    realpath(p: string): Promise<string | null>;
    close(): void;
}

export type SessionFactory = (req: RemoteConnection) => Promise<RemoteSession>;

const SFTP_NO_SUCH_FILE = 2;
const SFTP_PERMISSION_DENIED = 3;
const KEY_NAMES = ["id_ed25519", "id_ecdsa", "id_rsa"];
const WIN_AGENT_PIPE = "\\\\.\\pipe\\openssh-ssh-agent";
const SMALL_FILE_MAX = 64 * 1024;

export interface SshDeps {
    homedir: () => string;
    env: NodeJS.ProcessEnv;
    platform: string;
    readFile: (p: string) => Buffer | null; // null when missing/unreadable
    exists: (p: string) => boolean;
    createClient: () => Client;
}

export const defaultSshDeps = (): SshDeps => ({
    homedir: os.homedir,
    env: process.env,
    platform: process.platform,
    readFile: (p) => { try { return fs.readFileSync(p); } catch { return null; } },
    exists: fs.existsSync,
    createClient: () => new (ssh2().Client)(),
});

interface AuthSetup { privateKey?: Buffer; agent?: string; keyPaths: string[] }

// Key from ~/.ssh (ed25519, ecdsa, rsa), or an ssh-agent. Never a password.
export const loadAuth = (deps: SshDeps): AuthSetup => {
    const agent = deps.env.SSH_AUTH_SOCK || (deps.platform === "win32" && deps.exists(WIN_AGENT_PIPE) ? WIN_AGENT_PIPE : undefined);
    const tried = KEY_NAMES.map(n => path.join(deps.homedir(), ".ssh", n));
    let encrypted: string | null = null;
    for (const keyPath of tried) {
        const buf = deps.readFile(keyPath);
        if (!buf) continue;
        const parsed = ssh2().utils.parseKey(buf);
        if (!(parsed instanceof Error)) return { privateKey: buf, agent, keyPaths: [keyPath] };
        if (/passphrase/i.test(parsed.message)) encrypted = encrypted ?? keyPath;
    }
    if (agent) return { agent, keyPaths: [] };
    if (encrypted) {
        throw new RemoteFailure("key-encrypted",
            `The key ${encrypted} needs a passphrase: add it to ssh-agent (ssh-add) and retry. Passwords and passphrases are never asked or stored.`);
    }
    throw new RemoteFailure("key-not-found", `No SSH key found. Looked for: ${tried.join(", ")}`);
};

const readKnownHosts = (deps: SshDeps): string => {
    const buf = deps.readFile(path.join(deps.homedir(), ".ssh", "known_hosts"));
    return buf ? buf.toString("utf8") : "";
};

const isNoSuchFile = (err: unknown): boolean => (err as { code?: unknown } | null)?.code === SFTP_NO_SUCH_FILE;

const toStat = (s: Stats): RemoteStat => ({
    size: s.size, mtimeSec: s.mtime, isFile: s.isFile(), isSymlink: s.isSymbolicLink(), isDir: s.isDirectory(),
});

const readAll = (stream: NodeJS.ReadableStream, maxBytes: number, tooBig: () => Error): Promise<Buffer> =>
    new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        stream.on("data", (c: Buffer) => {
            total += c.length;
            if (total > maxBytes) { (stream as unknown as { destroy(): void }).destroy(); reject(tooBig()); return; }
            chunks.push(c);
        });
        stream.on("error", reject);
        stream.on("end", () => resolve(Buffer.concat(chunks)));
    });

const wrap = (err: unknown): RemoteFailure => {
    if (err instanceof RemoteFailure) return err;
    const code = (err as { code?: unknown } | null)?.code === SFTP_PERMISSION_DENIED ? "permission" : "internal";
    return new RemoteFailure(code, (err as Error)?.message ?? String(err));
};

class SshSession implements RemoteSession {
    private dead = false;

    constructor(private readonly conn: Client, private readonly sftp: SFTPWrapper) {}

    // After the connection dropped every call fails fast instead of waiting for a callback that never comes.
    markDead(): void { this.dead = true; }

    private alive(): void {
        if (this.dead) throw new RemoteFailure("network", "The connection to the server was lost");
    }

    realpath(p: string): Promise<string | null> {
        return new Promise((resolve, reject) => {
            try { this.alive(); } catch (e) { return reject(e); }
            this.sftp.realpath(p, (err, abs) => {
                if (!err) return resolve(abs);
                return isNoSuchFile(err) ? resolve(null) : reject(wrap(err));
            });
        });
    }

    lstat(p: string): Promise<RemoteStat | null> {
        return new Promise((resolve, reject) => {
            try { this.alive(); } catch (e) { return reject(e); }
            this.sftp.lstat(p, (err, stats) => {
                if (!err) return resolve(toStat(stats));
                return isNoSuchFile(err) ? resolve(null) : reject(wrap(err));
            });
        });
    }

    async readFile(p: string, maxBytes: number): Promise<Buffer> {
        const tooBig = () => new RemoteFailure("report-invalid", "The report file is too large");
        try { return await readAll(this.createReadStream(p), maxBytes, tooBig); } catch (err) {
            throw isNoSuchFile(err) ? new RemoteFailure("report-missing", "The report file was not found on the server") : wrap(err);
        }
    }

    async readSmallFile(p: string): Promise<string | null> {
        try {
            return (await readAll(this.createReadStream(p), SMALL_FILE_MAX, () => new Error("file too large"))).toString("utf8");
        } catch (err) {
            if (isNoSuchFile(err)) return null;
            throw wrap(err);
        }
    }

    createReadStream(p: string): NodeJS.ReadableStream {
        this.alive();
        return this.sftp.createReadStream(p);
    }

    exec(cmd: string, timeoutMs: number): Promise<{ code: number; stdout: string }> {
        return new Promise((resolve, reject) => {
            try { this.alive(); } catch (e) { return reject(e); }
            this.conn.exec(cmd, (err, stream) => {
                if (err) return reject(wrap(err));
                let stdout = "";
                const timer = setTimeout(() => { stream.close(); reject(new RemoteFailure("timeout", "A server command timed out")); }, timeoutMs);
                stream.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
                stream.stderr.resume();
                stream.on("close", (code: number | null) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout }); });
                stream.on("error", (e: Error) => { clearTimeout(timer); reject(wrap(e)); });
            });
        });
    }

    unlink(p: string): Promise<void> {
        return new Promise((resolve, reject) => {
            try { this.alive(); } catch (e) { return reject(e); }
            this.sftp.unlink(p, (err) => (err ? reject(wrap(err)) : resolve()));
        });
    }

    close(): void {
        const conn = this.conn;
        try { conn.end(); } catch { /* already closed */ }
        setTimeout(() => { try { conn.destroy(); } catch { /* gone */ } }, 2000).unref();
    }
}

const openSftp = (conn: Client): Promise<SFTPWrapper> =>
    new Promise((resolve, reject) => conn.sftp((err, sftp) => (err ? reject(err) : resolve(sftp))));

export const connect = async (req: RemoteConnection, deps: SshDeps = defaultSshDeps()): Promise<RemoteSession> => {
    const port = req.port ?? 22;
    const auth = loadAuth(deps);
    const entries = parseKnownHosts(readKnownHosts(deps));
    const known = checkHostKey(entries, req.host, port, Buffer.alloc(0)).knownTypes;
    let verdict: HostKeyVerdict | null = null;
    const conn = deps.createClient();
    const config: ConnectConfig = {
        host: req.host, port, username: req.username,
        privateKey: auth.privateKey, agent: auth.agent,
        tryKeyboard: false, readyTimeout: 20000, keepaliveInterval: 15000, keepaliveCountMax: 4,
        hostVerifier: (key: Buffer) => { verdict = checkHostKey(entries, req.host, port, key); return verdict.status === "match"; },
    };
    if (known.length > 0) config.algorithms = { serverHostKey: serverHostKeyAlgorithms(known) as never };
    try {
        await new Promise<void>((resolve, reject) => {
            conn.once("ready", () => resolve());
            conn.once("error", reject);
            conn.connect(config);
        });
        const session = new SshSession(conn, await openSftp(conn));
        // After "ready" an error must never be uncaught in the main process: calls in flight fail through their own callbacks.
        conn.on("error", () => session.markDead());
        conn.on("close", () => session.markDead());
        return session;
    } catch (err) {
        try { conn.end(); } catch { /* not connected */ }
        const mapped = mapSshError(err, verdict, { host: req.host, port, username: req.username, keyPath: auth.keyPaths[0] });
        throw new RemoteFailure(mapped.code, mapped.message);
    }
};
