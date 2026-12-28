// The zoom window's key rules: a focused slider or video leaves ArrowLeft /
// ArrowRight to the media paging, and a slider or checkbox is not typing.
import { act, fireEvent, render, screen } from "@testing-library/react"
import { Slider } from "@mui/material"
import { isTypingTarget, keepArrowsForPaging } from "./zoomKeys"

const renderZoomLike = () => {
    const sliderChange = jest.fn()
    const gridKeyUp = jest.fn()
    render(<div onKeyUp={ev => gridKeyUp(ev.key)}>
        <div onKeyDownCapture={keepArrowsForPaging}>
            <Slider aria-label="Video position" value={5} min={0} max={10} step={1} onChange={(_e, value) => sliderChange(value)} />
            <video data-testid="video" />
            <input aria-label="Folder name" />
        </div>
    </div>)
    return { sliderChange, gridKeyUp, slider: screen.getByRole("slider") }
}

describe("keepArrowsForPaging", () => {
    it("keeps a focused slider from moving on ArrowLeft / ArrowRight, and the grid still gets the keyup", () => {
        const { sliderChange, gridKeyUp, slider } = renderZoomLike()
        act(() => slider.focus())
        for (const key of ["ArrowRight", "ArrowLeft"]) {
            expect(fireEvent.keyDown(slider, { key })).toBe(false)
            fireEvent.keyUp(slider, { key })
        }
        expect(sliderChange).not.toHaveBeenCalled()
        expect(gridKeyUp.mock.calls.map(([key]) => key)).toEqual(["ArrowRight", "ArrowLeft"])
    })

    it("leaves the slider its other keys", () => {
        const { sliderChange, slider } = renderZoomLike()
        act(() => slider.focus())
        fireEvent.keyDown(slider, { key: "ArrowUp" })
        fireEvent.keyDown(slider, { key: "End" })
        expect(sliderChange.mock.calls.map(([value]) => value)).toEqual([6, 10])
    })

    it("stops the video's own controls from seeking on the arrows, not elsewhere", () => {
        renderZoomLike()
        expect(fireEvent.keyDown(screen.getByTestId("video"), { key: "ArrowRight" })).toBe(false)
        expect(fireEvent.keyDown(screen.getByRole("textbox"), { key: "ArrowRight" })).toBe(true)
    })
})

describe("isTypingTarget", () => {
    const element = (html: string) => {
        const host = document.createElement("div")
        host.innerHTML = html
        return host.firstElementChild
    }

    it("is a text field, a textarea or editable text", () => {
        expect(isTypingTarget(element('<input type="text">'))).toBe(true)
        expect(isTypingTarget(element("<input>"))).toBe(true)
        expect(isTypingTarget(element("<textarea></textarea>"))).toBe(true)
        expect(isTypingTarget(element('<div contenteditable="true"></div>'))).toBe(true)
    })

    it("is not a slider, a checkbox, a button or nothing", () => {
        expect(isTypingTarget(element('<input type="range">'))).toBe(false)
        expect(isTypingTarget(element('<input type="checkbox">'))).toBe(false)
        expect(isTypingTarget(element("<button></button>"))).toBe(false)
        expect(isTypingTarget(null)).toBe(false)
    })
})
