// Every key binding of the app, listed by the F1 help (keyBindingsHelp.tsx).
// KEEP IN SYNC with the handlers: app.ts's menuTemplate (accelerators and the
// View menu roles), gridImg.tsx / duplicatesGrid.tsx (pressedKeyUp and the
// T / Y jump keys), media.tsx / frameCollageTile.tsx (tile clicks),
// folder.tsx, pagination.tsx, modalZoom.tsx and zoomClassesFocus.ts.

// A chord is the keys (or mouse action) pressed together, e.g. Ctrl + Z.
// A binding lists every chord that does the same thing.
export interface KeyBinding {
    chords: string[][]
    action: string
}

export interface KeyBindingSection {
    title: string
    bindings: KeyBinding[]
}

export const KEY_BINDING_SECTIONS: KeyBindingSection[] = [
    {
        title: "Anywhere",
        bindings: [
            { chords: [["F1"]], action: "Show or hide this key binding help" },
            { chords: [["Ctrl", "Z"]], action: "Undo the last move of files (not while typing in a text field)" },
            { chords: [["Ctrl", "+"], ["Numpad +"]], action: "Bigger thumbnails" },
            { chords: [["Ctrl", "-"], ["Numpad -"]], action: "Smaller thumbnails" },
            { chords: [["Ctrl", "R"]], action: "Reload the window" },
            { chords: [["Ctrl", "Shift", "R"]], action: "Reload the window, skipping the cache" },
            { chords: [["Ctrl", "Shift", "I"]], action: "Show or hide the developer tools" },
        ],
    },
    {
        title: "Image grid and Duplicates",
        bindings: [
            { chords: [["Click"]], action: "Check or uncheck a tile" },
            { chords: [["Shift", "Click"]], action: "Check every tile from the last clicked one to this one" },
            { chords: [["Ctrl", "Shift", "Click"]], action: "Uncheck every tile from the last clicked one to this one" },
            { chords: [["Ctrl", "Click"], ["Shift", "Mouse over"]], action: "Open the tile in the zoom window" },
            { chords: [["T"]], action: "Scroll to the last tile opened in the zoom window, changing page if needed" },
            { chords: [["Y"]], action: "Scroll to the last clicked tile (Image grid)" },
            { chords: [["Q"]], action: "Check every tile on the page (Image grid)" },
            { chords: [["W"]], action: "Uncheck every tile on the page (Image grid)" },
            { chords: [["Click a folder"]], action: "Move the checked media to that folder" },
            { chords: [["Right-click a folder"]], action: "Copy the checked media to that folder" },
            {
                chords: [["Ctrl", "Shift", "A"], ["Ctrl", "Click split"]],
                action: "Split move: unchecked media to one folder, checked to another, with the folders used last time (opens the dialog when they are not set)",
            },
            { chords: [["Click the page number"]], action: "Type a page: Enter jumps to it, Esc cancels" },
            { chords: [["Wheel on the speed box"]], action: "Change the auto-scroll speed (Image grid)" },
        ],
    },
    {
        title: "Zoom window",
        bindings: [
            { chords: [["←"], ["→"]], action: "Previous / next media, even while the position bar or another slider has the focus" },
            { chords: [["Esc"]], action: "Close the zoom window" },
            { chords: [["Double-click"]], action: "Check or uncheck the media and close the zoom window" },
            { chords: [["Ctrl", "Wheel"]], action: "Zoom the media in or out" },
            { chords: [["W"]], action: "Show only the area of all the detected objects - press again to turn off (images and GIFs)" },
            { chords: [["E"]], action: "Show only the area of the focus classes' objects - press again to turn off (images and GIFs)" },
            { chords: [["'"]], action: "Image: fit into the screen or show at real size" },
            { chords: [["1"]], action: "Image: fit into the screen or show at real size (Image grid)" },
        ],
    },
    {
        title: "Zoom window: videos",
        bindings: [
            { chords: [["S"]], action: "Play or pause (same as the button before the position bar)" },
            { chords: [["F"]], action: "Full screen" },
            { chords: [["1"]], action: "Show or hide the video's own controls" },
            { chords: [["5"]], action: "Switch between normal speed and 10x (any other speed goes to 10x)" },
            { chords: [["+"], ["-"]], action: "Volume up / down one step (main keyboard row, not the numpad)" },
            { chords: [["Shift", "Wheel"]], action: "Volume up / down one step" },
            { chords: [["V"]], action: "Volume to 100%" },
            { chords: [["B"]], action: "Volume to 0.1%" },
            { chords: [["Ctrl", "Mouse move"]], action: "Jump to the position under the mouse: left edge is the start, right edge the end" },
        ],
    },
]
