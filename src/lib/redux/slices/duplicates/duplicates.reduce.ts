import { createSlice, PayloadAction } from "@reduxjs/toolkit";
import type { DetectionBox } from "../detections/detections.reduce";
import { applyFolderSettings } from "../configurations/thunks";

interface IndexRebuildProgress {
    processed: number
    total: number
}

// pixel: perceptual frame comparison (persisted scan); objects: media sharing
// the same detection box; frames: video/GIF media whose extracted frames have
// the identical signature of frame position + frame second + detected classes;
// blurFrames: video/GIF media of the same length sharing the blur hash on at
// least 2 frames at the same positions.
export type DuplicateAlgorithm = 'pixel' | 'objects' | 'frames' | 'blurFrames'

interface DuplicatesState {
    algorithm: DuplicateAlgorithm
    groups: string[][]
    indexRebuilding: boolean
    indexRebuildError: string | null
    indexRebuildProgress: IndexRebuildProgress | null
    dbExporting: boolean
    dbExportError: string | null
    lastDbExportPath: string | null
    dbImporting: boolean
    dbImportError: string | null
    // How many cross-folder duplicate files the last import matched
    // (null until an import succeeds; 0 means "imported fine, nothing matched").
    dbImportMatched: number | null
    // Cached video/GIF frame paths (compareImg's duplicate-finder indexing),
    // keyed by mediaId, for the duplicates grid's 4-frame collage thumbnail.
    // A media with no entry here (or an empty array) falls back to a plain
    // thumbnail - either it's an image, or its frames were never extracted.
    mediaFrames: Record<string, string[]>
    // Detection boxes of each extracted frame, keyed by mediaId then frame
    // position (start10s/end10s/pct50/pct10), for the zoom modal's frames panel.
    mediaFrameBoxes: Record<string, Record<string, DetectionBox[]>>
}

const initialState: DuplicatesState = {
    algorithm: 'pixel',
    groups: [],
    indexRebuilding: false,
    indexRebuildError: null,
    indexRebuildProgress: null,
    dbExporting: false,
    dbExportError: null,
    lastDbExportPath: null,
    dbImporting: false,
    dbImportError: null,
    dbImportMatched: null,
    mediaFrames: {},
    mediaFrameBoxes: {},
}

const duplicatesSlice = createSlice({
    name: "duplicates",
    initialState,
    reducers: {
        setDuplicateAlgorithm: (state, action: PayloadAction<DuplicateAlgorithm>) => ({
            ...state,
            algorithm: action.payload
        }),
        setDuplicateGroups: (state, action) => ({
            ...state,
            groups: action.payload
        }),
        clearDuplicateGroups: (state) => ({
            ...state,
            groups: []
        }),
        startIndexRebuild: (state) => ({
            ...state,
            indexRebuilding: true,
            indexRebuildError: null,
            indexRebuildProgress: null,
        }),
        setIndexRebuildProgress: (state, action) => ({
            ...state,
            indexRebuildProgress: action.payload,
        }),
        indexRebuildFinished: (state, action) => ({
            ...state,
            indexRebuilding: false,
            indexRebuildError: action.payload ?? null,
            indexRebuildProgress: null,
        }),
        startDatabaseExport: (state) => ({
            ...state,
            dbExporting: true,
            dbExportError: null,
        }),
        databaseExportFinished: (state, action) => ({
            ...state,
            dbExporting: false,
            dbExportError: action.payload.error ?? null,
            lastDbExportPath: action.payload.path ?? state.lastDbExportPath,
        }),
        startDatabaseImport: (state) => ({
            ...state,
            dbImporting: true,
            dbImportError: null,
            dbImportMatched: null,
        }),
        databaseImportFinished: (state, action) => ({
            ...state,
            dbImporting: false,
            dbImportError: action.payload.error ?? null,
            dbImportMatched: action.payload.matched ?? null,
        }),
        // Merges rather than replaces so frames fetched for one batch of
        // loaded media are not clobbered by a later, smaller batch.
        setMediaFrames: (state, action) => ({
            ...state,
            mediaFrames: {
                ...state.mediaFrames,
                ...Object.fromEntries(
                    action.payload.items.map((item: { id: string, frames: string[] }) => [item.id, item.frames])
                ),
            },
            mediaFrameBoxes: {
                ...state.mediaFrameBoxes,
                ...Object.fromEntries(
                    action.payload.items.map((item: { id: string, frameBoxes?: Record<string, DetectionBox[]> }) => [item.id, item.frameBoxes || {}])
                ),
            },
        }),
    },
    extraReducers: (builder) => {
        // The opened folder's saved duplicate algorithm.
        builder.addCase(applyFolderSettings, (state, action) => {
            if (action.payload.duplicateAlgorithm !== undefined) state.algorithm = action.payload.duplicateAlgorithm
        })
    },
})

export const { setDuplicateAlgorithm, setDuplicateGroups, clearDuplicateGroups, startIndexRebuild, setIndexRebuildProgress, indexRebuildFinished, startDatabaseExport, databaseExportFinished, startDatabaseImport, databaseImportFinished, setMediaFrames } = duplicatesSlice.actions;
export default duplicatesSlice.reducer;
