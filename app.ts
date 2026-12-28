// First import, ahead of everything else: patches console.log/console.error
// (electron-log's documented console takeover) so every module's existing
// plain console calls - mediaIndexer.ts, videoFrames.ts, pixelHash.ts,
// this file, etc. - land in tmp/logs/app.log from the moment the process
// starts, not just from wherever this happened to be required.
import { redirectToActiveFolder } from "./logging/AppLog";

import { app, BrowserWindow, ipcMain, dialog, Menu, protocol, shell, IpcMainEvent, MenuItemConstructorOptions, OpenDialogOptions } from "electron";
import path from "path";
import fs from "fs";
import installExtension, { REACT_DEVELOPER_TOOLS, REDUX_DEVTOOLS } from "electron-devtools-installer";

const isDev = process.env.NODE_ENV === "development";
const isMac = process.platform === 'darwin';
protocol.registerSchemesAsPrivileged([
    { scheme: 'local-media', privileges: { bypassCSP: true, stream: true, supportFetchAPI: true } }
]);



import os from 'os';
import * as util from "./util";
import { getActiveRoot, getTmpRoot, hasActiveFolder, moveTargetFor, setActiveFolder, TMP_FOLDER_NAME } from "./DirectorioCache";
import * as duplicateFinder from "./compareImg/duplicateFinder";
import * as compareImgStore from "./compareImg/HashStore";
import * as dbImport from "./compareImg/dbImport";
import { matchedFramesForGroups } from "./compareImg/matchedFrames";
import { parseMatchedFramesRequest } from "./compareImg/matchedFramesMath";
import { hashFor } from "./thumbnails/cache";
import * as onnxDetector from "./objectDetection/onnxDetector";
import * as MediaStore from "./mediaDb/MediaStore";
import { createFolderSettingsSaver } from "./mediaDb/folderSettings";
import { readMaloi, applyMaloi, splitClassNames, readDetectionSet, saveDetectionSet, type DetectionSet } from "./objectDetection/maloi";
import { exportYoloDataset, parseYoloExportRequest, YOLO_EXPORT_FOLDER } from "./objectDetection/yoloExport";
import * as superPipeline from "./pipeline/superPipeline";
import * as pipelineRun from "./pipeline/PipelineRun";
import * as ThumbnailService from "./thumbnails/ThumbnailService";
import * as undoStack from "./undo/UndoStack";
import * as sortMediaByKind from "./organize/sortMediaByKind";
import { frameSetForMedia } from "./compareImg/videoFrames";
import type { IdChanges } from "./mediaDb/backfill";
import { freeTarget } from "./mediaDb/duplicateMove";
import type { DetectionBox, DetectMediaRef, DetectObjectsPayload, StreamMediaItem } from "./types/domain";
import type { RemoteSource } from "./types/remote";
import { registerRemoteIpc } from "./remote/ipc";
import type { RemoteIpcHandle } from "./remote/ipc";
import { createRunner } from "./remote/runner";
import { connect as connectRemote } from "./remote/sshSession";
import { realPlannerDeps, realRunDeps } from "./remote/realDeps";

const transformDataStreaming = util.transformDataStreaming;

interface MoveFileEntry {
    id: string;
    path: string;
    checked: boolean;
    imported?: boolean;
}

interface ProcessPayload {
    folder: string;
    onlyCopy: boolean;
    data: MoveFileEntry[];
    // Groups every "process" message produced by ONE user action, so the split
    // move's two messages undo together - see undo/UndoStack.ts. Optional so a
    // renderer that never sends one still moves files, it just isn't undoable.
    batchId?: string;
}



interface SaveDetectionClassesPayload {
    classes?: string;
}

interface SaveDetectionSizePayload {
    size?: number | string | null;
}

// Shared guard for every long-running entry point (loadRecursive/
// loadSuperRecursive, rebuildIndex, detectObjects, exportDatabase,
// importDatabase, findIndexDuplicates): refuses to start a second one while
// pipelineRun already has one in flight, rather than letting two compete for
// the same per-folder index.db/onnxDetector state. Reports back through a
// dedicated channel (not an alert/dialog) so the renderer decides how to
// show it - see pipelineRejected in redux/slices/pipeline.
const rejectIfBusy = (): boolean => {
    if (remoteBusy()) {
        mainWindow!.webContents.send("pipelineRejected", { message: "A remote transfer is running - wait for it to finish." });
        return true;
    }
    if (!pipelineRun.isRunning()) return false;
    mainWindow!.webContents.send("pipelineRejected", {
        message: `Still running "${pipelineRun.currentKind()}" - wait for it to finish before starting another long operation.`,
    });
    return true;
};

const menuTemplate = (): MenuItemConstructorOptions[] => [
    {
        label: 'File',
        submenu: [
            { label: 'Load recursive', enabled: !pipelineRun.isRunning(), click: () => { if (!rejectIfBusy()) loadRecursive(); } },
            { label: 'Load super recursive', enabled: !pipelineRun.isRunning(), click: loadSuperRecursive },
            { label: 'Load super background', enabled: !pipelineRun.isRunning(), click: loadSuperBackground },
        ]
    },
    {
        label: 'Edit',
        submenu: [
            {
                label: undoStack.undoLabel(),
                // Registered as a menu accelerator rather than a renderer key
                // handler so it fires wherever focus happens to be in the grid.
                // The cost is that it also fires while a text field is focused,
                // where Ctrl+Z has to mean "undo my typing" instead - hence the
                // textEditingActive guard in performUndo.
                accelerator: 'CommandOrControl+Z',
                enabled: undoStack.canUndo(),
                click: performUndo,
            },
        ]
    },
    {
        label: 'View',
        submenu: [
            { role: 'reload' },
            { role: 'forceReload' },
            { role: 'toggleDevTools' },
        ]
    },
    {
        label: 'Remote',
        submenu: ([
            ['Get Files by Algorithm', 'algorithm'],
            ['Download Files by List', 'list'],
            ['Download Sample by Query', 'sample'],
        ] as Array<[string, RemoteSource]>).map(([label, source]) => ({
            label,
            enabled: !pipelineRun.isRunning() && !remoteBusy(),
            click: () => { mainWindow?.webContents.send("remoteOpenScreen", { source }); },
        })),
    },
    {
        label: 'Work',
        submenu: [
            { label: 'Load buttons by folders', click: loadFolders },
            { label: 'Reload folders', click: reloadFolders },
            {
                label: 'Zoom In',
                click: () => zoomImg(+1),
                accelerator: "CommandOrControl+Plus"
            },
            {
                label: 'Zoom Out',
                click: () => zoomImg(-1),
                accelerator: "CommandOrControl+-"
            },
            // A menu item takes one accelerator, so the numpad +/- aliases for
            // the two above are hidden duplicates (their accelerators still
            // fire on Windows/Linux). modalZoom.tsx leaves the numpad keys to
            // these and uses only the main-row +/- for video volume.
            { label: 'Zoom In (numpad)', click: () => zoomImg(+1), accelerator: "numadd", visible: false },
            { label: 'Zoom Out (numpad)', click: () => zoomImg(-1), accelerator: "numsub", visible: false },
            { label: 'Clean', click: cleanGrid },
            {
                label: 'Send filed media back into kind folders…',
                enabled: !pipelineRun.isRunning(),
                click: () => { if (!rejectIfBusy()) runSortMediaByKind(); },
            },
        ]
    },
    {
        // Sorting itself lives in redux now (see media.reduce.ts orderByName/
        // orderBySize/orderByFolder) - these just tell the renderer which one
        // to apply, Electron doesn't track or reflect the active sort anymore.
        label: 'Order',
        submenu: [
            { label: "Sort by Name", click: sortByName },
            { label: "Sort by Size", click: sortBySize },
            { label: "Sort by Size Inverted", click: sortBySizeInverted },
            { label: "Sort by Folder", click: sortByFolder },
            { label: "Order by Type", click: sortByType },
        ]
    },

];

