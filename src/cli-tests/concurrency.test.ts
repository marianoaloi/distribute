/**
 * @jest-environment node
 */
// system/concurrency.ts: the shared job count and its two pool helpers.
import { createLimiter, forEachConcurrent, parallelJobs, setParallelJobs } from "../../system/concurrency"

const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

afterEach(() => setParallelJobs(null))

describe("parallelJobs", () => {
    it("falls back to the caller's default until a valid count is set", () => {
        expect(parallelJobs(6)).toBe(6)
        setParallelJobs(12)
        expect(parallelJobs(6)).toBe(12)
        setParallelJobs(0)
        expect(parallelJobs(6)).toBe(6)
    })
})

describe("forEachConcurrent", () => {
    it("runs every item with at most `limit` in flight", async () => {
        let active = 0
        let peak = 0
        const seen: number[] = []
        await forEachConcurrent([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
            active++
            peak = Math.max(peak, active)
            await tick()
            seen.push(n)
            active--
        })
        expect(peak).toBe(3)
        expect(seen.sort()).toEqual([1, 2, 3, 4, 5, 6, 7])
    })

    it("does nothing for an empty list and rejects with an item's error", async () => {
        await expect(forEachConcurrent([], 4, async () => { throw new Error("never") })).resolves.toBeUndefined()
        await expect(forEachConcurrent([1, 2], 2, async (n) => { if (n === 2) throw new Error("bad 2") })).rejects.toThrow("bad 2")
    })
})

describe("createLimiter", () => {
    it("caps concurrent tasks at the live limit and releases on failure", async () => {
        let limit = 2
        const limiter = createLimiter(() => limit)
        let active = 0
        let peak = 0
        const task = async (): Promise<void> => {
            active++
            peak = Math.max(peak, active)
            await tick()
            active--
        }
        await Promise.all([task, task, task, task, task].map(t => limiter.run(t)))
        expect(peak).toBe(2)

        await expect(limiter.run(async () => { throw new Error("boom") })).rejects.toThrow("boom")
        limit = 1
        peak = 0
        await Promise.all([task, task, task].map(t => limiter.run(t)))
        expect(peak).toBe(1)
    })
})
