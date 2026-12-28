/**
 * @jest-environment node
 */
// remote/pathMap.ts + plan.normalizeReportPaths - which server paths may be
// touched at all (inside report.root, no escaping) and which names the
// Windows destination cannot hold (those stay on the server, never deleted).
import os from "os"
import path from "path"
import {
    absoluteMemberPath, createCaseCollisionGuard, destPathFor, isAppTmpPath, posixInside, relativeMemberPath, windowsPathProblem,
} from "../../remote/pathMap"
import { normalizeReportPaths } from "../../remote/plan"

const ROOT = "/opt/huge/maloi"

describe("posixInside", () => {
    it.each([
        [`${ROOT}/a/b.jpg`, "a/b.jpg"],
        [`${ROOT}/b.jpg`, "b.jpg"],
        [`${ROOT}//a//b.jpg`, "a/b.jpg"],
        [`${ROOT}/a/./b.jpg`, "a/b.jpg"],
        [`${ROOT}/a/../b.jpg`, "b.jpg"],
        [`${ROOT}/..hidden.jpg`, "..hidden.jpg"],
        [`${ROOT}/a b/it's "x".jpg`, `a b/it's "x".jpg`],
        [`${ROOT}/a/`, "a"],
    ])("%p is inside as %p", (p, rel) => {
        expect(posixInside(ROOT, p)).toBe(rel)
    })
    it.each([
        ["a parent escape", `${ROOT}/../etc/passwd`],
        ["a deeper parent escape", `${ROOT}/a/../../x`],
        ["many parents", `${ROOT}/../../../../etc/shadow`],
        ["a sibling sharing the prefix", "/opt/huge/maloi2/x.jpg"],
        ["a sibling with a dash", "/opt/huge/maloi-old/x.jpg"],
        ["the root itself", ROOT],
        ["the root with a slash", `${ROOT}/`],
        ["the root via '.'", `${ROOT}/.`],
        ["the root via a/..", `${ROOT}/a/..`],
        ["an unrelated path", "/etc/passwd"],
        ["a relative path", "a/b.jpg"],
        ["an empty path", ""],
    ])("refuses %s", (_why, p) => {
        expect(posixInside(ROOT, p)).toBeNull()
    })
    it("accepts a root written with a trailing slash or double slashes", () => {
        expect(posixInside(`${ROOT}/`, `${ROOT}/a.jpg`)).toBe("a.jpg")
        expect(posixInside("/opt//huge/maloi", `${ROOT}/a.jpg`)).toBe("a.jpg")
    })
    it("refuses everything when the root is '/' or relative", () => {
        expect(posixInside("/", "/etc/passwd")).toBeNull()
        expect(posixInside("//", "/etc/passwd")).toBeNull()
        expect(posixInside("opt/huge", "/opt/huge/a.jpg")).toBeNull()
    })
})

describe("relativeMemberPath / absoluteMemberPath", () => {
    it("takes absolute members and members relative to the root", () => {
        expect(relativeMemberPath(ROOT, `${ROOT}/a/b.jpg`)).toBe("a/b.jpg")
        expect(relativeMemberPath(ROOT, "a/b.jpg")).toBe("a/b.jpg")
    })
    it("refuses a relative member that climbs out", () => {
        expect(relativeMemberPath(ROOT, "../etc/passwd")).toBeNull()
        expect(relativeMemberPath(ROOT, "a/../../x")).toBeNull()
    })
    it("absoluteMemberPath joins with POSIX separators", () => {
        expect(absoluteMemberPath(`${ROOT}/`, "a/b.jpg")).toBe(`${ROOT}/a/b.jpg`)
    })
})