function remoteBusy(): boolean {
    return remoteApi.isRunning();
}

const updateMenu = (): void => {
    try {
        const menu = Menu.buildFromTemplate(menuTemplate());
        Menu.setApplicationMenu(menu);
    } catch (error) {
        console.error("Error setting application menu", error);
    }
};

// Wires pipelineRun's stage/ETA snapshots and end-of-run result straight to
// the renderer (pipelineProgress/pipelineFinished - see redux/slices/pipeline)
// and re-enables the File menu's recursive-load items once a run ends,
// whether it finished, failed, or was cancelled.
pipelineRun.configure({
    onProgress: (snapshot) => { if (mainWindow) mainWindow.webContents.send("pipelineProgress", snapshot); },
    onDone: (result) => {
        if (mainWindow) mainWindow.webContents.send("pipelineFinished", result);
        updateMenu();
    },
});

let mainWindow: BrowserWindow | null;

// The opened folder's UI settings, one JSON row of its index.db (see
// mediaDb/folderSettings.ts). Written a moment after the last change, and
// flushed before every folder switch and before the app closes.
const folderSettings = createFolderSettingsSaver({
    store: { read: MediaStore.getFolderSettings, write: MediaStore.saveFolderSettings },
    canWrite: hasActiveFolder,
});

// Right after a folder switch: its saved settings to the renderer. A folder
// with none sends nothing, so the current settings stay.
const sendFolderSettings = (): void => {
    const settings = folderSettings.load();
    if (settings && mainWindow) mainWindow.webContents.send("folderSettingsLoaded", settings);
};

// The Remote menu (remote/): a run copies and verifies files of a server, and
// the duplication resolver then removes the originals there, so it must not
// overlap a pipeline run, and the app must not quit mid-transfer without
// cancelling it.
const remoteApi: RemoteIpcHandle = registerRemoteIpc({
    ipcMain, dialog, shell,
    getWindow: () => mainWindow,
    isBusy: () => pipelineRun.isRunning(),
    onStateChange: () => updateMenu(),
    connect: connectRemote,
    plannerDeps: realPlannerDeps(),
    runner: createRunner(realRunDeps(connectRemote, (destRoot) => {
        // The app's global index handle may point at the destination folder: release it so the import owns the file.
        if (path.resolve(getActiveRoot()) === path.resolve(destRoot)) {
            folderSettings.flush();
            compareImgStore.closeConnection();
        }
    })),
});
let fileGlobal: string | undefined;
function createWindow(): void {
    try {
        ThumbnailService.ensureCacheDir();
    } catch (error) {
        console.error("Error creating tmp folder", error);
    }
    mainWindow = new BrowserWindow({
        // width: 1200,
        // height: 600,
        // __dirname is electron-dist/ (this file's compiled location) - the
        // CRA renderer build stays at the repo/package root as a sibling
        // directory, both in dev and inside the packaged app.asar (see
        // package.json build.files), so it's reached via "..".
        icon: path.join(__dirname, "..", "build", "logo512.png"),
        webPreferences: {
            contextIsolation: true,
            nodeIntegration: false,
            spellcheck: true,
            preload: path.join(__dirname, 'preload.js'),
        },
        // The original also passed a top-level `options: { fullscreen: true }`
        // key, which isn't part of BrowserWindowConstructorOptions - Electron
        // silently ignored it (no-op), so it's dropped here rather than kept
        // as a now-type-erroring dead field.
    });

    const startURL = isDev
        ? 'http://localhost:7845'
        : `file://${path.join(__dirname, "..", "build", "index.html")}`;

    try {
        mainWindow.loadURL(startURL);
    } catch (error) {
        console.error(`Error loading URL: ${error}
            IsDev: ${isDev}
            Start URL: ${startURL}`);
    }

    if (isDev) {
        mainWindow.webContents.openDevTools();

    }

    mainWindow.on("closed", function () {
        mainWindow = null;
    });



    updateMenu();


    try {
        if (process.argv[2]) {
            console.log("File receive folder", process.argv);
            fileGlobal = process.argv[2];
        } else if (process.argv[0].includes("getimage")) {
            fileGlobal = process.argv[1];
        }
    } catch (error) {
        console.error("Error processing command line arguments", error);
    }


    mainWindow.focus();

}



app.on("ready", () => {
    protocol.registerFileProtocol('local-media', (request, callback) => {
        const filePath = decodeURIComponent(request.url.replace('local-media://', ''));
        callback({ path: filePath });
    });
    createWindow();


});

app.on("window-all-closed", function () {
    // On Windows/Linux this exits right away, without before-quit.
    folderSettings.flush();
    if (isMac) app.quit();
    else process.exit(0);
});

app.on('before-quit', () => {
    folderSettings.flush();
    remoteApi.cancelForQuit();
    if (mainWindow) {
        mainWindow.removeAllListeners('close');
        mainWindow.close();
    }
});
/********************************************** */

app.on("activate", function () {
    if (mainWindow === null) createWindow();
});

ipcMain.on("open", () => {
    const options: OpenDialogOptions = {
        properties: ["openDirectory", 'promptToCreate'],
        title: "Open folder to choice images",
    };
    if (fileGlobal) options.defaultPath = fileGlobal;
    dialog.showOpenDialog(options).then(file => {
        if (!file.canceled) {
            // Pending settings belong to the folder being left.
            folderSettings.flush();
            fileGlobal = file.filePaths[0];
            setActiveFolder(fileGlobal);
            redirectToActiveFolder();
            compareImgStore.closeConnection();
            resetUndoForNewFolder();
            sendFolderSettings();
        }
        openfile();
    }).catch(err => {
        console.error(err);
    })
        .finally();

});

// A settings snapshot, sent by the renderer only when a setting changed.
ipcMain.on("saveFolderSettings", (event: IpcMainEvent, settings: unknown) => {
    folderSettings.queue(settings);
});

ipcMain.on("process", async (event: IpcMainEvent, data: ProcessPayload) => {
    if (data) {
        moveFile(true, data.folder, data.onlyCopy, data.data, data.batchId);
    }
});

// Ctrl+Z is a menu accelerator (see menuTemplate), which fires regardless of
// DOM focus - including while the user is typing in the Add Folder dialog or
// the page-number box, where it has to keep meaning "undo my typing". The
// renderer reports focus in/out of a text field so undo can stand down.
let textEditingActive = false;
ipcMain.on("setTextEditingActive", (event: IpcMainEvent, active: boolean) => {
    textEditingActive = !!active;
});

ipcMain.on("requestUndo", () => { performUndo(); });

// Sends media already filed into a destination folder back beside its origin,
// sorted into per-kind subfolders - the source is media.futurePosition, so
// nothing has to be hunted for on disk. Full flow in organize/sortMediaByKind.
const runSortMediaByKind = (): void => {
    sortMediaByKind.runSortFlow({
        dialog,
        mainWindow: mainWindow!,
        defaultPath: fileGlobal,
    });
};

ipcMain.on("sortMediaByKind", () => {
    if (rejectIfBusy()) return;
    runSortMediaByKind();
});

// Pixel duplicate scan - see pipeline/superPipeline.ts's runDuplicates. Its
// per-row progress only reaches pipelineRun while an LSR run owns it (see
// guiSuperContext); the standalone "scan for duplicates" button is the plain
// scan with no extra reporting.
const findIndexDuplicates = async (): Promise<string[][]> => superPipeline.runDuplicates(guiSuperContext);
ipcMain.on("findIndexDuplicates", () => { if (!rejectIfBusy()) findIndexDuplicates(); });

