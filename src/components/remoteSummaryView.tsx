import { Alert, Button } from "@mui/material";
import { closeRemoteScreen, formatBytes, RemoteOpenInApp, RemoteShowInFolder, selectRemoteSummary, SKIP_REASON_LABELS, useDispatch, useSelector } from "../lib/redux";
import type { RemoteOutcome } from "../../types/remote";
import { RemoteActions, RemoteStats, RemoteTitle, ScrollList, SmallText } from "./remoteGetFiles.styled";

const OUTCOME_TEXT: Record<RemoteOutcome, { severity: "success" | "warning" | "info" | "error", text: string }> = {
    "completed": { severity: "success", text: "Transfer completed." },
    "completed-with-errors": { severity: "warning", text: "Transfer completed with some files left on the server." },
    "cancelled": { severity: "info", text: "Transfer cancelled." },
    "failed": { severity: "error", text: "Transfer failed." },
};

const formatDuration = (ms: number): string => {
    const total = Math.round(ms / 1000);
    const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    return h > 0 ? `${h}h ${m}m ${s}s` : m > 0 ? `${m}m ${s}s` : `${s}s`;
};

// Final step: the result of the run. Leaving is only possible from here.
export const RemoteSummaryView = () => {
    const dispatch = useDispatch();
    const summary = useSelector(selectRemoteSummary);
    if (!summary) return null;

    const outcome = OUTCOME_TEXT[summary.outcome];
    const canOpen = summary.filesVerified > 0;
    const moves = summary.source === "algorithm";
    const outcomeText = !moves && summary.outcome === "completed-with-errors" ? "Transfer completed, but some files were not copied." : outcome.text;

    return (
        <>
            <RemoteTitle>Summary</RemoteTitle>
            <Alert severity={outcome.severity}>{outcomeText}{summary.error ? ` ${summary.error.message}` : ""}</Alert>
            <RemoteStats>
                {moves && <><dt>Groups</dt><dd>{summary.groups}</dd></>}
                <dt>Files copied and verified</dt><dd>{summary.filesVerified} ({formatBytes(summary.bytesVerified)})</dd>
                {moves && <><dt>Originals deleted from the server</dt><dd>{summary.serverDeleted}</dd></>}
                {moves && <><dt>Originals kept on the server</dt><dd>{summary.serverKept}</dd></>}
                <dt>Database rows imported</dt><dd>{summary.mediaRowsImported}</dd>
                <dt>Thumbnail files copied</dt><dd>{summary.cacheFilesCopied}</dd>
                {moves && <><dt>Thumbnail files deleted from the server</dt><dd>{summary.cacheDeleted}</dd></>}
                <dt>Duration</dt><dd>{formatDuration(summary.durationMs)}</dd>
                <dt>Destination</dt><dd>{summary.destFolder}</dd>
            </RemoteStats>
            {summary.notes.map((n, i) => <Alert key={`n${i}`} severity="info">{n}</Alert>)}
            {summary.warnings.map((w, i) => <Alert key={`w${i}`} severity="warning">{w}</Alert>)}
            {summary.skippedTotal > 0 && (
                <div>
                    <SmallText>{summary.skippedTotal} file(s) were not {moves ? "moved and stay on the server" : "copied"}</SmallText>
                    <ScrollList>
                        {summary.skipped.map((s, i) => <li key={i}>{s.relPath} <small>- {SKIP_REASON_LABELS[s.reason]}{s.detail ? ` (${s.detail})` : ""}</small></li>)}
                    </ScrollList>
                    {summary.skippedTotal > summary.skipped.length && <SmallText>Showing the first {summary.skipped.length}.</SmallText>}
                </div>
            )}
            <RemoteActions>
                <Button onClick={() => dispatch(RemoteShowInFolder(summary.destFolder))}>Show in file manager</Button>
                <Button variant="outlined" disabled={!canOpen} onClick={() => dispatch(RemoteOpenInApp(summary.destFolder))}>Open folder in the app</Button>
                <Button variant="contained" onClick={() => dispatch(closeRemoteScreen())}>Back to normal view</Button>
            </RemoteActions>
        </>
    );
}
