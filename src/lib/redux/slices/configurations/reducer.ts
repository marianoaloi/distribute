import { createReducer } from "@reduxjs/toolkit"
import { applyFolderSettings, mediaLoadComplete, mediaLoadStart, setClassFilter, setFitToScreen, setHighlightMatchedFrames, setClassPresence, setMediaType, setPage, setPostsPerPage, setScrollPosition, setVideoPlaybackRate, setVideoVolume, setZoomToClasses, ZoomToClassesMode, zoomIn, zoomOut } from "./thunks"
import { populateArray } from "../media/media.reduce"
import { loadPersistedConfig } from "./persistConfig"
import { ClassFilter, ClassPresence } from "../../../../entity/FilterMedia"


interface Config {
    pxzoom: number
    mediaType?: 'image' | 'video' | 'gif' | undefined
    page: number
    mediaLoading: boolean
    postsPerPage: number
    scrollPosition: number
    videoVolume: number
    videoPlaybackRate: number
    zoomToClasses: ZoomToClassesMode
    fitToScreen: boolean
    highlightMatchedFrames: boolean
    classFilter: ClassFilter
    classPresence: ClassPresence
}

const initialState: Config = {
    pxzoom: 200,
    page: 0,
    mediaLoading: false,
    postsPerPage: 50,
    scrollPosition: 0,
    videoVolume: 0.05,
    videoPlaybackRate: 1,
    zoomToClasses: 'off',
    fitToScreen: true,
    highlightMatchedFrames: false,
    classFilter: [],
    classPresence: '',
    ...loadPersistedConfig(),
}

export const ConfigReduce = createReducer(initialState, (build) => {
    build.addCase(zoomIn, (state, action) => ({
        ...state,
        pxzoom: state.pxzoom + 50
    }))
    build.addCase(zoomOut, (state, action) => ({
        ...state,
        pxzoom: state.pxzoom - 50
    }))
    build.addCase(setMediaType, (state, action) => ({
        ...state,
        mediaType: action.payload
    }))
    // Filtering changes how many pages exist, so page 7 of the old list is
    // meaningless against the new one - same reason populateArray resets it.
    build.addCase(setClassFilter, (state, action) => ({
        ...state,
        classFilter: action.payload,
        page: 0
    }))
    build.addCase(setClassPresence, (state, action) => ({
        ...state,
        classPresence: action.payload,
        page: 0
    }))
    build.addCase(setVideoVolume, (state, action) => ({
        ...state,
        videoVolume: action.payload
    }))
    build.addCase(setVideoPlaybackRate, (state, action) => ({
        ...state,
        videoPlaybackRate: action.payload
    }))
    build.addCase(setZoomToClasses, (state, action) => ({
        ...state,
        zoomToClasses: action.payload
    }))
    build.addCase(setFitToScreen, (state, action) => ({
        ...state,
        fitToScreen: action.payload
    }))
    build.addCase(setHighlightMatchedFrames, (state, action) => ({
        ...state,
        highlightMatchedFrames: action.payload
    }))
    // Only the fields the folder had saved; page and scroll are left alone.
    build.addCase(applyFolderSettings, (state, action) => {
        const s = action.payload
        return {
            ...state,
            ...(s.pxzoom !== undefined && { pxzoom: s.pxzoom }),
            ...(s.postsPerPage !== undefined && { postsPerPage: s.postsPerPage }),
            ...(s.mediaType !== undefined && { mediaType: s.mediaType ?? undefined }),
            ...(s.videoVolume !== undefined && { videoVolume: s.videoVolume }),
            ...(s.videoPlaybackRate !== undefined && { videoPlaybackRate: s.videoPlaybackRate }),
            ...(s.zoomToClasses !== undefined && { zoomToClasses: s.zoomToClasses }),
            ...(s.fitToScreen !== undefined && { fitToScreen: s.fitToScreen }),
            ...(s.highlightMatchedFrames !== undefined && { highlightMatchedFrames: s.highlightMatchedFrames }),
            ...(s.classFilter !== undefined && { classFilter: s.classFilter }),
            ...(s.classPresence !== undefined && { classPresence: s.classPresence }),
        }
    })
    build.addCase(setPage, (state, action) => ({
        ...state,
        page: action.payload
    }))
    build.addCase(setPostsPerPage, (state, action) => ({
        ...state,
        postsPerPage: action.payload
    }))
    build.addCase(setScrollPosition, (state, action) => ({
        ...state,
        scrollPosition: action.payload
    }))
    // Opening a new folder fully replaces the media list — go back to page 1.
    build.addCase(populateArray, (state) => ({
        ...state,
        page: 0
    }))
    build.addCase(mediaLoadStart, (state) => ({
        ...state,
        mediaLoading: true
    }))
    build.addCase(mediaLoadComplete, (state) => ({
        ...state,
        mediaLoading: false
    }))
})