// On-demand, non-persisted duplicate scans (shared object-detection box /
// identical per-frame signature / shared blurred frames). Same "duplicatesFound" reply as findIndexDuplicates.
// The algorithm tag lets the renderer drop a reply that arrives after the user
// switched to a different algorithm (untagged replies are the pixel results).
const replyWithDuplicates = (algorithm: "objects" | "frames" | "blurFrames", find: () => string[][]): void => {
    try {
        mainWindow!.webContents.send("duplicatesFound", find(), algorithm);
    } catch (error) {
        console.error(`${algorithm} duplicates failed`, error);
        mainWindow!.webContents.send("duplicatesFound", [], algorithm);
    }
};
ipcMain.on("findObjectDuplicates", () => {
    if (!rejectIfBusy()) replyWithDuplicates("objects", duplicateFinder.findObjectDuplicates);
});
ipcMain.on("findFrameDuplicates", () => {
    if (!rejectIfBusy()) replyWithDuplicates("frames", duplicateFinder.findFrameDuplicates);
});
ipcMain.on("findBlurFrameDuplicates", () => {
    if (!rejectIfBusy()) replyWithDuplicates("blurFrames", duplicateFinder.findBlurFrameDuplicates);
});

// Reads back whatever the last findIndexDuplicates scan persisted
// (compareImg/HashStore.js's items_duplicated table) instead of re-running
// the slow O(n^2) pixel comparison - lets the duplicates view show its last
// result as soon as it opens.
const getDuplicateGroups = (): void => {
    try {
        compareImgStore.ensureReady();
        const groups = compareImgStore.getDuplicateGroups();
        mainWindow!.webContents.send("duplicatesFound", groups);
    } catch (error) {
        console.error("getDuplicateGroups failed", error);
        mainWindow!.webContents.send("duplicatesFound", []);
    }
};
ipcMain.on("getDuplicateGroups", getDuplicateGroups);

// Runs ONNX object detection (objectDetection/onnxDetector.js) over the
// media the renderer currently has loaded, one at a time, streaming each
// result back as it finishes rather than waiting for the whole batch (same
// streaming shape as indexRebuildProgress/addOneMedia).
// Set by the renderer's stop button: detection runs one media at a time, so
// the loop below just stops picking up the next item. Already-computed boxes
// stay valid — stopping only cuts the run short (e.g. the model is clearly
// not good enough to be worth finishing the whole library).
let detectionStopRequested = false;
ipcMain.on("stopDetection", () => { detectionStopRequested = true; });

// The GUI's sink for pipeline/superPipeline.ts: every event goes out on the
// same legacy IPC channel/payload the stages always used, and stage progress
// feeds pipelineRun only while a multi-stage run (LSR) owns it - a manual
// rebuild/detect/duplicates run has its own progress bar.
const DETECTION_COMPLETE_PAYLOAD: Record<superPipeline.DetectResult, object> = {
    "no-model": { error: "no-model" },
    "no-classes": { error: "no-classes" },
    stopped: { stopped: true },
    done: {},
};
const guiSuperContext: superPipeline.SuperContext = {
    detector: onnxDetector,
    shouldStop: () => detectionStopRequested,
    events: {
        stageStarted: (key) => {
            // Same reset a manual detect run does (runDetectObjects): a stop
            // pressed before this chain reached detection must not skip it.
            if (key === "detect") detectionStopRequested = false;
            pipelineRun.startStage(key);
        },
        progress: (processed, total) => { if (pipelineRun.isRunning()) pipelineRun.updateStage(processed, total); },
        indexProgress: (processed, total) => mainWindow!.webContents.send("indexRebuildProgress", { processed, total }),
        indexDone: (result) => mainWindow!.webContents.send("indexRebuilt", result),
        detection: (event) => mainWindow!.webContents.send("detectionFound", event),
        detectionProgress: (p) => mainWindow!.webContents.send("detectionProgress", p),
        detectionsComplete: (result) => mainWindow!.webContents.send("detectionsComplete", DETECTION_COMPLETE_PAYLOAD[result]),
        duplicates: (groups) => mainWindow!.webContents.send("duplicatesFound", groups),
        idsChanged: (changes) => notifyIdsChanged(changes),
    },
};

// Lets the user pick either a bare .onnx model file (old fixed ./xcxv/best.onnx
// path replacement) or a .maloi file - a small JSON sidecar of the shape
// { "onnx": "<path>", "classes": "a,b,c" } that sets the model *and* its class
// list in one pick, so switching models doesn't also mean re-typing classes.
// Sends the chosen path (or the still-unset current one, if canceled) back so
// the renderer can reflect it and gate the run button.
// Shared by the standalone "chooseOnnxModel" IPC handler below and by
// loadSuperRecursive (which needs a model picked BEFORE it kicks off a
// recursive scan, since detectObjects - the last stage of that chain -
// refuses to run without one). Returns whether a model is available once the
// dialog closes: freshly chosen, or the previously-configured one if the
// user cancels (same "still-unset current one" fallback the standalone
// picker already had).
const chooseOnnxModelDialog = async (): Promise<boolean> => {
    const options: OpenDialogOptions = {
        properties: ["openFile"],
        title: "Choose ONNX model (or .maloi model+classes file) for object detection",
        filters: [
            { name: "Model files", extensions: ["onnx", "maloi"] },
            { name: "ONNX model", extensions: ["onnx"] },
            { name: "Maloi model set", extensions: ["maloi"] },
        ],
    };
    try {
        const file = await dialog.showOpenDialog(options);
        if (!file.canceled && file.filePaths[0]) {
            const chosenPath = file.filePaths[0];
            MediaStore.ensureReady();
            if (path.extname(chosenPath).toLowerCase() === ".maloi") {
                applyMaloi(readMaloi(chosenPath), onnxDetector, MediaStore);
                mainWindow!.webContents.send("detectionClassesLoaded", { names: onnxDetector.getClassNames(), groups: MediaStore.getDetectionGroups(), focus: MediaStore.getDetectionFocus(), unfocus: MediaStore.getDetectionUnfocus() });
            } else {
                onnxDetector.setModelPath(chosenPath);
                MediaStore.getOrCreateModelPath(chosenPath);
                // A bare .onnx carries no reshape hint - clear any override
                // left by a previously-picked .maloi so it doesn't get
                // reused against an unrelated model (risking the exact
                // native crash the override exists to avoid). Same for its
                // mean/std, which would silently skew a classifier's scores.
                onnxDetector.setModelSize(null);
                onnxDetector.setNormalization(null);
            }
        }
        mainWindow!.webContents.send("onnxModelChosen", { path: onnxDetector.getModelPath(), size: onnxDetector.getSize() });
    } catch (err) {
        console.error("chooseOnnxModel failed", err);
        // The user picked a model set that could not be loaded: say so, and
        // return false so loadSuperRecursive does not quietly carry on with
        // whatever model was configured before. readMaloi validates before
        // anything is applied, so that previous model stays configured - and
        // onnxModelChosen re-sends its path so the renderer still shows it.
        mainWindow!.webContents.send("pipelineRejected", { message: `Could not load the chosen model: ${(err as Error).message}` });
        mainWindow!.webContents.send("onnxModelChosen", { path: onnxDetector.getModelPath(), size: onnxDetector.getSize() });
        return false;
    }
    return onnxDetector.isAvailable();
};

ipcMain.on("chooseOnnxModel", () => { if (!rejectIfBusy()) chooseOnnxModelDialog(); });

// Shared by the standalone "detectObjects" IPC handler below and by
// loadSuperRecursive's chain - pulls medias/items straight from MediaStore
// (see objectDetection/processImages.js), so it needs nothing passed in from
// the renderer either way.
const runDetectObjects = async (options?: { retryWithoutClass?: boolean }): Promise<void> => {
    detectionStopRequested = false;
    await superPipeline.runDetect(guiSuperContext, options);
};

ipcMain.on("detectObjects", async (event: IpcMainEvent, data: DetectObjectsPayload) => {
    if (rejectIfBusy()) return;
    await runDetectObjects();
});

// The "retry without class" button: same run and same events as detectObjects,
// but only media with no detected class are re-run (ignoring the cached
// nothing-found result). Same busy lock, so it excludes LSR and vice versa.
ipcMain.on("retryDetectionWithoutClass", async () => {
    if (rejectIfBusy()) return;
    await runDetectObjects({ retryWithoutClass: true });
});

