import crypto from "crypto";
import path from "path";
import type { Writable } from "stream";
import type { CancelToken } from "./cancel";
import { RemoteFailure, RemoteSkipError } from "./errors";
import { md5sumCommand, parseMd5sum } from "./shellQuote";
import type { RemoteSession } from "./sshSession";

// Streaming downloads. A media file is only ever written as "<name>.part"
// and renamed once it is verified: same size, and an MD5 of the local bytes
// equal to an md5sum the server computed for that very file.

export const STALL_MS = 60000;
const MD5_MIN_TIMEOUT_MS = 60000;
const MD5_ASSUMED_BYTES_PER_SEC = 5 * 1024 * 1024;

// The local file system as the transfer needs it (real one: realDeps.ts).
export interface TransferFs {
    mkdirp(dir: string): void;
    createWriteStream(p: string): Writable;
    statSize(p: string): number | null; // null when missing
    statMtimeMs(p: string): number | null; // null when missing
    rename(from: string, to: string): void; // replaces an existing target
    unlink(p: string): void; // a missing file is not an error
    utimes(p: string, mtimeSec: number): void;
    fsync(p: string): void;
    // MD5 of the file as it is on disk (read back, not what was received).
    md5File(p: string): Promise<string>;
}

declare const verifiedBrand: unique symbol;

// A copy that passed every check; the only thing the deleter accepts.
export interface VerifiedFile {
    readonly [verifiedBrand]: true;
    readonly serverPath: string;
    readonly relPath: string;
    readonly memberIds: readonly string[];
    readonly size: number;
    readonly mtimeSec: number;
    readonly md5: string;
    readonly localPath: string;
    readonly localMtimeMs: number;
    readonly contentMd5: string | null;
    readonly kind: string;
    readonly mime: string;
    readonly hasAudio: boolean;
}

export type VerifiedFields = Omit<VerifiedFile, typeof verifiedBrand>;

// Called only after the verification below (and by tests building fixtures).
export const markVerified = (v: VerifiedFields): VerifiedFile => v as VerifiedFile;

export interface DownloadJob {
    serverPath: string;
    localFinal: string;
    size: number;
    mtimeSec: number;
    // Carried through to the VerifiedFile for the database import.
    relPath?: string;
    memberIds?: string[];
    contentMd5?: string | null;
    kind?: string;
    mime?: string;
    hasAudio?: boolean;
}

export interface TransferOptions { signal: CancelToken; stallMs: number }

const partPathOf = (final: string): string => `${final}.part`;

const removeQuietly = (f: TransferFs, p: string): void => {
    try { f.unlink(p); } catch { /* not there */ }
};

// Pipes src into dst, hashing and counting on the way; destroys both on a
// stall, a hard cancel or any error. Memory stays at one chunk.
const pump = (
    src: NodeJS.ReadableStream, dst: Writable, hash: crypto.Hash | null,
    onBytes: (n: number) => void, signal: CancelToken, stallMs: number,
): Promise<number> =>
    new Promise((resolve, reject) => {
        let bytes = 0;
        let settled = false;
        let timer: NodeJS.Timeout | undefined;
        let unhook: () => void = () => undefined;
        const s = src as unknown as { destroy(): void; pause(): void; resume(): void };
        const finish = (err: Error | null): void => {
            if (settled) return;
            settled = true;
            if (timer) clearTimeout(timer);
            unhook();
            if (err) { s.destroy(); dst.destroy(); reject(err); } else resolve(bytes);
        };
        const arm = (): void => {
            if (timer) clearTimeout(timer);
            timer = setTimeout(() => finish(new RemoteSkipError("timeout", "No data received for a minute")), stallMs);
        };
        unhook = signal.onHard(() => finish(new RemoteSkipError("download-failed", "Cancelled")));
        arm();
        src.on("data", (chunk: Buffer) => {
            arm();
            bytes += chunk.length;
            hash?.update(chunk);
            onBytes(chunk.length);
            if (!dst.write(chunk)) { s.pause(); dst.once("drain", () => s.resume()); }
        });
        src.on("error", (e: Error) => finish(e));
        dst.on("error", (e: Error) => finish(new RemoteSkipError("write-failed", e.message)));
        src.on("end", () => dst.end((err?: Error | null) => finish(err ? new RemoteSkipError("write-failed", err.message) : null)));
    });

const sameFile = (st: { size: number; mtimeSec: number; isFile: boolean } | null, size: number, mtimeSec: number): boolean =>
    st !== null && st.isFile && st.size === size && st.mtimeSec === mtimeSec;

