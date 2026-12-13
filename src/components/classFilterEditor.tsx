import { Button, Divider, IconButton, InputAdornment, ListSubheader, MenuItem, Select, Stack, TextField, ToggleButton } from "@mui/material"
import { Add, Clear, Delete } from "@mui/icons-material"
import { ClassFilter, ClassFilterTerm } from "../entity/FilterMedia"
import { ClassGroup, isStaleGroup } from "../lib/classMatch"

// Select values starting with this are group picks (prefix + group name),
// never class names.
const GROUP_PREFIX = '▸group:'

const blankTerm = (): ClassFilterTerm => ({ className: '', negate: false, score: null })

// Empty -> null (ignore score); anything that isn't an integer in -100..100
// is rejected (undefined) so the field keeps its previous value.
function parseScore(text: string): number | null | undefined {
    if (text.trim() === '') return null
    const n = Number(text)
    return Number.isInteger(n) && n >= -100 && n <= 100 ? n : undefined
}

interface Props {
    filter: ClassFilter
    onChange: (filter: ClassFilter) => void
    classNames: string[]
    groups: Array<ClassGroup & { expr: string }>
}

// The rows of a class filter (OR of AND groups), used by the grid's filter
// dialog and by the remote sample form. It holds no state: every edit is
// reported, and what an edit means (live, draft) is the caller's choice.
export const ClassFilterEditor = ({ filter, onChange, classNames, groups }: Props) => {
    // Always at least one row, so the class Select (which also lists the
    // groups) is reachable even when the filter is empty.
    const rows = filter.length > 0 ? filter : [[blankTerm()]]
    const validGroups = groups.filter(group => !isStaleGroup(group, classNames))
    const validGroupNames = new Set(validGroups.map(group => group.name))
    // A row naming a group that is unknown/stale right now (groups not loaded
    // yet, or another .maloi is active) gets a disabled placeholder option, so
    // the Select shows what the row holds instead of a blank, out-of-range value.
    const unavailableGroup = (term: ClassFilterTerm) => !!term.group && !validGroupNames.has(term.group)

    const updateTerm = (groupIndex: number, termIndex: number, update: (term: ClassFilterTerm) => ClassFilterTerm) =>
        onChange(rows.map((group, gi) => gi === groupIndex
            ? group.map((term, ti) => ti === termIndex ? update(term) : term)
            : group))

    const addGroup = () => onChange([...rows, [blankTerm()]])

    const addTerm = (groupIndex: number) =>
        onChange(rows.map((group, gi) => gi === groupIndex ? [...group, blankTerm()] : group))

    const setScore = (groupIndex: number, termIndex: number, text: string) => {
        const score = parseScore(text)
        if (score !== undefined) updateTerm(groupIndex, termIndex, term => ({ ...term, score }))
    }

    // Picking a group fills only this row (it becomes a group condition, score
    // dropped).
    const setClassName = (groupIndex: number, termIndex: number, picked: string) =>
        updateTerm(groupIndex, termIndex, term => picked.startsWith(GROUP_PREFIX)
            ? { ...term, className: '', group: picked.slice(GROUP_PREFIX.length), score: null }
            : { ...term, className: picked, group: undefined })

    const removeTerm = (groupIndex: number, termIndex: number) =>
        onChange(rows
            .map((group, gi) => gi === groupIndex ? group.filter((_, ti) => ti !== termIndex) : group)
            .filter(group => group.length > 0))

    const removeGroup = (groupIndex: number) => onChange(rows.filter((_, gi) => gi !== groupIndex))

    return (
        <>
            {rows.map((group, gi) => (
                <div key={gi}>
                    {gi > 0 && <Divider>OR</Divider>}
                    {group.map((term, ti) => (
                        <Stack key={ti} direction="row" spacing={1} alignItems="center" sx={{ my: 1 }}>
                            {ti > 0 && <span>AND</span>}
                            <ToggleButton
                                size="small"
                                value="not"
                                selected={term.negate}
                                onChange={() => updateTerm(gi, ti, t => ({ ...t, negate: !t.negate }))}
                            >
                                NOT
                            </ToggleButton>
                            <Select
                                size="small"
                                displayEmpty
                                value={term.group ? GROUP_PREFIX + term.group : term.className}
                                onChange={(e) => setClassName(gi, ti, e.target.value)}
                                sx={{ minWidth: 180 }}
                            >
                                <MenuItem value=""><em>Choose a class</em></MenuItem>
                                {classNames.map(n => <MenuItem key={n} value={n}>{n}</MenuItem>)}
                                {(validGroups.length > 0 || unavailableGroup(term)) && <ListSubheader>Groups</ListSubheader>}
                                {validGroups.map(g => <MenuItem key={g.name} value={GROUP_PREFIX + g.name} title={g.expr}>{'▸ ' + g.name}</MenuItem>)}
                                {unavailableGroup(term) &&
                                    <MenuItem value={GROUP_PREFIX + term.group} disabled
                                        title="This group isn't in the current .maloi (or its classes changed) - the condition is ignored">
                                        {'▸ ' + term.group + ' (unavailable)'}
                                    </MenuItem>}
                            </Select>
                            <TextField
                                size="small"
                                type="number"
                                label="Score %"
                                title={term.group
                                    ? "Score does not apply to a group."
                                    : "+N: some detection with score >= N%. -N: some detection with score <= N%. Empty: any score."}
                                disabled={!!term.group}
                                value={term.score ?? ''}
                                onChange={(e) => setScore(gi, ti, e.target.value)}
                                slotProps={{
                                    htmlInput: { min: -100, max: 100, step: 1 },
                                    input: {
                                        endAdornment: !term.group && term.score !== null && term.score !== undefined &&
                                            <InputAdornment position="end">
                                                <IconButton type="button" size="small" edge="end"
                                                    onClick={() => setScore(gi, ti, '')} title="Clear score (any score)">
                                                    <Clear fontSize="small" />
                                                </IconButton>
                                            </InputAdornment>
                                    }
                                }}
                                sx={{ width: 130 }}
                            />
                            <IconButton type="button" onClick={() => removeTerm(gi, ti)} title="Remove condition">
                                <Delete fontSize="small" />
                            </IconButton>
                        </Stack>
                    ))}
                    <Button type="button" size="small" startIcon={<Add />} onClick={() => addTerm(gi)}>
                        AND condition
                    </Button>
                    <Button type="button" size="small" color="error" startIcon={<Delete />} onClick={() => removeGroup(gi)}>
                        Remove group
                    </Button>
                </div>
            ))}
            <div>
                <Button type="button" startIcon={<Add />} onClick={addGroup}>OR group</Button>
            </div>
        </>
    )
}
