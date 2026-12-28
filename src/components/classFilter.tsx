import { useEffect, useState } from "react"
import { useDispatch } from "react-redux"
import { IconButton, Dialog, DialogTitle, DialogContent, DialogContentText, DialogActions, Button, MenuItem, TextField } from "@mui/material"
import { FilterAlt, FilterAltOffOutlined, RestartAlt } from "@mui/icons-material"
import { LoadDetectionClasses, LoadDetections, selectDetectionClassNames, selectDetectionFocus, selectDetectionGroups, selectDetectionUnfocus, useSelector } from "../lib/redux"
import { configurationsSelector, setClassFilter, setClassPresence } from "../lib/redux/slices/configurations"
import { ClassFilterBar } from "./classFilter.styled"
import { ClassFilterEditor } from "./classFilterEditor"
import { ClassFilter as ClassFilterExpr, ClassPresence } from "../entity/FilterMedia"
import { groupResolver, normalizeClassFilter } from "../lib/classMatch"
import { MediaDetections } from "../lib/redux/slices/detections/detections.reduce"

// What the filter means lives in lib/classMatch.ts, shared with the main process.
export { evalClassExpr, groupResolver, hasClass, isStaleGroup, matchesClassFilter, matchesClassPresence, normalizeClassFilter } from "../lib/classMatch"
export type { GroupResolver } from "../lib/classMatch"

// Class resume of a set of items (a duplicates group, or the zoomed media):
// every class any item has, with how many of the items carry it. Items with
// no local detections (e.g. imported ones) contribute nothing. Sorted by
// count, then name.
export function classCounts(items: { id: string }[], detections: Record<string, MediaDetections>): Array<[string, number]> {
    const counts = new Map<string, number>()
    for (const item of items)
        for (const className of detections[item.id]?.classes ?? [])
            counts.set(className, (counts.get(className) ?? 0) + 1)
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
}

// The .maloi "focus" ids resolved to the class names detections carry; ids
// past the class list (stale after it was edited) are dropped.
export function useFocusClassNames(): Set<string> {
    const classNames = useSelector(selectDetectionClassNames)
    const focus = useSelector(selectDetectionFocus)
    return new Set(focus.map(id => classNames[id]).filter(Boolean))
}

// CSS class for a class resume line: the .maloi "focus" / "unfocus" ids,
// resolved to the names detections carry (focus wins if a name is in both).
export function useClassResumeMark(): (className: string) => "focus" | "unfocus" | undefined {
    const classNames = useSelector(selectDetectionClassNames)
    const toNames = (ids: number[]) => new Set(ids.map(id => classNames[id]).filter(Boolean))
    const focus = useFocusClassNames()
    const unfocus = toNames(useSelector(selectDetectionUnfocus))
    return className => focus.has(className) ? "focus" : unfocus.has(className) ? "unfocus" : undefined
}

