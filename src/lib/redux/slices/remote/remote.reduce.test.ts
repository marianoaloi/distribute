// The Remote screen's state machine (closed -> form -> planning -> confirm ->
// running -> summary) and the IPC its thunks send. The thunks read
// window.electron at module load, so they are loaded in an isolated registry
// with a fake ipcRenderer.
import type { RemotePlan, RemoteProgress, RemoteSummary } from "../../../../../types/remote"
import reducer, {
    closeRemoteScreen, openRemoteScreen, remoteBackToForm, remoteDbInfoReceived, remoteFinishedReceived, remotePlanReceived, remotePlanStarted,
    remoteProgressReceived, remoteRunStarted, RemoteState, remoteStateReceived, setRemoteFetch, setRemoteForm,
} from "./remote.reduce"

const plan: RemotePlan = {
    planId: "plan-1", source: "algorithm", algorithm: "pixel", query: null, passedOver: null, serverRoot: "/srv/media", destFolder: "C:\\dest", groupsAvailable: 5, groups: 2,
    files: 3, totalBytes: 300, overwrites: 0, alreadyGone: 0, skipped: [], skippedTotal: 0, sample: ["a.jpg"],
    serverDbBytes: 1000, serverDbFile: "server_nas_srv.media.db", serverDbAction: "download", serverDbSavedBytes: null,
    freeBytes: null, lock: "free", warnings: [],
}
const progress: RemoteProgress = {
    runId: "run-1", source: "algorithm", phase: "download", filesTotal: 3, filesDone: 1, filesVerified: 1, bytesTotal: 300, bytesDone: 100,
    current: ["b.jpg"], phaseDone: 0, phaseTotal: 0, skippedCount: 0, errors: [], cancelRequested: false,
}
const summary: RemoteSummary = {
    runId: "run-1", source: "algorithm", outcome: "completed", destFolder: "C:\\dest", groups: 2, filesVerified: 3, bytesVerified: 300,
    mediaRowsImported: 3, cacheFilesCopied: 0, cacheDeleted: 0, serverDeleted: 3, serverKept: 0, skipped: [], skippedTotal: 0,
    notes: [], warnings: [], durationMs: 10,
} as RemoteSummary

const initial = (): RemoteState => reducer(undefined, { type: "@@init" })
const at = (screen: RemoteState["screen"], o: Partial<RemoteState> = {}): RemoteState => ({ ...initial(), screen, ...o })

