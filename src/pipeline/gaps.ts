/** Frame offsets that no stored segment covers. No config imports: unit-testable on its own. */

export interface Segment {
    startSeconds: number;
    endSeconds: number;
}

/**
 * Offsets of the frames (0, interval, 2*interval, ...) before the end of the last segment that no
 * segment covers. Segments span [start, end). Frames from the last segment's end onward are
 * left out: a resumed run re-describes those anyway.
 */
export function uncoveredOffsets(
    segments: Segment[],
    interval: number,
): number[] {
    if (segments.length === 0 || interval <= 0) {
        return [];
    }
    const sorted = [...segments].sort(
        (a, b) => a.startSeconds - b.startSeconds,
    );
    const end = Math.max(...sorted.map((s) => s.endSeconds));
    const gaps: number[] = [];
    let i = 0;
    for (let offset = 0; offset < end; offset += interval) {
        while (i < sorted.length && sorted[i].endSeconds <= offset) {
            i++;
        }
        // Segments before i have ended; covered if one from i on has started and not ended.
        let covered = false;
        for (
            let j = i;
            j < sorted.length && sorted[j].startSeconds <= offset;
            j++
        ) {
            if (sorted[j].endSeconds > offset) {
                covered = true;
                break;
            }
        }
        if (!covered) {
            gaps.push(offset);
        }
    }
    return gaps;
}
