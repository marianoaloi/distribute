import path from "path";
import type { CancelToken } from "./cancel";
import { RemoteFailure } from "./errors";
import type { RemoteSession } from "./sshSession";
import { downloadPlain } from "./transfer";
import type { TransferFs } from "./transfer";

// A private local copy of the server's index.db (plus -wal/-shm when they
// exist). Nothing is ever written on the server; opening the copy is the
// job of the injected openServerDb.

export const serverDbPathOf = (root: string): string => `${root}/tmp/hashIndex/index.db`;

const SIDE_FILES = ["", "-wal", "-shm"];

// Returns the local path of the copy, or null when the server has no index.db.
export const fetchServerDb = async (
    session: RemoteSession, fsx: TransferFs, root: string, tmpDir: string,
    signal: CancelToken, stallMs: number, onBytes: (n: number) => void,
): Promise<string | null> => {
    const base = serverDbPathOf(root);
    if ((await session.lstat(base)) === null) return null;
    try {
        for (const suffix of SIDE_FILES) {
            const st = await session.lstat(base + suffix);
            if (st === null || !st.isFile) continue;
            await downloadPlain(session, fsx, base + suffix, path.join(tmpDir, `index.db${suffix}`), { signal, stallMs }, onBytes, st.size);
        }
    } catch (e) {
        throw new RemoteFailure("db-download", `Could not download the server database: ${(e as Error).message}`);
    }
    return path.join(tmpDir, "index.db");
};
