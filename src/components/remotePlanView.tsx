import { useState } from "react";
import { Alert, Button, Checkbox, FormControlLabel } from "@mui/material";
import { formatBytes, remoteBackToForm, RemoteRun, RemoteRunCopy, selectRemoteForm, selectRemotePlan, SKIP_REASON_LABELS, useDispatch, useSelector } from "../lib/redux";
import type { RemotePlan } from "../lib/redux";
import { DeleteWarning, RemoteActions, RemoteStats, RemoteTitle, ScrollList, SmallText } from "./remoteGetFiles.styled";
import { ALGORITHM_LABELS } from "./duplicateAlgorithmSelect";

const serverDbText = (plan: RemotePlan): string => {
    const saved = formatBytes(plan.serverDbSavedBytes ?? 0);
    const download = formatBytes(plan.serverDbBytes ?? 0);
    switch (plan.serverDbAction) {
        case "reuse": return `Saved copy reused (${saved}): ${plan.serverDbFile}`;
        case "download": return `Downloaded (${download}) and saved as ${plan.serverDbFile}`;
        case "reload": return `Saved copy (${saved}) replaced by a new download (${download}): ${plan.serverDbFile}`;
        default: return plan.serverDbSavedBytes !== null ? `None on the server; the saved copy ${plan.serverDbFile} is deleted` : "None on the server";
    }
};

// Step 2: what the run would do. A plan of the duplication resolver says in
// plain words that originals are deleted from the server, and needs a tick;
// the other plans only copy. Nothing has been changed yet at this point.
export const RemotePlanView = () => {
    const dispatch = useDispatch();
    const plan = useSelector(selectRemotePlan);
    const form = useSelector(selectRemoteForm);
    const [understood, setUnderstood] = useState(false);
    if (!plan) return null;

    const noSpace = plan.freeBytes !== null && plan.freeBytes < plan.totalBytes;
    const nothingToDo = plan.files === 0;
    const moves = plan.source === "algorithm";

    return (
        <>
            <RemoteTitle>Confirm the transfer</RemoteTitle>
            <RemoteStats>
                {plan.algorithm && <><dt>Algorithm</dt><dd>{ALGORITHM_LABELS[plan.algorithm]}</dd></>}
                {plan.query !== null && <><dt>Random sample of</dt><dd>{plan.query}</dd></>}
                <dt>Server</dt><dd>{form.username}@{form.host} - {plan.serverRoot}</dd>
                {moves && <><dt>Groups</dt><dd>{plan.groups} (of {plan.groupsAvailable} still available)</dd></>}
                <dt>Files</dt><dd>{plan.files}</dd>
                <dt>Total size</dt><dd>{formatBytes(plan.totalBytes)}</dd>
                <dt>Overwrites local files</dt><dd>{plan.overwrites}</dd>
                {moves && <><dt>Skipped (stay on the server)</dt><dd>{plan.skippedTotal}</dd></>}
                {moves && <><dt>Already gone from the server</dt><dd>{plan.alreadyGone}</dd></>}
                {plan.source === "list" && <><dt>Not copied</dt><dd>{plan.skippedTotal}</dd></>}
                {plan.passedOver && (
                    <>
                        <dt>Replaced by other media</dt>
                        <dd>{plan.passedOver.inDestination} already here, {plan.passedOver.gone} gone from the server, {plan.passedOver.unusable} that cannot be stored here</dd>
                    </>
                )}
                <dt>Destination</dt><dd>{plan.destFolder}</dd>
                {plan.freeBytes !== null && <><dt>Free space here</dt><dd>{formatBytes(plan.freeBytes)}</dd></>}
                <dt>Server database</dt><dd>{serverDbText(plan)}</dd>
            </RemoteStats>
            {noSpace && <Alert severity="warning">The destination may not have enough free space for this transfer.</Alert>}
            {plan.lock === "stale" && <Alert severity="info">A stale lock file of the LSR CLI was found on the server (its process is not running).</Alert>}
            {plan.warnings.map((w, i) => <Alert key={i} severity="warning">{w}</Alert>)}
            {plan.skipped.length > 0 && (
                <details>
                    <summary>{plan.skippedTotal} file(s) will NOT be {moves ? "moved and stay on the server" : "copied"}</summary>
                    <ScrollList>
                        {plan.skipped.map((s, i) => <li key={i}>{s.relPath} <small>- {SKIP_REASON_LABELS[s.reason]}</small></li>)}
                    </ScrollList>
                    {plan.skippedTotal > plan.skipped.length && <SmallText>Showing the first {plan.skipped.length}.</SmallText>}
                </details>
            )}
            {plan.sample.length > 0 && (
                <details>
                    <summary>First files</summary>
                    <ScrollList>{plan.sample.map((p, i) => <li key={i}>{p}</li>)}</ScrollList>
                </details>
            )}
            {moves ? (
                <>
                    <DeleteWarning>
                        <strong>The original files are DELETED from the server.</strong> After each file is copied and
                        verified (same size and same MD5 as computed on <b>{form.host}</b>), its original is removed from
                        the server. Its thumbnails and frames are also removed from the server after the copy. This cannot be undone. Nothing has been changed yet.
                    </DeleteWarning>
                    <FormControlLabel
                        control={<Checkbox checked={understood} onChange={e => setUnderstood(e.target.checked)} />}
                        label="I understand that the originals are deleted from the server" />
                </>
            ) : <Alert severity="info">The files are only copied and verified: nothing is deleted or changed on the server.</Alert>}
            <RemoteActions>
                <Button onClick={() => dispatch(remoteBackToForm())}>Back</Button>
                {moves ? (
                    <Button variant="contained" color="error" disabled={!understood || nothingToDo}
                        onClick={() => dispatch(RemoteRun(plan.planId))}>
                        Copy and delete originals
                    </Button>
                ) : (
                    <Button variant="contained" disabled={nothingToDo} onClick={() => dispatch(RemoteRunCopy(plan.planId))}>Download</Button>
                )}
            </RemoteActions>
            {nothingToDo && <SmallText>There is nothing to copy for these settings.</SmallText>}
        </>
    );
}
