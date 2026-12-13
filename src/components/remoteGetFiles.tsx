import { CircularProgress, createTheme, ThemeProvider } from "@mui/material";
import { selectRemoteScreen, selectRemoteSource, useSelector } from "../lib/redux";
import { RemoteCard, RemoteRow, RemoteScreenRoot, RemoteTitle } from "./remoteGetFiles.styled";
import { RemoteFetchFormView } from "./remoteFetchFormView";
import { RemoteFormView } from "./remoteFormView";
import { RemotePlanView } from "./remotePlanView";
import { RemoteProgressView } from "./remoteProgressView";
import { RemoteSummaryView } from "./remoteSummaryView";

const darkTheme = createTheme({ palette: { mode: "dark" } });

// Full-screen flow of the Remote menu: only the form differs between its items. App renders it instead of
// the normal view while remote.screen is not "closed".
export const RemoteGetFiles = () => {
    const screen = useSelector(selectRemoteScreen);
    const source = useSelector(selectRemoteSource);

    return (
        <ThemeProvider theme={darkTheme}>
            <RemoteScreenRoot>
                <RemoteCard>
                    {screen === "form" && (source === "algorithm" ? <RemoteFormView /> : <RemoteFetchFormView />)}
                    {screen === "planning" && (
                        <>
                            <RemoteTitle>Preparing the plan</RemoteTitle>
                            <RemoteRow><CircularProgress size={24} /><span>Connecting and {source === "algorithm" ? "reading the report" : "checking the files"}... nothing is copied or deleted yet.</span></RemoteRow>
                        </>
                    )}
                    {screen === "confirm" && <RemotePlanView />}
                    {screen === "running" && <RemoteProgressView />}
                    {screen === "summary" && <RemoteSummaryView />}
                </RemoteCard>
            </RemoteScreenRoot>
        </ThemeProvider>
    );
}
