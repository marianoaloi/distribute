import { useEffect, useMemo } from "react"
import { useDispatch } from "react-redux"
import { Media } from "../entity/Media"
import { DuplicateAlgorithm, GetMatchedFrames, selectMatchedFrames, useSelector } from "../lib/redux"
import { configurationsSelector, setHighlightMatchedFrames } from "../lib/redux/slices/configurations"

// The duplicates grid's frame highlight: when on, asks the main process which
// frames made each group on the page (compareImg/matchedFrames.ts) and gives
// frameCollageTile the matched positions per media - the others are dimmed.
// matchedFrames is null when off, and a media without an entry (imported from
// another folder, not in the index any more, reply still on its way) is not
// dimmed. Asked again for a new page, algorithm or set of groups.
export const useMatchedFramesHighlight = (algorithm: DuplicateAlgorithm, pagedGroups: Media[][], groupIds: string[][]) => {
    const dispatch = useDispatch<any>()
    const enabled = useSelector(configurationsSelector).highlightMatchedFrames
    const matchedFrames = useSelector(selectMatchedFrames)

    // Each group's full member list: a member the media type filter hides
    // (an image matching a video frame) still made the group.
    const fullGroupOf = useMemo(() => {
        const byId = new Map<string, string[]>()
        groupIds.forEach(ids => ids.forEach(id => byId.set(id, ids)))
        return byId
    }, [groupIds])
    const requestGroups = pagedGroups.map(group => fullGroupOf.get(group[0].id) ?? group.map(m => m.id))
    const requestKey = requestGroups.map(ids => ids.join(",")).join(";")

    // groupIds too: new groups clear the matched frames even when the page's
    // members did not change (a rescan with the same result).
    useEffect(() => {
        if (enabled && requestGroups.length > 0) dispatch(GetMatchedFrames(algorithm, requestGroups))
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [enabled, algorithm, requestKey, groupIds])

    return {
        enabled,
        toggle: () => dispatch(setHighlightMatchedFrames(!enabled)),
        matchedFrames: enabled ? matchedFrames : null,
    }
}
