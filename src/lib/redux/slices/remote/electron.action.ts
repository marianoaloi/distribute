import type { RemoteDbInfoResult, RemotePlanResult, RemoteProgress, RemoteSource, RemoteSummary } from "../../../../../types/remote";
import { closeRemoteScreen, openRemoteScreen, remoteDbInfoReceived, remoteFinishedReceived, remotePlanReceived, remotePlanStarted, remoteProgressReceived, remoteRunStarted, remoteStateReceived, setRemoteForm } from "./remote.reduce";
import { RemoteFetchForm, saveFetchForm, toFetchRequest } from "./remoteFetchForm";
import { RemoteFormValues, saveRemoteForm, toRemoteRequest } from "./remoteForm";

const isElectronApp = typeof window !== 'undefined' && !!window.electron;
const ipcRender = isElectronApp ? window.electron.ipcRenderer : undefined;

// Events main sends for this feature; ElectronConnection clears them before
// re-registering so a reload never doubles the handlers.
export const REMOTE_CHANNELS = ['remoteOpenScreen', 'remoteFolderChosen', 'remoteDbInfo', 'remotePlanResult', 'remoteProgress', 'remoteFinished', 'remoteState'];

// Registers the main -> renderer events and asks main for the current state,
// so a window reload during a run lands back on the progress view.
export const registerRemoteListeners = (dispatch: any) => {
    if (!ipcRender) return;
    ipcRender.on('remoteOpenScreen', (e: any, p?: { source: RemoteSource }) => dispatch(openRemoteScreen(p?.source)));
    ipcRender.on('remoteFolderChosen', (e: any, result: { path: string | null }) => {
        if (result && result.path) dispatch(setRemoteForm({ destFolder: result.path }));
    });
    ipcRender.on('remoteDbInfo', (e: any, result: RemoteDbInfoResult) => dispatch(remoteDbInfoReceived(result)));
    ipcRender.on('remotePlanResult', (e: any, result: RemotePlanResult) => dispatch(remotePlanReceived(result)));
    ipcRender.on('remoteProgress', (e: any, progress: RemoteProgress) => dispatch(remoteProgressReceived(progress)));
    ipcRender.on('remoteFinished', (e: any, summary: RemoteSummary) => dispatch(remoteFinishedReceived(summary)));
    ipcRender.on('remoteState', (e: any, state: { running: boolean, progress: RemoteProgress | null, summary: RemoteSummary | null }) => dispatch(remoteStateReceived(state)));
    ipcRender.send('remoteStatus', undefined);
}

export const RemoteChooseFolder = () => () => {
    if (ipcRender) ipcRender.send('remoteChooseFolder', undefined);
}

// Dry run: connects, reads the report and builds the plan. Nothing is copied or deleted.
export const RemoteSendPlan = (form: RemoteFormValues) => (dispatch: any) => {
    saveRemoteForm(form);
    dispatch(remotePlanStarted());
    if (ipcRender) ipcRender.send('remotePlan', toRemoteRequest(form));
}

// File dialog for the saved copy of a server database, opened where the resolver saves it.
export const RemoteChooseDb = (destFolder: string) => () => {
    if (ipcRender) ipcRender.send('remoteChooseDb', { destFolder });
}

// Asks main what a database holds (a path remembered from the last session).
export const RemoteReadDb = (path: string) => () => {
    if (ipcRender) ipcRender.send('remoteReadDb', { path });
}

// Dry run of a copy-only download (a list of paths, or a sample).
export const RemoteSendFetch = (source: RemoteSource, form: RemoteFormValues, fetch: RemoteFetchForm) => (dispatch: any) => {
    saveRemoteForm(form);
    saveFetchForm(fetch);
    dispatch(remotePlanStarted());
    if (ipcRender) ipcRender.send('remoteFetchPlan', toFetchRequest(source, form, fetch));
}

// Starts a copy-only plan. Main refuses this message for a plan that deletes originals.
export const RemoteRunCopy = (planId: string) => (dispatch: any) => {
    dispatch(remoteRunStarted());
    if (ipcRender) ipcRender.send('remoteRun', { planId, confirmDelete: false });
}

// Starts the real move. The main process only takes the plan id - file paths never come from here.
export const RemoteRun = (planId: string) => (dispatch: any) => {
    dispatch(remoteRunStarted());
    if (ipcRender) ipcRender.send('remoteRun', { planId, confirmDelete: true });
}

export const RemoteCancel = () => () => {
    if (ipcRender) ipcRender.send('remoteCancel', undefined);
}

export const RemoteShowInFolder = (folder: string) => () => {
    if (ipcRender) ipcRender.send('remoteShowInFolder', folder);
}

// Loads the destination as a normal folder (same scan as a dropped folder) and leaves the screen.
export const RemoteOpenInApp = (folder: string) => (dispatch: any) => {
    if (ipcRender) ipcRender.send('openRecursivePath', folder);
    dispatch(closeRemoteScreen());
}
