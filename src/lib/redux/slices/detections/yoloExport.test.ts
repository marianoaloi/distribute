// The YOLO export's renderer half: which media of the redux state are sent, and
// the exporting/result state. The thunk reads window.electron at module load,
// so it is loaded in an isolated registry with a fake ipcRenderer.
import reducer, { startYoloExport, yoloExportFinished } from "./detections.reduce"

const media = (id: string, extra: object = {}) =>
    ({ id, filename: `${id}.jpg`, path: `/m/${id}.jpg`, media: `/m/${id}.jpg`, deleted: false, imported: false, ...extra })
const boxes = [{ x: 0, y: 0, w: 1, h: 1, score: 0.9, classId: 0, className: "a" }]

describe("ExportYoloDataset", () => {
    afterEach(() => { delete (window as any).electron })

    it("sends the loaded media of this folder with their boxes", () => {
        const send = jest.fn()
        ;(window as any).electron = { ipcRenderer: { send } }
        let actions: any
        jest.isolateModules(() => { actions = require("./electron.action") })
        const dispatch = jest.fn()
        const state = {
            rootMedia: {
                medias: [
                    media("boxed"), media("empty"), media("never"),
                    media("video", { filename: "video.mp4", path: "/m/video.mp4", media: "/m/tmp/frames/video_end10s.jpg" }),
                    media("moved", { deleted: true }), media("foreign", { imported: true }),
                ],
            },
            detections: { classNames: ["a"], byId: { boxed: { boxes }, empty: { boxes: [] }, video: { boxes }, moved: { boxes } } },
        }
        actions.ExportYoloDataset()(dispatch, () => state)

        expect(dispatch).toHaveBeenCalledWith({ type: "detections/startYoloExport", payload: undefined })
        expect(send).toHaveBeenCalledWith("exportYoloDataset", {
            medias: [
                { id: "boxed", filename: "boxed.jpg", source: "/m/boxed.jpg", boxes },
                { id: "empty", filename: "empty.jpg", source: "/m/empty.jpg", boxes: [] },
                { id: "never", filename: "never.jpg", source: "/m/never.jpg", boxes: null },
                { id: "video", filename: "video.mp4", source: "/m/tmp/frames/video_end10s.jpg", boxes },
            ],
            classNames: ["a"],
        })
    })
})

describe("YOLO export state", () => {
    it("runs, then holds the last result until the next export", () => {
        const result = { dir: "/m/tmp/detection", images: 2, labels: 1, skipped: 0, failed: 0 }
        const running = reducer(undefined, startYoloExport())
        expect(running).toMatchObject({ yoloExporting: true, yoloExportResult: null })
        const done = reducer(running, yoloExportFinished(result))
        expect(done).toMatchObject({ yoloExporting: false, yoloExportResult: result })
        expect(reducer(done, startYoloExport()).yoloExportResult).toBeNull()
    })
})