// Persists the user-typed comma-separated class list (mediaDb's
// detection_class table, per-folder like the rest of index.db) and pushes it
// into onnxDetector so subsequent detections use the real names instead of
// "class N". The main process owns the split - the renderer always sends the
// raw string. detectionClassesLoaded is the reply to both this and
// loadDetectionClasses, so the UI can never drift from what got persisted.
ipcMain.on("saveDetectionClasses", (event: IpcMainEvent, data: SaveDetectionClassesPayload) => {
    try {
        const names = splitClassNames((data && data.classes) || "");
        MediaStore.ensureReady();
        MediaStore.saveDetectionClasses(names);
        onnxDetector.setClassNames(names);
        mainWindow!.webContents.send("detectionClassesLoaded", { names, groups: MediaStore.getDetectionGroups(), focus: MediaStore.getDetectionFocus(), unfocus: MediaStore.getDetectionUnfocus() });
    } catch (error) {
        console.error("saveDetectionClasses failed", error);
        mainWindow!.webContents.send("detectionClassesLoaded", { names: [], groups: [], focus: [], unfocus: [], error: (error as Error).message });
    }
});

ipcMain.on("loadDetectionClasses", () => {
    try {
        MediaStore.ensureReady();
        const names = MediaStore.getDetectionClasses();
        onnxDetector.setClassNames(names);
        mainWindow!.webContents.send("detectionClassesLoaded", { names, groups: MediaStore.getDetectionGroups(), focus: MediaStore.getDetectionFocus(), unfocus: MediaStore.getDetectionUnfocus() });
    } catch (error) {
        console.error("loadDetectionClasses failed", error);
        mainWindow!.webContents.send("detectionClassesLoaded", { names: [], groups: [], focus: [], unfocus: [], error: (error as Error).message });
    }
});

// User-facing override for onnxDetector's letterbox/tensor input resolution
// (objectDetection/onnxDetector.js's setUserSize) - the frontend's "detection
// size" dialog. Not persisted to index.db (mirrors modelPath, which also
// resets each app session) - session-only is enough for a value that's
// really about working around one specific ONNX export's quirks, and a
// .maloi's "reshape" field (see chooseOnnxModelDialog) is the durable,
// per-model way to set it anyway. The main process re-validates rather than
// trusting the renderer's own check - same defense-in-depth as
// saveDetectionClasses's split/trim.
ipcMain.on("saveDetectionSize", (event: IpcMainEvent, data: SaveDetectionSizePayload) => {
    try {
        const raw = data && data.size;
        const parsed = (raw === null || raw === undefined || raw === "") ? null : Number(raw);
        const size = (parsed !== null && Number.isFinite(parsed) && parsed > 0) ? Math.round(parsed) : null;
        onnxDetector.setUserSize(size);
        mainWindow!.webContents.send("detectionSizeLoaded", { size: onnxDetector.getSize() });
    } catch (error) {
        console.error("saveDetectionSize failed", error);
    }
});

// Lets the frontend prefill its "detection size" dialog with whatever's
// currently in effect (the .maloi override if one's active, otherwise the
// user-set value, otherwise the 640 default - see onnxDetector.getSize)
// instead of guessing or always showing the hardcoded default.
ipcMain.on("getDetectionSize", () => {
    mainWindow!.webContents.send("detectionSizeLoaded", { size: onnxDetector.getSize() });
});

// Hydrates every persisted detection for the current folder into the renderer
// in one message, so the grid's class filter works on a freshly opened folder
// without the user having to press Play again. index.db is per-folder, so no
// id list is needed - the whole item_detection table (joined through
// media_item) is the current media. boxes (for the detection grid's overlay)
// come from each media's single display item; classes (for classFilter/
// gridImg's filter) are the union across every item linked to that media -
// see MediaStore.getAllDisplayDetections/getDetectionClassesByMedia.
ipcMain.on("loadDetections", () => {
    try {
        MediaStore.ensureReady();
        const boxRows = MediaStore.getAllDisplayDetections();
        const boxesById = new Map<string, DetectionBox[]>();
        for (const row of boxRows) {
            const { mediaId, ...box } = row;
            if (!boxesById.has(mediaId)) boxesById.set(mediaId, []);
            (boxesById.get(mediaId) as DetectionBox[]).push(box);
        }

        const classRows = MediaStore.getDetectionClassesByMedia();
        const classesById = new Map<string, string[]>();
        for (const row of classRows) {
            if (!classesById.has(row.mediaId)) classesById.set(row.mediaId, []);
            (classesById.get(row.mediaId) as string[]).push(row.className);
        }

        const scoreRows = MediaStore.getDetectionClassScoresByMedia();
        const scoresById = new Map<string, Record<string, { min: number; max: number }>>();
        for (const row of scoreRows) {
            if (!scoresById.has(row.mediaId)) scoresById.set(row.mediaId, {});
            (scoresById.get(row.mediaId) as Record<string, { min: number; max: number }>)[row.className] = { min: row.minScore, max: row.maxScore };
        }

        const mediaIds = new Set([...boxesById.keys(), ...classesById.keys()]);
        const items = [...mediaIds].map((id) => ({
            id,
            boxes: boxesById.get(id) || [],
            classes: classesById.get(id) || [],
            classScores: scoresById.get(id) || {},
        }));
        mainWindow!.webContents.send("detectionsLoaded", { items });
    } catch (error) {
        console.error("loadDetections failed", error);
        mainWindow!.webContents.send("detectionsLoaded", { items: [], error: (error as Error).message });
    }
});

// Frame paths for the duplicates grid's 4-frame collage thumbnail - only for
// video/GIF media whose frames were already extracted (compareImg's
// duplicate-finder indexing); never spawns ffmpeg, so entries with nothing
// cached are simply omitted and the renderer falls back to a plain thumbnail.
ipcMain.on("getMediaFrames", (event: IpcMainEvent, data: { medias?: DetectMediaRef[] }) => {
    try {
        const medias = (data && data.medias) || [];
        const mediaState = MediaStore.findMediaByIds(medias.map((media) => media.id));
        // Per-frame boxes keyed by mediaId then framePosition, so the zoom
        // modal can overlay each frame's own detections.
        const frameBoxesById = new Map<string, Record<string, DetectionBox[]>>();
        for (const row of MediaStore.getFrameDetectionsForMedias(medias.map((media) => media.id))) {
            const { mediaId, framePosition, modelPath, ...box } = row;
            if (!frameBoxesById.has(mediaId)) frameBoxesById.set(mediaId, {});
            const byPosition = frameBoxesById.get(mediaId) as Record<string, DetectionBox[]>;
            (byPosition[framePosition] ||= []).push(box);
        }
        const items = medias
            .map((media) => {
                const state = mediaState.get(media.id);
                if (!state) return null;
                const frames = frameSetForMedia(media.id).map((f) => f.path);
                return frames.length > 0 ? { id: media.id, frames, frameBoxes: frameBoxesById.get(media.id) || {} } : null;
            })
            .filter((item): item is { id: string; frames: string[]; frameBoxes: Record<string, DetectionBox[]> } => item !== null);
        mainWindow!.webContents.send("mediaFramesFound", { items });
    } catch (error) {
        console.error("getMediaFrames failed", error);
        mainWindow!.webContents.send("mediaFramesFound", { items: [], error: (error as Error).message });
    }
});

// The frames that made each duplicate group on the grid's page (frame
// highlight - compareImg/matchedFrames.ts). Read-only. A newer request (page
// or algorithm changed) stops the older one, which then sends nothing.
let latestMatchedFramesRequest = 0;
ipcMain.on("getMatchedFrames", async (event: IpcMainEvent, data: unknown) => {
    const request = parseMatchedFramesRequest(data);
    if (!request) return;
    latestMatchedFramesRequest = request.requestId;
    const { algorithm, requestId } = request;
    try {
        const items = await matchedFramesForGroups(algorithm, request.groups, () => latestMatchedFramesRequest !== requestId);
        if (items) mainWindow!.webContents.send("matchedFramesFound", { algorithm, requestId, items });
    } catch (error) {
        console.error("getMatchedFrames failed", error);
        mainWindow!.webContents.send("matchedFramesFound", { algorithm, requestId, items: {} });
    }
});

