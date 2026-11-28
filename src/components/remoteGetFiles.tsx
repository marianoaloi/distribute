import { CircularProgress, createTheme, ThemeProvider } from "@mui/material";
import { selectRemoteScreen, useSelector } from "../lib/redux";
import { RemoteCard, RemoteRow, RemoteScreenRoot, RemoteTitle } from "./remoteGetFiles.styled";
import { RemoteFormView } from "./remoteFormView";
import { RemotePlanView } from "./remotePlanView";
import { RemoteProgressView } from "./remoteProgressView";
import { RemoteSummaryView } from "./remoteSummaryView";

const darkTheme = createTheme({ palette: { mode: "dark" } });

// Full-screen "Remote > Get Files by Algorithm" flow. App renders it instead of
// the normal view while remote.screen is not "closed".
export const RemoteGetFiles = () => {
    const screen = useSelector(selectRemoteScreen);

    return (
        <ThemeProvider theme={darkTheme}>
            <RemoteScreenRoot>
                <RemoteCard>
                    {screen === "form" && <RemoteFormView />}
                    {screen === "planning" && (
                        <>
                            <RemoteTitle>Preparing the plan</RemoteTitle>
                            <RemoteRow><CircularProgress size={24} /><span>Connecting and reading the report... nothing is copied or deleted yet.</span></RemoteRow>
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
