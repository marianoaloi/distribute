import { ReduxState } from "../../store";

export const selectRemoteScreen = (state: ReduxState) => state.remote.screen;
export const selectRemoteForm = (state: ReduxState) => state.remote.form;
export const selectRemotePlan = (state: ReduxState) => state.remote.plan;
export const selectRemoteProgress = (state: ReduxState) => state.remote.progress;
export const selectRemoteSummary = (state: ReduxState) => state.remote.summary;
export const selectRemoteError = (state: ReduxState) => state.remote.error;
