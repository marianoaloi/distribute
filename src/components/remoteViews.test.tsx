// The safety-relevant parts of the Remote screen's views: the real move
// (copy + delete originals) needs an explicit tick, the progress view has no
// way out but Cancel, and Send stays disabled on an invalid form. The redux
// barrel pulls in RTK Query (ESM jest won't transform), so it is replaced by
// the real remote helpers plus a fake store.
import { fireEvent, render, screen } from "@testing-library/react"
import type { RemotePlan, RemoteProgress, RemoteSummary } from "../../types/remote"
import { RemotePlanView } from "./remotePlanView"
import { RemoteProgressView } from "./remoteProgressView"
import { RemoteFetchFormView } from "./remoteFetchFormView"
import { RemoteFormView } from "./remoteFormView"
import { RemoteSummaryView } from "./remoteSummaryView"

let mockRemote: any
const mockDispatch = jest.fn()

jest.mock("../lib/redux", () => ({
    ...jest.requireActual("../lib/redux/slices/remote/remoteForm"),
    ...jest.requireActual("../lib/redux/slices/remote/remoteFetchForm"),
    ...jest.requireActual("../lib/redux/slices/remote/remote.reduce"),
    useSelector: (select: (s: unknown) => unknown) => select({ remote: mockRemote }),
    useDispatch: () => mockDispatch,
    selectRemoteForm: (s: any) => s.remote.form,
    selectRemotePlan: (s: any) => s.remote.plan,
    selectRemoteProgress: (s: any) => s.remote.progress,
    selectRemoteSummary: (s: any) => s.remote.summary,
    selectRemoteError: (s: any) => s.remote.error,
    selectRemoteSource: (s: any) => s.remote.source,
    selectRemoteFetch: (s: any) => s.remote.fetch,
    selectRemoteDbInfo: (s: any) => s.remote.dbInfo,
    selectRemoteDbError: (s: any) => s.remote.dbError,
    RemoteRunCopy: (planId: string) => ({ type: "test/RemoteRunCopy", planId }),
    RemoteSendFetch: (source: string) => ({ type: "test/RemoteSendFetch", source }),
    RemoteChooseDb: (destFolder: string) => ({ type: "test/RemoteChooseDb", destFolder }),
    RemoteReadDb: (path: string) => ({ type: "test/RemoteReadDb", path }),
    RemoteRun: (planId: string) => ({ type: "test/RemoteRun", planId }),
    RemoteCancel: () => ({ type: "test/RemoteCancel" }),
    RemoteSendPlan: (form: unknown) => ({ type: "test/RemoteSendPlan", form }),
    RemoteChooseFolder: () => ({ type: "test/RemoteChooseFolder" }),
    RemoteShowInFolder: (folder: string) => ({ type: "test/RemoteShowInFolder", folder }),
    RemoteOpenInApp: (folder: string) => ({ type: "test/RemoteOpenInApp", folder }),
}))

const form = {
    algorithm: "pixel", username: "maloi", host: "nas.local", port: "", reportPath: "/srv/media/tmp/reports/r.json",
    maxGroups: "10", destFolder: "C:\\dest", reloadServerDb: false,
}
const plan: RemotePlan = {
    planId: "plan-7", source: "algorithm", algorithm: "pixel", query: null, passedOver: null, serverRoot: "/srv/media", destFolder: "C:\\dest", groupsAvailable: 9, groups: 2,
    files: 3, totalBytes: 3000, overwrites: 1, alreadyGone: 0,
    skipped: [{ relPath: "<folder>/AUX.jpg", reason: "invalid-windows-name" }], skippedTotal: 1, sample: ["<folder>/a.jpg"],
    serverDbBytes: 2048, serverDbFile: "server_nas.local_srv.media.db", serverDbAction: "download", serverDbSavedBytes: null,
    freeBytes: null, lock: "free", warnings: [],
}
const progress: RemoteProgress = {
    runId: "r", source: "algorithm", phase: "download", filesTotal: 3, filesDone: 1, filesVerified: 1, bytesTotal: 3000, bytesDone: 1000,
    current: ["<folder>/b.jpg"], phaseDone: 0, phaseTotal: 0, skippedCount: 1,
    errors: [{ relPath: "<folder>/c.jpg", reason: "md5-mismatch" }], cancelRequested: false,
}

const typesSent = () => mockDispatch.mock.calls.map(c => c[0].type)

