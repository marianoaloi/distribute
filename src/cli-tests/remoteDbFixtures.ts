// Test helper (not a test): server and destination index.db fixtures for the
// remote import, on sqliteShim (node:sqlite) behind the production adapter
// (remote/sqlAdapters.ts) with the real schema (HashStore.createSchema).
// Callers must jest.mock("better-sqlite3") with ./sqliteShim first.
import crypto from "crypto"
import Database from "better-sqlite3"
import { createSchema } from "../../compareImg/HashStore"
import { wrapDatabase } from "../../remote/sqlAdapters"
import { markVerified } from "../../remote/transfer"
import type { LocalFiles } from "../../remote/contentIdentity"
import type { VerifiedFile } from "../../remote/transfer"

export const ROOT = "/opt/huge/maloi"
export const DEST = "C:\\remote-dest"
export const POSITIONS = ["start10s", "end10s", "pct50", "pct10"]
export const md5 = (s: string) => crypto.createHash("md5").update(s).digest("hex")
// Server id formats: md5 of the absolute path (oldest CLI), of the relative path, or of the content (current CLI).
export type Format = "absolute" | "relative" | "content"
export const contentMd5Of = (rel: string) => md5(`content of ${rel}`)
export const serverIdOf = (rel: string, format: Format = "absolute") =>
    (format === "absolute" ? md5(`${ROOT}/${rel}`) : format === "relative" ? md5(rel) : contentMd5Of(rel))
// The destination id: the MD5 of the verified bytes (verifiedOf's md5).
export const newIdOf = (rel: string) => contentMd5Of(rel)

// The real server DB (older CLI): user_version 2, no folder_meta, no
// detection_focus/unfocus, absolute localPath/thumbPath, ids md5(absolute).
export const makeServerDb = (o: { userVersion?: number } = {}) => {
    const raw = new Database(":memory:")
    createSchema(raw as never)
    raw.exec("DROP TABLE folder_meta; DROP TABLE detection_focus; DROP TABLE detection_unfocus;")
    if (o.userVersion !== undefined) raw.pragma(`user_version = ${o.userVersion}`)
    raw.prepare("INSERT INTO model_path (id, path, updatedAt) VALUES (7, '/models/yolo26.onnx', 1)").run()
    raw.prepare("INSERT INTO detection_class (classId, name, updatedAt) VALUES (0, 'cat', 1), (1, 'dog', 1)").run()
    raw.prepare("INSERT INTO detection_group (position, name, expr) VALUES (0, 'pets', '0 || 1')").run()
    return { raw, db: wrapDatabase(raw as never) }
}

export interface ServerMediaOpts { video?: boolean; format?: Format; classId?: number; thumbPath?: string | null; contentMd5?: string | null }

export const addServerMedia = (raw: Database.Database, rel: string, o: ServerMediaOpts = {}) => {
    const format = o.format ?? "absolute"
    const id = serverIdOf(rel, format)
    const abs = `${ROOT}/${rel}`
    const thumb = o.thumbPath !== undefined ? o.thumbPath
        : o.video ? (format === "absolute" ? `${ROOT}/tmp/frames/${id}_end10s.jpg` : `tmp/frames/${id}_end10s.jpg`) : null
    const content = o.contentMd5 !== undefined ? o.contentMd5 : contentMd5Of(rel)
    raw.prepare(`INSERT INTO media (id, localPath, filename, mime, kind, size, mtimeMs, contentMd5, hasAudio, thumbPath, updatedAt)
                 VALUES (?, ?, ?, ?, ?, 999999, 1, ?, ?, ?, 1)`)
        .run(id, format === "absolute" ? abs : rel, rel.split("/").pop(), o.video ? "video/mp4" : "image/jpeg", o.video ? "video" : "image",
            content, o.video ? 1 : 0, thumb)
    const itemIds = o.video ? POSITIONS.map(p => `${id}_${p}`) : [id]
    itemIds.forEach((itemId, i) => {
        const pos = o.video ? POSITIONS[i] : ""
        raw.prepare("INSERT INTO items (id, framePosition, framePositionSeconds, baseMd5, baseGrey, baseMd5Blur) VALUES (?, ?, ?, ?, ?, ?)")
            .run(itemId, pos, o.video ? i * 10 : null, md5(`grey ${itemId}`), Buffer.from([1, 2, 3, i]), md5(`blur ${itemId}`))
        raw.prepare("INSERT INTO media_item (mediaId, itemId) VALUES (?, ?)").run(id, itemId)
        raw.prepare("INSERT INTO item_detection (itemId, classId, score, x, y, w, h, modelPathId, detectedAt) VALUES (?, ?, 0.9, 0.1, 0.2, 0.3, 0.4, 7, 5)")
            .run(itemId, o.classId ?? 0)
        raw.prepare("INSERT INTO item_detection_state (itemId, detectionClasses, detectionAt, modelPathId, classList) VALUES (?, ?, 5, 7, 'cat,dog')")
            .run(itemId, JSON.stringify([o.classId ?? 0]))
    })
    return { id, itemIds }
}

