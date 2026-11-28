// The safety-relevant parts of the Remote screen's views: the real move
// (copy + delete originals) needs an explicit tick, the progress view has no
// way out but Cancel, and Send stays disabled on an invalid form. The redux
// barrel pulls in RTK Query (ESM jest won't transform), so it is replaced by
// the real remote helpers plus a fake store.
import { fireEvent, render, screen } from "@testing-library/react"
import type { RemotePlan, RemoteProgress, RemoteSummary } from "../../types/remote"
import { RemotePlanView } from "./remotePlanView"
import { RemoteProgressView } from "./remoteProgressView"
import { RemoteFormView } from "./remoteFormView"
import { RemoteSummaryView } from "./remoteSummaryView"

let mockRemote: any
const mockDispatch = jest.fn()

jest.mock("../lib/redux", () => ({
    ...jest.requireActual("../lib/redux/slices/remote/remoteForm"),
    ...jest.requireActual("../lib/redux/slices/remote/remote.reduce"),
    useSelector: (select: (s: unknown) => unknown) => select({ remote: mockRemote }),
    useDispatch: () => mockDispatch,
    selectRemoteForm: (s: any) => s.remote.form,
    selectRemotePlan: (s: any) => s.remote.plan,
    selectRemoteProgress: (s: any) => s.remote.progress,
    selectRemoteSummary: (s: any) => s.remote.summary,
    selectRemoteError: (s: any) => s.remote.error,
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
    planId: "plan-7", algorithm: "pixel", serverRoot: "/srv/media", destFolder: "C:\\dest", groupsAvailable: 9, groups: 2,
    files: 3, totalBytes: 3000, overwrites: 1, alreadyGone: 0,
    skipped: [{ relPath: "<folder>/AUX.jpg", reason: "invalid-windows-name" }], skippedTotal: 1, sample: ["<folder>/a.jpg"],
    serverDbBytes: 2048, serverDbFile: "server_nas.local_srv.media.db", serverDbAction: "download", serverDbSavedBytes: null,
    freeBytes: null, lock: "free", warnings: [],
}
const progress: RemoteProgress = {
    runId: "r", phase: "download", filesTotal: 3, filesDone: 1, filesVerified: 1, bytesTotal: 3000, bytesDone: 1000,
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
        runId: "r", outcome: "completed-with-errors", destFolder: "C:\\dest", groups: 2, filesVerified: 2, bytesVerified: 2000,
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
