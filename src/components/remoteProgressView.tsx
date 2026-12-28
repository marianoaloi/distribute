import { Button, CircularProgress, LinearProgress } from "@mui/material";
import { formatBytes, PHASE_LABELS, progressFraction, RemoteCancel, selectRemoteProgress, SKIP_REASON_LABELS, useDispatch, useSelector } from "../lib/redux";
import { RemoteActions, RemoteRow, RemoteStats, RemoteTitle, ScrollList, SmallText } from "./remoteGetFiles.styled";

// Step 3: live progress. There is deliberately no back/close control here -
// the screen only returns to the normal view once the run has finished.
export const RemoteProgressView = () => {
    const dispatch = useDispatch();
    const progress = useSelector(selectRemoteProgress);

    if (!progress) {
        return (
            <>
                <RemoteTitle>Starting...</RemoteTitle>
                <RemoteRow><CircularProgress size={24} /><span>Connecting to the server</span></RemoteRow>
            </>
        );
    }

    const fraction = progressFraction(progress);
    const cancelling = progress.cancelRequested;
    const errors = progress.errors.slice().reverse();
    const moves = progress.source === "algorithm";

    return (
        <>
            <RemoteTitle>{PHASE_LABELS[progress.phase]}</RemoteTitle>
            {fraction === null
                ? <LinearProgress />
                : <LinearProgress variant="determinate" value={fraction * 100} />}
            <RemoteStats>
                <dt>Files</dt><dd>{progress.filesDone} / {progress.filesTotal}</dd>
                <dt>Bytes</dt><dd>{formatBytes(progress.bytesDone)} / {formatBytes(progress.bytesTotal)}</dd>
                <dt>Verified copies</dt><dd>{progress.filesVerified}</dd>
                <dt>Skipped / errors</dt><dd>{progress.skippedCount}</dd>
            </RemoteStats>
            {progress.current.length > 0 && (
                <div>
                    <SmallText>Current files</SmallText>
                    <ScrollList>{progress.current.map((p, i) => <li key={i}>{p}</li>)}</ScrollList>
                </div>
            )}
            {errors.length > 0 && (
                <div>
                    <SmallText>Last problems ({moves ? "these files stay on the server" : "these files were not copied"})</SmallText>
                    <ScrollList>
                        {errors.map((s, i) => <li key={i}>{s.relPath} <small>- {SKIP_REASON_LABELS[s.reason]}{s.detail ? ` (${s.detail})` : ""}</small></li>)}
                    </ScrollList>
                </div>
            )}
            <SmallText>
                Cancel stops after the files in progress. {moves
                    ? "An original is deleted only after its copy is verified, and nothing is deleted if you cancel before the removal phase."
                    : "The files are only copied: nothing is deleted on the server."}
            </SmallText>
            <RemoteActions>
                <Button variant="outlined" color="warning" disabled={cancelling} onClick={() => dispatch(RemoteCancel())}>
                    {cancelling ? "Cancelling - finishing files in progress..." : "Cancel"}
                </Button>
            </RemoteActions>
        </>
    );
}
