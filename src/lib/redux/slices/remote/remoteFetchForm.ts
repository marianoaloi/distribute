import type { RemoteDbInfo, RemoteFetchRequest, RemoteMediaType, RemoteSource } from "../../../../../types/remote";
import type { ClassFilter, ClassPresence } from "../../../../entity/FilterMedia";
import { normalizeClassFilter } from "../../../classMatch";
import { connectionErrors, serverFileError, wholeNumberError } from "../../../remote/formValidation";
import type { RemoteFormValues } from "../../../remote/formValidation";

// Pure helpers of the two copy-only remote forms (Download Files by List,
// Download Sample by Query). The server and destination fields are the shared
// RemoteFormValues; remote/validate.ts of the main process revalidates all.

export interface RemoteFetchForm {
    dbPath: string
    pathList: string // one absolute server path per line
    mediaType: RemoteMediaType
    sampleSize: string
    classFilter: ClassFilter
    classPresence: ClassPresence
}

export const MEDIA_TYPE_LABELS: Record<RemoteMediaType, string> = { all: "All", image: "Image", gif: "GIF", video: "Video" };
export const DEFAULT_SAMPLE_SIZE = 100;
export const MAX_FETCH_FILES = 100000;

export const DEFAULT_FETCH_FORM: RemoteFetchForm = {
    dbPath: "", pathList: "", mediaType: "all", sampleSize: String(DEFAULT_SAMPLE_SIZE), classFilter: [], classPresence: "",
};

// One path per line; blank lines are ignored.
export const pathsOf = (text: string): string[] => text.split(/\r?\n/).map(l => l.trim()).filter(l => l !== "");

const pathListError = (text: string): string | null => {
    const lines = text.split(/\r?\n/).map(l => l.trim());
    const paths = pathsOf(text);
    if (paths.length === 0) return "Write at least one file path";
    if (paths.length > MAX_FETCH_FILES) return `At most ${MAX_FETCH_FILES} files`;
    const bad = lines.findIndex(l => l !== "" && serverFileError(l) !== null);
    return bad < 0 ? null : `Line ${bad + 1}: ${serverFileError(lines[bad])}`;
};

// Returns the error text of every invalid field (empty object = valid).
export const validateFetchForm = (source: RemoteSource, form: RemoteFormValues, fetch: RemoteFetchForm): Record<string, string> => {
    const errors = connectionErrors(form);
    if (fetch.dbPath === "") errors.dbPath = "Choose the saved copy of the server database";
    const error = source === "list" ? pathListError(fetch.pathList) : wholeNumberError(fetch.sampleSize, MAX_FETCH_FILES);
    if (error) errors[source === "list" ? "pathList" : "sampleSize"] = error;
    return errors;
};

// Builds the request sent to the main process. Call only on a valid form.
export const toFetchRequest = (source: RemoteSource, form: RemoteFormValues, fetch: RemoteFetchForm): RemoteFetchRequest => {
    const request: RemoteFetchRequest = {
        username: form.username.trim(), host: form.host.trim(), destFolder: form.destFolder, dbPath: fetch.dbPath,
        query: source === "list"
            ? { kind: "list", paths: pathsOf(fetch.pathList) }
            : {
                kind: "sample", mediaType: fetch.mediaType, classFilter: normalizeClassFilter(fetch.classFilter),
                classPresence: fetch.classPresence, size: Number(fetch.sampleSize.trim()),
            },
    };
    if (form.port.trim() !== "") request.port = Number(form.port.trim());
    return request;
};

// The filter without the classes and groups a database does not have. Rows
// still being written (nothing picked) stay.
export const knownTermsOnly = (filter: ClassFilter, info: Pick<RemoteDbInfo, "classNames" | "groups">): ClassFilter => {
    const groups = new Set(info.groups.map(g => g.name));
    return filter
        .map(group => group.filter(t => t.group ? groups.has(t.group) : t.className === "" || info.classNames.includes(t.className)))
        .filter(group => group.length > 0);
};

const STORAGE_KEY = "distribute.remote.fetch";
// The list of paths and the class query belong to one download: not remembered.
const REMEMBERED = ["dbPath", "mediaType", "sampleSize"] as const;

export const loadFetchForm = (): RemoteFetchForm => {
    if (typeof localStorage === "undefined") return DEFAULT_FETCH_FORM;
    try {
        const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
        const form: RemoteFetchForm = { ...DEFAULT_FETCH_FORM };
        if (typeof raw.dbPath === "string") form.dbPath = raw.dbPath;
        if (typeof raw.sampleSize === "string") form.sampleSize = raw.sampleSize;
        if (Object.keys(MEDIA_TYPE_LABELS).includes(raw.mediaType)) form.mediaType = raw.mediaType;
        return form;
    } catch {
        return DEFAULT_FETCH_FORM;
    }
};

export const saveFetchForm = (form: RemoteFetchForm) => {
    if (typeof localStorage === "undefined") return;
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(REMEMBERED.map(k => [k, form[k]]))));
    } catch {
        // best-effort
    }
};
