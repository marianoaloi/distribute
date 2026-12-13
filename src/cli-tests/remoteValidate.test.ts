/**
 * @jest-environment node
 */
// remote/validate.ts - the main process re-validates everything the renderer
// sends (it never trusts the form), and agrees with the renderer's own check
// (src/lib/remote/formValidation.ts) so Send is never enabled for a request
// main would refuse.
import os from "os"
import path from "path"
import { validateFetchRequest, validateRequest } from "../../remote/validate"
import { isRemoteFormValid, toRemoteRequest } from "../lib/redux/slices/remote/remoteForm"
import type { RemoteFormValues } from "../lib/remote/formValidation"

const DEST = path.join(os.tmpdir(), "remote-dest")
const good = (o: Record<string, unknown> = {}) => ({
    algorithm: "pixel", username: "maloi", host: "192.168.1.21", reportPath: "/opt/huge/maloi/tmp/reports/lsr-20261123-083833.json",
    maxGroups: 10, destFolder: DEST, ...o,
})
const refused = (o: Record<string, unknown>) => {
    const r = validateRequest(good(o))
    expect(r.ok).toBe(false)
    if (!r.ok) expect(r.error.code).toBe("invalid-request")
}

describe("validateRequest", () => {
    it("accepts a complete request and returns only the contract's fields", () => {
        const r = validateRequest({ ...good({ port: 2222 }), password: "secret", extra: { x: 1 } })
        expect(r).toEqual({ ok: true, value: good({ port: 2222 }) })
    })
    it("the port is optional", () => {
        const r = validateRequest(good())
        expect(r.ok && r.value).not.toHaveProperty("port")
    })
    it.each([null, undefined, "x", 42, []])("refuses a non-object %p", (raw) => {
        expect(validateRequest(raw).ok).toBe(false)
    })
    it.each(["pixel", "objects", "frames", "blurFrames"])("accepts algorithm %p", (algorithm) => {
        expect(validateRequest(good({ algorithm })).ok).toBe(true)
    })
    it.each(["", "Pixel", "all", 1, null])("refuses algorithm %p", (algorithm) => refused({ algorithm }))
    it.each(["", "-oProxyCommand=x", "a b", "a;b", "$(id)", "a@b", "u".repeat(65), 42, " maloi"])("refuses username %p", (username) => refused({ username }))
    it.each(["", "a b", "nas;reboot", "$(id)", "`id`", "nas/x", "maloi@nas", "-oProxyCommand=x;", "h".repeat(256), "nas\n"])(
        "refuses host %p", (host) => refused({ host }))
    it.each(["nas.local", "fe80::1", "10.0.0.1", "my_host-1"])("accepts host %p", (host) => {
        expect(validateRequest(good({ host })).ok).toBe(true)
    })
    it.each([0, 65536, -22, 22.5, "22", NaN, null])("refuses port %p", (port) => refused({ port }))
    it.each([
        "tmp/reports/r.json", "", "/opt/../etc/r.json", "/opt/huge/..", "/opt/r\n.json", "/opt/r\r.json", "/opt/r\0.json",
        "/" + "a".repeat(4096), 7,
    ])("refuses report path %p", (reportPath) => refused({ reportPath }))
    it("accepts a report path with spaces and quotes", () => {
        expect(validateRequest(good({ reportPath: "/opt/my reports/it's \"x\".json" })).ok).toBe(true)
    })
    it.each([0, -1, 1.5, 100001, "10", NaN, Infinity, null])("refuses maxGroups %p", (maxGroups) => refused({ maxGroups }))
    it.each([1, 100000])("accepts maxGroups %p", (maxGroups) => {
        expect(validateRequest(good({ maxGroups })).ok).toBe(true)
    })
    it("keeps reloadServerDb only when it is true", () => {
        expect(validateRequest(good({ reloadServerDb: true }))).toEqual({ ok: true, value: good({ reloadServerDb: true }) })
        const r = validateRequest(good({ reloadServerDb: false }))
        expect(r.ok && r.value).not.toHaveProperty("reloadServerDb")
    })
    it.each(["true", 1, null, {}])("refuses reloadServerDb %p", (reloadServerDb) => refused({ reloadServerDb }))
    it.each([
        ["empty", ""], ["blank", "   "], ["relative", "dest"], ["a NUL", `${DEST}\0x`], ["not a string", 1],
        ["the filesystem root", path.parse(DEST).root],
    ])("refuses a destination that is %s", (_why, destFolder) => refused({ destFolder }))
})

