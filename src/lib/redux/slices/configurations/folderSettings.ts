import type { ClassFilter, ClassFilterTerm, ClassPresence } from "../../../../entity/FilterMedia"
import type { DuplicateAlgorithm } from "../duplicates/duplicates.reduce"
import type { ZoomToClassesMode } from "./thunks"

// The settings remembered per folder, in its own index.db (folder_meta row
// "uiSettings", written by the main process - see mediaDb/folderSettings.ts).
// Only settings: where the user is (page, scrollPosition) is not here, so
// scrolling never sends or writes anything. A folder with no saved settings
// keeps the current ones.
export interface FolderSettings {
    version: 1
    pxzoom: number
    postsPerPage: number
    mediaType: 'image' | 'video' | 'gif' | null
    videoVolume: number
    videoPlaybackRate: number
    zoomToClasses: ZoomToClassesMode
    fitToScreen: boolean
    highlightMatchedFrames: boolean
    classFilter: ClassFilter
    classPresence: ClassPresence
    duplicateAlgorithm: DuplicateAlgorithm
    folders: string[]
    splitMoveUncheckedFolder: string
    splitMoveCheckedFolder: string
}

// Structural, so this file never imports the store (store -> middleware -> here).
export interface FolderSettingsState {
    configuration: {
        pxzoom: number, postsPerPage: number, mediaType?: 'image' | 'video' | 'gif',
        videoVolume: number, videoPlaybackRate: number, zoomToClasses: ZoomToClassesMode,
        fitToScreen: boolean, highlightMatchedFrames: boolean, classFilter: ClassFilter, classPresence: ClassPresence,
    }
    duplicates: { algorithm: DuplicateAlgorithm }
    folderWork: { folders: string[], splitMoveUncheckedFolder: string, splitMoveCheckedFolder: string }
}

export const selectFolderSettings = (state: FolderSettingsState): FolderSettings => {
    const c = state.configuration
    const f = state.folderWork
    return {
        version: 1,
        pxzoom: c.pxzoom,
        postsPerPage: c.postsPerPage,
        mediaType: c.mediaType ?? null,
        videoVolume: c.videoVolume,
        videoPlaybackRate: c.videoPlaybackRate,
        zoomToClasses: c.zoomToClasses,
        fitToScreen: c.fitToScreen,
        highlightMatchedFrames: c.highlightMatchedFrames,
        classFilter: c.classFilter,
        classPresence: c.classPresence,
        duplicateAlgorithm: state.duplicates.algorithm,
        folders: f.folders,
        splitMoveUncheckedFolder: f.splitMoveUncheckedFolder,
        splitMoveCheckedFolder: f.splitMoveCheckedFolder,
    }
}

// The reducers replace an array whenever it changes, so reference equality
// is enough; a new array with the same content only costs one message (the
// main process skips writing JSON it already wrote).
export const sameFolderSettings = (a: FolderSettings, b: FolderSettings): boolean =>
    (Object.keys(a) as Array<keyof FolderSettings>).every(key => a[key] === b[key])

// ---- Loading: index.db is outside the renderer, so every field is checked.
// A field that is missing or invalid is left out and keeps its current value.

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v)
const isNumberIn = (v: unknown, min: number, max: number): v is number =>
    typeof v === "number" && Number.isFinite(v) && v >= min && v <= max
const oneOf = <T extends string>(v: unknown, values: readonly T[]): v is T => typeof v === "string" && (values as readonly string[]).includes(v)

const MEDIA_TYPES = ['image', 'video', 'gif'] as const
const ZOOM_MODES = ['off', 'all', 'focus'] as const
const PRESENCES = ['', 'with', 'without'] as const
const ALGORITHMS = ['pixel', 'objects', 'frames', 'blurFrames'] as const
const MAX_FOLDERS = 500
const MAX_NAME = 1000

