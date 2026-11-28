import path from "path";
import { createHash } from "crypto";
import type { CancelToken } from "./cancel";
import { RemoteFailure } from "./errors";
import type { RemoteSession } from "./sshSession";
import { downloadPlain } from "./transfer";
import type { TransferFs } from "./transfer";

// The local copy of the server's index.db (plus its -wal when there is one),
// saved next to the destination's own index as
// <dest>/tmp/hashIndex/server_<host>_<root with "/" as ".">.db.
// Later runs reuse it as it is: the user knows when the server changed and
// asks for a fresh copy (reload) or deletes the file. Nothing is ever written
// on the server; opening the copy is the job of the injected openServerDb.

export const serverDbPathOf = (root: string): string => `${root}/tmp/hashIndex/index.db`;

const NAME_UNSAFE = /[^A-Za-z0-9._-]/g;
const NAME_MAX = 180;

// "/opt/huge/maloi" on "192.168.1.21" -> "server_192.168.1.21_opt.huge.maloi.db".
// A name too long for Windows is cut and made unique with a hash.
export const serverDbFileName = (host: string, root: string): string => {
    const h = host.trim().toLowerCase().replace(NAME_UNSAFE, "_");
    const r = root.split("/").filter(s => s !== "").map(s => s.replace(NAME_UNSAFE, "_")).join(".");
    const name = `server_${h}_${r}.db`;
    if (name.length <= NAME_MAX) return name;
    const hash = createHash("md5").update(`${host.trim().toLowerCase()}\n${root}`).digest("hex").slice(0, 12);
    return `server_${h.slice(0, 60)}_${r.slice(0, 80)}~${hash}.db`;
};

export const savedServerDbPathOf = (destFolder: string, host: string, root: string): string =>
    path.join(destFolder, "tmp", "hashIndex", serverDbFileName(host, root));

// The main file, its SQLite side files and the .part files of an interrupted download.
const removeCopy = (fsx: TransferFs, p: string): void => {
    for (const s of ["", "-wal", "-shm"]) {
        fsx.unlink(p + s);
        fsx.unlink(`${p}${s}.part`);
    }
};

export interface ServerDbCopy { path: string | null; reused: boolean }

// The saved copy when there is one and no reload was asked; otherwise a new
// download, which replaces the saved copy only once it is complete (a failed
// or cancelled download keeps the old one). path is null when there is
// nothing to use: no saved copy (or reload) and no index.db on the server.
// The server's -shm is not copied: SQLite rebuilds it from the -wal.
export const provideServerDb = async (
    session: RemoteSession, fsx: TransferFs, o: { root: string; savedPath: string; reload: boolean },
    signal: CancelToken, stallMs: number, onBytes: (n: number) => void,
): Promise<ServerDbCopy> => {
    if (!o.reload && fsx.statSize(o.savedPath) !== null) return { path: o.savedPath, reused: true };
    const base = serverDbPathOf(o.root);
    const main = await session.lstat(base);
    if (main === null || !main.isFile) {
        if (o.reload) removeCopy(fsx, o.savedPath);
        return { path: null, reused: false };
    }
    const stage = `${o.savedPath}.new`;
    removeCopy(fsx, stage);
    try {
        await downloadPlain(session, fsx, base, stage, { signal, stallMs }, onBytes, main.size);
        const wal = await session.lstat(`${base}-wal`);
        if (wal !== null && wal.isFile) await downloadPlain(session, fsx, `${base}-wal`, `${stage}-wal`, { signal, stallMs }, onBytes, wal.size);
    } catch (e) {
        removeCopy(fsx, stage);
        throw new RemoteFailure("db-download", `Could not download the server database: ${(e as Error).message}`);
    }
    // The old main file goes first and the new one comes in last, so a crash
    // in between never leaves a main file next to the -wal of another copy.
    removeCopy(fsx, o.savedPath);
    if (fsx.statSize(`${stage}-wal`) !== null) fsx.rename(`${stage}-wal`, `${o.savedPath}-wal`);
    fsx.rename(stage, o.savedPath);
    return { path: o.savedPath, reused: false };
};
