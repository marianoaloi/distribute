import { RemoteFailure } from "./errors";
import { psCommand } from "./shellQuote";
import type { RemoteSession } from "./sshSession";

// The CLI's lock file (cli/lock.ts): <root>/tmp/lsr.lock holds the owner's
// pid. While the CLI runs, index.db is changing, so nothing may be copied.

export const lockPathOf = (root: string): string => `${root}/tmp/lsr.lock`;

export const parseLockPid = (content: string): number | null => {
    const t = content.trim();
    return /^\d+$/.test(t) && Number(t) > 0 ? Number(t) : null;
};

export type LockState = "free" | "stale" | "busy";

// free: no lock file. stale: a lock whose process is gone. busy: the process
// is alive, or the lock cannot be understood (fail safe).
export const checkLock = async (session: RemoteSession, root: string): Promise<{ state: LockState; pid: number | null }> => {
    const content = await session.readSmallFile(lockPathOf(root));
    if (content === null) return { state: "free", pid: null };
    const pid = parseLockPid(content);
    if (pid === null) return { state: "busy", pid: null };
    try {
        const ps = await session.exec(psCommand(pid), 30000);
        return { state: ps.code === 0 && ps.stdout.trim() !== "" ? "busy" : "stale", pid };
    } catch {
        return { state: "busy", pid };
    }
};

export const assertLockFree = async (session: RemoteSession, root: string): Promise<"free" | "stale"> => {
    const { state, pid } = await checkLock(session, root);
    if (state === "busy") {
        const who = pid === null ? "" : ` (pid ${pid})`;
        throw new RemoteFailure("lock-busy", `The LSR CLI is running on the server${who}. Wait for it to finish and retry.`);
    }
    return state;
};