// Wipes the (possibly corrupted) compareImg sqlite index and re-indexes the
// media the renderer already has loaded in redux, so the user doesn't need
// to re-open/re-scan the folder to recover from a corrupted index.db.
const buildIndex = async (): Promise<number> => superPipeline.runBuildIndex(guiSuperContext);
const rebuildIndex = async (): Promise<void> => {
    await buildIndex();
    await findIndexDuplicates();
};

ipcMain.on("rebuildIndex", () => { if (!rejectIfBusy()) rebuildIndex(); });

// Set by loadSuperRecursive right before it opens the recursive-folder
// dialog; consumed by notifyMediaLoadComplete once that scan actually
// finishes, to chain into buildIndex+detectObjects with no further user
// input. A plain "Load recursive" (menu item or the duplicates view's
// "open recursively" button) never sets this, so it stays a no-op for them.
let superExecutionInProgress = false;

// The classes, groups, focus and unfocus the super run was started with, read
// right after its model pick (a .maloi pick saves them into the folder that
// was open then). notifyMediaLoadComplete saves them into the scanned folder.
// null when they could not be read: only the class list is carried over then.
let superDetectionSet: DetectionSet | null = null;

const readActiveDetectionSet = (): DetectionSet | null => {
    try {
        MediaStore.ensureReady();
        return readDetectionSet(onnxDetector.getClassNames(), MediaStore);
    } catch (error) {
        console.error("could not read the detection classes, groups, focus and unfocus", error);
        return null;
    }
};

// pipelineRun's stage list for the loadSuperRecursive chain - order matches
// the awaits in runSuperExecutionPipeline below. "scan" itself has no
// tracked progress (the folder walk's file count isn't known upfront, and
// it's normally the fastest part of the chain) - it exists here only so the
// overall-ETA fraction (stageIndex/stageCount) accounts for it once "hash"
// starts.
const SUPER_STAGES = superPipeline.SUPER_STAGES;

// pipelineRun kind of the "Load super background" run. The renderer recognizes
// the background run by this exact string (the frontend uses the same
// literal), so keep both in sync.
const SUPER_BACKGROUND_KIND = "Load super background";

// Media scanned during a "Load super background" run, held back from the
// renderer until flushBackgroundMedia. null for every other run (including
// plain "Load recursive"), in which case streamingMedia sends straight through.
let backgroundMediaBuffer: StreamMediaItem[] | null = null;

// The hash pass can re-key a media (a file that was unreadable at scan time
// gets its content id) or drop one (an exact duplicate, moved to tmp/R). Tiles
// the renderer - or the background buffer - already holds follow along, so none
// is left under an id the database no longer has.
const notifyIdsChanged = (changes: IdChanges): void => {
    const renamed = new Map(changes.renamed.map(c => [c.id, c.newId]));
    const removed = new Set(changes.removed);
    if (backgroundMediaBuffer) {
        backgroundMediaBuffer = backgroundMediaBuffer
            .filter(item => !removed.has(item.id))
            .map(item => (renamed.has(item.id) ? { ...item, id: renamed.get(item.id) as string } : item));
    }
    mainWindow?.webContents.send("mediaIdsChanged", changes);
};

// Max items per "loadMedias" send when flushing the background buffer
// ("loadMedias" appends in the renderer, so chunking is safe).
const BACKGROUND_FLUSH_CHUNK = 500;

// Hands the buffered background-run media to the renderer, then signals
// "mediaLoadComplete" (withheld by notifyMediaLoadComplete meanwhile). Called
// right before pipelineRun.finish()/fail() so the grid already holds the
// media when the renderer's background screen closes. No-op outside a
// background run.
const flushBackgroundMedia = (): void => {
    const buffer = backgroundMediaBuffer;
    if (buffer === null) return;
    backgroundMediaBuffer = null;
    for (let i = 0; i < buffer.length; i += BACKGROUND_FLUSH_CHUNK) {
        mainWindow!.webContents.send("loadMedias", buffer.slice(i, i + BACKGROUND_FLUSH_CHUNK));
    }
    mainWindow!.webContents.send("mediaLoadComplete");
};

// Runs after a recursive scan finishes: hashes any not-yet-hashed content
// (see backfillContentMd5's doc below), then the same pair "Rebuild index"
// already runs (buildIndex + findIndexDuplicates), then detectObjects - all
// reading their media/items straight from MediaStore/HashStore (see
// buildIndex and runDetectObjects above), so nothing needs passing through
// from the scan itself. Each stage still streams its own legacy progress
// event exactly like it does when triggered individually (indexRebuildProgress,
// detectionProgress, ...) AND, via pipelineRun, a unified stage/overall
// progress+ETA - see pipelineProgress in redux/slices/pipeline.
const runSuperExecutionPipeline = async (): Promise<void> => {
    try {
        // backfillContentMd5 is normally fire-and-forget (see util.js's
        // transformDataStreaming) so a plain folder open stays fast. But
        // buildIndex's indexMediaBackground silently skips any media whose
        // contentMd5 isn't set yet (mediaIndexer.js's indexImage/indexVideo),
        // and on a freshly-scanned folder every row is still contentMd5-NULL
        // at this point - without waiting here, buildIndex would run against
        // a fully-null batch and never populate `items` for this scan at
        // all, with nothing else left to retry it later. This chain is the
        // one place where waiting for the hash pass first is worth the
        // extra time.
        await superPipeline.runSuperChain(guiSuperContext, ["hash", "index", "detect", "duplicates"]);

        flushBackgroundMedia();
        pipelineRun.finish();
    } catch (error) {
        console.error("super execution pipeline failed", error);
        flushBackgroundMedia();
        pipelineRun.fail((error as Error).message);
    }
};

// Exports a consistent snapshot of the compareImg sqlite index so it can be
// carried to another machine/folder and later imported for cross-library
// duplicate comparison (the import/compare side is a follow-up feature).
ipcMain.on("exportDatabase", async () => {
    if (rejectIfBusy()) return;
    const options = {
        title: "Export duplicate-detection database",
        defaultPath: path.join(app.getPath("documents"), `index-export-${Date.now()}.db`),
        filters: [{ name: "SQLite Database", extensions: ["db"] }],
    };
    try {
        const result = await dialog.showSaveDialog(mainWindow!, options);
        if (result.canceled || !result.filePath) {
            mainWindow!.webContents.send("databaseExported", { success: false, canceled: true });
            return;
        }
        await compareImgStore.exportDatabase(result.filePath);
        mainWindow!.webContents.send("databaseExported", { success: true, path: result.filePath });
    } catch (error) {
        console.error("exportDatabase failed", error);
        mainWindow!.webContents.send("databaseExported", { success: false, error: (error as Error).message });
    }
});

// Exports the renderer's loaded media and their boxes as a YOLO dataset into
// <opened folder>/tmp/detection (objectDetection/yoloExport.ts). Copies files
// only - no index.db access - so it doesn't need the rejectIfBusy lock.
ipcMain.on("exportYoloDataset", async (event: IpcMainEvent, data: unknown) => {
    try {
        if (!hasActiveFolder()) throw new Error("Open a folder first");
        const result = await exportYoloDataset(parseYoloExportRequest(data), path.join(getTmpRoot(), YOLO_EXPORT_FOLDER));
        mainWindow!.webContents.send("yoloDatasetExported", result);
    } catch (error) {
        console.error("exportYoloDataset failed", error);
        mainWindow!.webContents.send("yoloDatasetExported", { error: (error as Error).message });
    }
});

