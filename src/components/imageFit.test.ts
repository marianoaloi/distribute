// The zoom modal's image without "zoom to classes": fitted into the screen or at real size.
import { fitScale, imageStyles } from "./imageFit"

const view = { w: 1000, h: 500 }

describe("fitScale", () => {
    it("shrinks a big image to the limiting side", () => {
        expect(fitScale({ w: 4000, h: 1000 }, view)).toBe(0.25)
        expect(fitScale({ w: 1000, h: 2000 }, view)).toBe(0.25)
    })
    it("never enlarges a small image", () => {
        expect(fitScale({ w: 200, h: 100 }, view)).toBe(1)
    })
    it("is 1 while a size is unknown", () => {
        expect(fitScale({ w: 0, h: 0 }, view)).toBe(1)
        expect(fitScale({ w: 4000, h: 1000 }, { w: 0, h: 0 })).toBe(1)
    })
})

describe("imageStyles", () => {
    it("fits a big image inside the screen and centres it", () => {
        expect(imageStyles({ w: 4000, h: 1000 }, view, 1, true)).toEqual({
            wrapper: { left: 0, top: 125 },
            image: { width: 1000, height: 250 },
        })
    })
    it("centres a small image at its real size", () => {
        expect(imageStyles({ w: 200, h: 100 }, view, 1, true)).toEqual({
            wrapper: { left: 400, top: 200 },
            image: { width: 200, height: 100 },
        })
    })
    it("applies the zoom on top of the fit and anchors top-left once bigger, so it scrolls", () => {
        expect(imageStyles({ w: 4000, h: 1000 }, view, 2, true)).toEqual({
            wrapper: { left: 0, top: 0 },
            image: { width: 2000, height: 500 },
        })
    })
    it("shows the real size (times the zoom) when fit is off", () => {
        expect(imageStyles({ w: 4000, h: 1000 }, view, 1, false)).toEqual({
            wrapper: { left: 0, top: 0 },
            image: { width: 4000, height: 1000 },
        })
        expect(imageStyles({ w: 4000, h: 1000 }, view, 0.1, false).image).toEqual({ width: 400, height: 100 })
    })
    it("floors to whole pixels and keeps at least 1px", () => {
        expect(imageStyles({ w: 3, h: 3 }, view, 0.3, false).image).toEqual({ width: 1, height: 1 })
        expect(imageStyles({ w: 3001, h: 1001 }, view, 1, true).image).toEqual({ width: 1000, height: 333 })
    })
    it("keeps a not yet loaded image inside the screen", () => {
        expect(imageStyles(null, view, 1, true)).toEqual({ wrapper: {}, image: { maxWidth: 1000, maxHeight: 500 } })
        expect(imageStyles(null, view, 1.5, false)).toEqual({ wrapper: {}, image: { zoom: 1.5 } })
        expect(imageStyles(null, { w: 0, h: 0 }, 1, true)).toEqual({ wrapper: {}, image: { zoom: 1 } })
    })
})