describe("remote reducer", () => {
    it("starts closed", () => {
        expect(initial()).toMatchObject({ screen: "closed", plan: null, progress: null, summary: null, error: null })
    })
    it("walks the whole flow form -> planning -> confirm -> running -> summary -> closed", () => {
        let s = reducer(initial(), openRemoteScreen())
        expect(s.screen).toBe("form")
        s = reducer(s, remotePlanStarted())
        expect(s.screen).toBe("planning")
        s = reducer(s, remotePlanReceived({ ok: true, plan }))
        expect(s).toMatchObject({ screen: "confirm", plan })
        s = reducer(s, remoteRunStarted())
        expect(s.screen).toBe("running")
        s = reducer(s, remoteProgressReceived(progress))
        expect(s).toMatchObject({ screen: "running", progress })
        s = reducer(s, remoteFinishedReceived(summary))
        expect(s).toMatchObject({ screen: "summary", summary, plan: null })
        s = reducer(s, closeRemoteScreen())
        expect(s).toMatchObject({ screen: "closed", plan: null, progress: null, summary: null, error: null })
    })
    it("starting a run unticks the database reload box (the plan already carries it)", () => {
        const s = reducer({ ...at("confirm"), form: { ...at("confirm").form, reloadServerDb: true } }, remoteRunStarted())
        expect(s.form.reloadServerDb).toBe(false)
    })
    it("a failed plan returns to the form with the error", () => {
        const error = { code: "host-unknown" as const, message: "not in known_hosts" }
        const s = reducer(at("planning"), remotePlanReceived({ ok: false, error }))
        expect(s).toMatchObject({ screen: "form", plan: null, error })
        // A new attempt clears it.
        expect(reducer(s, remotePlanStarted()).error).toBeNull()
    })
    it("ignores a plan that arrives when it is no longer awaited", () => {
        for (const screen of ["closed", "form", "confirm", "running", "summary"] as const) {
            expect(reducer(at(screen), remotePlanReceived({ ok: true, plan }))).toEqual(at(screen))
        }
    })
    it("cannot be closed while planning or running (the user waits for the end)", () => {
        expect(reducer(at("planning"), closeRemoteScreen()).screen).toBe("planning")
        expect(reducer(at("running", { progress }), closeRemoteScreen())).toEqual(at("running", { progress }))
    })
    it("can be closed from the form, confirm and summary steps", () => {
        for (const screen of ["form", "confirm", "summary"] as const) {
            expect(reducer(at(screen, { plan }), closeRemoteScreen())).toMatchObject({ screen: "closed", plan: null })
        }
    })
    it("menu click opens the form only when closed, and keeps a step in progress", () => {
        expect(reducer(at("closed", { error: { code: "busy", message: "x" } }), openRemoteScreen())).toMatchObject({ screen: "form", error: null })
        expect(reducer(at("running", { progress }), openRemoteScreen())).toEqual(at("running", { progress }))
    })
    it("each menu item opens its own form, also over another form, but never over a plan or a run", () => {
        let s = reducer(initial(), openRemoteScreen("list"))
        expect(s).toMatchObject({ screen: "form", source: "list" })
        s = reducer(s, openRemoteScreen("sample"))
        expect(s).toMatchObject({ screen: "form", source: "sample" })
        for (const screen of ["planning", "confirm", "running", "summary"] as const) {
            expect(reducer(at(screen, { source: "sample" }), openRemoteScreen("list"))).toEqual(at(screen, { source: "sample" }))
        }
    })
    it("a database that was read fills the form and drops the conditions it cannot answer", () => {
        const term = (className: string, group?: string) => ({ className, negate: false, ...(group && { group }) })
        const info = { path: "C:\\a.db", serverRoot: "/srv", media: { image: 1, gif: 0, video: 0 }, classNames: ["cat"], groups: [] }
        let s = reducer(at("form"), setRemoteFetch({ classFilter: [[term("cat"), term("horse")], [term("", "pets")], [term("")]] }))
        s = reducer(s, remoteDbInfoReceived({ ok: true, info }))
        expect(s).toMatchObject({ dbInfo: info, dbError: null, fetch: { dbPath: "C:\\a.db", classFilter: [[term("cat")], [term("")]] } })
        s = reducer(s, remoteDbInfoReceived({ ok: false, path: "C:\\b.db", error: { code: "db-open", message: "not a database" } }))
        expect(s).toMatchObject({ dbInfo: null, dbError: "not a database", fetch: { dbPath: "C:\\b.db" } })
    })
    it("Back from the confirm step drops the plan; elsewhere it does nothing", () => {
        expect(reducer(at("confirm", { plan }), remoteBackToForm())).toMatchObject({ screen: "form", plan: null })
        expect(reducer(at("running"), remoteBackToForm()).screen).toBe("running")
    })
    it("setRemoteForm merges fields and keeps the rest", () => {
        const s = reducer(initial(), setRemoteForm({ destFolder: "D:\\x" }))
        expect(s.form).toEqual({ ...initial().form, destFolder: "D:\\x" })
    })
    describe("late progress events (throttled, may land after the end)", () => {
        const finishedA = () => reducer(reducer(at("running", { progress }), remoteProgressReceived(progress)), remoteFinishedReceived(summary))
        it("a progress after remoteFinished keeps the summary (the progress view has no way out)", () => {
            const s = reducer(finishedA(), remoteProgressReceived({ ...progress, filesDone: 3 }))
            expect(s).toMatchObject({ screen: "summary", summary })
        })
        it("a progress on a closed screen keeps it closed", () => {
            const closed = reducer(finishedA(), closeRemoteScreen())
            expect(reducer(closed, remoteProgressReceived(progress))).toEqual(closed)
            expect(reducer(at("closed"), remoteProgressReceived({ ...progress, runId: "other" })).screen).toBe("closed")
        })
        it("a progress never switches a form/confirm step to running", () => {
            for (const screen of ["form", "planning", "confirm"] as const) {
                expect(reducer(at(screen), remoteProgressReceived(progress)).screen).toBe(screen)
            }
        })
        it("run B after run A finished accepts B's progress and ignores A's stragglers", () => {
            let s = reducer(finishedA(), remoteRunStarted())
            expect(s.screen).toBe("running")
            const progressB = { ...progress, runId: "run-2", filesDone: 2 }
            s = reducer(s, remoteProgressReceived(progressB))
            expect(s.progress).toEqual(progressB)
            s = reducer(s, remoteProgressReceived({ ...progress, filesDone: 3 }))
            expect(s.progress).toEqual(progressB)
        })
        it("a reload reply naming an already finished run does not resume it", () => {
            const s = finishedA()
            expect(reducer(s, remoteStateReceived({ running: true, progress, summary: null }))).toEqual(s)
        })
    })
    describe("remoteStateReceived (reply after a window reload)", () => {
        it("resumes an active run on the progress view", () => {
            expect(reducer(at("closed"), remoteStateReceived({ running: true, progress, summary: null }))).toMatchObject({ screen: "running", progress })
        })
        it("shows the summary of a run that ended while the view was reloading", () => {
            expect(reducer(at("running"), remoteStateReceived({ running: false, progress: null, summary }))).toMatchObject({ screen: "summary", summary })
        })
        it("does not pop up an old summary when no run was on screen", () => {
            expect(reducer(at("closed"), remoteStateReceived({ running: false, progress: null, summary }))).toEqual(at("closed"))
            expect(reducer(at("form"), remoteStateReceived({ running: false, progress: null, summary }))).toEqual(at("form"))
        })
    })
})

