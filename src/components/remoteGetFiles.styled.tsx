import styled from "@emotion/styled";

export const RemoteScreenRoot = styled.div`
    position: fixed;
    inset: 0;
    z-index: 20;
    overflow-y: auto;
    background: #282c34;
    color: #e0e0e0;
    display: flex;
    justify-content: center;
    padding: 32px 24px;
    box-sizing: border-box;
`

export const RemoteCard = styled.div`
    width: 100%;
    max-width: 760px;
    display: flex;
    flex-direction: column;
    gap: 16px;
    height: fit-content;
`

export const RemoteTitle = styled.h2`
    margin: 0;
    font-weight: 600;
`

export const RemoteRow = styled.div`
    display: flex;
    gap: 12px;
    align-items: flex-start;
`

export const RemoteActions = styled.div`
    display: flex;
    gap: 12px;
    justify-content: flex-end;
    flex-wrap: wrap;
`

export const RemoteStats = styled.dl`
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 6px 24px;
    margin: 0;
    font-variant-numeric: tabular-nums;
    dt { color: rgba(255, 255, 255, 0.6); }
    dd { margin: 0; font-weight: 600; }
`

// Highlighted statement that originals are removed from the server.
export const DeleteWarning = styled.div`
    border: 2px solid #f44336;
    background: rgba(244, 67, 54, 0.14);
    border-radius: 6px;
    padding: 12px 16px;
    line-height: 1.5;
    strong { color: #ff8a80; }
`

export const ScrollList = styled.ul`
    margin: 0;
    padding: 8px 12px 8px 28px;
    max-height: 220px;
    overflow-y: auto;
    background: rgba(0, 0, 0, 0.25);
    border-radius: 4px;
    font-size: 13px;
    font-family: Consolas, monospace;
    word-break: break-all;
    li { margin: 2px 0; }
    small { color: rgba(255, 255, 255, 0.55); font-family: inherit; }
`

export const SmallText = styled.div`
    color: rgba(255, 255, 255, 0.6);
    font-size: 13px;
`