export const ClassFilter = (() => {

    const dispatch = useDispatch<any>()
    const config = useSelector(configurationsSelector)
    const classNames = useSelector(selectDetectionClassNames)
    const detectionGroups = useSelector(selectDetectionGroups)
    const [open, setOpen] = useState(false)
    const [draft, setDraft] = useState<ClassFilterExpr>([])
    // The filter that was actually live (applied to the grid) at the moment
    // the dialog opened. "Try" below applies the draft live so it can be seen
    // against the grid without closing - Cancel has to put THIS back, not just
    // close the dialog, or a tried-but-uncommitted filter would silently stay
    // active.
    const [preTryFilter, setPreTryFilter] = useState<ClassFilterExpr>([])
    // Same for the Has/Without class selector, which always applies live.
    const [preTryPresence, setPreTryPresence] = useState<ClassPresence>('')
    const resolve = groupResolver(detectionGroups, classNames)
    const active = normalizeClassFilter(config.classFilter, resolve).length > 0 || config.classPresence !== ''

    // index.db is per-folder: both the class list the dropdown offers and the
    // persisted detections the filter matches against must be re-fetched every
    // time a folder finishes loading, not only on mount.
    useEffect(() => {
        if (!config.mediaLoading) {
            dispatch(LoadDetectionClasses())
            dispatch(LoadDetections())
        }
    }, [config.mediaLoading, dispatch])

    const openDialog = () => { setDraft(config.classFilter); setPreTryFilter(config.classFilter); setPreTryPresence(config.classPresence); setOpen(true) }
    // The stored (persisted) filter is normalized WITHOUT the resolver: a group
    // term that can't be resolved right now (groups not loaded yet, another
    // .maloi active) must survive Cancel/Try/Apply, not be deleted for good.
    // The grids normalize with the resolver on read, so it's ignored there.
    //
    // Discards whatever "Try" applied live and restores what was active
    // before the dialog opened - Cancel must undo Try's preview, not just
    // close the dialog on top of it.
    const closeDialog = () => { dispatch(setClassFilter(normalizeClassFilter(preTryFilter))); dispatch(setClassPresence(preTryPresence)); setOpen(false) }
    // Applies the draft to the grid immediately, same as Apply, but leaves
    // the dialog open so groups/terms can keep being edited against the
    // live result instead of round-tripping open/close/open to see it.
    const tryFilter = () => dispatch(setClassFilter(normalizeClassFilter(draft)))

    // Reset takes effect immediately and leaves the dialog open, so the user sees
    // the unfiltered grid and can start a new filter without reopening.
    const reset = () => { setDraft([]); dispatch(setClassFilter([])); dispatch(setClassPresence('')) }

    const onSubmit = (event: React.FormEvent<HTMLFormElement>) => {
        event.preventDefault()
        dispatch(setClassFilter(normalizeClassFilter(draft)))
        setOpen(false)
    }

    return (
        <>
            <ClassFilterBar>
                <IconButton
                    onClick={openDialog}
                    color={active ? "primary" : "default"}
                    title={active ? "Class filter active - click to edit" : "Filter by detected class"}
                >
                    {active ? <FilterAlt fontSize="medium" /> : <FilterAltOffOutlined fontSize="medium" />}
                </IconButton>
            </ClassFilterBar>

            <Dialog
                open={open}
                onClose={closeDialog}
                maxWidth="sm"
                fullWidth
                PaperProps={{
                    component: 'form',
                    onSubmit
                }}
            >
                <DialogTitle>Filter by detected class</DialogTitle>
                <DialogContent>
                    <DialogContentText>
                        Media matches if it satisfies ANY group. Inside a group, ALL conditions must hold.
                        Score % (-100..100) is optional: 90 means a detection with score of at least 90%, -50 means one with at most 50%.
                        A group (▸) is one condition: NOT inverts its whole expression, and Score % does not apply to it.
                    </DialogContentText>
                    {classNames.length === 0 &&
                        <DialogContentText>
                            No detection classes yet - set the class names and run detection first.
                        </DialogContentText>
                    }
                    <ClassFilterEditor filter={draft} onChange={setDraft} classNames={classNames} groups={detectionGroups} />
                </DialogContent>
                <DialogActions>
                    <Button type="button" startIcon={<RestartAlt />} onClick={reset}>Reset</Button>
                    <TextField
                        select
                        size="small"
                        label="Media"
                        title="Only media with at least one detected class, or only media with none. Applies right away."
                        value={config.classPresence}
                        onChange={(e) => dispatch(setClassPresence(e.target.value as ClassPresence))}
                        sx={{ minWidth: 160 }}
                    >
                        <MenuItem value=""><em>All</em></MenuItem>
                        <MenuItem value="with">Has class</MenuItem>
                        <MenuItem value="without">Without class</MenuItem>
                    </TextField>
                    <div style={{ flex: 1 }} />
                    <Button type="button" onClick={closeDialog}>Cancel</Button>
                    <Button type="button" onClick={tryFilter}>Try</Button>
                    <Button type="submit">Apply</Button>
                </DialogActions>
            </Dialog>
        </>
    )
})
