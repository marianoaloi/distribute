import type { RemotePlanResult, RemoteProgress, RemoteSummary } from "../../../../../types/remote";
import { closeRemoteScreen, openRemoteScreen, remoteFinishedReceived, remotePlanReceived, remotePlanStarted, remoteProgressReceived, remoteRunStarted, remoteStateReceived, setRemoteForm } from "./remote.reduce";
import { RemoteFormValues, saveRemoteForm, toRemoteRequest } from "./remoteForm";

const isElectronApp = typeof window !== 'undefined' && !!window.electron;
const ipcRender = isElectronApp ? window.electron.ipcRenderer : undefined;

// Events main sends for this feature; ElectronConnection clears them before
// re-registering so a reload never doubles the handlers.
export const REMOTE_CHANNELS = ['remoteOpenScreen', 'remoteFolderChosen', 'remotePlanResult', 'remoteProgress', 'remoteFinished', 'remoteState'];

// Registers the main -> renderer events and asks main for the current state,
// so a window reload during a run lands back on the progress view.
export const registerRemoteListeners = (dispatch: any) => {
    if (!ipcRender) return;
    ipcRender.on('remoteOpenScreen', () => dispatch(openRemoteScreen()));
    ipcRender.on('remoteFolderChosen', (e: any, result: { path: string | null }) => {
        if (result && result.path) dispatch(setRemoteForm({ destFolder: result.path }));
    });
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
