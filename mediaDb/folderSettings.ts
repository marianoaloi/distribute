// The opened folder's UI settings (zoom, page size, filters, class filter,
// video volume/speed, folder buttons...), kept as one JSON row of its own
// index.db so reopening the folder brings them back. The renderer sends a
// snapshot only when a setting changed (src/lib/redux/slices/configurations/
// folderSettings.ts - scroll and page are not settings). This side waits for
// the changes to stop before writing, so a burst (dragging the volume slider)
// is a single write, and skips JSON it already wrote.
//
// flush() must run before every folder switch (the pending settings belong
// to the folder being left, and the write goes through the connection of the
// active folder) and before the app closes.

export interface FolderSettingsStore {
    read(): string | null;
    write(json: string): void;
}

export interface FolderSettingsSaverOptions {
    store: FolderSettingsStore;
    // False before any folder was opened: there is no folder to save into.
    canWrite: () => boolean;
    delayMs?: number;
}

export interface FolderSettingsSaver {
    queue(settings: unknown): void;
    flush(): void;
    load(): Record<string, unknown> | null;
}

export const FOLDER_SETTINGS_DELAY_MS = 2000;
export const MAX_FOLDER_SETTINGS_BYTES = 256 * 1024;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v);

// From the renderer: only a plain object of a sane size is accepted. The
// renderer checks each field again when the settings are loaded.
const toJson = (settings: unknown): string | null => {
    if (!isPlainObject(settings)) return null;
    try {
        const json = JSON.stringify(settings);
        return json.length <= MAX_FOLDER_SETTINGS_BYTES ? json : null;
    } catch {
        return null;
    }
};

export const createFolderSettingsSaver = (options: FolderSettingsSaverOptions): FolderSettingsSaver => {
    const delayMs = options.delayMs ?? FOLDER_SETTINGS_DELAY_MS;
    let pending: string | null = null;
    // What the active folder's row holds, so the same JSON is never written twice.
    let lastWritten: string | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const clearTimer = (): void => {
        if (timer) clearTimeout(timer);
        timer = null;
    };

    const flush = (): void => {
        clearTimer();
        const json = pending;
        pending = null;
        if (json === null || json === lastWritten || !options.canWrite()) return;
        try {
            options.store.write(json);
            lastWritten = json;
        } catch (error) {
            console.error("Could not save the folder settings -", (error as Error).message);
        }
    };

    const queue = (settings: unknown): void => {
        const json = toJson(settings);
        if (json === null) {
            console.warn("Ignored invalid folder settings from the renderer");
            return;
        }
        pending = json;
        clearTimer();
        timer = setTimeout(flush, delayMs);
    };

    // After a folder switch: the new folder's saved settings, or null when it
    // has none (or they cannot be read) - the renderer then keeps its current ones.
    const load = (): Record<string, unknown> | null => {
        clearTimer();
        pending = null;
        lastWritten = null;
        if (!options.canWrite()) return null;
        try {
            const json = options.store.read();
            if (json === null) return null;
            lastWritten = json;
            const parsed: unknown = JSON.parse(json);
            return isPlainObject(parsed) ? parsed : null;
        } catch (error) {
            console.error("Could not read the folder settings -", (error as Error).message);
            return null;
        }
    };

    return { queue, flush, load };
};
