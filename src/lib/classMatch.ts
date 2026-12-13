import type { ClassExpr, ClassFilter, ClassFilterGroup, ClassFilterTerm, ClassPresence } from "../entity/FilterMedia"

// The meaning of the class filter, free of React and redux: the local grids
// use it through components/classFilter.tsx and the main process uses it to
// pick a remote sample (remote/fetchPlanner.ts), so both always agree.

// The part of a media's detections the filter reads (MediaDetections has more).
export interface MediaClasses {
    classes: string[]
    classScores: Record<string, { min: number; max: number }>
}

// A .maloi group: its name and its parsed expression over class ids.
export interface ClassGroup { name: string; ast: ClassExpr }

// Evaluates a parsed .maloi expression; `has` says whether class id is present.
export function evalClassExpr(ast: ClassExpr, has: (id: number) => boolean): boolean {
    switch (ast.op) {
        case 'class': return has(ast.id)
        case 'not': return !evalClassExpr(ast.arg, has)
        case 'and': return ast.args.every(arg => evalClassExpr(arg, has))
        case 'or': return ast.args.some(arg => evalClassExpr(arg, has))
    }
}

function maxClassId(ast: ClassExpr): number {
    switch (ast.op) {
        case 'class': return ast.id
        case 'not': return maxClassId(ast.arg)
        default: return Math.max(-1, ...ast.args.map(maxClassId))
    }
}

// A group whose ids no longer fit the class list (e.g. classes were edited
// after the .maloi was picked) is stale: hidden from the Select and never
// matched, rather than evaluated against the wrong classes.
export function isStaleGroup(group: ClassGroup, classNames: string[]): boolean {
    return maxClassId(group.ast) >= classNames.length
}

// Group name -> matcher over a media's class names; undefined when the group
// is unknown or stale.
export type GroupResolver = (groupName: string) => ((classes: string[]) => boolean) | undefined

export function groupResolver(groups: ClassGroup[], classNames: string[]): GroupResolver {
    const byName = new Map(groups
        .filter(group => !isStaleGroup(group, classNames))
        .map(group => [group.name, group.ast] as const))
    return name => {
        const ast = byName.get(name)
        return ast && ((classes: string[]) => evalClassExpr(ast, id => classes.includes(classNames[id])))
    }
}

// Drops half-built terms (nothing picked yet) and any group left empty by
// that - a row mid-edit must never silently hide the whole grid. With a
// resolver, group terms it can't resolve (unknown/stale, e.g. persisted
// before another .maloi was picked) are dropped too, for the same reason.
export function normalizeClassFilter(filter: ClassFilter, resolve?: GroupResolver): ClassFilterGroup[] {
    const keep = (term: ClassFilterTerm) => term.group
        ? !resolve || resolve(term.group) !== undefined
        : term.className !== ''
    return filter
        .map(group => group.filter(keep))
        .filter(group => group.length > 0)
}

// Does the media have a detection of the term's class satisfying its score
// condition? No score: presence only. Score N >= 0: some detection >= N/100
// (max >= t); N < 0: some detection <= |N|/100 (min <= t). Media without the
// class never matches, whatever the score.
function termHolds(term: ClassFilterTerm, detection: MediaClasses | undefined): boolean {
    if (!detection?.classes.includes(term.className)) return false
    if (term.score === null || term.score === undefined) return true
    const range = detection.classScores?.[term.className]
    if (!range) return false
    const threshold = Math.abs(term.score) / 100
    return term.score >= 0 ? range.max >= threshold : range.min <= threshold
}

// A group term holds when its expression is true over the media's classes
// (none for media without detections, so "!(1)" holds). Score is ignored. No
// matcher (unknown/stale group, or no resolver) -> doesn't hold.
function groupTermHolds(term: ClassFilterTerm, detection: MediaClasses | undefined, resolve?: GroupResolver): boolean {
    const matcher = resolve?.(term.group ?? '')
    return matcher ? matcher(detection?.classes ?? []) : false
}

// `groups` must already be normalized. `detection` carries the union of
// classes (and per-class score range) across every item linked to the media
// (all 4 video/GIF frames, not just the thumbnail one - see
// detections.reduce.ts's MediaDetections). Media with no detections fails
// every positive term and satisfies every negated one; NOT inverts the whole
// term, score condition included (for a group term: the whole expression).
export function matchesClassFilter(detection: MediaClasses | undefined, groups: ClassFilterGroup[], resolve?: GroupResolver): boolean {
    if (groups.length === 0) return true
    const holds = (term: ClassFilterTerm) => term.group ? groupTermHolds(term, detection, resolve) : termHolds(term, detection)
    return groups.some(group => group.every(term => holds(term) !== term.negate))
}

// Has the media any detected class at all? Media never run through detection
// has no entry; one run with nothing found has an empty class list.
export function hasClass(detection: Pick<MediaClasses, "classes"> | undefined): boolean {
    return (detection?.classes.length ?? 0) > 0
}

// The "Has class / Without class" selector next to Reset. Takes the yes/no
// rather than the detection so duplicatesGrid can pass one for a whole group.
export function matchesClassPresence(withClass: boolean, presence: ClassPresence): boolean {
    return presence === '' || withClass === (presence === 'with')
}

const describeTerm = (term: ClassFilterTerm): string => {
    const score = term.group || term.score === null || term.score === undefined ? ''
        : term.score >= 0 ? ` >= ${term.score}%` : ` <= ${-term.score}%`
    return `${term.negate ? 'NOT ' : ''}${term.group ? `group ${term.group}` : term.className}${score}`
}

// A normalized filter in words, e.g. "(cat >= 50% AND NOT dog) OR group pets".
export function describeClassFilter(filter: ClassFilterGroup[]): string {
    return filter
        .map(group => group.map(describeTerm).join(' AND '))
        .map((text, i) => filter.length > 1 && filter[i].length > 1 ? `(${text})` : text)
        .join(' OR ')
}
