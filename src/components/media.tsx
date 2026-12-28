import React from "react"
import { Media } from "../entity/Media"
import { CheckBoxSelect, ImageMaloi, LastSeenStar, PreviewMedia, ThePhoto } from "./media.styled"
import { updateArrayItem, useDispatch, useSelector } from "../lib/redux"
import { configurationsSelector } from "../lib/redux/slices/configurations"
import { toMediaUrl } from "../lib/mediaUrl"

type TheMediaProps = {
    media: Media
    lastClickedEvent: any
    shiftSelect: any
    shiftControlSelect: any
    handleOpenPreview: any
    isLastSeen?: boolean
    isOpened?: boolean
}
// Plain key presses that jump the grid to a tile: "t" the last-seen (white
// star) tile, "y" the last-clicked one (image grid only). Shared by both grids
// so they agree on when the key must be left alone: typing in a field, a
// modifier chord, or an open dialog (the zoom modal is a MUI Modal).
export const isGridJumpKey = (ev: KeyboardEvent, key: string): boolean => {
    if (ev.key !== key || ev.ctrlKey || ev.altKey || ev.metaKey) return false
    const target = ev.target as HTMLElement | null
    if (target?.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return false
    return !document.querySelector('[role="dialog"], .MuiModal-root')
}
export const isScrollToLastSeenKey = (ev: KeyboardEvent): boolean => isGridJumpKey(ev, "t")

export const scrollToMedia = (id: string): boolean => {
    const el = document.getElementById(`media-${id}`)
    el?.scrollIntoView({ block: "center", behavior: "auto" })
    return !!el
}

export const MediaIMG: React.FC<TheMediaProps> = ({ media, lastClickedEvent,
    shiftSelect,
    shiftControlSelect
    , handleOpenPreview
    , isLastSeen
    , isOpened }) => {

    const dispatch = useDispatch();

    function changeCkecked(event: React.MouseEvent<HTMLImageElement, MouseEvent> | React.MouseEvent<HTMLInputElement, MouseEvent>): void {
        // media.checked = true
        const aux = { ...media }
        aux.checked = !media.checked

        if (event.shiftKey && event.ctrlKey)
            shiftControlSelect(aux)
        else if (event.shiftKey)
            shiftSelect(aux)
        else if (event.ctrlKey)
            openPreview()
        else {
            lastClickedEvent(aux)
            dispatch(updateArrayItem(aux))
        }

    }

    const mouseMoveOpen = (event: React.MouseEvent<HTMLDivElement, MouseEvent>) => {
        if (event.shiftKey && !event.ctrlKey)
            openPreview()
    }

    const openPreview = () => {
        handleOpenPreview(media)
    }
    const config = useSelector(configurationsSelector)
    return <ThePhoto id={`media-${media.id}`}>
        {/* <img src={media.media} /> */}
        <ImageMaloi 
                size={config.pxzoom} 
                draggable={false}
                width={config.pxzoom} 
                onMouseMove={mouseMoveOpen}
                onClick={(val) => changeCkecked(val)} 
                src={toMediaUrl(media.media)}  
                title={`${media.path}\n${prettifySizeF(media.size)} ${media.id} ${media.screenIndex}`}  ></ImageMaloi>
        <CheckBoxSelect readOnly onClick={(val) => changeCkecked(val)} checked={media.checked} type="checkbox"></CheckBoxSelect>
        <PreviewMedia onClick={openPreview} isGif={media.mime.includes('gif')} isVideo={media.mime.includes('video')} hasSound={media.hasAudio}>
            {media.mime.includes('gif') ? "G" : media.mime.includes('video') ? "V" : "F"}
        </PreviewMedia>
        {(isLastSeen || isOpened) && <LastSeenStar opened={!isLastSeen && isOpened}>★</LastSeenStar>}
    </ThePhoto>

}

export const prettifySizeF = (sizeFile: number): string => {
    if (sizeFile > 1099511627776) {
        return (sizeFile / 1099511627776).toFixed(2) + " TB";
    } else if (sizeFile > 1073741824) {
        return (sizeFile / 1073741824).toFixed(2) + " GB";
    } else if (sizeFile > 1048576) {
        return (sizeFile / 1048576).toFixed(2) + " MB";
    } else if (sizeFile > 1024) {
        return (sizeFile / 1024).toFixed(2) + " KB";
    } else if (sizeFile < 0) {
        return "-" + prettifySizeF(sizeFile * -1);
    }

    return (sizeFile).toFixed(2) + " BT";
}