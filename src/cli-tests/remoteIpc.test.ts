/**
 * @jest-environment node
 */
// remote/ipc.ts - the only surface the renderer talks to. A run takes only
// the planId of a plan main is holding (the renderer never sends server
// paths), needs the explicit delete confirmation, and never overlaps
// another run, a plan or the pipeline.
jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").default)

import { registerRemoteIpc } from "../../remote/ipc"
import type { RemoteIpcDeps } from "../../remote/ipc"
import { createRunner } from "../../remote/runner"
import type { Runner, RunEvent } from "../../remote/runner"
import { RemoteFailure } from "../../remote/errors"
import type { RemoteProgress, RemoteSummary } from "../../types/remote"
import { makeScenario, Scenario } from "./remoteScenario"

let scn: Scenario
beforeEach(() => {
    scn = makeScenario({ media: [{ rel: "a.jpg" }, { rel: "b.jpg" }], groups: [{ id: "G1", members: ["a.jpg", "b.jpg"] }] })
})
afterEach(() => scn.cleanup())

const flush = () => new Promise(r => setTimeout(r, 0))
const until = async (cond: () => boolean, ms = 5000) => {
    const end = Date.now() + ms
    while (!cond()) { if (Date.now() > end) throw new Error("timed out"); await new Promise(r => setTimeout(r, 5)) }
}

const progressEvent = (o: Partial<RemoteProgress> = {}): RemoteProgress => ({
    runId: "r1", source: "algorithm", phase: "download", filesTotal: 2, filesDone: 1, filesVerified: 1, bytesTotal: 2, bytesDone: 1, current: [], phaseDone: 1,
    phaseTotal: 2, skippedCount: 0, errors: [], cancelRequested: false, ...o,
})
const summaryEvent = (o: Partial<RemoteSummary> = {}): RemoteSummary => ({
    runId: "r1", source: "algorithm", outcome: "completed", destFolder: scn.dest, groups: 1, filesVerified: 2, bytesVerified: 2, mediaRowsImported: 2,
    cacheFilesCopied: 0, cacheDeleted: 0, serverDeleted: 2, serverKept: 0, skipped: [], skippedTotal: 0, notes: [], warnings: [], durationMs: 1, ...o,
})

// A runner whose run is released by the test.
const fakeRunner = () => {
    let release: (() => void) | null = null
    let emitFn: ((e: RunEvent) => void) | null = null
    let running = false
    const r = {
        runs: [] as unknown[],
        cancels: [] as Array<boolean | undefined>,
        isRunning: () => running,
        progress: () => (running ? progressEvent() : null),
        cancel: (hard?: boolean) => { r.cancels.push(hard) },
        run: jest.fn(async (plan: unknown, emit: (e: RunEvent) => void) => {
            r.runs.push(plan)
            running = true
            emitFn = emit
            emit(progressEvent())
            await new Promise<void>(res => { release = res })
            const s = summaryEvent()
            running = false
            emit(s)
            return s
        }),
        finish: () => release?.(),
        emit: (e: RunEvent) => emitFn?.(e),
    }
    return r
}

const setup = (o: { runner?: Runner; isBusy?: () => boolean; connect?: RemoteIpcDeps["connect"]; dialogPath?: string | null } = {}) => {
    const listeners = new Map<string, (event: unknown, payload?: unknown) => void>()
    const sent: Array<[string, any]> = []
    const opened: string[] = []
    const connect = jest.fn(o.connect ?? (async () => scn.server))
    const onStateChange = jest.fn()
    const handle = registerRemoteIpc({
        ipcMain: { on: (ch, l) => { listeners.set(ch, l) } },
        dialog: { showOpenDialog: async () => (o.dialogPath === null ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [o.dialogPath ?? scn.dest] }) },
        shell: { openPath: async (p: string) => { opened.push(p); return "" } },
        getWindow: () => ({ webContents: { send: (ch: string, payload?: unknown) => { sent.push([ch, payload]) } } }),
        isBusy: o.isBusy ?? (() => false),
        onStateChange,
        connect,
        runner: o.runner ?? createRunner(scn.runDeps()),
        plannerDeps: scn.plannerDeps(),
    })
    const send = (ch: string, payload?: unknown) => listeners.get(ch)!({}, payload)
    const last = (ch: string) => [...sent].reverse().find(s => s[0] === ch)?.[1]
    const all = (ch: string) => sent.filter(s => s[0] === ch).map(s => s[1])
    const planned = async (req = scn.request()) => {
        send("remotePlan", req)
        await until(() => !!last("remotePlanResult"))
        return last("remotePlanResult")
    }
    return { listeners, sent, opened, connect, onStateChange, handle, send, last, all, planned }
}

