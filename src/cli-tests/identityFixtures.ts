// Test helper (not a test): real temporary media folders for the content-id
// tests, with a real index.db on sqliteShim (node:sqlite). Callers must
// jest.mock("better-sqlite3") with ./sqliteShim first.
import crypto from "crypto"
import fs from "fs"
import os from "os"
import path from "path"
import Database from "better-sqlite3"
import { setActiveFolder } from "../../DirectorioCache"
import * as HashStore from "../../compareImg/HashStore"
import { fileMd5 } from "../../hashing/fileHash"
import { resolveIdentity } from "../../mediaDb/mediaIdentity"
import * as MediaStore from "../../mediaDb/MediaStore"
import { transformDataStreaming } from "../../util"
import type { StreamMediaItem } from "../../types/domain"

export const md5 = (s: string | Buffer): string => crypto.createHash("md5").update(s).digest("hex")
export type Row = Record<string, any>
export const POSITIONS = ["start10s", "end10s", "pct50", "pct10"]

export class Folder {
    readonly root: string
    private clock = 1_600_000_000

    constructor() {
        this.root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), "lsr-content-id-"))
        HashStore.closeConnection()
        setActiveFolder(this.root)
    }

    destroy(): void {
        HashStore.closeConnection()
        fs.rmSync(this.root, { recursive: true, force: true, maxRetries: 5 })
    }

    abs = (rel: string): string => path.join(this.root, ...rel.split("/"))
    exists = (rel: string): boolean => fs.existsSync(this.abs(rel))
    read = (rel: string): string => fs.readFileSync(this.abs(rel), "utf8")

    // Every write gets its own whole-second mtime, so "same size, other
    // mtime" never depends on how fast the test runs.
    write(rel: string, content: string, mtimeSec: number = ++this.clock): string {
        fs.mkdirSync(path.dirname(this.abs(rel)), { recursive: true })
        fs.writeFileSync(this.abs(rel), content)
        fs.utimesSync(this.abs(rel), mtimeSec, mtimeSec)
        return this.abs(rel)
    }

    move(from: string, to: string): void {
        fs.mkdirSync(path.dirname(this.abs(to)), { recursive: true })
        fs.renameSync(this.abs(from), this.abs(to))
    }

    // Relative path -> content MD5 of every user file: everything except the
    // index and the extracted frames.
    files(): Record<string, string> {
        const out: Record<string, string> = {}
        const walk = (dir: string): void => {
            for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, e.name)
                const rel = path.relative(this.root, full).split(path.sep).join("/")
                if (rel === "tmp/hashIndex" || rel === "tmp/frames") continue
                if (e.isDirectory()) walk(full)
                else if (e.isFile()) out[rel] = md5(fs.readFileSync(full))
            }
        }
        walk(this.root)
        return out
    }
    contents = (): string[] => Object.values(this.files()).sort()

    // The load pipeline of the GUI and of the LSR scan, hash pass excluded.
    async scan(...rels: string[]): Promise<StreamMediaItem[]> {
        const items: StreamMediaItem[] = []
        await transformDataStreaming(rels.map(r => r.split("/").join(path.sep)), this.root,
            batch => { items.push(...batch) }, one => { items.push(one) }, undefined, {}, { backfill: false })
        return items
    }

    async resolve(rel: string, hash?: string | null) {
        const abs = this.abs(rel)
        MediaStore.ensureReady()
        const { size, mtimeMs } = fs.statSync(abs)
        return resolveIdentity(abs, { size, mtimeMs }, hash === undefined ? await fileMd5(abs) : hash)
    }

    all = (sql: string, ...p: unknown[]): Row[] => HashStore.getDb().prepare(sql).all(...p) as Row[]
    rows = (): Row[] => this.all("SELECT * FROM media ORDER BY localPath, futurePosition")
    row = (id: string): Row | undefined => this.all("SELECT * FROM media WHERE id = ?", id)[0]
    at = (rel: string): Row | undefined => this.all("SELECT * FROM media WHERE localPath = ? AND futurePosition IS NULL", rel)[0]

    // A filed media: what app.ts does on a click, file move plus row.
    file(rel: string, dest = "L"): string {
        const id = this.at(rel)!.id as string
        this.move(rel, `tmp/${dest}/${rel}`)
        MediaStore.setFuturePosition(id, this.abs(`tmp/${dest}/${rel}`), "batch")
        return id
    }

    // Index data of one media: items, link, one detection + state per item,
    // and (video) the frame files.
    seedIndex(mediaId: string, video = false, db: Database.Database = HashStore.getDb()): string[] {
        const ids = video ? POSITIONS.map(p => `${mediaId}_${p}`) : [mediaId]
        ids.forEach((id, i) => {
            db.prepare("INSERT INTO items (id, framePosition, baseMd5, baseGrey, baseMd5Blur) VALUES (?, ?, ?, ?, ?)")
                .run(id, video ? POSITIONS[i] : "", `md5-${i}`, Buffer.alloc(1600, i + 1), `blur-${i}`)
            db.prepare("INSERT INTO media_item (mediaId, itemId) VALUES (?, ?)").run(mediaId, id)
            db.prepare("INSERT INTO item_detection (itemId, classId, score, x, y, w, h, modelPathId, detectedAt) VALUES (?, ?, 0.9, 0, 0, 1, 1, 1, 5)").run(id, i)
            db.prepare("INSERT INTO item_detection_state (itemId, detectionClasses, detectionAt, modelPathId, classList) VALUES (?, '[0]', 5, 1, 'cat')").run(id)
            if (video) {
                fs.mkdirSync(this.abs("tmp/frames"), { recursive: true })
                fs.writeFileSync(this.abs(`tmp/frames/${id}.jpg`), `frame ${POSITIONS[i]}`)
            }
        })
        if (video) db.prepare("UPDATE media SET thumbPath = ? WHERE id = ?").run(`tmp/frames/${mediaId}_end10s.jpg`, mediaId)
        return ids
    }

    seedGroup(groupId: string, ...mediaIds: string[]): void {
        for (const id of mediaIds) HashStore.getDb().prepare("INSERT INTO items_duplicated (groupId, mediaId, createdAt) VALUES (?, ?, 1)").run(groupId, id)
    }

    // Everything stored under a media id, as suffixes ("" or "_<position>").
    indexOf(mediaId: string) {
        const suffixes = (sql: string): string[] => this.all(sql, mediaId).map(r => String(r.id).slice(32)).sort()
        return {
            items: suffixes("SELECT id FROM items WHERE substr(id, 1, 32) = ?"),
            links: suffixes("SELECT itemId AS id FROM media_item WHERE mediaId = ? AND substr(itemId, 1, 32) = mediaId"),
            detections: suffixes("SELECT itemId AS id FROM item_detection WHERE substr(itemId, 1, 32) = ?"),
            states: suffixes("SELECT itemId AS id FROM item_detection_state WHERE substr(itemId, 1, 32) = ?"),
        }
    }
}

export const indexed = (video = false) => {
    const s = video ? POSITIONS.map(p => `_${p}`).sort() : [""]
    return { items: s, links: s, detections: s, states: s }
}
export const NOT_INDEXED = { items: [], links: [], detections: [], states: [] }

// What must hold in every converted database, whatever happened before.
export const expectHealthyDb = (f: Folder): void => {
    const rows = f.rows()
    for (const r of rows) {
        expect(r.pathMd5).toBe(md5(r.localPath))
        expect(r.id).toBe(r.contentMd5 ?? r.pathMd5)
    }
    const owners = rows.filter(r => r.futurePosition === null).map(r => r.localPath)
    expect(new Set(owners).size).toBe(owners.length)
    expect(f.all("SELECT * FROM media_item WHERE mediaId NOT IN (SELECT id FROM media)")).toEqual([])
    expect(f.all("SELECT * FROM items_duplicated WHERE mediaId NOT IN (SELECT id FROM media)")).toEqual([])
    expect(f.all("SELECT * FROM folder_meta WHERE key = 'idFormat'")[0]?.value).toBe("content")
}

// No file content may ever disappear from disk.
export const expectSameContents = (before: string[], f: Folder): void => { expect(f.contents()).toEqual(before) }