describe("renderer form validation agrees with main", () => {
    const form = (o: Partial<RemoteFormValues> = {}): RemoteFormValues => ({
        algorithm: "pixel", username: "maloi", host: "nas", port: "", reportPath: "/srv/tmp/reports/r.json", maxGroups: "10",
        destFolder: DEST, reloadServerDb: false, ...o,
    })
    const cases: Array<Partial<RemoteFormValues>> = [
        {}, { port: "2222" }, { port: "0" }, { port: "65536" }, { port: "x" },
        { username: "" }, { username: "a;b" }, { username: "  maloi " }, { host: "nas;x" }, { host: " nas " }, { host: "" },
        { reportPath: "r.json" }, { reportPath: "/a/../r.json" }, { reportPath: "/a/r\n.json" }, { reportPath: " /srv/r.json " },
        { maxGroups: "0" }, { maxGroups: "1.5" }, { maxGroups: "100001" }, { maxGroups: "100000" }, { maxGroups: " 3 " },
        { algorithm: "frames" }, { algorithm: "blurFrames" }, { reloadServerDb: true },
    ]
    it.each(cases)("form %p: main accepts the built request exactly when the form is valid", (patch) => {
        const f = form(patch)
        const rendererOk = isRemoteFormValid(f)
        const mainOk = rendererOk ? validateRequest(toRemoteRequest(f)).ok : false
        expect(mainOk).toBe(rendererOk)
    })
    it("main refuses what the form lets through only for the destination (main checks absolute / not a root)", () => {
        expect(isRemoteFormValid(form({ destFolder: "relative" }))).toBe(true)
        expect(validateRequest(toRemoteRequest(form({ destFolder: "relative" }))).ok).toBe(false)
    })
})

describe("validateFetchRequest (a list of paths, a sample)", () => {
    const DB = path.join(os.tmpdir(), "server_nas_opt.huge.maloi.db")
    const fetchOf = (o: Record<string, unknown> = {}) => ({ username: "maloi", host: "nas", destFolder: DEST, dbPath: DB, query: { kind: "list", paths: ["/opt/a.jpg"] }, ...o })
    const sampleOf = (o: Record<string, unknown> = {}) => fetchOf({ query: { kind: "sample", mediaType: "all", classFilter: [], classPresence: "", size: 10, ...o } })

    it("returns only the contract's fields", () => {
        expect(validateFetchRequest({ ...fetchOf({ port: 22 }), extra: 1 })).toEqual({ ok: true, value: fetchOf({ port: 22 }) })
        const classFilter = [[{ className: "cat", negate: true, score: -50 }], [{ className: "", group: "pets", negate: false, score: null }]]
        expect(validateFetchRequest(sampleOf({ classFilter }))).toEqual({ ok: true, value: sampleOf({ classFilter }) })
    })
    it.each<[string, unknown]>([
        ["no request", null],
        ["a shell character in the host", fetchOf({ host: "nas; reboot" })],
        ["a relative database path", fetchOf({ dbPath: "server.db" })],
        ["a drive root as destination", fetchOf({ destFolder: path.parse(os.tmpdir()).root })],
        ["no query", fetchOf({ query: undefined })],
        ["an empty list", fetchOf({ query: { kind: "list", paths: [] } })],
        ["a relative path in the list", fetchOf({ query: { kind: "list", paths: ["/opt/a.jpg", "b.jpg"] } })],
        ["a path that climbs out", fetchOf({ query: { kind: "list", paths: ["/opt/../etc/shadow"] } })],
        ["a line break in a path", fetchOf({ query: { kind: "list", paths: ["/opt/a\nb"] } })],
        ["an unknown media type", sampleOf({ mediaType: "audio" })],
        ["an unknown presence", sampleOf({ classPresence: "maybe" })],
        ["a sample of zero", sampleOf({ size: 0 })],
        ["a fractional sample", sampleOf({ size: 1.5 })],
        ["a filter that is not a list of groups", sampleOf({ classFilter: [{ className: "cat", negate: false }] })],
        ["a score out of range", sampleOf({ classFilter: [[{ className: "cat", negate: false, score: 101 }]] })],
    ])("refuses %s", (_why, request) => {
        expect(validateFetchRequest(request)).toMatchObject({ ok: false, error: { code: "invalid-request" } })
    })
})
