// Test helper (not a test): a complete fake remote setup for the planner,
// runner and IPC tests - a FakeServer holding an LSR report, the media
// files, a real SQLite server index.db (old CLI format: absolute paths, ids =
// MD5 of the absolute path) and the frame/thumbnail cache, plus a real temp
// destination folder. Production deps (realDeps.ts) are used with the
// platform injected. Callers must jest.mock("better-sqlite3") with ./sqliteShim.
import fs from "fs"
import os from "os"
import path from "path"
import Database from "better-sqlite3"
import { createSchema } from "../../compareImg/HashStore"
import { buildPlan } from "../../remote/planner"
import { buildFetchPlan } from "../../remote/fetchPlanner"
import type { FetchPlannerDeps } from "../../remote/fetchPlanner"
import { realPlannerDeps, realRunDeps } from "../../remote/realDeps"
import type { RunDeps } from "../../remote/runner"
import type { RemoteAlgorithm, RemoteFetchQuery, RemoteRequest } from "../../types/remote"
import { FakeServer } from "./remoteFakeServer"
import { addServerMedia, md5, POSITIONS } from "./remoteDbFixtures"

export const ROOT = "/opt/huge/maloi"
export const REPORT = `${ROOT}/tmp/reports/lsr-20261123-083833.json`
export const MTIME = 1_700_000_000

export interface MediaSpec { rel: string; video?: boolean; content?: string; classId?: number }
export interface GroupSpec { algorithm?: RemoteAlgorithm; id: string; members: string[] }

export const oldIdOf = (rel: string) => md5(`${ROOT}/${rel}`)
export const contentOf = (m: MediaSpec) => m.content ?? `bytes of ${m.rel} `.repeat(3)

export interface Scenario {
    server: FakeServer
    dest: string
    tmpRoot: string
    media: Map<string, MediaSpec>
    request(o?: Partial<RemoteRequest>): RemoteRequest
    plannerDeps(platform?: string): FetchPlannerDeps
    runDeps(o?: Partial<RunDeps>): RunDeps
    plan(o?: Partial<RemoteRequest>, platform?: string): ReturnType<typeof buildPlan>
    // The copy of the server database "already on this PC" (outside the
    // destination); unlike the server's own, it records its root folder.
    localDb: string
    fetchPlan(query: RemoteFetchQuery, deps?: Partial<FetchPlannerDeps>): ReturnType<typeof buildFetchPlan>
    destDb(): Database.Database
    cleanup(): void
}

export const makeScenario = (spec: { media: MediaSpec[]; groups: GroupSpec[]; serverDb?: boolean; frames?: boolean; platform?: string }): Scenario => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "remote-scn-"))
    const dest = path.join(tmpRoot, "dest")
    fs.mkdirSync(dest)
    const server = new FakeServer()
    server.chunkSize = 16
    const media = new Map(spec.media.map(m => [m.rel, m]))
    for (const m of spec.media) server.addFile(`${ROOT}/${m.rel}`, contentOf(m), MTIME)

    const report = {
        generatedAt: "2026-11-23T08:38:33Z", root: ROOT, maloi: null, stages: [], algorithms: ["pixel", "objects", "frames", "blurFrames"],
        pixelGroupsSavedAt: 1,
        groups: spec.groups.map(g => ({
            algorithm: g.algorithm ?? "pixel", groupId: g.id, survivorId: oldIdOf(g.members[0]), reclaimableBytes: 0,
            members: g.members.map((rel, i) => {
                const m = media.get(rel)
                return {
                    id: oldIdOf(rel), path: `${ROOT}/${rel}`, size: m ? contentOf(m).length : 0, kind: m?.video ? "video" : "image",
                    mime: m?.video ? "video/mp4" : "image/jpeg", hasAudio: false, contentMd5: m ? md5(contentOf(m)) : null,
                    missing: !m, role: i === 0 ? "keep" : "remove",
                }
            }),
        })),
        totals: {},
    }
    server.addFile(REPORT, JSON.stringify(report), MTIME)

    const localDb = path.join(tmpRoot, "server_nas_opt.huge.maloi.db")
    if (spec.serverDb !== false) {
        const file = path.join(tmpRoot, "server-index.db")
        const raw = new Database(file)
        createSchema(raw as never)
        raw.exec("DROP TABLE folder_meta; DROP TABLE detection_focus; DROP TABLE detection_unfocus;")
        raw.prepare("INSERT INTO model_path (id, path, updatedAt) VALUES (7, '/models/yolo26.onnx', 1)").run()
        raw.prepare("INSERT INTO detection_class (classId, name, updatedAt) VALUES (0, 'cat', 1), (1, 'dog', 1)").run()
        raw.prepare("INSERT INTO detection_group (position, name, expr) VALUES (0, 'pets', '0 || 1'), (1, 'stale', '7')").run()
        for (const m of spec.media) addServerMedia(raw, m.rel, { video: m.video, classId: m.classId, contentMd5: md5(contentOf(m)) })
        raw.close()
        server.addFile(`${ROOT}/tmp/hashIndex/index.db`, fs.readFileSync(file), MTIME)
        fs.copyFileSync(file, localDb)
        const copy = new Database(localDb)
        copy.exec("CREATE TABLE folder_meta (key TEXT PRIMARY KEY, value TEXT)")
        copy.prepare("INSERT INTO folder_meta (key, value) VALUES ('rootPath', ?)").run(ROOT)
        copy.close()
    }
    if (spec.frames !== false) {
        for (const m of spec.media.filter(x => x.video)) {
            for (const pos of POSITIONS) server.addFile(`${ROOT}/tmp/frames/${oldIdOf(m.rel)}_${pos}.jpg`, `frame ${pos} of ${m.rel}`, MTIME)
        }
    }
    let planSeq = 0
    const s: Scenario = {
        server, dest, tmpRoot, media, localDb,
        request: (o = {}) => ({ algorithm: "pixel", username: "maloi", host: "nas", reportPath: REPORT, maxGroups: 100, destFolder: dest, ...o }),
        plannerDeps: (platform = spec.platform ?? "linux") => ({ ...realPlannerDeps(), platform, newId: () => `plan-${++planSeq}` }),
        runDeps: (o = {}) => ({
            ...realRunDeps(async () => server, () => undefined),
            platform: spec.platform ?? "linux", stallMs: 2000, ...o,
        }),
        plan: (o = {}, platform) => buildPlan(server, s.request(o), s.plannerDeps(platform)),
        fetchPlan: (query, deps = {}) => buildFetchPlan(server, { username: "maloi", host: "nas", destFolder: dest, dbPath: localDb, query }, { ...s.plannerDeps(), ...deps }),
        destDb: () => new Database(path.join(dest, "tmp", "hashIndex", "index.db"), { readonly: true, fileMustExist: true }),
        cleanup: () => fs.rmSync(tmpRoot, { recursive: true, force: true }),
    }
    return s
}

// Every file under dir, as "/"-separated paths relative to it.
export const filesUnder = (dir: string): string[] => {
    const out: string[] = []
    const walk = (d: string) => {
        if (!fs.existsSync(d)) return
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name)
            if (e.isDirectory()) walk(p); else out.push(path.relative(dir, p).split(path.sep).join("/"))
        }
    }
    walk(dir)
    return out.sort()
}
