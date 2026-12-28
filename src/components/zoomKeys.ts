import { KeyboardEvent as ReactKeyboardEvent } from "react"

// Where a pressed key is typing, so the zoom window's letter keys leave it
// alone (e.g. FoldersZoom's new-folder name). A checkbox or a slider is not
// typing: the video position bar keeps the focus after a click, and 5, + / -
// and W / E must still work then.
export const isTypingTarget = (target: EventTarget | null): boolean =>
    !!(target as HTMLElement | null)?.closest?.('input:not([type="checkbox"]):not([type="range"]), textarea, [contenteditable="true"]')

// In the zoom window, ArrowLeft / ArrowRight always page through the media (the
// grids' keyup). On keydown's capture phase, so a focused slider (MUI's own
// keydown) or the video's own controls don't also take them, seeking or zooming
// as the media changes. The keyup still reaches the grids.
export const keepArrowsForPaging = (ev: ReactKeyboardEvent): void => {
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return
    if (!(ev.target as HTMLElement | null)?.matches?.('input[type="range"], video')) return
    ev.preventDefault()
    ev.stopPropagation()
}
