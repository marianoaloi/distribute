import { ReduxState } from "../../store";

export const selectDetections = (state: ReduxState) => state.detections.byId;
export const selectDetecting = (state: ReduxState) => state.detections.detecting;
export const selectDetectionError = (state: ReduxState) => state.detections.detectionError;
export const selectDetectionProgress = (state: ReduxState) => state.detections.progress;
export const selectModelPath = (state: ReduxState) => state.detections.modelPath;
export const selectDetectionClassNames = (state: ReduxState) => state.detections.classNames;
export const selectDetectionGroups = (state: ReduxState) => state.detections.groups;
export const selectDetectionFocus = (state: ReduxState) => state.detections.focus;
export const selectDetectionUnfocus = (state: ReduxState) => state.detections.unfocus;
export const selectLastProcessedId = (state: ReduxState) => state.detections.lastProcessedId;
export const selectDetectionSize = (state: ReduxState) => state.detections.detectionSize;
export const selectYoloExporting = (state: ReduxState) => state.detections.yoloExporting;
export const selectYoloExportResult = (state: ReduxState) => state.detections.yoloExportResult;