describe("remotePlan", () => {
    it("registers exactly these request channels", () => {
        expect([...setup().listeners.keys()].sort()).toEqual([
            "remoteCancel", "remoteChooseDb", "remoteChooseFolder", "remoteFetchPlan", "remotePlan", "remoteReadDb", "remoteRun", "remoteShowInFolder", "remoteStatus",
        ])
    })
    it("validates in main: an invalid request never connects", async () => {
        const ipc = setup()
        const result = await ipc.planned({ ...scn.request(), host: "nas; reboot" })
        expect(result).toEqual({ ok: false, error: { code: "invalid-request", message: expect.any(String) } })
        expect(ipc.connect).not.toHaveBeenCalled()
    })
    it("is refused while the pipeline runs", async () => {
        const ipc = setup({ isBusy: () => true })
        expect(await ipc.planned()).toEqual({ ok: false, error: { code: "busy", message: expect.any(String) } })
        expect(ipc.connect).not.toHaveBeenCalled()
    })
    it("returns the plan, closes the connection, and is busy meanwhile", async () => {
        const ipc = setup()
        ipc.send("remotePlan", scn.request())
        expect(ipc.handle.isRunning()).toBe(true)
        await until(() => !!ipc.last("remotePlanResult"))
        const result = ipc.last("remotePlanResult")
        expect(result).toMatchObject({ ok: true, plan: { files: 2, groups: 1 } })
        // What the renderer gets holds no server paths but the root and relative samples.
        expect(JSON.stringify(result)).not.toContain("/opt/huge/maloi/a.jpg")
        expect(scn.server.closed).toBe(1)
        expect(ipc.handle.isRunning()).toBe(false)
        expect(ipc.onStateChange).toHaveBeenCalled()
    })
    it("a connection error comes back as its code", async () => {
        const ipc = setup({ connect: async () => { throw new RemoteFailure("host-unknown", "nas is not in known_hosts") } })
        expect(await ipc.planned()).toEqual({ ok: false, error: { code: "host-unknown", message: "nas is not in known_hosts" } })
    })
})

