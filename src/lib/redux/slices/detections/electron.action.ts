import { Media } from "../../../../entity/Media";
import type { ReduxState } from "../../store";
import { startDetecting, startYoloExport } from "./detections.reduce";

const isElectronApp = typeof window !== 'undefined' && !!window.electron;
const ipcRender = isElectronApp ? window.electron.ipcRenderer : undefined;

// Runs ONNX object detection (objectDetection/onnxDetector.js, model chosen
// via ChooseOnnxModel below) over the given media, streaming one result back
// per item via the 'detectionFound' listener registered in media/electron.action.ts.
export const RunDetection = (medias: Media[]) => {

    if (!isElectronApp) {
        return (dispatch: any) => { }
    }

    return (dispatch: any) => {
        dispatch(startDetecting());
        if (ipcRender) {
            ipcRender.send('detectObjects',null);
        }
    }
}

// Re-runs detection ONLY on media with no detected class, ignoring the cached
// nothing-found result. Results stream back over the same listeners as
// RunDetection (detectionFound / detectionProgress / detectionsComplete).
export const RetryDetectionWithoutClass = () => {

    if (!isElectronApp) {
        return (dispatch: any) => { }
    }

    return (dispatch: any) => {
        dispatch(startDetecting());
        if (ipcRender) {
            ipcRender.send('retryDetectionWithoutClass', undefined);
        }
    }
}

// Opens a native file dialog (main process) so the user can point detection
// at any .onnx model file instead of the old hardcoded ./xcxv/best.onnx path.
// The chosen path (or the still-unset current one, if canceled) comes back
// through the 'onnxModelChosen' listener in media/electron.action.ts.
export const ChooseOnnxModel = () => {

    if (!isElectronApp) {
        return (dispatch: any) => { }
    }

    return (dispatch: any) => {
        if (ipcRender) {
            ipcRender.send('chooseOnnxModel', undefined);
        }
    }
}

// Asks the main process to stop after the item currently being detected —
// results already streamed back stay on screen. detectingFinished arrives
// through the normal 'detectionsComplete' listener.
export const StopDetection = () => {

    if (!isElectronApp) {
        return (dispatch: any) => { }
    }

    return (dispatch: any) => {
        if (ipcRender) {
            ipcRender.send('stopDetection', undefined);
        }
    }
}

// Sends the raw, unsplit comma-separated string typed by the user — the main
// process owns the split/trim/persist so the reply (detectionClassesLoaded,
// handled in media/electron.action.ts) can never drift from the database.
export const SaveDetectionClasses = (classes: string) => {

    if (!isElectronApp) {
        return (dispatch: any) => { }
    }

    return (dispatch: any) => {
        if (ipcRender) {
            ipcRender.send('saveDetectionClasses', { classes });
        }
    }
}

// index.db is per-folder, so this must be re-dispatched whenever a folder
// finishes loading, not only on mount.
export const LoadDetectionClasses = () => {

    if (!isElectronApp) {
        return (dispatch: any) => { }
    }

    return (dispatch: any) => {
        if (ipcRender) {
            ipcRender.send('loadDetectionClasses', undefined);
        }
    }
}

// index.db is per-folder, so persisted detections must be re-hydrated whenever
// a folder finishes loading - otherwise the class filter only sees media the
// user re-ran detection on in this session.
export const LoadDetections = () => {

    if (!isElectronApp) {
        return (dispatch: any) => { }
    }

    return (dispatch: any) => {
        if (ipcRender) {
            ipcRender.send('loadDetections', undefined);
        }
    }
}

// Sets onnxDetector's letterbox/tensor input resolution override (main
// process re-validates - see app.js's saveDetectionSize). The reply
// (detectionSizeLoaded, handled in media/electron.action.ts) carries back
// the size actually now in effect, which may differ from what was sent if a
// .maloi "reshape" override is active (that takes priority - see
// onnxDetector.getSize).
export const SaveDetectionSize = (size: number) => {

    if (!isElectronApp) {
        return (dispatch: any) => { }
    }

    return (dispatch: any) => {
        if (ipcRender) {
            ipcRender.send('saveDetectionSize', { size });
        }
    }
}

// Exports every loaded media and its boxes as a YOLO dataset into the opened
// folder's tmp/detection (images/ + labels/). source is the displayed picture
// - the image itself, or a video/GIF's frame - because that is what the boxes
// are relative to. boxes: null marks a media detection never ran on. Imported
// items belong to another folder, so they stay out.
export const ExportYoloDataset = () => {

    if (!isElectronApp) {
        return (dispatch: any) => { }
    }

    return (dispatch: any, getState: () => ReduxState) => {
        const { rootMedia, detections } = getState();
        dispatch(startYoloExport());
        if (ipcRender) {
            ipcRender.send('exportYoloDataset', {
                medias: rootMedia.medias
                    .filter((media: Media) => !media.deleted && !media.imported)
                    .map((media: Media) => ({
                        id: media.id,
                        filename: media.filename,
                        source: media.media,
                        boxes: detections.byId[media.id]?.boxes ?? null,
                    })),
                classNames: detections.classNames,
            });
        }
    }
}

// Asks the main process for the size currently in effect, so the "detection
// size" dialog can prefill with it instead of guessing or always showing 640.
export const GetDetectionSize = () => {

    if (!isElectronApp) {
        return (dispatch: any) => { }
    }

    return (dispatch: any) => {
        if (ipcRender) {
            ipcRender.send('getDetectionSize', undefined);
        }
    }
}
