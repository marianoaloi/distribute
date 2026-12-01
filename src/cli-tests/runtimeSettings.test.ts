/**
 * @jest-environment node
 */
// cli/runtimeSettings.ts: LSR_JOBS / LSR_ORT_EP / LSR_DETECT_DECODE /
// LSR_FFMPEG_PATH, validated before the run starts.
import fs from "fs"
import os from "os"
import path from "path"
import { describeSettings, MAX_JOBS, parseRuntimeSettings } from "../../cli/runtimeSettings"

const parse = (env: Record<string, string>) => parseRuntimeSettings(env as NodeJS.ProcessEnv, 12)

describe("parseRuntimeSettings", () => {
    it("defaults to every CPU thread, the GPU when available and ffmpeg decoding", () => {
        expect(parse({})).toEqual({ ok: true, settings: { jobs: 12, provider: "auto", decoder: "ffmpeg", ffmpegPath: null } })
    })

    it("takes valid values, case-insensitively for the choices", () => {
        const r = parse({ LSR_JOBS: " 4 ", LSR_ORT_EP: "CUDA", LSR_DETECT_DECODE: "jimp" })
        expect(r).toEqual({ ok: true, settings: { jobs: 4, provider: "cuda", decoder: "jimp", ffmpegPath: null } })
    })

    it.each(["0", "-1", "2.5", "many", String(MAX_JOBS + 1)])("rejects LSR_JOBS=%s", (value) => {
        const r = parse({ LSR_JOBS: value })
        expect(r.ok).toBe(false)
        if (!r.ok) expect(r.error).toContain("LSR_JOBS")
    })

    it("rejects an unknown provider or decoder, naming the valid ones", () => {
        const ep = parse({ LSR_ORT_EP: "tensorrt" })
        expect(ep).toEqual({ ok: false, error: "LSR_ORT_EP=tensorrt is not valid; use one of: auto, cuda, cpu" })
        expect(parse({ LSR_DETECT_DECODE: "sharp" }).ok).toBe(false)
    })

    it("requires LSR_FFMPEG_PATH to be an existing file", () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lsr-settings-"))
        try {
            const bin = path.join(dir, "ffmpeg")
            fs.writeFileSync(bin, "")
            expect(parse({ LSR_FFMPEG_PATH: bin })).toMatchObject({ ok: true, settings: { ffmpegPath: bin } })
            expect(parse({ LSR_FFMPEG_PATH: dir }).ok).toBe(false)
            expect(parse({ LSR_FFMPEG_PATH: path.join(dir, "missing") }).ok).toBe(false)
        } finally {
            fs.rmSync(dir, { recursive: true, force: true })
        }
    })

    it("describes the settings for the run log", () => {
        const r = parse({})
        if (!r.ok) throw new Error(r.error)
        expect(describeSettings(r.settings)).toBe("12 parallel jobs, model on GPU if available, detection decode ffmpeg, ffmpeg bundled")
    })
})