export const makeDestDb = (setup?: (raw: Database.Database) => void) => {
    const raw = new Database(":memory:")
    if (setup) setup(raw)
    const ensureSchema = jest.fn(() => createSchema(raw as never))
    return { raw, db: wrapDatabase(raw as never), ensureSchema }
}

// A destination that the app already opened (schema + relative format).
export const makeOpenedDestDb = () => makeDestDb(raw => {
    createSchema(raw as never)
    raw.prepare("INSERT INTO folder_meta (key, value) VALUES ('rootPath', ?), ('pathFormat', 'relative'), ('idFormat', 'content')").run(DEST)
})

export interface FakeLocal extends LocalFiles { moved: string[]; renamedFrames: Array<Map<string, string>> }

// The destination's disk as the identity decisions see it: `onDisk` are the
// stored paths that exist, `changed` those whose bytes are no longer the
// indexed ones, `failMoves` makes every move fail. rekey is a minimal
// stand-in for mediaDb/rekeyMedia (media, media_item, items, detections).
export const fakeLocal = (o: { onDisk?: string[]; changed?: string[]; failMoves?: boolean } = {}): FakeLocal => {
    const onDisk = new Set(o.onDisk ?? [])
    const fake: FakeLocal = {
        moved: [], renamedFrames: [],
        exists: (rel) => onDisk.has(rel),
        same: (a, b) => a === b || a.toLowerCase() === b.toLowerCase(),
        holds: (rel) => !(o.changed ?? []).includes(rel),
        moveDuplicate: (rel) => {
            if (o.failMoves) return null
            fake.moved.push(rel)
            return `${DEST}\\tmp\\R\\${rel.split("/").join("\\")}`
        },
        rekey: (db, oldId, newId) => {
            const tail = (c: string) => `? || substr(${c}, ?)`
            const n = oldId.length + 1
            db.prepare(`UPDATE media_item SET mediaId = ?, itemId = ${tail("itemId")} WHERE mediaId = ?`).run(newId, newId, n, oldId)
            db.prepare(`UPDATE item_detection SET itemId = ${tail("itemId")} WHERE itemId LIKE ?`).run(newId, n, `${oldId}%`)
            db.prepare(`UPDATE item_detection_state SET itemId = ${tail("itemId")} WHERE itemId LIKE ?`).run(newId, n, `${oldId}%`)
            db.prepare(`UPDATE items SET id = ${tail("id")} WHERE id LIKE ?`).run(newId, n, `${oldId}%`)
            db.prepare("UPDATE media SET id = ? WHERE id = ?").run(newId, oldId)
        },
        renameFrames: (m) => { fake.renamedFrames.push(m) },
    }
    return fake
}

export const verifiedOf = (rel: string, o: { format?: Format; size?: number; video?: boolean } = {}): VerifiedFile => markVerified({
    serverPath: `${ROOT}/${rel}`, relPath: rel, memberIds: [serverIdOf(rel, o.format)], size: o.size ?? 1000, mtimeSec: 1_700_000_000,
    md5: md5(`content of ${rel}`), localPath: `${DEST}\\${rel.split("/").join("\\")}`, localMtimeMs: 1_700_000_000_000,
    contentMd5: md5(`report content of ${rel}`), kind: o.video ? "video" : "image", mime: o.video ? "video/mp4" : "image/jpeg", hasAudio: false,
} as never)

// The local file as stat'ed after the copy (size/mtime the app will compare).
export const localStat = (rel: string) => ({ size: 1000 + rel.length, mtimeMs: 1_700_000_000_123 + rel.length })

export const all = (raw: Database.Database, sql: string, ...p: unknown[]) => raw.prepare(sql).all(...p) as Array<Record<string, unknown>>
export const count = (raw: Database.Database, table: string) => (raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
