import { addListinActualArray, addOnceMedia, applyMediaIdChanges, confirmFilesMoved, confirmFileUnmoved, orderByFolder, orderByName, orderBySize, orderBySizeInverted, orderByType, populateArray, purgeArray, updateArrayItem } from './media.reduce';
import { example } from './populateExample';
import { Media } from '../../../../entity/Media';
import { addFolder, resetFolders } from '../folders';
import { applyFolderSettings, mediaLoadComplete, mediaLoadStart, zoomIn, zoomOut } from '../configurations';
import { sanitizeFolderSettings } from '../configurations/folderSettings';
import { DuplicateAlgorithm, setDuplicateAlgorithm, setDuplicateGroups, indexRebuildFinished, setIndexRebuildProgress, databaseExportFinished, databaseImportFinished, setMediaFrames, setMatchedFrames, MatchedFramesReply } from '../duplicates';
import { setDetectionResult, mergeDetections, rekeyDetections, setDetectionProgress, detectingFinished, setModelPath, setDetectionClasses, setDetectionSize, yoloExportFinished, DetectionGroup, YoloExportResult } from '../detections';
import { setPipelineProgress, pipelineFinished, pipelineRejected, PipelineSnapshot } from '../pipeline';
import { setUndoAvailable, undoFinished, sortByKindFinished, UndoSkipped, SortByKindResult } from '../undo';
import { REMOTE_CHANNELS, registerRemoteListeners } from '../remote';
import { FileDTO } from '../../../../entity/FileDTO';


const isElectronApp = typeof window !== 'undefined' && !!window.electron;
const ipcRender = isElectronApp ? window.electron.ipcRenderer : undefined;