describe("normalizeReportPaths", () => {
    const report = (root: string, paths: string[]) => ({
        root,
        groups: [{
            algorithm: "pixel", groupId: "g",
            members: paths.map((p, i) => ({ id: `id${i}`, path: p, size: 1, kind: "image", mime: "image/jpeg", hasAudio: false, contentMd5: null, missing: false, role: "keep" })),
        }],
    })
    it("drops the root's trailing slash and makes every member absolute and normalized", () => {
        const r = normalizeReportPaths(report(`${ROOT}/`, [`${ROOT}//a/./b.jpg`, "c/d.jpg", `${ROOT}/../etc/passwd`]))
        expect(r.root).toBe(ROOT)
        expect(r.groups[0].members.map(m => m.path)).toEqual([`${ROOT}/a/b.jpg`, `${ROOT}/c/d.jpg`, "/opt/huge/etc/passwd"])
        // ...so the escape is now plainly outside the root.
        expect(posixInside(r.root, r.groups[0].members[2].path)).toBeNull()
    })
    it("does not mutate the parsed report", () => {
        const input = report(ROOT, ["c/d.jpg"])
        normalizeReportPaths(input)
        expect(input.groups[0].members[0].path).toBe("c/d.jpg")
    })
})

describe("windowsPathProblem", () => {
    const DEST = "C:\\Users\\me\\dest"
    const win = (rel: string) => windowsPathProblem(rel, DEST, "win32")

    it("accepts ordinary names, spaces, quotes ' and unicode", () => {
        for (const rel of ["a/b.jpg", "My Photos/it's here.jpg", "fotos/ação.png", "a/.hidden", "a/b..c.jpg", "CONSOLE.jpg", "xcon.jpg", "COM10.jpg", "LPT0.txt"]) {
            expect([rel, win(rel)]).toEqual([rel, null])
        }
    })
    it.each(["<", ">", ":", "\"", "|", "?", "*", "\\"])("refuses the character %p (file and folder)", (ch) => {
        expect(win(`a/b${ch}c.jpg`)).toEqual(expect.objectContaining({ reason: "invalid-windows-name" }))
        expect(win(`a${ch}b/c.jpg`)).toEqual(expect.objectContaining({ reason: "invalid-windows-name" }))
    })
    it.each([1, 9, 10, 13, 27, 31])("refuses the control character %p", (code) => {
        expect(win(`a/b${String.fromCharCode(code)}c.jpg`)).toEqual(expect.objectContaining({ reason: "invalid-windows-name" }))
    })
    it("allows the printable punctuation Windows accepts", () => {
        expect(win("a/b c!#$%&'()+,;=@[]^_`{}~.jpg")).toBeNull()
    })
    it.each(["a/b.", "a/b ", "a./b.jpg", "a /b.jpg", "a/b.jpg.", "a/..."])("refuses a trailing dot or space in %p", (rel) => {
        expect(win(rel)).toEqual(expect.objectContaining({ reason: "invalid-windows-name" }))
    })
    it.each(["CON", "con.txt", "Con.Jpg", "PRN.jpg", "AUX", "aux.tar.gz", "NUL", "nul.jpg", "COM1", "com9.png", "LPT1.jpg", "LPT9", "COM¹.jpg", "lpt³"])(
        "refuses the reserved name %p as a file and as a folder", (name) => {
            expect(win(`a/${name}`)).toEqual(expect.objectContaining({ reason: "invalid-windows-name" }))
            expect(win(`${name}/x.jpg`)).toEqual(expect.objectContaining({ reason: "invalid-windows-name" }))
        })
    it("refuses a segment longer than 255 characters as an invalid name", () => {
        // 255 is a legal segment (here only too long as a whole path); 256 is not.
        expect(win(`a/${"x".repeat(251)}.jpg`)).not.toEqual(expect.objectContaining({ reason: "invalid-windows-name" }))
        expect(win(`a/${"x".repeat(252)}.jpg`)).toEqual(expect.objectContaining({ reason: "invalid-windows-name" }))
    })
    it("refuses a full destination path over 259 characters", () => {
        // DEST + "\" + rel, with rel = "a/" + name + ".jpg"
        const nameFor = (total: number) => "x".repeat(total - DEST.length - 1 - 2 - 4)
        const fits = `a/${nameFor(259)}.jpg`
        expect(path.win32.join(DEST, fits).length).toBe(259)
        expect(win(fits)).toBeNull()
        const over = `a/${nameFor(260)}.jpg`
        expect(path.win32.join(DEST, over).length).toBe(260)
        expect(win(over)).toEqual(expect.objectContaining({ reason: "path-too-long" }))
    })
    it("long paths count against the chosen destination, not just the relative path", () => {
        const rel = `a/${"x".repeat(200)}.jpg`
        expect(windowsPathProblem(rel, "C:\\d", "win32")).toBeNull()
        expect(windowsPathProblem(rel, `C:\\${"d".repeat(60)}`, "win32")).toEqual(expect.objectContaining({ reason: "path-too-long" }))
    })
    it.each(["linux", "darwin"])("accepts every Linux name on %p", (platform) => {
        for (const rel of ["a/b:c.jpg", "a/CON", "a/b.", "a/b ", `a/${"x".repeat(300)}`]) {
            expect(windowsPathProblem(rel, "/home/me/dest", platform)).toBeNull()
        }
    })
})