beforeEach(() => {
    mockDispatch.mockClear()
    mockRemote = { screen: "confirm", form, plan, progress: null, summary: null, error: null }
})

const runButton = () => screen.getByRole("button", { name: /copy and delete originals/i })

describe("RemotePlanView (confirm step)", () => {
    it("says in plain words that originals are deleted from the server, and that nothing changed yet", () => {
        render(<RemotePlanView />)
        expect(screen.getByText(/original files are DELETED from the server/i)).toBeInTheDocument()
        expect(screen.getByText(/nothing has been changed yet/i)).toBeInTheDocument()
        expect(screen.getByText("nas.local")).toBeInTheDocument()
    })
    it("lists the files that stay on the server and why", () => {
        render(<RemotePlanView />)
        expect(screen.getByText(/1 file\(s\) will NOT be moved/i)).toBeInTheDocument()
        expect(screen.getByText(/<folder>\/AUX\.jpg/)).toBeInTheDocument()
        expect(screen.getByText(/Name not valid on Windows/)).toBeInTheDocument()
    })
    it("the real move stays disabled until the user ticks that they understand", () => {
        render(<RemotePlanView />)
        expect(runButton()).toBeDisabled()
        fireEvent.click(runButton())
        expect(mockDispatch).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole("checkbox", { name: /originals are deleted from the server/i }))
        expect(runButton()).toBeEnabled()
        fireEvent.click(runButton())
        expect(mockDispatch.mock.calls).toEqual([[{ type: "test/RemoteRun", planId: "plan-7" }]])
    })
    it("cannot run a plan with nothing to copy", () => {
        mockRemote.plan = { ...plan, files: 0, totalBytes: 0 }
        render(<RemotePlanView />)
        fireEvent.click(screen.getByRole("checkbox"))
        expect(runButton()).toBeDisabled()
        expect(screen.getByText(/nothing to copy/i)).toBeInTheDocument()
    })
    it("warns when the destination looks too small", () => {
        mockRemote.plan = { ...plan, freeBytes: 10 }
        render(<RemotePlanView />)
        expect(screen.getByText(/may not have enough free space/i)).toBeInTheDocument()
    })
    it.each([
        ["download", {}, /Downloaded \(2.0 KB\) and saved as server_nas\.local_srv\.media\.db/],
        ["reuse", { serverDbAction: "reuse", serverDbBytes: null, serverDbSavedBytes: 4096 }, /Saved copy reused \(4.0 KB\): server_nas\.local_srv\.media\.db/],
        ["reload", { serverDbAction: "reload", serverDbSavedBytes: 4096 }, /Saved copy \(4.0 KB\) replaced by a new download \(2.0 KB\)/],
        ["none", { serverDbAction: "none", serverDbBytes: null }, /^None on the server$/],
    ] as const)("says what happens to the server database (%s)", (_why, patch, text) => {
        mockRemote.plan = { ...plan, ...patch }
        render(<RemotePlanView />)
        expect(screen.getByText(text)).toBeInTheDocument()
    })
    it("Back returns to the form without running anything", () => {
        render(<RemotePlanView />)
        fireEvent.click(screen.getByRole("button", { name: /^back$/i }))
        expect(typesSent()).toEqual(["remote/remoteBackToForm"])
    })
})

