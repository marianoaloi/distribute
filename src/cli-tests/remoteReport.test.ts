/**
 * @jest-environment node
 */
// remote/reportSelect.ts - reading the CLI's report and choosing what a run
// brings: groups of one algorithm in report order, counting only groups that
// still have a member to bring, so the next run continues where this one
// stopped.
import { parseReport, ReportMember, selectGroups } from "../../remote/reportSelect"
import type { MemberVerdict, ParsedReport } from "../../remote/reportSelect"
import { RemoteFailure } from "../../remote/errors"

const ROOT = "/srv/media"
const member = (name: string, o: Partial<ReportMember> = {}): ReportMember => ({
    id: `id-${name}`, path: `${ROOT}/${name}`, size: 10, kind: "image", mime: "image/jpeg", hasAudio: false,
    contentMd5: `md5-${name}`, missing: false, role: "remove", ...o,
})
const group = (algorithm: string, groupId: string, ...members: ReportMember[]) => ({ algorithm, groupId, members })
const report = (...groups: ReturnType<typeof group>[]): ParsedReport => ({ root: ROOT, groups })

// A fake server: every path is present unless listed as gone/skipped.
const serverCheck = (o: { gone?: string[]; skip?: string[] } = {}) => {
    const asked: string[] = []
    const check = jest.fn(async (m: ReportMember): Promise<MemberVerdict> => {
        asked.push(m.path)
        const rel = m.path.slice(ROOT.length + 1)
        if (o.gone?.includes(rel)) return { kind: "gone" }
        if (o.skip?.includes(rel)) return { kind: "skip", skip: { relPath: rel, reason: "invalid-windows-name" } }
        return { kind: "ok", size: m.size, mtimeSec: 1000 }
    })
    return { check, asked }
}
const rels = (files: Array<{ relPath: string }>) => files.map(f => f.relPath)

describe("parseReport", () => {
    const real = {
        generatedAt: "2026-11-23T08:38:33Z", root: ROOT, maloi: null, stages: [], algorithms: ["pixel"], pixelGroupsSavedAt: 1,
        groups: [{
            algorithm: "pixel", groupId: "g1", survivorId: "id-a", reclaimableBytes: 10,
            members: [member("a.jpg", { role: "keep" }), member("b.jpg")],
        }],
        totals: {},
    }
    it("reads the report shape the CLI writes (extra fields ignored)", () => {
        const r = parseReport(JSON.stringify(real))
        expect(r.root).toBe(ROOT)
        expect(r.groups).toEqual([{ algorithm: "pixel", groupId: "g1", members: [member("a.jpg", { role: "keep" }), member("b.jpg")] }])
    })
    it("fills missing optional member fields with safe values", () => {
        const r = parseReport(JSON.stringify({ root: ROOT, groups: [{ algorithm: "pixel", groupId: "g", members: [{ id: "x", path: "/srv/media/x", missing: "yes", size: "9" }] }] }))
        expect(r.groups[0].members[0]).toEqual({ id: "x", path: "/srv/media/x", size: 0, kind: "", mime: "", hasAudio: false, contentMd5: null, missing: false, role: "" })
    })
    it.each([
        ["not JSON", "{oops"],
        ["an array", "[]"],
        ["null", "null"],
        ["no root", JSON.stringify({ groups: [] })],
        ["a relative root", JSON.stringify({ root: "srv/media", groups: [] })],
        ["a numeric root", JSON.stringify({ root: 5, groups: [] })],
        ["no groups", JSON.stringify({ root: ROOT })],
        ["groups not a list", JSON.stringify({ root: ROOT, groups: {} })],
        ["a group that is not an object", JSON.stringify({ root: ROOT, groups: [5] })],
        ["a group without algorithm", JSON.stringify({ root: ROOT, groups: [{ groupId: "g", members: [] }] })],
        ["a group without groupId", JSON.stringify({ root: ROOT, groups: [{ algorithm: "pixel", members: [] }] })],
        ["a group without members", JSON.stringify({ root: ROOT, groups: [{ algorithm: "pixel", groupId: "g" }] })],
        ["a member that is not an object", JSON.stringify({ root: ROOT, groups: [{ algorithm: "pixel", groupId: "g", members: [null] }] })],
        ["a member without path", JSON.stringify({ root: ROOT, groups: [{ algorithm: "pixel", groupId: "g", members: [{ id: "x" }] }] })],
        ["a member without id", JSON.stringify({ root: ROOT, groups: [{ algorithm: "pixel", groupId: "g", members: [{ path: "/x" }] }] })],
    ])("refuses %s with report-invalid", (_why, text) => {
        let error: unknown
        try { parseReport(text) } catch (e) { error = e }
        expect(error).toBeInstanceOf(RemoteFailure)
        expect(error).toMatchObject({ code: "report-invalid", message: expect.stringMatching(/not a valid LSR report/) })
    })
})

