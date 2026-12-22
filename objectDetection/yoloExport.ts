// Writes the loaded media and their detection boxes as a YOLO dataset:
//   <dir>/images/<stem>.<ext>   a copy of each image (a video/GIF's display
//                               frame - the picture its boxes belong to)
//   <dir>/labels/<stem>.txt     one "classId cx cy w h" line per box, center
//                               and size as 0-1 fractions of the image
//   <dir>/config.config         the class list, as VideoEditor's Recognition
//                               screen reads it (it ignores boxes whose class
//                               is not listed there)
// A media detected with nothing found gets a label holding a lone newline
// ("reviewed, no objects"); one never detected gets no label file at all.
//
// Electron-free, so it loads under plain node and Jest.
import fs from "fs";
import path from "path";
import { forEachConcurrent } from "../system/concurrency";
import type { DetectionBox } from "../types/domain";

// The dataset's folder inside <opened folder>/tmp.
export const YOLO_EXPORT_FOLDER = "detection";

const COPY_CONCURRENCY = 8;

export type YoloBox = Pick<DetectionBox, "classId" | "x" | "y" | "w" | "h"> & { className?: string | null };

export interface YoloExportMedia {
    id: string;
    filename: string;
    // The picture the boxes were detected on (redux's media.media).
    source: string;
    // null = never detected.
    boxes: YoloBox[] | null;
}

export interface YoloExportRequest {
    medias: YoloExportMedia[];
    classNames: string[];
}

export interface YoloExportResult {
    dir: string;
    images: number;
    labels: number;
    // Nothing to export: a video/GIF without an extracted frame, or an SVG.
    skipped: number;
    failed: number;
}

const isBox = (box: any): box is YoloBox =>
    Number.isInteger(box?.classId) && box.classId >= 0
    && [box.x, box.y, box.w, box.h].every(n => typeof n === "number" && Number.isFinite(n));

const isMedia = (media: any): boolean =>
    [media?.id, media?.filename, media?.source].every(s => typeof s === "string" && s !== "");

// Boundary validation of the renderer's message. Keyed by id, so a media
// listed twice is exported once.
export const parseYoloExportRequest = (raw: any): YoloExportRequest => {
    if (!Array.isArray(raw?.medias)) throw new Error("No media to export");
    const byId = new Map<string, YoloExportMedia>();
    for (const media of raw.medias) {
        if (!isMedia(media)) continue;
        const boxes = Array.isArray(media.boxes) ? media.boxes.filter(isBox) : null;
        byId.set(media.id, { id: media.id, filename: media.filename, source: media.source, boxes });
    }
    const classNames = Array.isArray(raw.classNames) ? raw.classNames.map(String) : [];
    return { medias: [...byId.values()], classNames };
};

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));

// Detection boxes are top-left + size; YOLO wants center + size. The box is
// clipped to the image first (the decoder clamps x and w separately, so x + w
// can exceed 1). null when nothing is left at the 6 decimals written.
export const toYoloLine = (box: YoloBox): string | null => {
    const x1 = clamp01(box.x), y1 = clamp01(box.y);
    const x2 = clamp01(box.x + box.w), y2 = clamp01(box.y + box.h);
    const w = x2 - x1, h = y2 - y1;
    if (w < 1e-6 || h < 1e-6) return null;
    return [box.classId, ...[(x1 + x2) / 2, (y1 + y2) / 2, w, h].map(n => n.toFixed(6))].join(" ");
};

export const toYoloLabel = (boxes: YoloBox[]): string =>
    `${boxes.map(toYoloLine).filter(line => line !== null).join("\n")}\n`;

// Images and labels are paired by stem, so stems must be unique. Media sharing
// one (a recursive load's a.jpg of two folders, or a.jpg next to a.png) ALL
// get their id appended: the names then don't depend on the grid's sort order,
// and a re-export overwrites the same files.
export const exportStems = (medias: YoloExportMedia[]): Map<string, string> => {
    const stemOf = (media: YoloExportMedia): string => path.parse(media.filename).name;
    const uses = new Map<string, number>();
    for (const media of medias) {
        const key = stemOf(media).toLowerCase();
        uses.set(key, (uses.get(key) ?? 0) + 1);
    }
    return new Map(medias.map(media => {
        const stem = stemOf(media);
        const shared = (uses.get(stem.toLowerCase()) as number) > 1;
        return [media.id, shared ? `${stem}_${media.id.slice(0, 8)}` : stem];
    }));
};

// The folder's class list, extended with the boxes' own names when a box's
// class is past its end. No gaps: the reader goes by the list's length.
const classEntries = ({ medias, classNames }: YoloExportRequest): Array<{ id: number; class: string }> => {
    const names = new Map(classNames.map((name, id) => [id, name]));
    let count = classNames.length;
    for (const box of medias.flatMap(media => media.boxes ?? [])) {
        if (!names.get(box.classId) && box.className) names.set(box.classId, box.className);
        count = Math.max(count, box.classId + 1);
    }
    return Array.from({ length: count }, (_, id) => ({ id, class: names.get(id) || `class ${id}` }));
};

// Only "classes" is ours. Whatever the user added to an earlier export's file
// (a model path, a class's shortcut key) is kept.
const writeClassConfig = (file: string, request: YoloExportRequest): void => {
    let previous: any = {};
    if (fs.existsSync(file)) {
        try {
            previous = JSON.parse(fs.readFileSync(file, "utf8"));
        } catch (error) {
            throw new Error(`${file} is not valid JSON - fix or delete it: ${(error as Error).message}`);
        }
    }
    const before: any[] = Array.isArray(previous?.classes) ? previous.classes : [];
    const classes = classEntries(request).map(entry => ({ ...before.find(old => old?.class === entry.class), ...entry }));
    fs.writeFileSync(file, `${JSON.stringify({ ...previous, classes }, null, 2)}\n`, "utf8");
};

// Copies only: sources are never touched, and files already in <dir> from an
// earlier export are overwritten by name but never deleted.
export const exportYoloDataset = async (request: YoloExportRequest, dir: string): Promise<YoloExportResult> => {
    const result: YoloExportResult = { dir, images: 0, labels: 0, skipped: 0, failed: 0 };
    const imagesDir = path.join(dir, "images");
    const labelsDir = path.join(dir, "labels");
    fs.mkdirSync(imagesDir, { recursive: true });
    fs.mkdirSync(labelsDir, { recursive: true });
    writeClassConfig(path.join(dir, "config.config"), request);

    const stems = exportStems(request.medias);
    await forEachConcurrent(request.medias, COPY_CONCURRENCY, async (media) => {
        const ext = path.extname(media.source);
        // The "no thumbnail" placeholder is an SVG, which YOLO can't read either.
        if (ext.toLowerCase() === ".svg") { result.skipped++; return; }
        const stem = stems.get(media.id) as string;
        try {
            await fs.promises.copyFile(media.source, path.join(imagesDir, `${stem}${ext}`));
            result.images++;
            if (media.boxes === null) return;
            await fs.promises.writeFile(path.join(labelsDir, `${stem}.txt`), toYoloLabel(media.boxes), "utf8");
            result.labels++;
        } catch (error) {
            console.error("YOLO export failed for", media.source, "-", (error as Error).message);
            result.failed++;
        }
    });
    return result;
};