describe("a copy-only plan (list or sample)", () => {
    const copy: RemotePlan = {
        ...plan, planId: "plan-8", source: "sample", algorithm: null, groups: 0, groupsAvailable: 0, skipped: [], skippedTotal: 0,
        query: "only video; cat >= 50%", passedOver: { inDestination: 4, gone: 1, unusable: 0 },
    }
    it("says nothing is deleted, shows the query, and downloads without a tick", () => {
        mockRemote.plan = copy
        render(<RemotePlanView />)
        expect(screen.queryByText(/DELETED/)).toBeNull()
        expect(screen.queryByRole("checkbox")).toBeNull()
        expect(screen.getByText(/nothing is deleted or changed on the server/i)).toBeInTheDocument()
        expect(screen.getByText("only video; cat >= 50%")).toBeInTheDocument()
        expect(screen.getByText(/4 already here, 1 gone from the server/)).toBeInTheDocument()
        fireEvent.click(screen.getByRole("button", { name: "Download" }))
        expect(mockDispatch.mock.calls).toEqual([[{ type: "test/RemoteRunCopy", planId: "plan-8" }]])
    })
    it("a list names the files that were not found", () => {
        mockRemote.plan = { ...copy, source: "list", query: null, passedOver: null, skipped: [{ relPath: "x/none.jpg", reason: "not-found" }], skippedTotal: 1 }
        render(<RemotePlanView />)
        expect(screen.getByText("1 file(s) will NOT be copied")).toBeInTheDocument()
        expect(screen.getByText(/Not found on the server/)).toBeInTheDocument()
    })
    it("the progress and the summary never speak of deleted originals", () => {
        mockRemote = { ...mockRemote, progress: { ...progress, source: "list" }, summary: {
            runId: "r", source: "list", outcome: "completed-with-errors", destFolder: "C:\\dest", groups: 0, filesVerified: 2, bytesVerified: 2, mediaRowsImported: 2,
            cacheFilesCopied: 0, cacheDeleted: 0, serverDeleted: 0, serverKept: 2, skipped: [], skippedTotal: 1, notes: [], warnings: [], durationMs: 1,
        } }
        render(<><RemoteProgressView /><RemoteSummaryView /></>)
        expect(screen.queryByText(/originals? (is|are)? ?(deleted|kept)/i)).toBeNull()
        expect(screen.getByText(/some files were not copied/i)).toBeInTheDocument()
    })
})

describe("RemoteFetchFormView", () => {
    const dbInfo = {
        path: "C:\\a.db", serverRoot: "/srv/media", media: { image: 1200, gif: 3, video: 40 }, classNames: ["cat", "dog"],
        groups: [{ name: "pets", expr: "0 || 1", ast: { op: "or", args: [{ op: "class", id: 0 }, { op: "class", id: 1 }] } }],
    }
    const fetch = { dbPath: "C:\\a.db", pathList: "/srv/media/a.jpg\n/srv/media/b.jpg", mediaType: "all", sampleSize: "10", classFilter: [], classPresence: "" }
    const open = (source: "list" | "sample", o: Record<string, unknown> = {}) => {
        mockRemote = { ...mockRemote, screen: "form", source, plan: null, form, fetch, dbInfo, dbError: null, ...o }
        render(<RemoteFetchFormView />)
    }
    const send = () => screen.getByRole("button", { name: "Send" })

    it("sends a list of paths", () => {
        open("list")
        expect(screen.getByText(/Server folder \/srv\/media - 1,243 media, 2 classes, 1 groups/)).toBeInTheDocument()
        expect(screen.getByText("2 file(s)")).toBeInTheDocument()
        fireEvent.click(send())
        expect(mockDispatch.mock.calls).toEqual([[{ type: "test/RemoteSendFetch", source: "list" }]])
    })
    it("names the line of a bad path and keeps Send disabled", () => {
        open("list", { fetch: { ...fetch, pathList: "/srv/media/a.jpg\n\nb.jpg" } })
        expect(screen.getByText(/^Line 3: Must be an absolute path/)).toBeInTheDocument()
        expect(send()).toBeDisabled()
    })
    it("the sample form offers the same class conditions as the local filter", () => {
        open("sample")
        expect(send()).toBeEnabled()
        fireEvent.click(screen.getByRole("button", { name: "NOT" }))
        expect(mockDispatch.mock.calls[0][0]).toMatchObject({ type: "remote/setRemoteFetch", payload: { classFilter: [[{ className: "", negate: true }]] } })
    })
    it("a remembered database is read again, and Send waits for it", () => {
        open("sample", { dbInfo: null })
        expect(mockDispatch.mock.calls).toEqual([[{ type: "test/RemoteReadDb", path: "C:\\a.db" }]])
        expect(send()).toBeDisabled()
    })
    it("a database that cannot be read shows why and is not asked again", () => {
        open("list", { dbInfo: null, dbError: "This file is not an index database of the app." })
        expect(screen.getByText(/not an index database/)).toBeInTheDocument()
        expect(mockDispatch).not.toHaveBeenCalled()
        expect(send()).toBeDisabled()
    })
})

