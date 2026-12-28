// Order of the members inside a duplicate group: the copy "Auto-select" keeps
// comes first, then the rest by the same preference.
// KEEP IN SYNC with duplicatesGrid.tsx's selectDuplicatesToRemove and
// reporting/survivor.ts (CRA cannot import modules outside src/).
export interface GroupMember {
    mime: string
    size: number
    hasAudio: boolean
    imported: boolean
}

// 0 video with sound, 1 other video, 2 gif, 3 anything else. Imported members
// (another library's files) are never kept, so they come after every own one.
export const keepRank = (m: GroupMember): number => {
    const kind = m.mime.includes('video') ? (m.hasAudio ? 0 : 1)
        : m.mime.includes('gif') ? 2
        : 3
    return m.imported ? kind + 4 : kind
}

// Same rank: biggest first. The sort is stable, so equal sizes keep their order.
export const sortLikeAutoSelect = <T extends GroupMember>(group: readonly T[]): T[] =>
    [...group].sort((a, b) => keepRank(a) - keepRank(b) || b.size - a.size)
