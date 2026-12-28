// Folder buttons: click moves, right-click copies (grid and zoom modal). The
// redux barrel pulls in RTK Query (ESM jest won't transform), so it and the
// folders slice are replaced by a fake store; SendSelectedFiles is a spy.
import { fireEvent, render, screen } from "@testing-library/react"
import { Folders } from "./folder"

const mockSend = jest.fn()
let mockState: any

jest.mock("../lib/redux", () => ({
    useSelector: (select: (s: unknown) => unknown) => select(mockState),
    useDispatch: () => jest.fn(),
    selectMedias: (s: any) => s.medias,
    SendSelectedFiles: (...args: unknown[]) => mockSend(...args),
    newMoveBatchId: () => "batch",
}))

jest.mock("../lib/redux/slices/folders", () => ({
    workFolder: (s: any) => s.folders,
    splitMoveUncheckedFolder: () => "",
    splitMoveCheckedFolder: () => "",
    addFolder: (f: string) => ({ type: "addFolder", f }),
    removeFolder: (f: string) => ({ type: "removeFolder", f }),
    setSplitMoveCheckedFolder: (f: string) => ({ type: "checked", f }),
    setSplitMoveUncheckedFolder: (f: string) => ({ type: "unchecked", f }),
}))

const media = (id: string, extra: object = {}) => ({ id, name: `${id}.jpg`, path: `/m/${id}.jpg`, checked: false, ...extra }) as any

beforeEach(() => {
    mockSend.mockClear()
    mockState = {
        folders: ["Keep"],
        medias: [
            media("a", { checked: true }),
            media("b"),
            media("c", { checked: true, deleted: true }),
            media("d", { checked: true, imported: true }),
        ],
    }
})

const folderButton = () => screen.getByRole("button", { name: /^Keep/ })
const sentIds = (call: number) => mockSend.mock.calls[call][2].map((m: any) => m.id)

describe("Folders in the grid", () => {
    it("moves the checked media on click", () => {
        render(<Folders screenMedias={mockState.medias} />)
        fireEvent.click(folderButton())
        expect(mockSend).toHaveBeenCalledTimes(1)
        expect(mockSend.mock.calls[0][0]).toBe("Keep")
        expect(mockSend.mock.calls[0][1]).toBe(false)
        expect(sentIds(0)).toEqual(["a"])
    })

    it("copies the same checked media on right-click and keeps the browser menu away", () => {
        render(<Folders screenMedias={mockState.medias} />)
        const notPrevented = fireEvent.contextMenu(folderButton())
        expect(notPrevented).toBe(false)
        expect(mockSend).toHaveBeenCalledTimes(1)
        expect(mockSend.mock.calls[0][1]).toBe(true)
        expect(sentIds(0)).toEqual(["a"])
    })
})

describe("Folders in the zoom modal", () => {
    it("moves the shown media on click when Only Copy is off, and closes the modal", () => {
        const close = jest.fn()
        render(<Folders mediaOnlyCopy={media("z")} handleExternalClose={close} />)
        fireEvent.click(folderButton())
        expect(mockSend.mock.calls[0][1]).toBe(false)
        expect(mockSend.mock.calls[0][2]).toEqual([expect.objectContaining({ id: "z", checked: true })])
        expect(close).toHaveBeenCalledTimes(1)
    })

    it("copies the shown media on right-click even when Only Copy is off", () => {
        const close = jest.fn()
        render(<Folders mediaOnlyCopy={media("z")} handleExternalClose={close} />)
        expect(screen.getByLabelText("Only Copy")).not.toBeChecked()
        fireEvent.contextMenu(folderButton())
        expect(mockSend.mock.calls[0][1]).toBe(true)
        expect(mockSend.mock.calls[0][2]).toEqual([expect.objectContaining({ id: "z", checked: true })])
        expect(close).toHaveBeenCalledTimes(1)
    })
})