export const ElectronConnection = () => {

    if (!isElectronApp) {
        return (dispatch: any) => {

            // dispatch({ type: 'media/transformStringToMedia', payload: example })
            dispatch(populateArray(example))
        }
    }


    return (dispatch: any, getState: () => any) => {
        if (ipcRender) {
            const channels = ['directoryOpen', 'loadMedias', 'addOneMedia', 'delete', 'zoom', 'sort', 'menuOpen', 'resetFolders', 'cleanGrid', 'duplicatesFound', 'indexRebuilt', 'indexRebuildProgress', 'mediaLoadStart', 'mediaLoadComplete', 'detectionFound', 'detectionProgress', 'detectionsComplete', 'onnxModelChosen', 'databaseExported', 'databaseImported', 'yoloDatasetExported', 'detectionClassesLoaded', 'detectionsLoaded', 'filesProcessed', 'mediaFramesFound', 'matchedFramesFound', 'detectionSizeLoaded', 'pipelineProgress', 'pipelineFinished', 'pipelineRejected', 'fileUnmoved', 'mediaIdsChanged', 'undoAvailable', 'undoFinished', 'sortByKindFinished', 'folderSettingsLoaded'];
            [...channels, ...REMOTE_CHANNELS].forEach(ch => ipcRender.removeAllListeners(ch));
            registerRemoteListeners(dispatch);

            ipcRender.on('directoryOpen', (e: any, args: any) => {

                // console.log("Receive files ", args.length);

                dispatch(populateArray(args))

            })

            ipcRender.on('loadMedias', (e: any, args: any) => {

                // console.log("Receive upgrades ", args.length , " from ", e.sender.id, " with channel ", e.channel, " ids ", args.map((a:Media) => a.id));

                dispatch(addListinActualArray(args))

            })

            ipcRender.on("addOneMedia", (e: any, media: FileDTO) => {

                // console.log("Receive one media ", media.id);

                dispatch(addOnceMedia(media))

            })

            ipcRender.on('delete', (e: any, med: Media) => {

                med.deleted = true
                dispatch(updateArrayItem(med))

            })
            // app.ts's moveFile reports these in batches, once each physical
            // copy/rename (or the EXDEV copy+unlink fallback) actually
            // finishes - only a successful MOVE (never a copy) hides the item,
            // and only after the fact, so a failed move leaves it visible
            // instead of the grid lying about a file that's still in the
            // source folder. One dispatch per batch, never one per file.
            ipcRender.on('filesProcessed', (e: any, results: { id: string, onlyCopy?: boolean, success: boolean, error?: string }[]) => {
                const moved = results.filter(r => r.success && !r.onlyCopy).map(r => r.id)
                if (moved.length > 0) dispatch(confirmFilesMoved({ ids: moved }))
                results.filter(r => !r.success).forEach(r => console.error("File operation failed for media", r.id, r.error))
            })
            // app.ts's performUndo reports this per file, only after the
            // rename back to the original path actually succeeded - a file
            // that could not be restored (someone moved it out from under the
            // app) never gets one, so its tile stays hidden.
            ipcRender.on('fileUnmoved', (e: any, result: { id: string, newId?: string, path?: string }) => {
                dispatch(confirmFileUnmoved(result))
                if (result.newId) dispatch(rekeyDetections({ id: result.id, newId: result.newId }))
            })
            // The background hash pass re-keyed or dropped media (a file that was
            // unreadable during the scan got its content id, or turned out to be
            // an exact duplicate moved to tmp/R): follow the new ids.
            ipcRender.on('mediaIdsChanged', (e: any, changes: { renamed: { id: string, newId: string }[], removed: string[] }) => {
                dispatch(applyMediaIdChanges(changes))
                changes.renamed.forEach(c => dispatch(rekeyDetections({ id: c.id, newId: c.newId })))
            })
            ipcRender.on('undoAvailable', (e: any, result: { canUndo: boolean, label: string }) => {
                dispatch(setUndoAvailable(result))
            })
            ipcRender.on('undoFinished', (e: any, result: { restored: number, skipped: UndoSkipped[] }) => {
                dispatch(undoFinished(result))
            })
            // A cancelled picker/confirmation reports success:false with
            // canceled:true - nothing happened, so there is nothing to show.
            ipcRender.on('sortByKindFinished', (e: any, result: SortByKindResult & { success: boolean, canceled?: boolean, error?: string }) => {
                if (result.canceled) return
                if (!result.success) {
                    console.error("Sort media by kind failed", result.error)
                    return
                }
                dispatch(sortByKindFinished(result))
            })
            ipcRender.on('zoom', (e: any, zoom: number) => {

                dispatch(zoom > 0 ? zoomIn() : zoomOut())

            })
            ipcRender.on('sort', (e:any,sort:string)=>{
                switch (sort) {
                    case 'sortByName': dispatch(orderByName()); break;
                    case 'sortBySize': dispatch(orderBySize()); break;
                    case 'sortBySizeInverted': dispatch(orderBySizeInverted()); break;
                    case 'sortByFolder': dispatch(orderByFolder()); break;
                    case 'sortByType': dispatch(orderByType()); break;

                    default:
                        break;
                }
            })
            ipcRender.on('menuOpen', (e: any, folders: string[]) => {
                folders.forEach(folder => dispatch(addFolder(folder)))
            })
            // The opened folder's saved settings (only sent when it has some -
            // a folder without them keeps the current settings).
            ipcRender.on('folderSettingsLoaded', (e: any, settings: unknown) => {
                dispatch(applyFolderSettings(sanitizeFolderSettings(settings)))
            })
            ipcRender.on('resetFolders', () => {
                dispatch(resetFolders())
            })
            ipcRender.on('cleanGrid', () => {
                dispatch(purgeArray())
            })
            ipcRender.on('duplicatesFound', (e: any, groups: string[][], algorithm?: DuplicateAlgorithm) => {
                // Untagged replies are pixel results (scan, persisted read, DB import).
                // A tagged reply for an algorithm the user has since left is stale.
                if (algorithm && algorithm !== getState().duplicates.algorithm) return
                if (!algorithm) dispatch(setDuplicateAlgorithm('pixel'))
                dispatch(setDuplicateGroups(groups))
            })
            ipcRender.on('indexRebuilt', (e: any, result: { success: boolean, error?: string }) => {
                dispatch(indexRebuildFinished(result.success ? null : (result.error || 'Rebuild failed')))
            })
            ipcRender.on('indexRebuildProgress', (e: any, progress: { processed: number, total: number }) => {
                dispatch(setIndexRebuildProgress(progress))
            })
            ipcRender.on('mediaLoadStart', () => {
                dispatch(mediaLoadStart())
            })
            ipcRender.on('mediaLoadComplete', () => {
                dispatch(mediaLoadComplete())
            })
            ipcRender.on('detectionFound', (e: any, result: { id: string, boxes: any[], classes: string[], classScores?: Record<string, { min: number; max: number }> }) => {
                dispatch(setDetectionResult(result))
            })
            ipcRender.on('detectionProgress', (e: any, progress: { processed: number, total: number }) => {
                dispatch(setDetectionProgress(progress))
            })
            ipcRender.on('detectionsComplete', (e: any, result: { error?: string }) => {
                dispatch(detectingFinished(result))
            })
            ipcRender.on('onnxModelChosen', (e: any, result: { path: string | null, size: number }) => {
                dispatch(setModelPath(result.path))
                dispatch(setDetectionSize(result.size))
            })
            ipcRender.on('detectionClassesLoaded', (e: any, result: { names: string[], groups?: DetectionGroup[], focus?: number[], unfocus?: number[] }) => {
                dispatch(setDetectionClasses(result))
            })
            ipcRender.on('detectionSizeLoaded', (e: any, result: { size: number }) => {
                dispatch(setDetectionSize(result.size))
            })
            ipcRender.on('detectionsLoaded', (e: any, result: { items: { id: string, boxes: any[], classes: string[], classScores?: Record<string, { min: number; max: number }> }[] }) => {
                dispatch(mergeDetections(result))
            })
            ipcRender.on('databaseExported', (e: any, result: { success: boolean, path?: string, error?: string, canceled?: boolean }) => {
                dispatch(databaseExportFinished({
                    error: result.canceled ? null : (result.success ? null : (result.error || 'Export failed')),
                    path: result.success ? result.path : undefined,
                }))
            })
            ipcRender.on('yoloDatasetExported', (e: any, result: YoloExportResult) => {
                dispatch(yoloExportFinished(result))
            })
            ipcRender.on('mediaFramesFound', (e: any, result: { items: { id: string, frames: string[] }[] }) => {
                dispatch(setMediaFrames(result))
            })
            ipcRender.on('matchedFramesFound', (e: any, result: MatchedFramesReply) => {
                dispatch(setMatchedFrames(result))
            })
            ipcRender.on('databaseImported', (e: any, result: { success: boolean, matched?: number, error?: string, canceled?: boolean }) => {
                dispatch(databaseImportFinished({
                    error: result.canceled ? null : (result.success ? null : (result.error || 'Import failed')),
                    matched: result.success ? result.matched : undefined,
                }))
            })
            // Unified loadSuperRecursive progress/result - see app.js's
            // pipeline/PipelineRun.js and this app's pipeline redux slice.
            ipcRender.on('pipelineProgress', (e: any, snapshot: PipelineSnapshot) => {
                dispatch(setPipelineProgress(snapshot))
            })
            ipcRender.on('pipelineFinished', (e: any, result: { kind: string, error: string | null }) => {
                dispatch(pipelineFinished(result))
            })
            ipcRender.on('pipelineRejected', (e: any, result: { message: string }) => {
                dispatch(pipelineRejected(result))
            })
            ipcRender.send("verifyOpen", undefined)
        }
    }
}