const isTerm = (v: unknown): v is ClassFilterTerm =>
    isObject(v)
    && typeof v.className === "string" && v.className.length <= MAX_NAME
    && typeof v.negate === "boolean"
    && (v.group === undefined || (typeof v.group === "string" && v.group.length <= MAX_NAME))
    && (v.score === undefined || v.score === null || (Number.isInteger(v.score) && isNumberIn(v.score, -100, 100)))

const isClassFilter = (v: unknown): v is ClassFilter =>
    Array.isArray(v) && v.length <= MAX_FOLDERS && v.every(g => Array.isArray(g) && g.length <= MAX_FOLDERS && g.every(isTerm))

const isName = (v: unknown): v is string => typeof v === "string" && v.length <= MAX_NAME

export const sanitizeFolderSettings = (raw: unknown): Partial<FolderSettings> => {
    if (!isObject(raw)) return {}
    const out: Partial<FolderSettings> = {}
    if (isNumberIn(raw.pxzoom, 1, 10000)) out.pxzoom = raw.pxzoom
    if (Number.isInteger(raw.postsPerPage) && isNumberIn(raw.postsPerPage, 1, 100000)) out.postsPerPage = raw.postsPerPage
    if (raw.mediaType === null || oneOf(raw.mediaType, MEDIA_TYPES)) out.mediaType = raw.mediaType
    // Same floor as the zoom modal's volume slider: 0 would open every video silent.
    if (isNumberIn(raw.videoVolume, 0.001, 1)) out.videoVolume = raw.videoVolume
    // The range browsers accept for HTMLMediaElement.playbackRate.
    if (isNumberIn(raw.videoPlaybackRate, 0.0625, 16)) out.videoPlaybackRate = raw.videoPlaybackRate
    if (oneOf(raw.zoomToClasses, ZOOM_MODES)) out.zoomToClasses = raw.zoomToClasses
    if (typeof raw.fitToScreen === "boolean") out.fitToScreen = raw.fitToScreen
    if (typeof raw.highlightMatchedFrames === "boolean") out.highlightMatchedFrames = raw.highlightMatchedFrames
    if (isClassFilter(raw.classFilter)) out.classFilter = raw.classFilter
    if (oneOf(raw.classPresence, PRESENCES)) out.classPresence = raw.classPresence
    if (oneOf(raw.duplicateAlgorithm, ALGORITHMS)) out.duplicateAlgorithm = raw.duplicateAlgorithm
    if (Array.isArray(raw.folders) && raw.folders.length <= MAX_FOLDERS && raw.folders.every(n => isName(n) && n.length > 0)) {
        out.folders = raw.folders.filter((n, i, all) => all.indexOf(n) === i)
    }
    if (isName(raw.splitMoveUncheckedFolder)) out.splitMoveUncheckedFolder = raw.splitMoveUncheckedFolder
    if (isName(raw.splitMoveCheckedFolder)) out.splitMoveCheckedFolder = raw.splitMoveCheckedFolder
    return out
}

// ---- Saving: sends the snapshot to the main process whenever it differs
// from the last one. The main process waits for the changes to stop before
// writing (one write for a whole volume drag), so nothing is delayed here and
// nothing is lost when the window closes right after a change.

export type SendFolderSettings = (settings: FolderSettings) => void

export const createFolderSettingsMiddleware = (send: SendFolderSettings, appliedType: string) => {
    let last: FolderSettings | null = null
    return (store: { getState: () => FolderSettingsState }) => (next: (action: unknown) => unknown) => (action: { type?: string }) => {
        const result = next(action)
        const settings = selectFolderSettings(store.getState())
        // The loaded settings came from the folder's index.db: no echo back.
        if (last === null || action?.type === appliedType) {
            last = settings
        } else if (!sameFolderSettings(settings, last)) {
            last = settings
            send(settings)
        }
        return result
    }
}

export const sendFolderSettingsToMain: SendFolderSettings = (settings) => {
    const ipc = typeof window !== "undefined" ? window.electron?.ipcRenderer : undefined
    if (ipc) ipc.send("saveFolderSettings", settings)
}
