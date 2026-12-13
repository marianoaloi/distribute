import { useEffect } from "react";
import { Alert, Button, MenuItem, TextField } from "@mui/material";
import {
    closeRemoteScreen, DEFAULT_SAMPLE_SIZE, MEDIA_TYPE_LABELS, pathsOf, RemoteChooseDb, RemoteReadDb, RemoteSendFetch, selectRemoteDbError,
    selectRemoteDbInfo, selectRemoteError, selectRemoteFetch, selectRemoteForm, selectRemoteSource, setRemoteFetch, useDispatch, useSelector,
    validateFetchForm,
} from "../lib/redux";
import type { RemoteDbInfo, RemoteFetchForm } from "../lib/redux";
import type { RemoteMediaType } from "../../types/remote";
import type { ClassPresence } from "../entity/FilterMedia";
import { ClassFilterEditor } from "./classFilterEditor";
import { RemoteDestinationField, RemoteServerFields } from "./remoteConnectionFields";
import { RemoteActions, RemoteRow, RemoteTitle, SmallText } from "./remoteGetFiles.styled";

const count = (n: number) => n.toLocaleString("en-US");
const total = (info: RemoteDbInfo) => info.media.image + info.media.gif + info.media.video;
const countOf = (info: RemoteDbInfo, type: RemoteMediaType) => type === "all" ? total(info) : info.media[type];

interface QueryProps { fetch: RemoteFetchForm; info: RemoteDbInfo | null; error?: string; set: (patch: Partial<RemoteFetchForm>) => void }

const PathListFields = ({ fetch, info, error, set }: QueryProps) => {
    const n = pathsOf(fetch.pathList).length;
    return (
        <TextField multiline minRows={8} maxRows={18} size="small" label="Files to download (absolute paths on the server, one per line)"
            value={fetch.pathList} placeholder={`${info?.serverRoot ?? "/opt/media"}/folder/file.jpg`}
            error={n > 0 && !!error} helperText={n > 0 && error ? error : `${count(n)} file(s)`}
            InputProps={{ sx: { fontFamily: "Consolas, monospace", fontSize: 13 } }}
            onChange={e => set({ pathList: e.target.value })} />
    );
}

const SampleFields = ({ fetch, info, error, set }: QueryProps) => (
    <>
        <RemoteRow>
            <TextField select size="small" label="Media type" value={fetch.mediaType} sx={{ flex: 1 }}
                onChange={e => set({ mediaType: e.target.value as RemoteMediaType })}>
                {(Object.keys(MEDIA_TYPE_LABELS) as RemoteMediaType[]).map(t =>
                    <MenuItem key={t} value={t}>{MEDIA_TYPE_LABELS[t]}{info ? ` (${count(countOf(info, t))})` : ""}</MenuItem>)}
            </TextField>
            <TextField select size="small" label="Detected classes" value={fetch.classPresence} sx={{ flex: 1 }}
                SelectProps={{ displayEmpty: true }} InputLabelProps={{ shrink: true }}
                onChange={e => set({ classPresence: e.target.value as ClassPresence })}>
                <MenuItem value=""><em>All</em></MenuItem>
                <MenuItem value="with">Has class</MenuItem>
                <MenuItem value="without">Without class</MenuItem>
            </TextField>
            <TextField size="small" type="number" label="Sample size" value={fetch.sampleSize} inputProps={{ min: 1, step: 1 }} sx={{ flex: 1 }}
                error={!!error} helperText={error ?? `Random media (default ${DEFAULT_SAMPLE_SIZE})`}
                onChange={e => set({ sampleSize: e.target.value })} />
        </RemoteRow>
        <div>
            <SmallText>
                Class query (optional). Media matches if it satisfies ANY group; inside a group ALL conditions must hold.
                Score % (-100..100): 90 means at least 90%, -50 means at most 50%.
            </SmallText>
            {info && info.classNames.length === 0
                ? <SmallText>This database has no detection classes.</SmallText>
                : info && <ClassFilterEditor filter={fetch.classFilter} onChange={classFilter => set({ classFilter })}
                    classNames={info.classNames} groups={info.groups} />}
            {!info && <SmallText>Choose the server database to see its classes.</SmallText>}
        </div>
    </>
);

// Step 1 of the two copy-only downloads. The saved server database says which
// server folder it is and which classes exist; Send only builds a plan.
export const RemoteFetchFormView = () => {
    const dispatch = useDispatch();
    const source = useSelector(selectRemoteSource);
    const form = useSelector(selectRemoteForm);
    const fetch = useSelector(selectRemoteFetch);
    const info = useSelector(selectRemoteDbInfo);
    const dbError = useSelector(selectRemoteDbError);
    const error = useSelector(selectRemoteError);
    const errors = validateFetchForm(source, form, fetch);
    const set = (patch: Partial<RemoteFetchForm>) => dispatch(setRemoteFetch(patch));
    const list = source === "list";

    // A database remembered from the last session is read again when the form opens.
    const unread = fetch.dbPath !== "" && !info && !dbError;
    useEffect(() => {
        if (unread) dispatch(RemoteReadDb(fetch.dbPath));
    }, [unread, fetch.dbPath, dispatch]);

    const dbText = dbError ?? (info
        ? `Server folder ${info.serverRoot} - ${count(total(info))} media, ${info.classNames.length} classes, ${info.groups.length} groups`
        : unread ? "Reading the database..." : "The server_<host>_<folder>.db file saved by Get Files by Algorithm in <destination>/tmp/hashIndex");

    return (
        <>
            <RemoteTitle>{list ? "Remote - Download Files by List" : "Remote - Download Sample by Query"}</RemoteTitle>
            {error && <Alert severity="error">{error.message}</Alert>}
            <RemoteServerFields />
            <RemoteRow>
                <TextField size="small" label="Saved server database" value={fetch.dbPath} sx={{ flex: 1 }}
                    InputProps={{ readOnly: true }} error={!!dbError} helperText={dbText} />
                <Button variant="outlined" sx={{ height: 40 }} onClick={() => dispatch(RemoteChooseDb(form.destFolder))}>Choose...</Button>
            </RemoteRow>
            {list
                ? <PathListFields fetch={fetch} info={info} error={errors.pathList} set={set} />
                : <SampleFields fetch={fetch} info={info} error={errors.sampleSize} set={set} />}
            <RemoteDestinationField helperText={list
                ? "Files keep their path relative to the server folder; existing files are overwritten"
                : "Files keep their path relative to the server folder; media already there are not picked again"} />
            <SmallText>The files are only copied: nothing is deleted or changed on the server.</SmallText>
            <RemoteActions>
                <Button onClick={() => dispatch(closeRemoteScreen())}>Cancel</Button>
                <Button variant="contained" disabled={!info || Object.keys(errors).length > 0}
                    onClick={() => dispatch(RemoteSendFetch(source, form, fetch))}>Send</Button>
            </RemoteActions>
        </>
    );
}
