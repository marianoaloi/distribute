// Performance settings of the headless LSR runner, read from the
// environment and validated at startup (a bad value is a usage error, exit
// 2, before anything runs). Pure apart from a read-only fs check; no native
// imports, so --help and usage errors work under plain node.
import fs from "fs";
import os from "os";

export type ProviderSetting = "auto" | "cuda" | "cpu";
export type DecoderSetting = "ffmpeg" | "jimp";

export interface RuntimeSettings {
    // LSR_JOBS: parallel ffmpeg/decode work (scan video probes, index
    // fingerprints, detection image decoding). Default: CPU threads.
    jobs: number;
    // LSR_ORT_EP: where the detection model runs. Default auto (GPU when
    // onnxruntime's CUDA provider loads, else CPU).
    provider: ProviderSetting;
    // LSR_DETECT_DECODE: how detection decodes JPEGs. Default ffmpeg.
    decoder: DecoderSetting;
    // LSR_FFMPEG_PATH: another ffmpeg binary than the bundled ffmpeg-static
    // (read by compareImg/ffmpegBinary.ts); null = bundled.
    ffmpegPath: string | null;
}

export const MAX_JOBS = 256;

const PROVIDERS: readonly ProviderSetting[] = ["auto", "cuda", "cpu"];
const DECODERS: readonly DecoderSetting[] = ["ffmpeg", "jimp"];

export const cpuThreads = (): number => {
    const available = (os as { availableParallelism?: () => number }).availableParallelism;
    return Math.max(1, available ? available() : os.cpus().length);
};

const pick = <T extends string>(name: string, raw: string | undefined, allowed: readonly T[], fallback: T): { ok: true; value: T } | { ok: false; error: string } => {
    const value = (raw ?? "").trim().toLowerCase();
    if (value === "") return { ok: true, value: fallback };
    if ((allowed as readonly string[]).includes(value)) return { ok: true, value: value as T };
    return { ok: false, error: `${name}=${raw} is not valid; use one of: ${allowed.join(", ")}` };
};

export const parseRuntimeSettings = (env: NodeJS.ProcessEnv, defaultJobs: number = cpuThreads()):
    { ok: true; settings: RuntimeSettings } | { ok: false; error: string } => {
    let jobs = defaultJobs;
    const rawJobs = (env.LSR_JOBS ?? "").trim();
    if (rawJobs !== "") {
        if (!/^\d+$/.test(rawJobs) || Number(rawJobs) < 1 || Number(rawJobs) > MAX_JOBS) {
            return { ok: false, error: `LSR_JOBS=${env.LSR_JOBS} is not valid; use a whole number from 1 to ${MAX_JOBS}` };
        }
        jobs = Number(rawJobs);
    }
    const provider = pick("LSR_ORT_EP", env.LSR_ORT_EP, PROVIDERS, "auto");
    if (!provider.ok) return provider;
    const decoder = pick("LSR_DETECT_DECODE", env.LSR_DETECT_DECODE, DECODERS, "ffmpeg");
    if (!decoder.ok) return decoder;
    let ffmpegPath: string | null = null;
    if ((env.LSR_FFMPEG_PATH ?? "").trim() !== "") {
        ffmpegPath = (env.LSR_FFMPEG_PATH as string).trim();
        let isFile = false;
        try { isFile = fs.statSync(ffmpegPath).isFile(); } catch { /* missing */ }
        if (!isFile) return { ok: false, error: `LSR_FFMPEG_PATH is not an existing file: ${ffmpegPath}` };
    }
    return { ok: true, settings: { jobs, provider: provider.value, decoder: decoder.value, ffmpegPath } };
};

export const describeSettings = (s: RuntimeSettings): string =>
    `${s.jobs} parallel jobs, model on ${s.provider === "auto" ? "GPU if available" : s.provider.toUpperCase()}, ` +
    `detection decode ${s.decoder}, ffmpeg ${s.ffmpegPath ?? "bundled"}`;
