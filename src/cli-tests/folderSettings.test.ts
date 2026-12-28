/**
 * @jest-environment node
 */
// Folder settings on the main-process side (mediaDb/folderSettings.ts): one
// write after a burst of changes, nothing written twice, pending settings
// written into the folder being left before a switch - the last part checked
// against real index.db files.
jest.mock("better-sqlite3", () => jest.requireActual("./sqliteShim").default)

import fs from "fs"
import os from "os"
import path from "path"
import * as HashStore from "../../compareImg/HashStore"
import * as MediaStore from "../../mediaDb/MediaStore"
import { setActiveFolder } from "../../DirectorioCache"
import { createFolderSettingsSaver, FOLDER_SETTINGS_DELAY_MS, FolderSettingsStore } from "../../mediaDb/folderSettings"

const fakeStore = (row: string | null = null) => {
    const store = { row, writes: [] as string[] }
    const api: FolderSettingsStore = {
        read: () => store.row,
        write: (json) => { store.writes.push(json); store.row = json },
    }
    return { store, api }
}

describe("createFolderSettingsSaver", () => {
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    it("writes once, after the changes stop", () => {
        const { store, api } = fakeStore()
        const saver = createFolderSettingsSaver({ store: api, canWrite: () => true })
        for (let i = 1; i <= 30; i++) {
            saver.queue({ videoVolume: i / 100 })
            jest.advanceTimersByTime(100)
        }
        expect(store.writes).toEqual([])
        jest.advanceTimersByTime(FOLDER_SETTINGS_DELAY_MS)
        expect(store.writes).toEqual([JSON.stringify({ videoVolume: 0.3 })])
    })

    it("never writes the same settings twice", () => {
        const { store, api } = fakeStore()
        const saver = createFolderSettingsSaver({ store: api, canWrite: () => true })
        saver.queue({ pxzoom: 250 })
        saver.flush()
        saver.queue({ pxzoom: 300 })
        saver.queue({ pxzoom: 250 })
        jest.advanceTimersByTime(FOLDER_SETTINGS_DELAY_MS)
        expect(store.writes).toHaveLength(1)
    })

    it("flush writes the pending settings right away and cancels the timer", () => {
        const { store, api } = fakeStore()
        const saver = createFolderSettingsSaver({ store: api, canWrite: () => true })
        saver.queue({ pxzoom: 250 })
        saver.flush()
        expect(store.writes).toHaveLength(1)
        jest.advanceTimersByTime(FOLDER_SETTINGS_DELAY_MS)
        expect(store.writes).toHaveLength(1)
    })

    it("writes nothing before a folder was opened", () => {
        const { store, api } = fakeStore()
        const saver = createFolderSettingsSaver({ store: api, canWrite: () => false })
        saver.queue({ pxzoom: 250 })
        jest.advanceTimersByTime(FOLDER_SETTINGS_DELAY_MS)
        expect(store.writes).toEqual([])
        expect(saver.load()).toBeNull()
    })

    it("ignores what is not a plain object, or is too big", () => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
        const { store, api } = fakeStore()
        const saver = createFolderSettingsSaver({ store: api, canWrite: () => true })
        saver.queue(null)
        saver.queue([1, 2])
        saver.queue("settings")
        saver.queue({ folders: ["x".repeat(300 * 1024)] })
        saver.flush()
        expect(store.writes).toEqual([])
        expect(warn).toHaveBeenCalledTimes(4)
        warn.mockRestore()
    })

    it("loads the saved settings, and does not write them back unchanged", () => {
        const saved = JSON.stringify({ pxzoom: 400, classFilter: [[{ className: "cat", negate: false }]] })
        const { store, api } = fakeStore(saved)
        const saver = createFolderSettingsSaver({ store: api, canWrite: () => true })
        expect(saver.load()).toEqual(JSON.parse(saved))
        saver.queue(JSON.parse(saved))
        saver.flush()
        expect(store.writes).toEqual([])
    })

    it("loads nothing from a folder without settings or with a damaged row", () => {
        const errors = jest.spyOn(console, "error").mockImplementation(() => undefined)
        expect(createFolderSettingsSaver({ store: fakeStore(null).api, canWrite: () => true }).load()).toBeNull()
        expect(createFolderSettingsSaver({ store: fakeStore("{broken").api, canWrite: () => true }).load()).toBeNull()
        expect(createFolderSettingsSaver({ store: fakeStore("[1,2]").api, canWrite: () => true }).load()).toBeNull()
        errors.mockRestore()
    })

    it("keeps working when a write fails", () => {
        const errors = jest.spyOn(console, "error").mockImplementation(() => undefined)
        let fail = true
        const writes: string[] = []
        const saver = createFolderSettingsSaver({
            store: { read: () => null, write: (json) => { if (fail) throw new Error("disk full"); writes.push(json) } },
            canWrite: () => true,
        })
        saver.queue({ pxzoom: 250 })
        saver.flush()
        fail = false
        saver.queue({ pxzoom: 250 })
        saver.flush()
        expect(writes).toEqual([JSON.stringify({ pxzoom: 250 })])
        errors.mockRestore()
    })
})

describe("folder settings in real index.db files", () => {
    let base: string
    const openFolder = (name: string): string => {
        const folder = path.join(base, name)
        fs.mkdirSync(folder, { recursive: true })
        HashStore.closeConnection()
        setActiveFolder(folder)
        return folder
    }
    const saverFor = () => createFolderSettingsSaver({
        store: { read: MediaStore.getFolderSettings, write: MediaStore.saveFolderSettings },
        canWrite: () => true,
    })

    beforeEach(() => { base = fs.mkdtempSync(path.join(os.tmpdir(), "folder-settings-")) })
    afterEach(() => {
        HashStore.closeConnection()
        fs.rmSync(base, { recursive: true, force: true })
    })

    it("writes the pending settings into the folder being left, not the next one", () => {
        const saver = saverFor()
        openFolder("a")
        expect(saver.load()).toBeNull()
        saver.queue({ pxzoom: 350 })

        // What app.ts does on a switch: flush, then change folder, then load.
        saver.flush()
        openFolder("b")
        expect(saver.load()).toBeNull()

        openFolder("a")
        expect(saver.load()).toEqual({ pxzoom: 350 })
    })

    it("replaces the row on the next save and leaves the other folder_meta rows alone", () => {
        const saver = saverFor()
        openFolder("a")
        saver.load()
        saver.queue({ pxzoom: 350 })
        saver.flush()
        saver.queue({ pxzoom: 400 })
        saver.flush()
        expect(MediaStore.getFolderSettings()).toBe(JSON.stringify({ pxzoom: 400 }))
        const rows = HashStore.getDb().prepare("SELECT key FROM folder_meta ORDER BY key").all() as Array<{ key: string }>
        expect(rows.filter(r => r.key === "uiSettings")).toHaveLength(1)
    })
})
