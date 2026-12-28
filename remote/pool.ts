// Runs worker over items with at most `limit` in flight; stops taking new
// items once shouldStop() is true (the ones in flight finish).
export const runPool = async <T>(
    items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<void>, shouldStop: () => boolean = () => false,
): Promise<void> => {
    let next = 0;
    const lane = async (): Promise<void> => {
        while (next < items.length && !shouldStop()) {
            const i = next++;
            await worker(items[i], i);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
};