describe("remoteRun", () => {
    it("needs the explicit delete confirmation", async () => {
        const runner = fakeRunner()
        const ipc = setup({ runner })
        const { plan } = await ipc.planned()
        for (const confirmDelete of [undefined, false, "true", 1]) {
            ipc.send("remoteRun", { planId: plan.planId, confirmDelete })
            await flush()
        }
        expect(runner.run).not.toHaveBeenCalled()
        expect(ipc.all("remoteFinished").map(s => [s.outcome, s.error.code])).toEqual(Array(4).fill(["failed", "invalid-request"]))
    })
    it("refuses an unknown or stale plan id", async () => {
        const runner = fakeRunner()
        const ipc = setup({ runner })
        ipc.send("remoteRun", { planId: "nope", confirmDelete: true })
        await flush()
        await ipc.planned()
        ipc.send("remoteRun", { planId: "plan-0", confirmDelete: true })
        await flush()
        expect(runner.run).not.toHaveBeenCalled()
        expect(ipc.all("remoteFinished")).toHaveLength(2)
    })
    it("runs the plan main holds - paths sent by the renderer are ignored", async () => {
        const runner = fakeRunner()
        const ipc = setup({ runner })
        const { plan } = await ipc.planned()
        ipc.send("remoteRun", { planId: plan.planId, confirmDelete: true, files: ["/etc/passwd"], serverRoot: "/" })
        await until(() => runner.runs.length === 1)
        const held = runner.runs[0] as { files: Array<{ serverPath: string }>; serverRoot: string }
        expect(held.serverRoot).toBe("/opt/huge/maloi")
        expect(held.files.map(f => f.serverPath)).toEqual(["/opt/huge/maloi/a.jpg", "/opt/huge/maloi/b.jpg"])
        runner.finish()
        await until(() => !!ipc.last("remoteFinished"))
    })
    it("forwards progress, then the summary once; a plan is used only once", async () => {
        const runner = fakeRunner()
        const ipc = setup({ runner })
        const { plan } = await ipc.planned()
        ipc.send("remoteRun", { planId: plan.planId, confirmDelete: true })
        await until(() => ipc.all("remoteProgress").length === 1)
        runner.emit(progressEvent({ filesDone: 2 }))
        runner.finish()
        await until(() => !!ipc.last("remoteFinished"))
        await flush()
        expect(ipc.all("remoteProgress").map(p => p.filesDone)).toEqual([1, 2])
        expect(ipc.all("remoteFinished")).toEqual([summaryEvent()])
        // The same plan id again: refused.
        ipc.send("remoteRun", { planId: plan.planId, confirmDelete: true })
        await flush()
        expect(runner.run).toHaveBeenCalledTimes(1)
        expect(ipc.last("remoteFinished")).toMatchObject({ outcome: "failed", error: { code: "invalid-request" } })
    })
    it("never overlaps: a plan or a run while one runs is refused as busy", async () => {
        const runner = fakeRunner()
        const ipc = setup({ runner })
        const { plan } = await ipc.planned()
        ipc.send("remoteRun", { planId: plan.planId, confirmDelete: true })
        await until(() => runner.runs.length === 1)
        expect(ipc.handle.isRunning()).toBe(true)
        ipc.send("remotePlan", scn.request())
        await flush()
        expect(ipc.last("remotePlanResult")).toMatchObject({ ok: false, error: { code: "busy" } })
        runner.finish()
        await until(() => !runner.isRunning())
    })
    it("is refused while the pipeline runs", async () => {
        let busy = false
        const runner = fakeRunner()
        const ipc = setup({ runner, isBusy: () => busy })
        const { plan } = await ipc.planned()
        busy = true
        ipc.send("remoteRun", { planId: plan.planId, confirmDelete: true })
        await flush()
        expect(runner.run).not.toHaveBeenCalled()
        expect(ipc.last("remoteFinished")).toMatchObject({ outcome: "failed", error: { code: "busy" } })
    })
    it("end to end with the real runner: the files move and the summary arrives", async () => {
        const ipc = setup()
        const { plan } = await ipc.planned()
        ipc.send("remoteRun", { planId: plan.planId, confirmDelete: true })
        await until(() => !!ipc.last("remoteFinished"), 20_000)
        expect(ipc.last("remoteFinished")).toMatchObject({ outcome: "completed", serverDeleted: 2 })
        expect(ipc.all("remoteProgress").length).toBeGreaterThan(0)
        expect([...scn.server.unlinked].sort()).toEqual(["/opt/huge/maloi/a.jpg", "/opt/huge/maloi/b.jpg"])
    })
})

