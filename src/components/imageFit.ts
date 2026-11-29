import { CSSProperties } from "react"

// Zoom modal's image when "zoom to classes" is off: fitted into the media
// area (shrunk only, a small image keeps its real size) or at its real size,
// times the zoom slider / Ctrl+wheel. Centred while it fits, top-left
// anchored once bigger so the area scrolls over all of it. The image gets an
// explicit size, so ImgWrapper (the detection boxes' frame) is exactly the
// image's size and the boxes stay on their objects.

export interface Size { w: number, h: number }

export interface ImageStyles {
    wrapper: CSSProperties
    image: CSSProperties
}

const hasArea = (s: Size | null | undefined): s is Size => !!s && s.w > 0 && s.h > 0

// Scale that fits the whole image into the view; never above 1.
export const fitScale = (natural: Size, view: Size): number =>
    hasArea(natural) && hasArea(view) ? Math.min(1, view.w / natural.w, view.h / natural.h) : 1

export const imageStyles = (natural: Size | null, view: Size, zoom: number, fit: boolean): ImageStyles => {
    if (!hasArea(natural)) {
        // Not loaded yet: kept inside the view until its size is known.
        return { wrapper: {}, image: fit && hasArea(view) ? { maxWidth: view.w, maxHeight: view.h } : { zoom } }
    }
    const scale = (fit ? fitScale(natural, view) : 1) * zoom
    // The epsilon keeps a float error (999.9999...) from losing a whole pixel.
    const px = (n: number) => Math.max(1, Math.floor(n + 1e-6))
    const width = px(natural.w * scale)
    const height = px(natural.h * scale)
    return {
        wrapper: {
            left: Math.max(0, Math.floor((view.w - width) / 2)),
            top: Math.max(0, Math.floor((view.h - height) / 2)),
        },
        image: { width, height },
    }
}
