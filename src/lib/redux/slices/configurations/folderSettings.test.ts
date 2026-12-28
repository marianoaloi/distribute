// Folder settings on the renderer side: what is sent to the main process (only
// a changed setting - never scrolling), and what a loaded row may set.
// media.reduce pulls in RTK Query (ESM jest won't transform); the configuration
// reducer only needs its populateArray action.
import { configureStore, createAction } from "@reduxjs/toolkit"
import { ConfigReduce } from "./reducer"
import { FolderReduce } from "../folders/reducer"
import duplicatesReducer, { setDuplicateAlgorithm } from "../duplicates/duplicates.reduce"
import { addFolder } from "../folders/thunks"
import { applyFolderSettings, setClassFilter, setFitToScreen, setHighlightMatchedFrames, setPage, setScrollPosition, setVideoVolume, zoomIn } from "./thunks"
import { createFolderSettingsMiddleware, FolderSettings, sanitizeFolderSettings, selectFolderSettings } from "./folderSettings"

jest.mock("../media/media.reduce", () => ({
    populateArray: jest.requireActual("@reduxjs/toolkit").createAction("media/populateArray"),
}))

const makeStore = () => {
    const send = jest.fn<void, [FolderSettings]>()
    const store = configureStore({
        reducer: { configuration: ConfigReduce, folderWork: FolderReduce, duplicates: duplicatesReducer },
        middleware: (getDefault) => getDefault().concat(createFolderSettingsMiddleware(send, applyFolderSettings.type) as any),
    })
    // The middleware takes its first snapshot on the first action.
    store.dispatch(createAction("test/init")())
    return { store, send }
}

const filter = [[{ className: "cat", negate: false, score: 40 }], [{ className: "", group: "pets", negate: true }]]

describe("what is sent to the main process", () => {
    it("sends nothing while scrolling or paging", () => {
        const { store, send } = makeStore()
        store.dispatch(setScrollPosition(1200))
        store.dispatch(setScrollPosition(5400))
        store.dispatch(setPage(3))
        expect(send).not.toHaveBeenCalled()
    })

    it("sends the whole snapshot once per changed setting", () => {
        const { store, send } = makeStore()
        store.dispatch(setVideoVolume(0.4))
        store.dispatch(zoomIn())
        store.dispatch(setClassFilter(filter))
        store.dispatch(setDuplicateAlgorithm("frames"))
        store.dispatch(setFitToScreen(false))
        store.dispatch(setHighlightMatchedFrames(true))
        expect(send).toHaveBeenCalledTimes(6)
        expect(send.mock.calls[5][0]).toEqual(selectFolderSettings(store.getState() as any))
        expect(send.mock.calls[5][0]).toMatchObject({ videoVolume: 0.4, pxzoom: 250, classFilter: filter, duplicateAlgorithm: "frames", fitToScreen: false, highlightMatchedFrames: true })
        expect(send.mock.calls[5][0]).not.toHaveProperty("scrollPosition")
        expect(send.mock.calls[5][0]).not.toHaveProperty("page")
    })

    it("sends nothing when a setting is set to the value it already has", () => {
        const { store, send } = makeStore()
        store.dispatch(setVideoVolume(store.getState().configuration.videoVolume))
        store.dispatch(setFitToScreen(store.getState().configuration.fitToScreen))
        expect(send).not.toHaveBeenCalled()
    })

    it("does not send back the settings just loaded from the folder", () => {
        const { store, send } = makeStore()
        store.dispatch(applyFolderSettings({ videoVolume: 0.7, folders: ["A", "B"] }))
        expect(send).not.toHaveBeenCalled()
        store.dispatch(addFolder("C"))
        expect(send).toHaveBeenCalledTimes(1)
        expect(send.mock.calls[0][0].folders).toEqual(["A", "B", "C"])
    })
})

describe("applying the loaded settings", () => {
    it("sets every saved field and keeps page and scroll", () => {
        const { store } = makeStore()
        store.dispatch(setPage(2))
        store.dispatch(setScrollPosition(800))
        const saved: FolderSettings = {
            version: 1, pxzoom: 350, postsPerPage: 120, mediaType: "video", videoVolume: 0.3, videoPlaybackRate: 2,
            zoomToClasses: "focus", fitToScreen: false, highlightMatchedFrames: true, classFilter: filter, classPresence: "with",
            duplicateAlgorithm: "blurFrames", folders: ["Keep", "Trash"], splitMoveUncheckedFolder: "Trash", splitMoveCheckedFolder: "Keep",
        }
        store.dispatch(applyFolderSettings(sanitizeFolderSettings(JSON.parse(JSON.stringify(saved)))))
        expect(selectFolderSettings(store.getState() as any)).toEqual(saved)
        expect(store.getState().configuration.page).toBe(2)
        expect(store.getState().configuration.scrollPosition).toBe(800)
    })

    it("keeps the current value of every field the folder did not save", () => {
        const { store } = makeStore()
        const before = selectFolderSettings(store.getState() as any)
        store.dispatch(applyFolderSettings(sanitizeFolderSettings({ postsPerPage: 30 })))
        expect(selectFolderSettings(store.getState() as any)).toEqual({ ...before, postsPerPage: 30 })
    })

    it("turns a saved 'all media types' (null) back into no media type filter", () => {
        const { store } = makeStore()
        store.dispatch(applyFolderSettings({ mediaType: "gif" }))
        store.dispatch(applyFolderSettings(sanitizeFolderSettings({ mediaType: null })))
        expect(store.getState().configuration.mediaType).toBeUndefined()
    })
})

describe("sanitizeFolderSettings", () => {
    it("accepts nothing from a value that is not an object", () => {
        expect(sanitizeFolderSettings(null)).toEqual({})
        expect(sanitizeFolderSettings([1, 2])).toEqual({})
        expect(sanitizeFolderSettings("x")).toEqual({})
    })

    it("drops invalid fields and keeps the valid ones", () => {
        expect(sanitizeFolderSettings({
            pxzoom: "big", postsPerPage: 2.5, mediaType: "audio", videoVolume: 0, videoPlaybackRate: 99,
            zoomToClasses: "some", fitToScreen: "yes", highlightMatchedFrames: 1, classPresence: "maybe", duplicateAlgorithm: "md5",
            folders: ["A", ""], splitMoveUncheckedFolder: 3, splitMoveCheckedFolder: "A",
            classFilter: [[{ className: "cat", negate: false, score: 500 }]],
        })).toEqual({ splitMoveCheckedFolder: "A" })
    })

    it("accepts a class filter from before scores and groups existed, and removes repeated folders", () => {
        expect(sanitizeFolderSettings({ classFilter: [[{ className: "dog", negate: true }]], folders: ["L", "R", "L"] }))
            .toEqual({ classFilter: [[{ className: "dog", negate: true }]], folders: ["L", "R"] })
    })
})
