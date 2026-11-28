import path from "path";
import type { CancelToken } from "./cancel";
import type { CacheJob } from "./dbImport";
import { runPool } from "./pool";
import type { RemoteSession } from "./sshSession";
import { downloadPlain } from "./transfer";
import type { TransferFs } from "./transfer";

// Thumbnails and extracted frames (<root>/tmp/frames/<name>). Copied here,
// removed from the server later only for media whose original was removed.
// Never fatal: the cache is regenerable.

const CACHE_PARALLEL = 4;
export const SAFE_CACHE_NAME = /^[A-Za-z0-9._-]+$/;

export interface CacheCopyResult {
    copied: number;
    warnings: string[];
    // serverPath -> server cache names whose local copy exists with the server's size.
    localOk: Map<string, Set<string>>;
}

export const copyCache = async (
    session: RemoteSession, fsx: TransferFs, serverRoot: string, destRoot: string, jobs: readonly CacheJob[],
    opts: { signal: CancelToken; stallMs: number }, onFile: () => void = () => undefined,
): Promise<CacheCopyResult> => {
    const result: CacheCopyResult = { copied: 0, warnings: [], localOk: new Map() };
    let failed = 0;
    await runPool(jobs, CACHE_PARALLEL, async (job) => {
        const ok = new Set<string>();
        for (const n of job.names) {
            try {
                if (!SAFE_CACHE_NAME.test(n.server) || !SAFE_CACHE_NAME.test(n.local) || n.server.startsWith("..") || n.local.startsWith("..")) continue;
                const remote = `${serverRoot}/tmp/frames/${n.server}`;
                const st = await session.lstat(remote);
                if (st === null || !st.isFile) continue;
                const local = path.join(destRoot, "tmp", "frames", n.local);
                if (fsx.statSize(local) !== st.size) {
                    await downloadPlain(session, fsx, remote, local, opts, () => undefined, st.size);
                    result.copied++;
                }
                ok.add(n.server);
            } catch {
                failed++;
            }
        }
        result.localOk.set(job.serverPath, ok);
        onFile();
    }, () => opts.signal.soft);
    if (failed > 0) result.warnings.push(`${failed} thumbnail/frame file(s) could not be copied; they are regenerated when needed.`);
    return result;
};
