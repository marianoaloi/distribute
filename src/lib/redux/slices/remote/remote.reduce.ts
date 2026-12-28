import { createSlice, PayloadAction } from "@reduxjs/toolkit";
import type { RemoteDbInfo, RemoteDbInfoResult, RemoteError, RemotePlan, RemotePlanResult, RemoteProgress, RemoteSource, RemoteSummary } from "../../../../../types/remote";
import { knownTermsOnly, loadFetchForm, RemoteFetchForm } from "./remoteFetchForm";
import { loadRemoteForm, RemoteFormValues } from "./remoteForm";

export type { RemoteAlgorithm, RemoteDbInfo, RemoteSource, RemoteError, RemotePlan, RemoteProgress, RemoteSummary, RemoteSkip, RemotePhase } from "../../../../../types/remote";

// closed: normal app view. form -> planning -> confirm -> running -> summary.
// closeRemoteScreen refuses while planning or running, and the UI offers it
// only from the form, confirm and summary steps.
export type RemoteScreen = "closed" | "form" | "planning" | "confirm" | "running" | "summary";

export interface RemoteState {
    screen: RemoteScreen
    // Which menu item opened the screen, so which form it shows.
    source: RemoteSource
    // The server and destination fields are shared by the three forms.
    form: RemoteFormValues
    fetch: RemoteFetchForm
    // What main read in fetch.dbPath, or why it could not.
    dbInfo: RemoteDbInfo | null
    dbError: string | null
    plan: RemotePlan | null
    progress: RemoteProgress | null
    summary: RemoteSummary | null
    error: RemoteError | null
    // Run whose remoteFinished already arrived: its late progress events are ignored.
    lastFinishedRunId: string | null
}

const initialState: RemoteState = {
    screen: "closed",
    source: "algorithm",
    form: loadRemoteForm(),
    fetch: loadFetchForm(),
    dbInfo: null,
    dbError: null,
    plan: null,
    progress: null,
    summary: null,
    error: null,
    lastFinishedRunId: null,
};

const remoteSlice = createSlice({
    name: "remote",
    initialState,
    reducers: {
        // Menu click: keep a plan, run or summary on screen, otherwise show the form of that menu item.
        openRemoteScreen: (state, action: PayloadAction<RemoteSource | undefined>): RemoteState => {
            const source = action.payload ?? "algorithm";
            if (state.screen !== "closed" && (state.screen !== "form" || state.source === source)) return state;
            return { ...state, screen: "form", source, error: null };
        },
        setRemoteFetch: (state, action: PayloadAction<Partial<RemoteFetchForm>>): RemoteState => ({
            ...state,
            fetch: { ...state.fetch, ...action.payload },
        }),
        // Another database may have other classes: conditions it cannot answer are dropped.
        remoteDbInfoReceived: (state, action: PayloadAction<RemoteDbInfoResult>): RemoteState => {
            const r = action.payload;
            if (!r.ok) return { ...state, dbInfo: null, dbError: r.error.message, fetch: { ...state.fetch, dbPath: r.path } };
            const classFilter = knownTermsOnly(state.fetch.classFilter, r.info);
            return { ...state, dbInfo: r.info, dbError: null, fetch: { ...state.fetch, dbPath: r.info.path, classFilter } };
        },
        setRemoteForm: (state, action: PayloadAction<Partial<RemoteFormValues>>): RemoteState => ({
            ...state,
            form: { ...state.form, ...action.payload },
        }),
        remotePlanStarted: (state): RemoteState => ({ ...state, screen: "planning", error: null, plan: null }),
        remotePlanReceived: (state, action: PayloadAction<RemotePlanResult>): RemoteState => {
            if (state.screen !== "planning") return state;
            const result = action.payload;
            return result.ok
                ? { ...state, screen: "confirm", plan: result.plan, error: null }
                : { ...state, screen: "form", plan: null, error: result.error };
        },
        // Confirm -> form ("Back").
        remoteBackToForm: (state): RemoteState => state.screen === "confirm" ? { ...state, screen: "form", plan: null, error: null } : state,
        // The plan already carries the reload choice: the next run reuses the new copy.
        remoteRunStarted: (state): RemoteState => ({
            ...state, screen: "running", progress: null, summary: null, error: null, form: { ...state.form, reloadServerDb: false },
        }),
        remoteProgressReceived: (state, action: PayloadAction<RemoteProgress>): RemoteState => {
            // A throttled event can land after the summary (or after the screen was closed):
            // it must never bring the progress view back, which has no way out.
            if (state.screen !== "running" || action.payload.runId === state.lastFinishedRunId) return state;
            return { ...state, progress: action.payload };
        },
        remoteFinishedReceived: (state, action: PayloadAction<RemoteSummary>): RemoteState => ({
            ...state,
            screen: "summary",
            summary: action.payload,
            plan: null,
            lastFinishedRunId: action.payload.runId,
        }),
        // Reply to remoteStatus after a window reload: only an active run is resumed.
        remoteStateReceived: (state, action: PayloadAction<{ running: boolean, progress: RemoteProgress | null, summary: RemoteSummary | null }>): RemoteState => {
            const { running, progress, summary } = action.payload;
            if (running) {
                if (progress && progress.runId === state.lastFinishedRunId) return state;
                return { ...state, screen: "running", progress: progress ?? state.progress };
            }
            if (state.screen === "running" && summary) return { ...state, screen: "summary", summary, plan: null };
            return state;
        },
        closeRemoteScreen: (state): RemoteState => state.screen === "running" || state.screen === "planning"
            ? state
            : { ...state, screen: "closed", plan: null, progress: null, summary: null, error: null },
    },
});

export const {
    openRemoteScreen, setRemoteFetch, remoteDbInfoReceived, setRemoteForm, remotePlanStarted, remotePlanReceived, remoteBackToForm,
    remoteRunStarted, remoteProgressReceived, remoteFinishedReceived, remoteStateReceived, closeRemoteScreen,
} = remoteSlice.actions;
export default remoteSlice.reducer;
