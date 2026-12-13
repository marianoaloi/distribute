// Pure helpers of the Remote screen: form validation (mirrors the main
// process's remote/validate.ts), the request built from the form, the
// remembered form values, and the formatting used by the progress views.
import type { RemotePhase, RemoteProgress, RemoteSkipReason } from "../../../../../types/remote"
import {
    DEFAULT_REMOTE_FORM, formatBytes, isRemoteFormValid, loadRemoteForm, PHASE_LABELS, progressFraction, RemoteFormValues,
    saveRemoteForm, SKIP_REASON_LABELS, toRemoteRequest, validateRemoteForm,
} from "./remoteForm"

const STORAGE_KEY = "distribute.remote.form"

const validForm = (o: Partial<RemoteFormValues> = {}): RemoteFormValues => ({
    algorithm: "pixel",
    username: "maloi",
    host: "192.168.1.21",
    port: "",
    reportPath: "/opt/huge/maloi/tmp/reports/lsr-20261123-083833.json",
    maxGroups: "10",
    destFolder: "C:\\Users\\me\\remote",
    reloadServerDb: false,
    ...o,
})

const errorsOf = (o: Partial<RemoteFormValues>) => validateRemoteForm(validForm(o))

describe("validateRemoteForm", () => {
    it("accepts a complete form", () => {
        expect(errorsOf({})).toEqual({})
        expect(isRemoteFormValid(validForm())).toBe(true)
    })
    it("the default form is not sendable yet (no user, host, report or destination)", () => {
        expect(Object.keys(validateRemoteForm(DEFAULT_REMOTE_FORM)).sort()).toEqual(["destFolder", "host", "reportPath", "username"])
        expect(isRemoteFormValid(DEFAULT_REMOTE_FORM)).toBe(false)
    })
    it.each(["pixel", "objects", "frames", "blurFrames"])("accepts algorithm %p", (algorithm) => {
        expect(errorsOf({ algorithm: algorithm as RemoteFormValues["algorithm"] })).toEqual({})
    })
    it("rejects an unknown algorithm", () => {
        expect(errorsOf({ algorithm: "nearest" as RemoteFormValues["algorithm"] })).toHaveProperty("algorithm")
    })
    it.each(["maloi", "a", "_svc", "user.name-1", "u".repeat(64), "  maloi  "])("accepts username %p", (username) => {
        expect(errorsOf({ username })).toEqual({})
    })
    it.each(["", "-rf", ".hidden", "a b", "a;b", "a$(id)", "a@b", "u".repeat(65), "naïve"])("rejects username %p", (username) => {
        expect(errorsOf({ username })).toHaveProperty("username")
    })
    it.each(["192.168.1.21", "nas.local", "my-server", "fe80::1", " 10.0.0.1 "])("accepts host %p", (host) => {
        expect(errorsOf({ host })).toEqual({})
    })
    it.each(["", "a b", "host;rm", "$(id)", "host/x", "user@host", "h".repeat(256)])("rejects host %p", (host) => {
        expect(errorsOf({ host })).toHaveProperty("host")
    })
    it.each(["", "22", "1", "65535", " 2222 "])("accepts port %p", (port) => {
        expect(errorsOf({ port })).toEqual({})
    })
    it.each(["0", "65536", "-1", "22a", "2.5", "0x16"])("rejects port %p", (port) => {
        expect(errorsOf({ port })).toHaveProperty("port")
    })
    it.each([
        ["relative", "tmp/reports/r.json"],
        ["a parent segment", "/opt/huge/../etc/r.json"],
        ["a newline", "/opt/r\n.json"],
        ["a carriage return", "/opt/r\r.json"],
        ["a NUL", "/opt/r\u0000.json"],
        ["a folder", "/opt/huge/maloi/tmp/reports/"],
        ["too long", "/" + "a".repeat(4096)],
        ["empty", ""],
    ])("rejects a report path that is %s", (_why, reportPath) => {
        expect(errorsOf({ reportPath })).toHaveProperty("reportPath")
    })
    it("accepts report paths with spaces, quotes and a '..'-prefixed name", () => {
        expect(errorsOf({ reportPath: "/opt/my reports/it's \"here\".json" })).toEqual({})
        expect(errorsOf({ reportPath: "/opt/reports/..old.json" })).toEqual({})
    })
    it.each(["1", "10", "100000", " 7 "])("accepts maxGroups %p", (maxGroups) => {
        expect(errorsOf({ maxGroups })).toEqual({})
    })
    it.each(["", "0", "-1", "1.5", "100001", "abc", "1e3"])("rejects maxGroups %p", (maxGroups) => {
        expect(errorsOf({ maxGroups })).toHaveProperty("maxGroups")
    })
    it("requires a destination folder", () => {
        expect(errorsOf({ destFolder: "" })).toHaveProperty("destFolder")
        expect(errorsOf({ destFolder: "   " })).toHaveProperty("destFolder")
    })
})

describe("toRemoteRequest", () => {
    it("trims the typed fields and turns the numbers into numbers", () => {
        const r = toRemoteRequest(validForm({ username: " maloi ", host: " nas ", reportPath: " /r.json ", maxGroups: " 25 ", port: " 2222 " }))
        expect(r).toEqual({
            algorithm: "pixel", username: "maloi", host: "nas", reportPath: "/r.json", maxGroups: 25, port: 2222,
            destFolder: "C:\\Users\\me\\remote",
        })
    })
    it("omits the port when it is empty (main uses 22)", () => {
        const r = toRemoteRequest(validForm({ port: "  " }))
        expect(r).not.toHaveProperty("port")
    })
    it("asks for a database reload only when the box is ticked", () => {
        expect(toRemoteRequest(validForm({ reloadServerDb: true })).reloadServerDb).toBe(true)
        expect(toRemoteRequest(validForm())).not.toHaveProperty("reloadServerDb")
    })
    it("carries no field beyond the request contract", () => {
        expect(Object.keys(toRemoteRequest(validForm({ port: "22" }))).sort())
            .toEqual(["algorithm", "destFolder", "host", "maxGroups", "port", "reportPath", "username"])
    })
})

