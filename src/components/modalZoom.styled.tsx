import styled from "@emotion/styled";
import { Box, LinearProgress, Slider } from "@mui/material";
import { Folders } from "./folder";
import { VolumeMuteRounded } from "@mui/icons-material";
import { GroupClassesResume } from "./duplicatesGrid.styled";


export const ModalBox = styled(Box)`
    //   width: 60em;
    background: white;
    border: 2px solid #000;
    box-shadow: 10px 10px 5px 0px rgb(135 127 127);
    height: 90%;
    left: 50%;
    overflow: unset;
    padding: 4px;
    position: absolute;
    top: 50%;
    transform: translate(-50%, -50%);
    width: 90%;
    margin: 0px;
    padding: 0px;

`

export const MediaPresentation = styled.div`
    width: 100%;
    height: calc(100% - 100px);
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    overflow: auto;

    span {
        color: black;
        -webkit-text-stroke: 2px white;
        paint-order: stroke fill;
        font-weight: bolder;
    }

`

export const VideoPresentation = styled.video`
      position: absolute;
    //   top: 50%;
    //   left: 50%;
    //   transform: translate(-50%, -50%);
    text-align: center;
      overflow: auto;
      max-height: 100%;
    //  width: 100%;
`

export const ImgWrapper = styled.div`
      position: absolute;
      overflow: auto;
`

export const ImgPresentation = styled.img`
      display: block;
`

// Right-hand column of a video/GIF's extracted detection frames, shown next
// to the media (MediaPresentation shrinks to the remaining 80%).
export const FramesPanel = styled.div`
    position: absolute;
    top: 50px;
    bottom: 50px;
    right: 0;
    width: 20%;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 4px;
    box-sizing: border-box;
    border-left: 1px solid #e0e0e0;
    z-index: 2;
`

export const FrameTile = styled.div`
    position: relative;
    flex-shrink: 0;

    img {
        width: 100%;
        display: block;
    }
`

// The duplicates grid's group class resume, floated over the top-left of the
// media. Kept outside MediaPresentation so its span rule (black text, white
// stroke) doesn't restyle the resume lines.
export const ZoomClassesResume = styled(GroupClassesResume)`
    position: relative;
    top: 20px;
    left: 8px;
    z-index: 3;
    max-height: calc(100% - 140px);
    overflow-y: auto;
    box-sizing: border-box;

    span {
        color: white;
        text-stroke: unset;
        -webkit-text-stroke: unset;
    }
`

export const ControlSlider = styled(Slider)`

max-width: 30%;

`

// Sits right under the header, spanning the modal's full width regardless of
// the video's own width: the play/pause button, then VideoProgress.
export const VideoBar = styled.div`
    position: absolute;
    top: 40px;
    left: 0;
    width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 0 12px 0 4px;
    box-sizing: border-box;
    z-index: 3;

    /* Readable over a dark video frame. */
    .MuiIconButton-root {
        background: rgba(255, 255, 255, 0.85);
        &:hover { background: #fff; }
    }
`

// Shows the playback position and seeks the video when clicked or dragged
// (modalZoom's seekVideo).
export const VideoProgress = styled(Slider)`
    flex: 1;
    height: 4px;
`

export const ZoomHeader = styled.div`
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 4px 12px;
    background: #f5f5f5;
    border-bottom: 1px solid #e0e0e0;
    height: 40px;
    box-sizing: border-box;
`

export const FoldersZoom = styled(Folders)`
    display: flex;
    align-items: center;
    flex-wrap: nowrap;
    overflow-x: auto;
    background: transparent;
    border: none;
    padding: 0px;
    margin: 0px;
    gap: 4px;
    min-height: unset;
    height: 32px;
    flex: 1;

    /* Hide scrollbar for a clean look but allow scrolling if there are many folders */
    &::-webkit-scrollbar {
        display: none;
    }
    -ms-overflow-style: none;  /* IE and Edge */
    scrollbar-width: none;  /* Firefox */

    /* Style buttons inside FoldersZoom to be compact and fit in the header/footer */
    .MuiButton-root {
        height: 26px;
        padding: 2px 8px;
        font-size: 11px;
        text-transform: none;
        min-width: unset;
        white-space: nowrap;
        background-color: #1976d2;
        color: white;
        
        &:hover {
            background-color: #115293;
        }
    }

    /* Style IconButtons (delete/add) inside FoldersZoom to be compact */
    .MuiIconButton-root {
        padding: 2px;
        height: 26px;
        width: 26px;
        color: #555;
        
        svg {
            font-size: 16px;
        }
    }

    /* Spacing between folder button and delete button */
    .MuiButton-root + .MuiIconButton-root {
        margin-left: -10px;
    }

    /* Style the Only Copy checkbox label for the zoom view */
    .onlyCopyLabel {
        color: #333;
        font-weight: 500;
        margin-right: 8px;
    }
`
export const InfoBox = styled.div`
    position: sticky;
    top: 10px;
    float: right;
    right: 10px;
    z-index: 3;
    display: flex;
    flex-wrap: wrap;
    flex-direction: column;
    align-items: center;
`
export const MuteIcon = styled(VolumeMuteRounded)`
    color: red;
    height: 100px;
    width: 100px;

`

export const DetectedObjectsList = styled.div`
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 220px;
`

export const DetectedObjectRow = styled.div`
    display: flex;
    justify-content: space-between;
    gap: 12px;
    padding: 4px 0;
    border-bottom: 1px solid #eee;
`

export const MediaControllersCSS = styled.div`
    align-content: flex-end;
    align-items: center;
    background: antiquewhite;
    bottom: 0px;
    display: flex;
    flex-direction: row;
    flex-wrap: nowrap;
    height: 35px;
    justify-content: flex-end;
    padding-top: 20px;
    position: absolute;
    width: 100%;
    z-index: 2;
`