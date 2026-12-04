import { createAction } from "@reduxjs/toolkit";
import { ClassFilter, ClassPresence } from "../../../../entity/FilterMedia";
import type { FolderSettings } from "./folderSettings";


export const zoomIn = createAction(
    'config/zoomIn'
)

export const zoomOut = createAction(
    'config/zoomOut'
)

export const setMediaType = createAction(
    'config/setMediaType',
    (mediaType: 'video' | 'image' | 'gif' | undefined) => ({
        payload: mediaType
    })
)

// Boolean (AND/OR/NOT) filter over detected class names, applied by gridImg
// before pagination. An empty array is "no filter" - that is what Reset sends.
export const setClassFilter = createAction(
    'config/setClassFilter',
    (filter: ClassFilter) => ({
        payload: filter
    })
)

// The class filter dialog's "Has class / Without class" selector, applied by
// gridImg and duplicatesGrid together with setClassFilter. Reset sends ''.
export const setClassPresence = createAction(
    'config/setClassPresence',
    (presence: ClassPresence) => ({
        payload: presence
    })
)

// Remembered so the next video opened in the zoom modal (this one or the
// next media the user navigates to) starts at the volume the user left off at.
export const setVideoVolume = createAction(
    'config/setVideoVolume',
    (volume: number) => ({
        payload: volume
    })
)

// Same as setVideoVolume, for the playback speed (keys 5 / 1 in the zoom modal).
export const setVideoPlaybackRate = createAction(
    'config/setVideoPlaybackRate',
    (playbackRate: number) => ({
        payload: playbackRate
    })
)

// 'off': whole picture; 'all': the area of every detected box (W);
// 'focus': only the .maloi focus classes' boxes (E).
export type ZoomToClassesMode = 'off' | 'all' | 'focus'

// The zoom modal's "zoom to classes" mode: show only the part of the image
// spanned by its detected boxes (topmost to bottommost, leftmost to rightmost)
// instead of the whole picture. Kept here so it carries to the next media.
export const setZoomToClasses = createAction(
    'config/setZoomToClasses',
    (zoomToClasses: ZoomToClassesMode) => ({
        payload: zoomToClasses
    })
)

// The zoom modal's images: fitted into the screen (true) or at real size.
export const setFitToScreen = createAction(
    'config/setFitToScreen',
    (fitToScreen: boolean) => ({
        payload: fitToScreen
    })
)

// The duplicates grid's frame highlight: the collage frames that made a
// group stay opaque, the others are dimmed (frameCollageTile.tsx).
export const setHighlightMatchedFrames = createAction(
    'config/setHighlightMatchedFrames',
    (highlightMatchedFrames: boolean) => ({
        payload: highlightMatchedFrames
    })
)

// The opened folder's saved settings (folderSettings.ts), already checked:
// a field left out keeps its current value. Handled by the configuration,
// duplicates and folders reducers.
export const applyFolderSettings = createAction(
    'config/applyFolderSettings',
    (settings: Partial<FolderSettings>) => ({
        payload: settings
    })
)

export const setPage = createAction(
    'config/setPage',
    (page: number) => ({
        payload: page
    })
)

export const setPostsPerPage = createAction(
    'config/setPostsPerPage',
    (postsPerPage: number) => ({
        payload: postsPerPage
    })
)

// Persisted so the grid restores where the user left off (see persistConfig.ts).
export const setScrollPosition = createAction(
    'config/setScrollPosition',
    (scrollPosition: number) => ({
        payload: scrollPosition
    })
)

// Fired by the main process around the video-thumbnail streaming phase of
// opening a folder (util.js's transformDataStreaming) — the grid can still
// be filling in one video at a time well after mediaLoadStart, with no other
// signal available to tell whether it's finished.
export const mediaLoadStart = createAction(
    'config/mediaLoadStart'
)

export const mediaLoadComplete = createAction(
    'config/mediaLoadComplete'
)