/**
 * @jest-environment node
 */
// remote/idRemap.ts - the server DB of an older CLI keys media by the MD5 of
// the ABSOLUTE server path; the destination keys them by the MD5 of the
// path relative to the folder. Every derived name (item ids, frame files,
// thumbnail) follows the new id.
import crypto from "crypto"
import os from "os"
import path from "path"
import { cacheNamesFor, newMediaId, remapItemId, remapThumbPath, storedToRelative } from "../../remote/idRemap"
import { mediaIdFor } from "../../thumbnails/cache"
import { setActiveFolder } from "../../DirectorioCache"

const md5 = (s: string) => crypto.createHash("md5").update(s).digest("hex")
const ROOT = "/opt/huge/maloi"
const REL = "fotos/2019/it's a b.jpg"
const OLD = md5(`${ROOT}/${REL}`)
const NEW = md5(REL)

describe("newMediaId", () => {
    it("is the id the app itself gives the file once the destination is opened", () => {
        const dest = path.join(os.tmpdir(), "remote-dest")
        setActiveFolder(dest)
        expect(newMediaId(REL)).toBe(mediaIdFor(path.join(dest, ...REL.split("/"))))
    })
    it("differs from the older CLI's id (MD5 of the absolute server path)", () => {
        expect(newMediaId(REL)).toBe(NEW)
        expect(newMediaId(REL)).not.toBe(OLD)
    })
})

describe("storedToRelative", () => {
    it.each([
        [`${ROOT}/${REL}`, REL],
        [`${ROOT}//fotos/./a.jpg`, "fotos/a.jpg"],
        ["fotos/a.jpg", "fotos/a.jpg"],
        ["./fotos/a.jpg", "fotos/a.jpg"],
    ])("%p -> %p", (stored, rel) => {
        expect(storedToRelative(stored, ROOT)).toBe(rel)
    })
    it.each([
        ["an absolute path outside the root", "/etc/passwd"],
        ["a sibling of the root", "/opt/huge/maloi2/a.jpg"],
        ["the root itself", ROOT],
        ["an escape", `${ROOT}/../x.jpg`],
        ["a relative escape", "../x.jpg"],
        ["a relative escape inside", "a/../../x.jpg"],
        ["empty", ""],
        ["null", null],
    ])("is null for %s", (_why, stored) => {
        expect(storedToRelative(stored, ROOT)).toBeNull()
    })
})

describe("remapItemId", () => {
    it("re-keys an image item and every frame item of the media", () => {
        expect(remapItemId(OLD, NEW, OLD)).toBe(NEW)
        for (const pos of ["start10s", "end10s", "pct50", "pct10"]) expect(remapItemId(OLD, NEW, `${OLD}_${pos}`)).toBe(`${NEW}_${pos}`)
    })
    it("is null for an item of another media or an unknown id format", () => {
        expect(remapItemId(OLD, NEW, md5("other"))).toBeNull()
        expect(remapItemId(OLD, NEW, `${md5("other")}_end10s`)).toBeNull()
        expect(remapItemId(OLD, NEW, `${OLD}x`)).toBeNull()
        expect(remapItemId(OLD, NEW, `${md5("content")}${OLD}`)).toBeNull() // contentMd5 + id (64 chars)
        expect(remapItemId(OLD, NEW, "")).toBeNull()
    })
})

describe("remapThumbPath", () => {
    it("an absolute server thumbnail becomes tmp/frames/<newId>_end10s.jpg", () => {
        expect(remapThumbPath(`${ROOT}/tmp/frames/${OLD}_end10s.jpg`, OLD, NEW)).toBe(`tmp/frames/${NEW}_end10s.jpg`)
    })
    it("a relative or backslashed one too", () => {
        expect(remapThumbPath(`tmp/frames/${OLD}_end10s.jpg`, OLD, NEW)).toBe(`tmp/frames/${NEW}_end10s.jpg`)
        expect(remapThumbPath(`tmp\\frames\\${OLD}_end10s.jpg`, OLD, NEW)).toBe(`tmp/frames/${NEW}_end10s.jpg`)
    })
    it("a thumbnail keyed by something else (contentMd5) keeps its name", () => {
        const c = md5("content")
        expect(remapThumbPath(`${ROOT}/tmp/frames/${c}_end10s.jpg`, OLD, NEW)).toBe(`tmp/frames/${c}_end10s.jpg`)
    })
    it("no thumbnail, or a non-jpg placeholder, is null", () => {
        expect(remapThumbPath(null, OLD, NEW)).toBeNull()
        expect(remapThumbPath("", OLD, NEW)).toBeNull()
        expect(remapThumbPath("/app/resources/video-placeholder.svg", OLD, NEW)).toBeNull()
        expect(remapThumbPath(`${ROOT}/tmp/frames/`, OLD, NEW)).toBeNull()
    })
})

describe("cacheNamesFor", () => {
    it("one frame file per video/GIF item plus the thumbnail, without duplicates", () => {
        const items = ["start10s", "end10s", "pct50", "pct10"].map(p => ({ id: `${NEW}_${p}`, framePosition: p }))
        expect(cacheNamesFor(items, `tmp/frames/${NEW}_end10s.jpg`).sort()).toEqual(
            [`${NEW}_end10s.jpg`, `${NEW}_pct10.jpg`, `${NEW}_pct50.jpg`, `${NEW}_start10s.jpg`])
    })
    it("an image item has no frame file", () => {
        expect(cacheNamesFor([{ id: NEW, framePosition: "" }], null)).toEqual([])
    })
    it("only the basename of the thumbnail, and only a jpg", () => {
        expect(cacheNamesFor([], `tmp/frames/${NEW}_end10s.jpg`)).toEqual([`${NEW}_end10s.jpg`])
        expect(cacheNamesFor([], "x/placeholder.svg")).toEqual([])
    })
})