// Compares another folder's exported index against the live one (readonly —
// nothing is merged into index.db) and streams each matched external file to
// the renderer as a transient "imported" fake item, so the duplicates page
// can show cross-folder groups and the user can decide what to move.
// Full flow lives in compareImg/dbImport.js.
ipcMain.on("importDatabase", () => {
    if (rejectIfBusy()) return;
    dbImport.runImportFlow({ dialog, mainWindow: mainWindow!, transformDataStreaming, hashFor });
});

ipcMain.on("verifyOpen", async () => {
    // The renderer has just (re)connected its listeners - including after a
    // View > Reload, which wipes its state while the main-process undo stack
    // deliberately survives. Re-send it, or the reloaded UI would show nothing
    // to undo while the Edit menu correctly offers it.
    notifyUndoAvailable();

    if (process.env.FixFiles && fs.existsSync(process.env.FixFiles)) {
        fs.readFile(process.env.FixFiles, 'utf8', (err, data) => {
            let files: unknown = data.split("|").filter(filepath => fs.existsSync(filepath));
            // util.js has never exported transformFixedData (only
            // transformDataStreaming) - this FixFiles-only debug path already
            // threw at runtime before this conversion. Left as-is rather than
            // silently inventing a fix that wasn't asked for; the cast below
            // only keeps this pre-existing bug compiling instead of masking it.
            files = (util as unknown as { transformFixedData: (files: string[]) => unknown }).transformFixedData(files as string[]);

            mainWindow!.webContents.send("directoryOpen", files);
        });
    } else
        if (fileGlobal) {
            openfile();
        }
});

interface FileProcessedResult {
    id: string;
    onlyCopy: boolean;
    success: boolean;
    destination?: string;
    error?: string;
}

interface MovedFile {
    media: MoveFileEntry;
    destination: string;
}

// While a move is still running (long cross-volume copies), the files that
// already finished are sent together this often, so the grid shows progress.
const FILES_PROCESSED_FLUSH_MS = 300;

// Only a MOVE records where the media now lives: a copy leaves the source in
// place, so the media itself never went anywhere. Written once the rename
// returned rather than when the button was clicked, for the same reason the
// renderer only hides the tile then - until then, nothing has moved.
const recordMoves = (moved: MovedFile[], dest: string, batchId: string | undefined): void => {
    if (moved.length === 0) return;
    try {
        MediaStore.setFuturePositions(moved.map(m => ({ id: m.media.id, futurePosition: m.destination })), batchId ?? null);
    } catch (dbError) {
        // The files HAVE moved at this point; failing to record where would be
        // worth knowing about, but must not turn successful moves into
        // reported failures.
        console.error("Could not record futurePosition for", moved.length, "moved file(s) -", dbError);
    }
    if (!batchId) return;
    // previousFuturePosition is null here: this path only ever moves a media
    // out of its localPath origin, so undoing it returns the file to localPath
    // and clears futurePosition entirely.
    moved.forEach(({ media, destination }) => undoStack.recordMove(batchId, dest, {
        mediaId: media.id,
        from: media.path,
        to: destination,
        previousFuturePosition: null,
    }));
    scheduleUndoUiRefresh();
};

// Collects the outcome of one "process" request as its per-file fs callbacks
// land and passes them on in batches: one DB transaction and ONE
// "filesProcessed" message (so one Redux update and one grid render) per
// batch, instead of one of each per file - which kept the renderer busy long
// after the files had already moved on disk. Everything left is sent the
// moment the last file reports; a slow move also flushes every
// FILES_PROCESSED_FLUSH_MS meanwhile.
//
// Each result says whether that file operation actually finished on disk, so
// the renderer marks a media moved only once that's true instead of assuming
// success the moment the button was clicked (a failed move used to silently
// vanish the item from the grid while the file stayed put in the source
// folder).
const createMoveReporter = (onlyCopy: boolean, dest: string, batchId: string | undefined, expected: number) => {
    let results: FileProcessedResult[] = [];
    let moved: MovedFile[] = [];
    let remaining = expected;
    let timer: NodeJS.Timeout | null = null;

    const flush = (): void => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (results.length === 0) return;
        const sent = results;
        const filed = moved;
        results = [];
        moved = [];
        recordMoves(filed, dest, batchId);
        mainWindow?.webContents.send("filesProcessed", sent);
    };

    return (media: MoveFileEntry, destination: string, error?: NodeJS.ErrnoException | Error | null): void => {
        if (error) console.error(onlyCopy ? "Copy failed for" : "Move failed for", media.path, "-", error);
        results.push({
            id: media.id,
            onlyCopy,
            success: !error,
            destination: error ? undefined : destination,
            error: error ? error.message : undefined,
        });
        if (!error && !onlyCopy) moved.push({ media, destination });
        remaining--;
        if (remaining <= 0) flush();
        else if (!timer) timer = setTimeout(flush, FILES_PROCESSED_FLUSH_MS);
    };
};

// Destinations promised to moves still in flight (they are async, so the disk
// does not show them yet): two files of one batch with the same name must not
// pick the same free name.
const reservedMoveTargets = new Set<string>();

const moveFile = (bol: boolean, dest: string, onlyCopy: boolean, data: MoveFileEntry[], batchId?: string): void => {
    if (process.env.FixFiles) {
        console.log("##MOVEFILE", dest, data.filter(f => f.checked === bol).map(f => f.path).join(","));

        return;
    }
    // Imported fake items point at files in OTHER folders (database import
    // feature) — they exist only to inform the move decision, never to be
    // moved themselves.
    const medias = data.filter(f => f.checked === bol && !f.imported);
    if (medias.length === 0) return;
    const reportFileProcessed = createMoveReporter(onlyCopy, dest, batchId, medias.length);
    medias.forEach(media => {
        // <folder>/tmp/<dest>/<subfolder below the opened folder>/<file>, so
        // same-named files from different subfolders of a recursive load never
        // overwrite each other (family/2006/a.jpg -> tmp/L/family/2006/a.jpg).
        // Never onto an existing file (an auto-moved duplicate in tmp/R, a
        // same-named file from an earlier move): "name (1).ext" instead.
        let destination: string;
        try {
            destination = freeTarget(moveTargetFor(fileGlobal as string, dest, media.path), reservedMoveTargets);
            fs.mkdirSync(path.dirname(destination), { recursive: true });
        } catch (error) {
            reportFileProcessed(media, moveTargetFor(fileGlobal as string, dest, media.path), error as Error);
            return;
        }
        reservedMoveTargets.add(destination);
        const report = (error?: NodeJS.ErrnoException | Error | null) => {
            reservedMoveTargets.delete(destination);
            reportFileProcessed(media, destination, error);
        };

        if (!fs.existsSync(media.path)) {
            report(new Error("Source file no longer exists"));
            return;
        }
        if (onlyCopy) {
            fs.copyFile(media.path, destination, fs.constants.COPYFILE_EXCL, (err) => {
                report(err);
            });
        } else {
            fs.rename(media.path, destination, (err) => {
                if (!err) { report(); return; }
                if (err.code !== "EXDEV") {
                    report(err);
                    return;
                }
                // rename cannot cross volumes: fall back to copy + delete
                fs.copyFile(media.path, destination, fs.constants.COPYFILE_EXCL, (copyErr) => {
                    if (copyErr) {
                        report(copyErr);
                        return;
                    }
                    fs.unlink(media.path, (unlinkErr) => {
                        report(unlinkErr);
                    });
                });
            });
        }
    });
};