type Ipc = { send: jest.Mock; on: jest.Mock; removeAllListeners: jest.Mock }
const loadThunks = (): { ipc: Ipc; actions: typeof import("./electron.action"); form: typeof import("./remoteForm") } => {
    const ipc: Ipc = { send: jest.fn(), on: jest.fn(), removeAllListeners: jest.fn() }
    ;(window as any).electron = { ipcRenderer: ipc }
    let actions: any
    let form: any
    jest.isolateModules(() => {
        actions = require("./electron.action")
        form = require("./remoteForm")
    })
    return { ipc, actions, form }
}

describe("remote thunks", () => {
    afterEach(() => { delete (window as any).electron; localStorage.clear() })

    const formValues = {
        algorithm: "objects" as const, username: "maloi", host: "nas", port: "", reportPath: "/srv/media/tmp/reports/r.json",
        maxGroups: "4", destFolder: "C:\\dest", reloadServerDb: false,
    }

    it("Send asks main for a plan only (remotePlan), and remembers the form", () => {
        const { ipc, actions } = loadThunks()
        const dispatch = jest.fn()
        actions.RemoteSendPlan(formValues)(dispatch)
        expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "remote/remotePlanStarted" }))
        expect(ipc.send).toHaveBeenCalledTimes(1)
        expect(ipc.send).toHaveBeenCalledWith("remotePlan", {
            algorithm: "objects", username: "maloi", host: "nas", reportPath: "/srv/media/tmp/reports/r.json", maxGroups: 4, destFolder: "C:\\dest",
        })
        expect(JSON.parse(localStorage.getItem("distribute.remote.form")!)).toEqual(formValues)
    })
    it("the run sends only the plan id and the explicit delete confirmation - never file paths", () => {
        const { ipc, actions } = loadThunks()
        const dispatch = jest.fn()
        actions.RemoteRun("plan-1")(dispatch)
        expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "remote/remoteRunStarted" }))
        expect(ipc.send.mock.calls).toEqual([["remoteRun", { planId: "plan-1", confirmDelete: true }]])
    })
    it("a copy-only plan runs without the delete confirmation", () => {
        const { ipc, actions } = loadThunks()
        actions.RemoteRunCopy("plan-2")(jest.fn())
        expect(ipc.send.mock.calls).toEqual([["remoteRun", { planId: "plan-2", confirmDelete: false }]])
    })
    it("Send of a list or a sample asks main for a plan only, and does not remember the paths", () => {
        const { ipc, actions } = loadThunks()
        const fetch = { dbPath: "C:\\a.db", pathList: "/srv/a.jpg\n\n /srv/b.jpg ", mediaType: "video" as const, sampleSize: "5", classFilter: [], classPresence: "" as const }
        const common = { username: "maloi", host: "nas", destFolder: "C:\\dest", dbPath: "C:\\a.db" }
        actions.RemoteSendFetch("list", formValues, fetch)(jest.fn())
        actions.RemoteSendFetch("sample", formValues, fetch)(jest.fn())
        expect(ipc.send.mock.calls).toEqual([
            ["remoteFetchPlan", { ...common, query: { kind: "list", paths: ["/srv/a.jpg", "/srv/b.jpg"] } }],
            ["remoteFetchPlan", { ...common, query: { kind: "sample", mediaType: "video", classFilter: [], classPresence: "", size: 5 } }],
        ])
        expect(JSON.parse(localStorage.getItem("distribute.remote.fetch")!)).toEqual({ dbPath: "C:\\a.db", mediaType: "video", sampleSize: "5" })
    })
    it("cancel, choose folder and show in folder each send their one channel", () => {
        const { ipc, actions } = loadThunks()
        actions.RemoteCancel()()
        actions.RemoteChooseFolder()()
        actions.RemoteShowInFolder("C:\\dest")()
        expect(ipc.send.mock.calls).toEqual([["remoteCancel", undefined], ["remoteChooseFolder", undefined], ["remoteShowInFolder", "C:\\dest"]])
    })
    it("Open in the app loads the destination like a dropped folder and leaves the screen", () => {
        const { ipc, actions } = loadThunks()
        const dispatch = jest.fn()
        actions.RemoteOpenInApp("C:\\dest")(dispatch)
        expect(ipc.send.mock.calls).toEqual([["openRecursivePath", "C:\\dest"]])
        expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "remote/closeRemoteScreen" }))
    })
    it("registers every main -> renderer event and asks for the current state", () => {
        const { ipc, actions } = loadThunks()
        const dispatch = jest.fn()
        actions.registerRemoteListeners(dispatch)
        const channels = ipc.on.mock.calls.map(c => c[0]).sort()
        expect(channels).toEqual([...actions.REMOTE_CHANNELS].sort())
        expect(ipc.send).toHaveBeenCalledWith("remoteStatus", undefined)

        const handler = (ch: string) => ipc.on.mock.calls.find(c => c[0] === ch)![1]
        handler("remoteOpenScreen")({})
        handler("remotePlanResult")({}, { ok: true, plan })
        handler("remoteProgress")({}, progress)
        handler("remoteFinished")({}, summary)
        handler("remoteState")({}, { running: true, progress, summary: null })
        handler("remoteFolderChosen")({}, { path: "D:\\picked" })
        handler("remoteDbInfo")({}, { ok: false, path: "x", error: { code: "db-open", message: "m" } })
        handler("remoteOpenScreen")({}, { source: "sample" })
        expect(dispatch.mock.calls.map(c => c[0].type)).toEqual([
            "remote/openRemoteScreen", "remote/remotePlanReceived", "remote/remoteProgressReceived",
            "remote/remoteFinishedReceived", "remote/remoteStateReceived", "remote/setRemoteForm",
            "remote/remoteDbInfoReceived", "remote/openRemoteScreen",
        ])
        expect(dispatch.mock.calls[7][0].payload).toBe("sample")
        expect(dispatch.mock.calls[5][0].payload).toEqual({ destFolder: "D:\\picked" })
    })
    it("a cancelled folder dialog changes nothing", () => {
        const { ipc, actions } = loadThunks()
        const dispatch = jest.fn()
        actions.registerRemoteListeners(dispatch)
        ipc.on.mock.calls.find(c => c[0] === "remoteFolderChosen")![1]({}, { path: null })
        expect(dispatch).not.toHaveBeenCalled()
    })
    it("outside Electron the thunks send nothing", () => {
        delete (window as any).electron
        let actions: any
        jest.isolateModules(() => { actions = require("./electron.action") })
        const dispatch = jest.fn()
        expect(() => actions.RemoteRun("p")(dispatch)).not.toThrow()
        expect(() => actions.registerRemoteListeners(dispatch)).not.toThrow()
        expect(dispatch).toHaveBeenCalledTimes(1) // remoteRunStarted only
    })
})
