// Pure ffmpeg argument builders and stderr parsers for videoFrames.ts - no
// child_process or binary resolution here, so they load under Jest.

export interface MediaProbe {
    // Seconds; null when ffmpeg reports none (not a video, unreadable).
    duration: number | null;
    hasAudio: boolean;
}

const DURATION_RE = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/;
// ffmpeg -i's stderr lists one "Stream #i:j[...]: <Type>: ..." line per stream.
export const AUDIO_STREAM_RE = /Stream #\d+:\d+.*:\s*Audio/;

// One `ffmpeg -i <input>` run answers both questions the scan asks about a
// video (its length, for the frame timestamps, and whether it has sound):
// ffmpeg exits non-zero without an output but logs the stream info first.
export const parseProbe = (stderr: string): MediaProbe => {
    const match = stderr.match(DURATION_RE);
    let duration: number | null = null;
    if (match) {
        const [, h, m, s] = match;
        const seconds = (Number(h) * 3600) + (Number(m) * 60) + Number(s);
        duration = seconds > 0 ? seconds : null;
    }
    return { duration, hasAudio: AUDIO_STREAM_RE.test(stderr) };
};

export const probeArgs = (input: string): string[] => ["-nostdin", "-hide_banner", "-i", input];

export interface SeekFrame {
    seconds: number;
    path: string;
}

// One ffmpeg run, one input per frame, each opened with an input-side -ss:
// ffmpeg seeks to the keyframe before that time and decodes only from
// there (accurate seek), instead of decoding the whole video up to the last
// timestamp as the old split/select filter graph did. Measured on the LSR
// server: 29.3s -> 0.1s on a 38-minute video; 49.6s -> 3.3s on 31 videos.
//
// Same frame - the first at or after the timestamp - and byte-identical
// fingerprints for 120 of 124 frames. The other 4 sat exactly on the
// timestamp: the old `gte(t, X)` compared doubles, so float noise in X
// (12.760000000000002) skipped that frame; -ss compares whole microseconds
// and keeps it. Frames already cached are never re-extracted, so existing
// libraries keep theirs.
//
// Microsecond precision: ffmpeg's own resolution for -ss, so rounding never
// moves the seek past a frame.
// -nostdin: ffmpeg otherwise reads its stdin for interactive keys.
export const seekExtractArgs = (input: string, frames: readonly SeekFrame[]): string[] => {
    const args = ["-nostdin", "-y", "-loglevel", "error"];
    for (const frame of frames) args.push("-ss", frame.seconds.toFixed(6), "-i", input);
    frames.forEach((frame, i) => args.push("-map", `${i}:v:0`, "-frames:v", "1", frame.path));
    return args;
};