// Reverses the most recent batch of moves. Every restored file clears its
// media.futurePosition (it is back at localPath again) and un-hides its tile.
//
// A file that is no longer where the move put it cannot be undone - if
// something outside this app moved, renamed or deleted it, there is nothing
// here to bring back and its original path stays empty. Those are reported,
// not silently dropped. See undo/UndoStack.ts for the rest of the rules.
const performUndo = (): void => {
    if (textEditingActive) return;
    if (!mainWindow) return;

    const outcome = undoStack.undoLast((entry) => {
        try {
            MediaStore.setFuturePosition(entry.mediaId, entry.previousFuturePosition, null);
        } catch (error) {
            console.error("Could not restore futurePosition for", entry.from, "-", error);
        }
        // Only a media that has landed back at its localPath origin becomes
        // visible again. Undoing a second move would put the file back in the
        // folder it had already been filed into - still filed away, so its
        // tile has to stay hidden.
        if (entry.previousFuturePosition === null) {
            mainWindow!.webContents.send("fileUnmoved", { id: entry.mediaId });
        }
    });

    updateMenu();
    if (!outcome) return;

    if (outcome.skipped.length > 0) {
        console.error(`Undo could not restore ${outcome.skipped.length} file(s):`);
        outcome.skipped.forEach(s => console.error(`  ${s.to} -> ${s.from}: ${s.reason}`));
    }
    mainWindow.webContents.send("undoFinished", {
        restored: outcome.restored,
        skipped: outcome.skipped.map(s => ({ path: s.to, reason: s.reason })),
    });
    notifyUndoAvailable();
};

// Keeps the renderer's copy of "is there anything to undo, and what is it"
// in step with the main-process stack, for any in-app affordance beyond the
// menu item itself.
const notifyUndoAvailable = (): void => {
    if (!mainWindow) return;
    mainWindow.webContents.send("undoAvailable", {
        canUndo: undoStack.canUndo(),
        label: undoStack.undoLabel(),
    });
};

// A move reports its files in batches (and a split move is two requests), and
// the undo label only ever changes by its count - rebuilding the whole
// application menu per batch would still mean several Menu.setApplicationMenu
// calls for one click. Collapsing the burst into a single refresh costs at
// most one frame of staleness on a menu the user cannot be reading mid-move
// anyway.
let undoUiRefreshPending: NodeJS.Timeout | null = null;
const scheduleUndoUiRefresh = (): void => {
    if (undoUiRefreshPending) return;
    undoUiRefreshPending = setTimeout(() => {
        undoUiRefreshPending = null;
        updateMenu();
        notifyUndoAvailable();
    }, 100);
};

// Entries name media ids and paths from the folder that was open when they
// were recorded, so they stop meaning anything the moment a different folder
// is loaded.
const resetUndoForNewFolder = (): void => {
    undoStack.clear();
    updateMenu();
    notifyUndoAvailable();
};

const openfile = (): void => {
    mainWindow!.title = `Get Images in ${fileGlobal}`;

    fs.readdir(fileGlobal as string, "utf8", (err, data) => {
        if (err) { console.error(err); return; }

        mainWindow!.webContents.send("cleanGrid");

        console.log(`Get Images in ${fileGlobal}`, "files", data.length);

        mainWindow!.webContents.send("mediaLoadStart");

        streamingMedia(data, fileGlobal as string, () => {
            mainWindow!.webContents.send("mediaLoadComplete");
        });
    });
};


// A background run's scan stage has no media arriving in the grid to show it
// is making progress, so the running count of buffered media is reported as
// the "scan" stage's processed number instead (total stays 0 - the folder
// walk's size is never known upfront - so no ETA is derived from it).
const bufferBackgroundMedia = (buffer: StreamMediaItem[], items: StreamMediaItem[]): void => {
    buffer.push(...items);
    pipelineRun.updateStage(buffer.length);
};

const streamingMedia = (data: string[], root: string, complete: () => void): void => {
    transformDataStreaming(
        data,
        root,
        (mediaReady: StreamMediaItem[]) => {
            // Empty batches are only the scan's keep-alive while it hashes.
            if (mediaReady.length === 0 && !backgroundMediaBuffer) return;
            if (backgroundMediaBuffer) { bufferBackgroundMedia(backgroundMediaBuffer, mediaReady); return; }
            mainWindow!.webContents.send("loadMedias", mediaReady);
        },
        (mediaLazy: StreamMediaItem) => {
            // console.log("Video found", video.id);
            if (backgroundMediaBuffer) { bufferBackgroundMedia(backgroundMediaBuffer, [mediaLazy]); return; }
            mainWindow!.webContents.send("addOneMedia", mediaLazy);
        },
        complete,
        {},
        { onIdsChanged: notifyIdsChanged },
    );
};


/************************************ MENU */




const zoomImg = async (zoom: number): Promise<void> => {
    try {

        mainWindow!.webContents.send("zoom", zoom);
    } catch (error) {
        console.error("Zoom error", error);

    }
};

// Folders inside <folder>/tmp that are not move destinations: L and R are the
// renderer's built-in buttons (folders slice), the rest hold app data
// (compareImg's hashIndex, video/thumbnail frames, electron-log's logs, the
// exported YOLO dataset).
const SYSTEM_TMP_FOLDERS = new Set(["L", "R", "frames", "hashIndex", "logs", YOLO_EXPORT_FOLDER]);

// One button per destination folder moveFile created in <folder>/tmp.
const loadFolders = async (): Promise<void> => {
    try {
        fs.readdir(path.join(fileGlobal as string, TMP_FOLDER_NAME), { encoding: "utf8", withFileTypes: true }, (err, data) => {
            if (err) console.error(err);
            else {
                mainWindow!.webContents.send("menuOpen",

                    data
                        .filter(d => d.isDirectory() && !SYSTEM_TMP_FOLDERS.has(d.name))
                        .map(d => d.name)
                );

            }
        }
        );
    } catch (error) {
        console.error("Error in load folders", error);

    }

};

// Back to only the default L/R buttons, then the same list "Load buttons by
// folders" adds. Messages on one webContents arrive in order, so the reset
// always lands before loadFolders' menuOpen.
const reloadFolders = (): void => {
    mainWindow!.webContents.send("resetFolders");
    loadFolders();
};


ipcMain.on("openRecursive", () => { if (!rejectIfBusy()) loadRecursive(); });
const loadRecursive = async (): Promise<void> => {

    const options: OpenDialogOptions = {
        properties: ["openDirectory", 'promptToCreate'],
        title: "Open folder recursive to choice medias",
    };
    if (fileGlobal) options.defaultPath = fileGlobal;
    dialog.showOpenDialog(options).then(file => {
        if (!file.canceled) {
            startRecursiveScan(file.filePaths[0]);
        } else {
            // Dialog cancelled: a super execution that already picked its
            // model has nothing left to scan, so don't leave the flag (or
            // pipelineRun) set for some later unrelated recursive open to
            // accidentally chain into.
            cancelSuperExecutionIfPending();
        }
    }).catch(err => {
        console.error(err);
        cancelSuperExecutionIfPending();
    });
};

// Shared by the "Load recursive" dialog and a folder dropped from the OS onto
// the window: makes rootFolder the active folder and scans it recursively.
const startRecursiveScan = (rootFolder: string): void => {
    // Pending settings belong to the folder being left.
    folderSettings.flush();
    setActiveFolder(rootFolder);
    redirectToActiveFolder();
    fileGlobal = rootFolder;
    compareImgStore.closeConnection();
    resetUndoForNewFolder();
    sendFolderSettings();

    mainWindow!.webContents.send("cleanGrid");
    mainWindow!.webContents.send("mediaLoadStart");
    // A previous scan that never finished must not block this one.
    processedFolders = {};
    openfileRecursive(rootFolder);
};

// A folder dragged from the OS file manager. The path comes from the
// renderer, so it is only trusted once it resolves to an existing directory.
ipcMain.on("openRecursivePath", (event: IpcMainEvent, folderPath: unknown) => {
    if (typeof folderPath !== "string" || !folderPath) return;
    const resolved = path.resolve(folderPath);
    let isDirectory = false;
    try { isDirectory = fs.statSync(resolved).isDirectory(); } catch { /* missing or unreadable */ }
    if (!isDirectory) {
        console.error("Dropped path is not a folder", resolved);
        return;
    }
    if (rejectIfBusy()) return;
    startRecursiveScan(resolved);
});