describe("copy-only downloads (a list of paths, a sample)", () => {
    const listRequest = (o = {}) => ({
        username: "maloi", host: "nas", destFolder: scn.dest, dbPath: scn.localDb, query: { kind: "list", paths: ["/opt/huge/maloi/a.jpg"] }, ...o,
    })

    it("plans and runs without a delete confirmation, and deletes nothing even when one is sent", async () => {
        const ipc = setup()
        for (const confirmDelete of [false, true]) {
            ipc.sent.length = 0
            ipc.send("remoteFetchPlan", listRequest())
            await until(() => !!ipc.last("remotePlanResult"))
            const { plan } = ipc.last("remotePlanResult")
            expect(plan).toMatchObject({ source: "list", files: 1 })
            ipc.send("remoteRun", { planId: plan.planId, confirmDelete })
            await until(() => !!ipc.last("remoteFinished"), 20_000)
            expect(ipc.last("remoteFinished")).toMatchObject({ source: "list", outcome: "completed", filesVerified: 1, serverDeleted: 0 })
        }
        expect(scn.server.unlinked).toEqual([])
    })
    it("an invalid request never connects", async () => {
        const ipc = setup()
        ipc.send("remoteFetchPlan", listRequest({ query: { kind: "list", paths: ["a.jpg"] } }))
        await until(() => !!ipc.last("remotePlanResult"))
        expect(ipc.last("remotePlanResult")).toMatchObject({ ok: false, error: { code: "invalid-request" } })
        expect(ipc.connect).not.toHaveBeenCalled()
    })
    it("remoteChooseDb and remoteReadDb answer with what the database holds", async () => {
        const ipc = setup({ dialogPath: scn.localDb })
        ipc.send("remoteChooseDb", { destFolder: scn.dest })
        await until(() => !!ipc.last("remoteDbInfo"))
        ipc.send("remoteReadDb", { path: scn.localDb })
        await until(() => ipc.all("remoteDbInfo").length === 2)
        for (const r of ipc.all("remoteDbInfo")) {
            expect(r).toMatchObject({ ok: true, info: { path: scn.localDb, media: { image: 2, gif: 0, video: 0 }, classNames: ["cat", "dog"] } })
        }
        const missing = `${scn.localDb}.gone`
        ipc.send("remoteReadDb", { path: missing })
        await until(() => ipc.all("remoteDbInfo").length === 3)
        expect(ipc.last("remoteDbInfo")).toMatchObject({ ok: false, path: missing, error: { code: "db-open" } })
    })
})

describe("cancel, status, folders", () => {
    it("remoteCancel cancels the run and drops a held plan; quitting cancels hard", async () => {
        const runner = fakeRunner()
        const ipc = setup({ runner })
        const { plan } = await ipc.planned()
        ipc.send("remoteCancel")
        await flush()
        ipc.send("remoteRun", { planId: plan.planId, confirmDelete: true })
        await flush()
        expect(runner.run).not.toHaveBeenCalled()
        expect(runner.cancels).toEqual([undefined])
        ipc.handle.cancelForQuit()
        expect(runner.cancels).toEqual([undefined, true])
    })
    it("remoteStatus replays the state for a reloaded window", async () => {
        const runner = fakeRunner()
        const ipc = setup({ runner })
        ipc.send("remoteStatus")
        await flush()
        expect(ipc.last("remoteState")).toEqual({ running: false, progress: null, summary: null })
        const { plan } = await ipc.planned()
        ipc.send("remoteRun", { planId: plan.planId, confirmDelete: true })
        await until(() => runner.runs.length === 1)
        ipc.send("remoteStatus")
        await flush()
        expect(ipc.last("remoteState")).toMatchObject({ running: true, progress: expect.objectContaining({ runId: "r1" }) })
        runner.finish()
        await until(() => !!ipc.last("remoteFinished"))
        ipc.send("remoteStatus")
        await flush()
        expect(ipc.last("remoteState")).toEqual({ running: false, progress: null, summary: summaryEvent() })
    })
    it("remoteShowInFolder opens only the last run's destination", async () => {
        const runner = fakeRunner()
        const ipc = setup({ runner })
        ipc.send("remoteShowInFolder", scn.dest)
        const { plan } = await ipc.planned()
        ipc.send("remoteRun", { planId: plan.planId, confirmDelete: true })
        await until(() => runner.runs.length === 1)
        runner.finish()
        await until(() => !!ipc.last("remoteFinished"))
        for (const p of ["C:\\Windows", "/etc", 42, scn.dest]) ipc.send("remoteShowInFolder", p)
        await flush()
        expect(ipc.opened).toEqual([scn.dest])
    })
    it("remoteChooseFolder answers with the picked folder or null", async () => {
        const picked = setup({ dialogPath: "D:\\photos" })
        picked.send("remoteChooseFolder")
        await until(() => !!picked.last("remoteFolderChosen"))
        expect(picked.last("remoteFolderChosen")).toEqual({ path: "D:\\photos" })
        const cancelled = setup({ dialogPath: null })
        cancelled.send("remoteChooseFolder")
        await until(() => !!cancelled.last("remoteFolderChosen"))
        expect(cancelled.last("remoteFolderChosen")).toEqual({ path: null })
    })
})
