import styled from "@emotion/styled";

export const CollageWrap = styled.div<{ size: number }>((props: any) => `
    display: grid;
    grid-template-columns: 1fr 1fr;
    grid-template-rows: 1fr 1fr;
    gap: 1px;
    width: ${props.size}px;
    height: ${props.size}px;
    min-height: ${props.size / 1.3}px;
    overflow: hidden;
    background: #000;
    cursor: pointer;
`)

// dimmed: a frame that did not make the duplicate group, with the frame
// highlight on - 70% transparent, the matched frames stay opaque.
export const CollageFrame = styled.img<{ size: number, dimmed?: boolean }>((props: any) => `
    width: ${props.size/2}px;
    height: ${props.size/2}px;
    object-fit: cover;
    display: block;
    opacity: ${props.dimmed ? 0.3 : 1};
    transition: opacity 0.2s;
`)
