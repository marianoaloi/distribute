// Select all / none of ONE duplicate group: only that group's media change.
// The redux barrel pulls in RTK Query (ESM jest won't transform), so it is
// replaced by a fake store, and the tiles / filters / modal by stubs.
import { fireEvent, render, screen } from "@testing-library/react"
import { GridDuplicates } from "./duplicatesGrid"

const mockDispatch = jest.fn()
let mockState: any

jest.mock("react-redux", () => ({ useDispatch: () => mockDispatch }))
jest.mock("../lib/redux", () => {
    const action = (type: string) => (payload?: unknown) => ({ type, payload })
    return {
        useSelector: (select: (s: unknown) => unknown) => select(mockState),
        selectMedias: (s: any) => s.medias,
        selectDuplicateGroups: (s: any) => s.groups,
        selectDuplicateAlgorithm: () => "pixel",
        selectDetections: () => ({}),
        selectDetectionClassNames: () => [],
        selectDetectionGroups: () => [],
        selectMediaFrames: () => ({}),
        selectIndexRebuilding: () => false,
        selectIndexRebuildError: () => null,
        selectIndexRebuildProgress: () => null,
        selectDbExporting: () => false,
        selectDbExportError: () => null,
        selectDbImporting: () => false,
        selectDbImportError: () => null,
        selectDbImportMatched: () => null,
        selectPipelineRunning: () => false,
        GetDuplicateGroups: action("GetDuplicateGroups"),
        updateManyArrayItem: action("updateMany"),
    }
})
jest.mock("../lib/redux/slices/configurations", () => ({ configurationsSelector: () => ({ mediaLoading: false }) }))
jest.mock("./media", () => ({ MediaIMG: () => null, isScrollToLastSeenKey: () => false, scrollToMedia: () => false }))
jest.mock("./frameCollageTile", () => ({ FrameCollageTile: () => null }))
jest.mock("./matchedFramesHighlight", () => ({ useMatchedFramesHighlight: () => ({ enabled: false, toggle: () => {} }) }))
jest.mock("./modalZoom", () => ({ __esModule: true, default: () => null }))
jest.mock("./folder", () => ({ Folders: () => null }))
jest.mock("./mediaTypeFilter", () => ({ MediaTypeFilter: () => null, matchesMediaType: () => true }))
jest.mock("./pagination", () => ({ Pagination: () => null, totalPagesFor: () => 1 }))
jest.mock("./classFilter", () => ({
    ClassFilter: () => null, classCounts: () => [], useClassResumeMark: () => () => "", groupResolver: () => () => [],
    hasClass: () => false, matchesClassFilter: () => true, matchesClassPresence: () => true, normalizeClassFilter: () => [],
}))

const media = (id: string, extra: object = {}) =>
    ({ id, name: `${id}.jpg`, path: `/m/${id}.jpg`, mime: "image/jpeg", size: 1, checked: false, ...extra }) as any

beforeEach(() => {
    mockDispatch.mockClear()
    mockState = {
        groups: [["a", "b"], ["c", "d", "x"], ["y", "z"]],
        medias: [
            media("a"), media("b"), media("c", { checked: true }), media("d"),
            media("x", { imported: true }), media("y", { imported: true }), media("z", { imported: true }),
        ],
    }
})

const updated = () => mockDispatch.mock.calls.map(([a]) => a).filter(a => a.type === "updateMany")
    .map(a => a.payload.map((m: any) => [m.id, m.checked]).sort())

describe("Duplicate group select all / none", () => {
    it("checks only the clicked group, skipping items from another folder", () => {
        render(<GridDuplicates />)
        fireEvent.click(screen.getAllByTitle("Select all items in this group")[1])
        expect(updated()).toEqual([[["c", true], ["d", true]]])
    })

    it("unchecks only the clicked group", () => {
        render(<GridDuplicates />)
        fireEvent.click(screen.getAllByTitle("Unselect all items in this group")[1])
        expect(updated()).toEqual([[["c", false], ["d", false], ["x", false]]])
    })

    it("has nothing to select in a group made only of another folder's items", () => {
        render(<GridDuplicates />)
        const buttons = screen.getAllByTitle("Select all items in this group") as HTMLButtonElement[]
        expect(buttons.map(b => b.disabled)).toEqual([false, false, true])
    })

    it("keeps the toolbar buttons acting on the whole page", () => {
        render(<GridDuplicates />)
        fireEvent.click(screen.getByTitle("Select all items in the duplicate groups on this page"))
        expect(updated()).toEqual([[["a", true], ["b", true], ["c", true], ["d", true]]])
    })
})
