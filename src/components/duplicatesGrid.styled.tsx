import styled from "@emotion/styled";
import { Typography } from "@mui/material";

export const DuplicatesResume = styled.div`
    position: sticky;
    top: 0px;
    left: 0px;
    right: 0px;
    width: 100%;
    box-sizing: border-box;
    background: rgba(30, 34, 43, 0.95);
    backdrop-filter: blur(8px);
    border-bottom: 1px solid rgba(255, 255, 255, 0.1);
    display: flex;
    min-height: 48px;
    height: auto;
    align-items: center;
    flex-wrap: wrap;
    justify-content: flex-start;
    padding: 8px 16px;
    gap: 12px;
    z-index: 4;
    color: #e0e0e0;

    .MuiIconButton-root {
        color: rgba(255, 255, 255, 0.7);
        transition: color 0.2s, background-color 0.2s;

        &:hover {
            color: #fff;
            background-color: rgba(255, 255, 255, 0.08);
        }
    }

    
    .spacer {
        flex-grow: 1;
    }
`

export const DuplicatesList = styled.div`
    display: flex;
    flex-direction: column;
    gap: 16px;
    margin: 16px;
`

export const DuplicateGroupCard = styled.div`
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding: 12px;
    border: 1px solid rgba(255, 255, 255, 0.15);
    border-radius: 8px;
    background: rgba(255, 255, 255, 0.03);
`

export const DuplicateGroupRow = styled.div`
    display: flex;
    flex-flow: wrap;
    align-items: flex-start;
    gap: 8px;
`

// Group title + its own select all / none buttons.
export const GroupHeader = styled.div`
    display: flex;
    align-items: center;
    gap: 4px;

    .MuiIconButton-root { color: rgba(255, 255, 255, 0.7); }
    .MuiIconButton-root:hover { color: #fff; background-color: rgba(255, 255, 255, 0.08); }
    .MuiIconButton-root.Mui-disabled { color: rgba(255, 255, 255, 0.3); }
`

export const GroupLabel = styled(Typography)`
    color: rgba(255, 255, 255, 0.6);
    font-size: 13px;
`

// Row + classes resume side by side: the tiles keep wrapping as before, the
// resume stays a fixed column on the right of the group.
export const GroupBody = styled.div`
    display: flex;
    align-items: flex-start;
    gap: 16px;
    flex: 1;
    min-width: 0;
`

// Per-group class resume: one line per class the group has, with how many
// of the group's items carry it.
export const GroupClassesResume = styled.div`
    flex-shrink: 0;
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 140px;
    max-width: 220px;
    padding: 10px 12px;
    background: #000;
    border: 1px solid #fff;
    border-radius: 4px;
    color: #fff;
    font-size: 12px;

    > span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    /* .maloi "focus" / "unfocus" classes: 3pt bigger than the rest, focus in
       green, unfocus in pink. */
    > span.focus { font-size: calc(1em + 3pt); color: #45f34c; }
    > span.unfocus { font-size: calc(1em + 3pt); color:  pink;  }
`

export const EmptyState = styled.div`
    margin: 32px;
    color: rgba(255, 255, 255, 0.6);
`


export const CounterImgIndex = styled.span`
    color: rgba(255, 255, 255, 0.6);
    font-size: 13px;
    margin: 15px 0px;
    padding: 15px 10px;
`

export const RebuildIndexInfo = styled.div`
    padding: 4px 8px;
    display: flex;
    flex-direction: column;
    gap: 4px;
`

export const ImportedMediaWrap = styled.div`
    position: relative;
    outline: 2px dashed #e6a23c;
    outline-offset: -2px;
    border-radius: 4px;

    &::after {
        content: "other folder";
        position: absolute;
        top: 4px;
        left: 4px;
        background: rgba(230, 162, 60, 0.9);
        color: #1e222b;
        font-size: 11px;
        padding: 1px 6px;
        border-radius: 4px;
        pointer-events: none;
        z-index: 2;
    }
`