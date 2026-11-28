import { Alert, Button, Checkbox, FormControlLabel, FormHelperText, MenuItem, TextField } from "@mui/material";
import { ALGORITHM_LABELS } from "./duplicateAlgorithmSelect";
import { closeRemoteScreen, DEFAULT_MAX_GROUPS, isRemoteFormValid, RemoteChooseFolder, RemoteSendPlan, REMOTE_ALGORITHMS, selectRemoteError, selectRemoteForm, setRemoteForm, useDispatch, useSelector, validateRemoteForm, RemoteFormValues } from "../lib/redux";
import { RemoteActions, RemoteRow, RemoteTitle } from "./remoteGetFiles.styled";

// Step 1: the connection and selection fields. Nothing leaves the PC until Send,
// and Send only builds a plan (no copy, no delete) that the user then confirms.
export const RemoteFormView = () => {
    const dispatch = useDispatch();
    const form = useSelector(selectRemoteForm);
    const error = useSelector(selectRemoteError);
    const errors = validateRemoteForm(form);
    // Errors only show once a field has content, so an untouched form stays calm.
    const shown = (field: Exclude<keyof RemoteFormValues, "reloadServerDb">) => form[field] !== "" && !!errors[field];
    const set = (patch: Partial<RemoteFormValues>) => dispatch(setRemoteForm(patch));

    return (
        <>
            <RemoteTitle>Remote - Get Files by Algorithm</RemoteTitle>
            {error && <Alert severity="error">{error.message}</Alert>}
            <TextField select size="small" label="Duplicate algorithm" value={form.algorithm}
                onChange={e => set({ algorithm: e.target.value as RemoteFormValues["algorithm"] })}>
                {REMOTE_ALGORITHMS.map(a => <MenuItem key={a} value={a}>{ALGORITHM_LABELS[a]}</MenuItem>)}
            </TextField>
            <RemoteRow>
                <TextField size="small" label="Username" value={form.username} sx={{ flex: 1 }}
                    error={shown("username")} helperText={shown("username") ? errors.username : " "}
                    onChange={e => set({ username: e.target.value })} />
                <TextField size="small" label="Server (IP or DNS)" value={form.host} sx={{ flex: 2 }}
                    error={shown("host")} helperText={shown("host") ? errors.host : " "}
                    onChange={e => set({ host: e.target.value })} />
                <TextField size="small" label="Port" placeholder="22" value={form.port} sx={{ width: 100 }}
                    error={shown("port")} helperText={shown("port") ? errors.port : " "}
                    onChange={e => set({ port: e.target.value })} />
            </RemoteRow>
            <TextField size="small" label="Report file (absolute path on the server)" value={form.reportPath}
                placeholder="/opt/huge/maloi/tmp/reports/lsr-YYYYMMDD-HHMMSS.json"
                error={shown("reportPath")} helperText={shown("reportPath") ? errors.reportPath : "The LSR report JSON, complete path on the server"}
                onChange={e => set({ reportPath: e.target.value })} />
            <TextField size="small" type="number" label="Maximum number of groups" value={form.maxGroups}
                inputProps={{ min: 1, step: 1 }} sx={{ maxWidth: 260 }}
                error={shown("maxGroups")}
                helperText={shown("maxGroups") ? errors.maxGroups : `Groups that still have files to bring (default ${DEFAULT_MAX_GROUPS})`}
                onChange={e => set({ maxGroups: e.target.value })} />
            <RemoteRow>
                <TextField size="small" label="Destination folder" value={form.destFolder} sx={{ flex: 1 }}
                    InputProps={{ readOnly: true }} error={false}
                    helperText="Files keep their path relative to the server root; existing files are overwritten" />
                <Button variant="outlined" sx={{ height: 40 }} onClick={() => dispatch(RemoteChooseFolder())}>Choose...</Button>
            </RemoteRow>
            <div>
                <FormControlLabel
                    control={<Checkbox checked={form.reloadServerDb} onChange={e => set({ reloadServerDb: e.target.checked })} />}
                    label="Delete the saved server database and download it again" />
                <FormHelperText>
                    The server database is saved in the destination's tmp/hashIndex folder and reused by later runs.
                    Tick this when the server's data changed.
                </FormHelperText>
            </div>
            <RemoteActions>
                <Button onClick={() => dispatch(closeRemoteScreen())}>Cancel</Button>
                <Button variant="contained" disabled={!isRemoteFormValid(form)} onClick={() => dispatch(RemoteSendPlan(form))}>Send</Button>
            </RemoteActions>
        </>
    );
}