const serverMd5 = async (session: RemoteSession, serverPath: string, size: number): Promise<string> => {
    const timeout = Math.max(MD5_MIN_TIMEOUT_MS, (size / MD5_ASSUMED_BYTES_PER_SEC) * 1000);
    let result: { code: number; stdout: string };
    try { result = await session.exec(md5sumCommand(serverPath), timeout); } catch (e) {
        const timedOut = e instanceof RemoteFailure && e.code === "timeout";
        throw new RemoteSkipError(timedOut ? "timeout" : "download-failed", "The server could not compute the MD5");
    }
    const md5 = result.code === 0 ? parseMd5sum(result.stdout) : null;
    if (!md5) throw new RemoteSkipError("download-failed", "The server could not compute the MD5");
    return md5;
};

const asSkip = (e: unknown): RemoteSkipError => {
    if (e instanceof RemoteSkipError) return e;
    if (e instanceof RemoteFailure) return new RemoteSkipError(e.code === "timeout" ? "timeout" : "network", e.message);
    return new RemoteSkipError("download-failed", (e as Error)?.message ?? String(e));
};

// Copies one planned media file to job.localFinal and proves the copy.
// Throws RemoteSkipError (reason for the summary); the original is never touched.
export const downloadVerified = async (
    session: RemoteSession, fsx: TransferFs, job: DownloadJob, opts: TransferOptions, onBytes: (n: number) => void = () => undefined,
): Promise<VerifiedFile> => {
    const part = partPathOf(job.localFinal);
    try {
        const before = await session.lstat(job.serverPath);
        if (!sameFile(before, job.size, job.mtimeSec)) throw new RemoteSkipError("changed-since-plan", "The file changed on the server since the plan");
        fsx.mkdirp(path.dirname(job.localFinal));
        const hash = crypto.createHash("md5");
        const bytes = await pump(session.createReadStream(job.serverPath), fsx.createWriteStream(part), hash, onBytes, opts.signal, opts.stallMs);
        fsx.fsync(part);
        const received = hash.digest("hex");
        if (bytes !== job.size || fsx.statSize(part) !== job.size) throw new RemoteSkipError("size-mismatch", `Copied ${bytes} bytes, expected ${job.size}`);
        // The proof is the MD5 of the LOCAL file as written, read back from disk.
        const local = await fsx.md5File(part);
        if (local !== received) throw new RemoteSkipError("md5-mismatch", "The local file differs from the bytes received");
        if (local !== (await serverMd5(session, job.serverPath, job.size))) throw new RemoteSkipError("md5-mismatch", "MD5 differs from the server's");
        if (!sameFile(await session.lstat(job.serverPath), job.size, job.mtimeSec)) {
            throw new RemoteSkipError("changed-since-plan", "The file changed on the server while copying");
        }
        fsx.rename(part, job.localFinal);
        fsx.utimes(job.localFinal, job.mtimeSec);
        return markVerified({
            serverPath: job.serverPath, relPath: job.relPath ?? "", memberIds: job.memberIds ?? [], size: job.size, mtimeSec: job.mtimeSec,
            md5: local, localPath: job.localFinal, localMtimeMs: fsx.statMtimeMs(job.localFinal) ?? job.mtimeSec * 1000,
            contentMd5: job.contentMd5 ?? null, kind: job.kind ?? "", mime: job.mime ?? "", hasAudio: job.hasAudio ?? false,
        });
    } catch (e) {
        removeQuietly(fsx, part);
        throw asSkip(e);
    }
};

// Database and cache files: no md5sum, but the size must match what the
// server reported (expectedSize) when it is known.
export const downloadPlain = async (
    session: RemoteSession, fsx: TransferFs, remotePath: string, localFinal: string, opts: TransferOptions,
    onBytes: (n: number) => void = () => undefined, expectedSize?: number,
): Promise<number> => {
    const part = partPathOf(localFinal);
    try {
        fsx.mkdirp(path.dirname(localFinal));
        const bytes = await pump(session.createReadStream(remotePath), fsx.createWriteStream(part), null, onBytes, opts.signal, opts.stallMs);
        if (expectedSize !== undefined && bytes !== expectedSize) throw new RemoteSkipError("size-mismatch", `Copied ${bytes} bytes, expected ${expectedSize}`);
        fsx.rename(part, localFinal);
        return bytes;
    } catch (e) {
        removeQuietly(fsx, part);
        throw asSkip(e);
    }
};