// Shared body of "Load super recursive" and "Load super background": picks the
// ONNX/.maloi model up front (the same dialog "Choose ONNX model" uses -
// detectObjects, the last stage of this chain, refuses to run without one, so
// better to ask before the whole recursive scan+index+dup-scan runs than
// after). If the user cancels with no model configured at all, the chain
// never starts. Otherwise it opens the recursive-folder dialog exactly like
// "Load recursive" - the rest of the chain (buildIndex -> findIndexDuplicates
// -> detectObjects) picks up once the scan itself finishes, see
// notifyMediaLoadComplete. `background` additionally buffers the scanned media
// instead of streaming it to the renderer, see backgroundMediaBuffer.
const startSuperExecution = async (kind: string, background: boolean): Promise<void> => {
    if (rejectIfBusy()) return;
    const modelAvailable = await chooseOnnxModelDialog();
    if (!modelAvailable) {
        console.log("Super execution cancelled: no ONNX model configured");
        return;
    }
    // Claims the pipeline slot before the folder-choose dialog even opens,
    // so rejectIfBusy above already covers "double-click Load super
    // recursive while the first click's model dialog is still open" - not
    // just the scan/index/detect/duplicates stages that follow it.
    if (!pipelineRun.begin(kind, SUPER_STAGES)) return;
    superDetectionSet = readActiveDetectionSet();
    if (background) backgroundMediaBuffer = [];
    pipelineRun.startStage("scan");
    updateMenu();
    superExecutionInProgress = true;
    await loadRecursive();
};

// File > "Load super recursive".
const loadSuperRecursive = (): Promise<void> => startSuperExecution("Load super recursive", false);

// File > "Load super background": same chain as loadSuperRecursive, but the
// renderer gets no media until the whole pipeline is done.
const loadSuperBackground = (): Promise<void> => startSuperExecution(SUPER_BACKGROUND_KIND, true);

// Shared by loadRecursive's cancel/catch branches: undoes startSuperExecution's
// claim on the pipeline slot (and re-enables the menu) when the folder-choose
// dialog it opened gets cancelled or errors before any real work started -
// otherwise pipelineRun would stay "running" forever with nothing left to
// finish it. A no-op for a plain "Load recursive" (superExecutionInProgress
// is only ever true mid-startSuperExecution).
const cancelSuperExecutionIfPending = (): void => {
    if (!superExecutionInProgress) return;
    superExecutionInProgress = false;
    superDetectionSet = null;
    backgroundMediaBuffer = null;
    pipelineRun.cancel("No folder chosen");
    updateMenu();
};

let processedFolders: Record<string, boolean> = {};

// Wraps the existing "recursive scan fully finished" signal so
// loadSuperRecursive can chain into buildIndex+detectObjects right as it
// fires, instead of the renderer needing to trigger each stage itself.
const notifyMediaLoadComplete = (): void => {
    // A background run holds "mediaLoadComplete" back too - flushBackgroundMedia
    // sends it after the buffered items, once the whole pipeline is done.
    if (backgroundMediaBuffer === null) mainWindow!.webContents.send("mediaLoadComplete");
    if (superExecutionInProgress) {
        superExecutionInProgress = false;
        // chooseOnnxModelDialog (called by loadSuperRecursive) persists the
        // .maloi's classes/model path BEFORE the recursive-folder dialog
        // even opens, since detectObjects refuses to run without a model
        // picked first. index.db is per-folder though (HashStore closes and
        // reopens its connection against the newly chosen folder - see
        // loadRecursive), so that early save lands in whatever folder's DB
        // was active beforehand, never the one just scanned. Re-persist
        // here, now that the correct folder's DB is the one open (from this
        // scan's own MediaStore.ensureReady calls) and right before the
        // pipeline reads/writes it - saveDetectionClasses/getOrCreateModelPath
        // are both idempotent so this is safe to redo. The groups, focus and
        // unfocus go with the classes (their ids index into that list), and
        // the detector gets the run's classes back: opening the detection
        // grid during the scan reloads the scanned folder's old list into it.
        const set = superDetectionSet;
        superDetectionSet = null;
        try {
            MediaStore.ensureReady();
            if (set) {
                saveDetectionSet(set, MediaStore);
                onnxDetector.setClassNames(set.classNames);
            } else {
                MediaStore.saveDetectionClasses(onnxDetector.getClassNames());
            }
            if (onnxDetector.getModelPath()) MediaStore.getOrCreateModelPath(onnxDetector.getModelPath() as string);
            mainWindow!.webContents.send("detectionClassesLoaded", { names: onnxDetector.getClassNames(), groups: MediaStore.getDetectionGroups(), focus: MediaStore.getDetectionFocus(), unfocus: MediaStore.getDetectionUnfocus() });
        } catch (error) {
            // Without this the pipeline would stay "running" with nothing left to end it.
            console.error("could not save the model's classes into the scanned folder", error);
            flushBackgroundMedia();
            pipelineRun.fail(`Could not save the model's classes into the scanned folder: ${(error as Error).message}`);
            return;
        }
        runSuperExecutionPipeline().catch(error => {
            // runSuperExecutionPipeline already reports failures through
            // pipelineRun.fail internally - this catch only guards against a
            // truly unexpected throw escaping that try/catch.
            console.error("super execution pipeline failed", error);
        });
    }
};

const openfileRecursive = (folderPath: string): void => {


    mainWindow!.title = `Get Images in ${fileGlobal} recursive in ${folderPath}`;

    processedFolders[folderPath] = false;
    // Every exit path must mark the folder done, or the scan never completes
    // and a super execution's pipeline stays "running" forever.
    const markFolderDone = (): void => {
        processedFolders[folderPath] = true;
        if (Object.values(processedFolders).every(v => v === true)) {
            console.log("All folders processed");
            notifyMediaLoadComplete();
        }
    };

    fs.readdir(folderPath, "utf8", (err, data) => {
        // The folder may have been moved/deleted since its parent listed it.
        if (err) { console.error(err); markFolderDone(); return; }
        // Entries moved away between readdir and stat are simply dropped.
        const statOf = (item: string): fs.Stats | null => { try { return fs.statSync(item); } catch { return null; } };
        const entries = data.map(item => ({ item, full: path.join(folderPath, item) })).map(e => ({ ...e, stat: statOf(e.full) }));
        const qtdFiles = entries.filter(e => e.stat?.isFile()).length;
        const subfolders = entries.filter(e => e.item !== TMP_FOLDER_NAME && e.stat?.isDirectory()).map(e => e.full);
        // Registered before any recursion so the "all done" check can't fire early.
        subfolders.forEach(item => { processedFolders[item] = false; });
        subfolders.forEach(item => openfileRecursive(item));

        if (qtdFiles > 0) {
            streamingMedia(data, folderPath, markFolderDone);
        } else {
            markFolderDone();
        }
    });
};

const cleanGrid = async (): Promise<void> => { mainWindow!.webContents.send("cleanGrid"); };

// Sorting itself lives in redux (media.reduce.ts orderByName/orderBySize/
// orderByFolder) - these just forward which order the user picked.
const sortByName = async (): Promise<void> => {
    if (mainWindow) {
        mainWindow.webContents.send("sort", "sortByName");
    }
};
const sortBySize = async (): Promise<void> => {
    if (mainWindow) {
        mainWindow.webContents.send("sort", "sortBySize");
    }
};
const sortBySizeInverted = async (): Promise<void> => {
    if (mainWindow) {
        mainWindow.webContents.send("sort", "sortBySizeInverted");
    }
};
const sortByFolder = async (): Promise<void> => {
    if (mainWindow) {
        mainWindow.webContents.send("sort", "sortByFolder");
    }
};
const sortByType = async (): Promise<void> => {
    if (mainWindow) {
        mainWindow.webContents.send("sort", "sortByType");
    }
};

app.whenReady().then(() => {
    installExtension([REDUX_DEVTOOLS, REACT_DEVELOPER_TOOLS])
        .then((installed) => console.log(`Added Extensions:  ${installed.map((e) => e.name).join(", ")}`))
        .catch((err) => console.log('An error occurred: ', err));
});