describe("createCaseCollisionGuard", () => {
    it.each(["win32", "darwin"])("case-insensitive on %p: the first claim wins, a case variant is refused", (platform) => {
        const g = createCaseCollisionGuard(platform)
        expect(g.claim("A/x.jpg")).toBe(true)
        expect(g.claim("a/X.JPG")).toBe(false)
        expect(g.claim("a/X.JPG")).toBe(false)
        expect(g.claim("A/y.jpg")).toBe(true)
        expect(g.claim("FOLDER/Y.JPG")).toBe(true)
    })
    it("case-sensitive on linux: case variants are different files", () => {
        const g = createCaseCollisionGuard("linux")
        expect(g.claim("A/x.jpg")).toBe(true)
        expect(g.claim("a/X.JPG")).toBe(true)
        expect(g.claim("A/x.jpg")).toBe(false)
    })
    it("each guard starts empty (one per plan)", () => {
        createCaseCollisionGuard("win32").claim("a.jpg")
        expect(createCaseCollisionGuard("win32").claim("A.JPG")).toBe(true)
    })
})

describe("isAppTmpPath", () => {
    it.each(["tmp/x.jpg", "tmp", "tmp/hashIndex/index.db", "tmp/frames/a_end10s.jpg"])("%p would clobber the destination's own tmp", (rel) => {
        expect(isAppTmpPath(rel)).toBe(true)
    })
    it("a tmp folder at any depth is skipped too (the app's scan skips tmp everywhere)", () => {
        expect(isAppTmpPath("a/tmp/b.jpg")).toBe(true)
        expect(isAppTmpPath("a/b/tmp/c.jpg")).toBe(true)
    })
    it.each(["Tmp/hashIndex/index.db", "TMP/frames/x.jpg", "a/TmP/b.jpg"])("%p is skipped in any case (one folder on Windows)", (rel) => {
        expect(isAppTmpPath(rel)).toBe(true)
    })
    it.each(["tmpx/y.jpg", "a/tmpx/b.jpg", "a/tmp.jpg", "mytmp/a.jpg", "a/b.tmp"])("%p is an ordinary path", (rel) => {
        expect(isAppTmpPath(rel)).toBe(false)
    })
})

describe("destPathFor", () => {
    const dest = path.join(os.tmpdir(), "remote-dest")

    it("places rel below the destination with native separators", () => {
        expect(destPathFor(dest, "a/b.jpg")).toBe(path.join(dest, "a", "b.jpg"))
        expect(destPathFor(dest, "a b/it's.jpg")).toBe(path.join(dest, "a b", "it's.jpg"))
    })
    it("keeps a file whose name merely starts with '..' (it does not escape)", () => {
        expect(destPathFor(dest, "..hidden.jpg")).toBe(path.join(dest, "..hidden.jpg"))
        expect(destPathFor(dest, "a/..b/c.jpg")).toBe(path.join(dest, "a", "..b", "c.jpg"))
    })
    it.each(["../x.jpg", "a/../../x.jpg", "..", "", "."])("refuses %p (would escape or be the destination itself)", (rel) => {
        expect(destPathFor(dest, rel)).toBeNull()
    })
    it("uses Windows rules when told the platform is win32", () => {
        expect(destPathFor("C:\\dest", "a/b.jpg", "win32")).toBe("C:\\dest\\a\\b.jpg")
        expect(destPathFor("C:\\dest", "D:/x.jpg", "win32")).toBeNull()
        expect(destPathFor("C:\\dest", "a\\..\\..\\x.jpg", "win32")).toBeNull()
    })
})