describe("RemoteProgressView", () => {
    beforeEach(() => { mockRemote = { ...mockRemote, screen: "running", progress } })

    it("offers Cancel and nothing else (no back/close while running)", () => {
        render(<RemoteProgressView />)
        expect(screen.getAllByRole("button").map(b => b.textContent)).toEqual(["Cancel"])
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
        expect(typesSent()).toEqual(["test/RemoteCancel"])
    })
    it("shows that cancelling waits for the files in flight, and cannot be pressed twice", () => {
        mockRemote.progress = { ...progress, cancelRequested: true }
        render(<RemoteProgressView />)
        expect(screen.getByRole("button", { name: /cancelling - finishing files in progress/i })).toBeDisabled()
    })
    it("shows counts, the current file and the problems list", () => {
        render(<RemoteProgressView />)
        expect(screen.getByText("1 / 3")).toBeInTheDocument()
        expect(screen.getByText("<folder>/b.jpg")).toBeInTheDocument()
        expect(screen.getByText(/<folder>\/c\.jpg/)).toBeInTheDocument()
        expect(screen.getByText(/MD5 mismatch/)).toBeInTheDocument()
        expect(screen.getByText(/nothing is deleted if you cancel before the removal phase/i)).toBeInTheDocument()
    })
})

describe("RemoteFormView", () => {
    beforeEach(() => { mockRemote = { ...mockRemote, screen: "form", plan: null } })
    const send = () => screen.getByRole("button", { name: "Send" })

    it("Send builds a plan from a valid form", () => {
        render(<RemoteFormView />)
        expect(send()).toBeEnabled()
        fireEvent.click(send())
        expect(mockDispatch.mock.calls).toEqual([[{ type: "test/RemoteSendPlan", form }]])
    })
    it.each([
        ["no destination folder", { destFolder: "" }],
        ["a relative report path", { reportPath: "tmp/reports/r.json" }],
        ["a shell character in the host", { host: "nas;reboot" }],
        ["zero groups", { maxGroups: "0" }],
    ])("Send stays disabled with %s", (_why, patch) => {
        mockRemote.form = { ...form, ...patch }
        render(<RemoteFormView />)
        expect(send()).toBeDisabled()
    })
    it("the reload box of the server database starts unticked and updates the form", () => {
        render(<RemoteFormView />)
        const box = screen.getByRole("checkbox", { name: /delete the saved server database and download it again/i })
        expect(box).not.toBeChecked()
        fireEvent.click(box)
        expect(mockDispatch.mock.calls).toEqual([[expect.objectContaining({ type: "remote/setRemoteForm", payload: { reloadServerDb: true } })]])
    })
    it("shows the error of a failed plan", () => {
        mockRemote.error = { code: "lock-busy", message: "the LSR CLI is running on the server (pid 42)" }
        render(<RemoteFormView />)
        expect(screen.getByText(/the LSR CLI is running on the server/)).toBeInTheDocument()
    })
})

describe("RemoteSummaryView", () => {
    const summary = {
        runId: "r", source: "algorithm", outcome: "completed-with-errors", destFolder: "C:\\dest", groups: 2, filesVerified: 2, bytesVerified: 2000,
        mediaRowsImported: 2, cacheFilesCopied: 4, cacheDeleted: 4, serverDeleted: 2, serverKept: 1,
        skipped: [{ relPath: "<folder>/CON.jpg", reason: "invalid-windows-name" }], skippedTotal: 1, notes: [], warnings: [], durationMs: 61000,
    } as RemoteSummary
    beforeEach(() => { mockRemote = { ...mockRemote, screen: "summary", plan: null, summary } })

    it("lists the files that stayed on the server", () => {
        render(<RemoteSummaryView />)
        expect(screen.getByText(/1 file\(s\) were not moved and stay on the server/)).toBeInTheDocument()
        expect(screen.getByText(/<folder>\/CON\.jpg/)).toBeInTheDocument()
    })
    it("Open folder in the app is disabled when nothing was copied", () => {
        mockRemote.summary = { ...summary, filesVerified: 0 }
        render(<RemoteSummaryView />)
        expect(screen.getByRole("button", { name: /open folder in the app/i })).toBeDisabled()
    })
    it("opens the destination or goes back to the normal view", () => {
        render(<RemoteSummaryView />)
        fireEvent.click(screen.getByRole("button", { name: /open folder in the app/i }))
        fireEvent.click(screen.getByRole("button", { name: /back to normal view/i }))
        expect(mockDispatch.mock.calls.map(c => c[0])).toEqual([
            { type: "test/RemoteOpenInApp", folder: "C:\\dest" },
            expect.objectContaining({ type: "remote/closeRemoteScreen" }),
        ])
    })
})
