// The duplicates slice's frame highlight state: only the latest request's
// reply for the current algorithm is kept, and new groups or another
// algorithm clear it.
import reducer, { matchedFramesRequested, setDuplicateAlgorithm, setDuplicateGroups, setMatchedFrames } from "./duplicates.reduce"

const items = { A: ["start10s"], B: ["start10s"] }
const requested = (id: number) => reducer(undefined, matchedFramesRequested(id))

describe("matched frames", () => {
    it("keeps the latest request's reply", () => {
        const state = reducer(requested(2), setMatchedFrames({ algorithm: "pixel", requestId: 2, items }))
        expect(state.matchedFrames).toEqual(items)
    })

    it("drops an older request's reply and one for another algorithm", () => {
        expect(reducer(requested(2), setMatchedFrames({ algorithm: "pixel", requestId: 1, items })).matchedFrames).toEqual({})
        expect(reducer(requested(2), setMatchedFrames({ algorithm: "objects", requestId: 2, items })).matchedFrames).toEqual({})
    })

    it("is cleared by new groups or another algorithm, not by the same algorithm", () => {
        const loaded = reducer(requested(1), setMatchedFrames({ algorithm: "pixel", requestId: 1, items }))
        expect(reducer(loaded, setDuplicateAlgorithm("pixel")).matchedFrames).toEqual(items)
        expect(reducer(loaded, setDuplicateAlgorithm("blurFrames")).matchedFrames).toEqual({})
        expect(reducer(loaded, setDuplicateGroups([["A", "B"]])).matchedFrames).toEqual({})
    })
})
