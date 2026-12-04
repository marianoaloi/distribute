import styled from "@emotion/styled";

// Sections side by side while the dialog is wide enough, stacked otherwise.
export const Sections = styled.div`
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(380px, 1fr));
    gap: 20px 32px;
`

export const SectionTitle = styled.h3`
    margin: 0 0 6px;
    font-size: 15px;
    color: #1976d2;
`

export const BindingRow = styled.div`
    display: grid;
    grid-template-columns: minmax(150px, 40%) 1fr;
    gap: 12px;
    align-items: baseline;
    padding: 5px 0;
    border-bottom: 1px solid #eee;
    font-size: 13px;
`

export const BindingKeys = styled.div`
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 3px;
`

export const Key = styled.kbd`
    display: inline-block;
    padding: 1px 6px;
    border: 1px solid #bbb;
    border-bottom-width: 2px;
    border-radius: 4px;
    background: #f7f7f7;
    font-family: inherit;
    font-size: 12px;
    white-space: nowrap;
`

export const KeysSeparator = styled.span`
    color: #888;
    font-size: 11px;
`

export const HelpHint = styled.span`
    margin-left: 12px;
    font-size: 12px;
    font-weight: normal;
    color: #888;
`
