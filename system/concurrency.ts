// One parallelism setting for the pipeline's CPU-bound pools (ffmpeg
// fingerprinting/extraction, detection image decoding). Unset - the GUI -
// every pool keeps its own historical default; the headless CLI sets it
// from LSR_JOBS (cli/runtimeSettings.ts), default = CPU threads.
//
// Electron-free and native-free (loads under plain node and Jest).
let jobs: number | null = null;

export const setParallelJobs = (value: number | null): void => {
    jobs = value !== null && Number.isInteger(value) && value > 0 ? value : null;
};

// The configured job count, or the caller's own default when none is set.
export const parallelJobs = (fallback: number): number => jobs ?? fallback;

// Runs fn over items with at most `limit` calls in flight (a fixed pool of
// workers pulling from a shared cursor). Rejects with the first error, like
// Promise.all; the other workers still finish the item they hold.
export const forEachConcurrent = async <T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> => {
    let cursor = 0;
    const worker = async (): Promise<void> => {
        while (cursor < items.length) await fn(items[cursor++]);
    };
    const count = Math.max(1, Math.min(limit, items.length));
    await Promise.all(Array.from({ length: count }, worker));
};

// A counting semaphore whose limit is re-read on every acquire/release, so
// a limit that depends on live conditions (free memory) is honoured for
// every new start without preempting work already running.
export interface Limiter {
    run<T>(task: () => Promise<T>): Promise<T>;
}

export const createLimiter = (resolveLimit: () => number): Limiter => {
    let active = 0;
    const queue: Array<() => void> = [];
    const next = (): void => {
        while (queue.length > 0 && active < Math.max(1, resolveLimit())) {
            active++;
            (queue.shift() as () => void)();
        }
    };
    return {
        run: async <T>(task: () => Promise<T>): Promise<T> => {
            await new Promise<void>(resolve => { queue.push(resolve); next(); });
            try {
                return await task();
            } finally {
                active--;
                next();
            }
        },
    };
};