export const OpenDirectory = () => {

    if (!isElectronApp) {
        return (dispatch: any) => { }
    }


    return (dispatch: any) => {
        if (ipcRender)
            ipcRender.send('open', new Date().toISOString());
    }
}

export const OpenDirectoryRecursive = () => {

    if (!isElectronApp) {
        return (dispatch: any) => { }
    }


    return (dispatch: any) => {
        if (ipcRender)
            ipcRender.send('openRecursive', new Date().toISOString());
    }
}

// Same scan as OpenDirectoryRecursive, for a folder dropped from the OS -
// the path is already known, so the main process skips the folder picker.
export const OpenDroppedFolderRecursive = (folderPath: string) => {

    if (!isElectronApp) {
        return (dispatch: any) => { }
    }

    return (dispatch: any) => {
        if (ipcRender)
            ipcRender.send('openRecursivePath', folderPath);
    }
}

// One id per user action, so the undo stack can group every "process" message
// that action produced into a single undoable batch - the split move sends two
// (checked and unchecked halves), and one click has to stay one Ctrl+Z.
// Callers that make several calls for one action pass the same id to all of
// them; a caller that omits it gets a fresh one and is undone on its own.
export const newMoveBatchId = (): string =>
    `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

export const SendSelectedFiles = (folder: string, onlyCopy: boolean, data: Media[], batchId?: string) => {


    if (!isElectronApp) {

        console.log(folder, data)

    }


    if (ipcRender) {
        ipcRender.send('process', {
            folder: folder,
            onlyCopy: onlyCopy,
            data: data,
            batchId: batchId ?? newMoveBatchId(),
        });
    }


}

