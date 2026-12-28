import { Button, TextField } from "@mui/material";
import { connectionErrors, RemoteChooseFolder, selectRemoteForm, setRemoteForm, useDispatch, useSelector } from "../lib/redux";
import { RemoteRow } from "./remoteGetFiles.styled";

// The server and destination fields, shared by every remote form.

export const RemoteServerFields = () => {
    const dispatch = useDispatch();
    const form = useSelector(selectRemoteForm);
    const errors = connectionErrors(form);
    // Errors only show once a field has content, so an untouched form stays calm.
    const shown = (field: "username" | "host" | "port") => form[field] !== "" && !!errors[field];

    return (
        <RemoteRow>
            <TextField size="small" label="Username" value={form.username} sx={{ flex: 1 }}
                error={shown("username")} helperText={shown("username") ? errors.username : " "}
                onChange={e => dispatch(setRemoteForm({ username: e.target.value }))} />
            <TextField size="small" label="Server (IP or DNS)" value={form.host} sx={{ flex: 2 }}
                error={shown("host")} helperText={shown("host") ? errors.host : " "}
                onChange={e => dispatch(setRemoteForm({ host: e.target.value }))} />
            <TextField size="small" label="Port" placeholder="22" value={form.port} sx={{ width: 100 }}
                error={shown("port")} helperText={shown("port") ? errors.port : " "}
                onChange={e => dispatch(setRemoteForm({ port: e.target.value }))} />
        </RemoteRow>
    );
}

export const RemoteDestinationField = ({ helperText }: { helperText: string }) => {
    const dispatch = useDispatch();
    const form = useSelector(selectRemoteForm);

    return (
        <RemoteRow>
            <TextField size="small" label="Destination folder" value={form.destFolder} sx={{ flex: 1 }}
                InputProps={{ readOnly: true }} helperText={helperText} />
            <Button variant="outlined" sx={{ height: 40 }} onClick={() => dispatch(RemoteChooseFolder())}>Choose...</Button>
        </RemoteRow>
    );
}
