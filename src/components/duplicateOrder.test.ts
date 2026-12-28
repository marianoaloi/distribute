// The duplicates grid shows each group in "Auto-select" order: the kept copy first.
import { keepRank, sortLikeAutoSelect, GroupMember } from "./duplicateOrder"
import { pickSurvivor } from "../../reporting/survivor"

interface M extends GroupMember { id: string }
const m = (id: string, mime: string, size: number, o: Partial<M> = {}): M => ({ id, mime, size, hasAudio: false, imported: false, ...o })
const ids = (g: M[]) => sortLikeAutoSelect(g).map(x => x.id)

describe("sortLikeAutoSelect", () => {
    it("puts a video before a bigger gif", () => {
        expect(ids([m("gif", "image/gif", 9000), m("mp4", "video/mp4", 500)])).toEqual(["mp4", "gif"])
    })
    it("orders video with sound, video, gif, image, each biggest first", () => {
        const g = [
            m("img", "image/jpeg", 9000), m("gifS", "image/gif", 100), m("vid", "video/mp4", 50),
            m("gifB", "image/gif", 800), m("vidSnd", "video/webm", 10, { hasAudio: true }), m("vidB", "video/mp4", 70),
        ]
        expect(ids(g)).toEqual(["vidSnd", "vidB", "vid", "gifB", "gifS", "img"])
    })
    it("puts imported members after every own member", () => {
        const g = [m("impVid", "video/mp4", 999, { hasAudio: true, imported: true }), m("own", "image/png", 1)]
        expect(ids(g)).toEqual(["own", "impVid"])
    })
    it("keeps the order of equal sizes and does not change the input", () => {
        const g = [m("a", "image/png", 5), m("b", "image/png", 5)]
        expect(ids(g)).toEqual(["a", "b"])
        expect(g.map(x => x.id)).toEqual(["a", "b"])
    })
    it("treats a mime with both video and gif as a video", () => {
        expect(keepRank(m("x", "video/gif", 1))).toBe(1)
    })
    it("starts every group with the copy the survivor rule keeps", () => {
        const mimes = ["video/mp4", "image/gif", "image/jpeg"]
        let seed = 7
        const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648)
        for (let round = 0; round < 200; round++) {
            const g: M[] = Array.from({ length: 2 + (next() % 5) }, (_, i) =>
                m(`m${i}`, mimes[next() % 3], 1 + round * 10 + i, { hasAudio: next() % 2 === 0, imported: next() % 4 === 0 }))
            const kept = pickSurvivor(g)
            if (kept) expect(sortLikeAutoSelect(g)[0]).toBe(kept)
        }
    })
})