describe("selectGroups", () => {
    const five = report(
        group("pixel", "p1", member("a.jpg"), member("b.jpg")),
        group("objects", "o1", member("c.jpg"), member("d.jpg")),
        group("pixel", "p2", member("e.jpg"), member("f.jpg")),
        group("pixel", "p3", member("g.jpg"), member("h.jpg")),
        group("pixel", "p4", member("i.jpg"), member("j.jpg")),
    )

    it("takes groups of the chosen algorithm in report order, up to maxGroups", async () => {
        const s = await selectGroups(five, "pixel", 2, serverCheck().check)
        expect(s.groupsAvailable).toBe(4)
        expect(s.groups).toBe(2)
        expect(s.selectedGroups.map(g => g.groupId)).toEqual(["p1", "p2"])
        expect(rels(s.files)).toEqual(["a.jpg", "b.jpg", "e.jpg", "f.jpg"])
    })
    it("other algorithms are never selected", async () => {
        const s = await selectGroups(five, "objects", 10, serverCheck().check)
        expect(s.selectedGroups.map(g => g.groupId)).toEqual(["o1"])
        expect(s.groupsAvailable).toBe(1)
    })
    it("maxGroups larger than what is left takes everything", async () => {
        const s = await selectGroups(five, "pixel", 100000, serverCheck().check)
        expect(s.groups).toBe(4)
        expect(s.files).toHaveLength(8)
    })
    it("a group whose members are all gone is skipped and not counted, so the next run continues", async () => {
        // The previous run moved p1 and p2 away.
        const s = await selectGroups(five, "pixel", 2, serverCheck({ gone: ["a.jpg", "b.jpg", "e.jpg", "f.jpg"] }).check)
        expect(s.selectedGroups.map(g => g.groupId)).toEqual(["p3", "p4"])
        expect(s.alreadyGone).toBe(4)
    })
    it("a group with only skipped members (e.g. invalid Windows names) does not count", async () => {
        const s = await selectGroups(five, "pixel", 1, serverCheck({ skip: ["a.jpg", "b.jpg"] }).check)
        expect(s.selectedGroups.map(g => g.groupId)).toEqual(["p2"])
        expect(s.skipped).toEqual([
            { relPath: "a.jpg", reason: "invalid-windows-name" }, { relPath: "b.jpg", reason: "invalid-windows-name" },
        ])
        expect(rels(s.files)).toEqual(["e.jpg", "f.jpg"])
    })
    it("a group counts with one member left; its gone/skipped members are not files", async () => {
        const s = await selectGroups(five, "pixel", 1, serverCheck({ gone: ["a.jpg"] }).check)
        expect(s.selectedGroups.map(g => g.groupId)).toEqual(["p1"])
        expect(rels(s.files)).toEqual(["b.jpg"])
        // The group record keeps every member id (for rebuilding the group in the destination).
        expect(s.selectedGroups[0]).toEqual({ groupId: "p1", memberIds: ["id-a.jpg", "id-b.jpg"], memberRels: ["a.jpg", "b.jpg"] })
    })
    it("members flagged missing in the report are never asked about and count as gone", async () => {
        const r = report(group("pixel", "p1", member("a.jpg", { missing: true }), member("b.jpg")))
        const { check, asked } = serverCheck()
        const s = await selectGroups(r, "pixel", 5, check)
        expect(asked).toEqual([`${ROOT}/b.jpg`])
        expect(s.alreadyGone).toBe(1)
        expect(rels(s.files)).toEqual(["b.jpg"])
    })
    it("a group with only missing members does not count", async () => {
        const r = report(
            group("pixel", "p1", member("a.jpg", { missing: true }), member("b.jpg", { missing: true })),
            group("pixel", "p2", member("c.jpg"), member("d.jpg")),
        )
        const s = await selectGroups(r, "pixel", 1, serverCheck().check)
        expect(s.selectedGroups.map(g => g.groupId)).toEqual(["p2"])
    })
    it("a file in several groups is planned once, with every group and member id", async () => {
        const r = report(
            group("objects", "o1", member("a.jpg"), member("shared.jpg")),
            group("objects", "o2", member("shared.jpg"), member("b.jpg")),
        )
        const { check, asked } = serverCheck()
        const s = await selectGroups(r, "objects", 5, check)
        expect(rels(s.files)).toEqual(["a.jpg", "shared.jpg", "b.jpg"])
        expect(s.files.find(f => f.relPath === "shared.jpg")!.groupIds).toEqual(["o1", "o2"])
        expect(asked.filter(p => p.endsWith("shared.jpg"))).toHaveLength(1)
        expect(s.groups).toBe(2)
    })
    it("a group whose only remaining member was already brought by an earlier group still counts (current rule)", async () => {
        const r = report(
            group("objects", "o1", member("a.jpg"), member("shared.jpg")),
            group("objects", "o2", member("shared.jpg"), member("gone.jpg")),
            group("objects", "o3", member("c.jpg"), member("d.jpg")),
        )
        const s = await selectGroups(r, "objects", 2, serverCheck({ gone: ["gone.jpg"] }).check)
        expect(s.selectedGroups.map(g => g.groupId)).toEqual(["o1", "o2"])
        expect(rels(s.files)).toEqual(["a.jpg", "shared.jpg"])
    })
    it("a skipped or gone member in several groups is listed once", async () => {
        const r = report(
            group("objects", "o1", member("bad:name.jpg"), member("x.jpg")),
            group("objects", "o2", member("bad:name.jpg"), member("y.jpg")),
        )
        const s = await selectGroups(r, "objects", 5, serverCheck({ skip: ["bad:name.jpg"] }).check)
        expect(s.skipped).toHaveLength(1)
    })
    it("the planned file carries the server's size/mtime and the report's facts", async () => {
        const s = await selectGroups(report(group("pixel", "p1", member("v.mp4", { size: 99, kind: "video", mime: "video/mp4", hasAudio: true }))), "pixel", 1, serverCheck().check)
        expect(s.files[0]).toEqual({
            serverPath: `${ROOT}/v.mp4`, relPath: "v.mp4", size: 99, mtimeSec: 1000, memberIds: ["id-v.mp4"], groupIds: ["p1"],
            kind: "video", mime: "video/mp4", hasAudio: true, contentMd5: "md5-v.mp4",
        })
    })
    it("asking ahead never selects beyond maxGroups", async () => {
        const groups = Array.from({ length: 20 }, (_, i) => group("pixel", `p${i}`, member(`f${i}.jpg`)))
        const s = await selectGroups(report(...groups), "pixel", 3, serverCheck().check)
        expect(s.selectedGroups.map(g => g.groupId)).toEqual(["p0", "p1", "p2"])
        expect(s.files).toHaveLength(3)
    })
    it("an empty report selects nothing", async () => {
        const s = await selectGroups(report(), "pixel", 5, serverCheck().check)
        expect(s).toMatchObject({ groupsAvailable: 0, groups: 0, files: [], skipped: [], alreadyGone: 0 })
    })
})