describe("loadRemoteForm / saveRemoteForm", () => {
    beforeEach(() => localStorage.clear())
    afterEach(() => jest.restoreAllMocks())

    it("starts from the defaults when nothing was saved", () => {
        expect(loadRemoteForm()).toEqual(DEFAULT_REMOTE_FORM)
    })
    it("round-trips a saved form", () => {
        const form = validForm({ algorithm: "frames", port: "2222" })
        saveRemoteForm(form)
        expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toEqual(form)
        expect(loadRemoteForm()).toEqual(form)
    })
    it("keeps only known string fields and falls back to pixel for an unknown algorithm", () => {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ algorithm: "evil", username: "maloi", maxGroups: 50, password: "x", host: null }))
        const form = loadRemoteForm()
        expect(form).toEqual({ ...DEFAULT_REMOTE_FORM, username: "maloi" })
        expect(form).not.toHaveProperty("password")
    })
    it("never restores a ticked reload box", () => {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...validForm(), reloadServerDb: true }))
        expect(loadRemoteForm().reloadServerDb).toBe(false)
    })
    it("ignores a corrupt entry", () => {
        localStorage.setItem(STORAGE_KEY, "{not json")
        expect(loadRemoteForm()).toEqual(DEFAULT_REMOTE_FORM)
    })
    it("survives storage that throws (private mode, blocked site data)", () => {
        jest.spyOn(Storage.prototype, "getItem").mockImplementation(() => { throw new Error("denied") })
        jest.spyOn(Storage.prototype, "setItem").mockImplementation(() => { throw new Error("denied") })
        expect(loadRemoteForm()).toEqual(DEFAULT_REMOTE_FORM)
        expect(() => saveRemoteForm(validForm())).not.toThrow()
    })
})

describe("formatBytes", () => {
    it.each([
        [0, "0 B"], [1023, "1023 B"], [1024, "1.0 KB"], [1536, "1.5 KB"],
        [150 * 1024 * 1024, "150 MB"], [234 * 1024 ** 3, "234 GB"], [3 * 1024 ** 5, "3072 TB"],
    ])("%p -> %p", (bytes, text) => {
        expect(formatBytes(bytes)).toBe(text)
    })
    it.each([-1, NaN, Infinity])("is 0 B for %p", (bytes) => {
        expect(formatBytes(bytes)).toBe("0 B")
    })
})

const progress = (o: Partial<RemoteProgress>): RemoteProgress => ({
    runId: "r", source: "algorithm", phase: "download", filesTotal: 0, filesDone: 0, filesVerified: 0, bytesTotal: 0, bytesDone: 0,
    current: [], phaseDone: 0, phaseTotal: 0, skippedCount: 0, errors: [], cancelRequested: false, ...o,
})

describe("progressFraction", () => {
    it("measures the download phase in bytes", () => {
        expect(progressFraction(progress({ phase: "download", bytesDone: 25, bytesTotal: 100, phaseDone: 9, phaseTotal: 10 }))).toBe(0.25)
    })
    it.each(["database", "import", "cleanup"] as RemotePhase[])("measures %p by phaseDone/phaseTotal", (phase) => {
        expect(progressFraction(progress({ phase, phaseDone: 3, phaseTotal: 4, bytesDone: 0, bytesTotal: 100 }))).toBe(0.75)
    })
    it.each(["connecting", "finishing"] as RemotePhase[])("has no measurable total in %p", (phase) => {
        expect(progressFraction(progress({ phase, phaseDone: 1, phaseTotal: 2, bytesDone: 1, bytesTotal: 2 }))).toBeNull()
    })
    it("is null with a zero total and clamped to 0..1", () => {
        expect(progressFraction(progress({ phase: "download", bytesDone: 5, bytesTotal: 0 }))).toBeNull()
        expect(progressFraction(progress({ phase: "download", bytesDone: 150, bytesTotal: 100 }))).toBe(1)
        expect(progressFraction(progress({ phase: "import", phaseDone: -3, phaseTotal: 10 }))).toBe(0)
    })
})

describe("labels", () => {
    // Every reason of types/remote.ts: a reason without a label would show
    // "undefined" next to a file that stays on the server.
    const REASONS: RemoteSkipReason[] = [
        "not-found", "invalid-windows-name", "path-too-long", "case-collision", "outside-root", "app-tmp-folder", "symlink",
        "not-regular-file", "changed-since-plan", "download-failed", "size-mismatch", "md5-mismatch", "write-failed",
        "timeout", "network", "delete-refused", "delete-refused-changed", "delete-failed",
    ]
    it("names every skip reason", () => {
        for (const r of REASONS) expect(SKIP_REASON_LABELS[r]).toMatch(/\S/)
        expect(Object.keys(SKIP_REASON_LABELS).sort()).toEqual([...REASONS].sort())
    })
    it("names every phase", () => {
        const phases: RemotePhase[] = ["connecting", "database", "download", "import", "cleanup", "finishing"]
        expect(Object.keys(PHASE_LABELS).sort()).toEqual([...phases].sort())
        for (const p of phases) expect(PHASE_LABELS[p]).toMatch(/\S/)
    })
})
