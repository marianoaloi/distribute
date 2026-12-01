/**
 * @jest-environment node
 */
// compareImg/ffmpegArgs.ts: the single media probe and the seek-based frame
// extraction command (replaced a split/select graph that decoded the whole video).
import { parseProbe, probeArgs, seekExtractArgs } from "../../compareImg/ffmpegArgs"

const STDERR = `Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'clip.mp4':
  Duration: 00:37:57.97, start: 0.000000, bitrate: 626 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p, 640x360, 494 kb/s, 25 fps
  Stream #0:1[0x2](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, stereo, fltp, 128 kb/s
At least one output file must be specified`

describe("parseProbe", () => {
    it("reads the duration and the audio stream from one ffmpeg -i run", () => {
        expect(parseProbe(STDERR)).toEqual({ duration: 37 * 60 + 57.97, hasAudio: true })
    })

    it("reports no audio when only a video stream is listed", () => {
        const silent = STDERR.split("\n").filter(line => !line.includes("Audio")).join("\n")
        expect(parseProbe(silent)).toEqual({ duration: 37 * 60 + 57.97, hasAudio: false })
    })

    it("gives a null duration for N/A, zero or unreadable input", () => {
        expect(parseProbe("  Duration: N/A, bitrate: N/A").duration).toBeNull()
        expect(parseProbe("  Duration: 00:00:00.00, start: 0").duration).toBeNull()
        expect(parseProbe("clip.mp4: Invalid data found when processing input")).toEqual({ duration: null, hasAudio: false })
    })

    it("probes without reading stdin", () => {
        expect(probeArgs("in.mp4")).toEqual(["-nostdin", "-hide_banner", "-i", "in.mp4"])
    })
})

describe("seekExtractArgs", () => {
    const frames = [
        { seconds: 10, path: "/f/a_start10s.jpg" },
        { seconds: 2267.97, path: "/f/a_end10s.jpg" },
        { seconds: 1138.985, path: "/f/a_pct50.jpg" },
    ]

    it("opens one input per frame with an input-side -ss and maps each to its own file", () => {
        expect(seekExtractArgs("in.mp4", frames)).toEqual([
            "-nostdin", "-y", "-loglevel", "error",
            "-ss", "10.000000", "-i", "in.mp4",
            "-ss", "2267.970000", "-i", "in.mp4",
            "-ss", "1138.985000", "-i", "in.mp4",
            "-map", "0:v:0", "-frames:v", "1", "/f/a_start10s.jpg",
            "-map", "1:v:0", "-frames:v", "1", "/f/a_end10s.jpg",
            "-map", "2:v:0", "-frames:v", "1", "/f/a_pct50.jpg",
        ])
    })

    it("never uses a decode-everything filter graph", () => {
        const args = seekExtractArgs("in.mp4", frames)
        expect(args).not.toContain("-filter_complex")
        // Every -ss comes before its -i (input seeking, not output seeking).
        args.forEach((arg, i) => { if (arg === "-ss") expect(args[i + 2]).toBe("-i") })
    })
})
