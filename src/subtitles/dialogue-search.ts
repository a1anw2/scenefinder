/** Orders dialogue search hits and finds the exact line within a passage that was asked for. */
import type { Cue } from './parse.js';

export interface DialogueRow {
    id: string;
    text: string;
    video_path: string;
    start_seconds: number;
    end_seconds: number;
    cues_json: string;
    sync: string;
}

export interface DialogueHit {
    row: DialogueRow;
    /** True when the passage contains the query word for word. */
    exact: boolean;
}

/** Reciprocal rank fusion constant: the usual value, which keeps any one list from dominating. */
const RRF_K = 60;

export function words(text: string): string[] {
    return (
        text
            .normalize('NFKD')
            .replace(/[\p{M}'’]/gu, '')
            .toLowerCase()
            .match(/[\p{L}\p{N}]+/gu) ?? []
    );
}

const overlaps = (a: DialogueRow, b: DialogueRow) =>
    a.video_path === b.video_path &&
    a.start_seconds < b.end_seconds &&
    b.start_seconds < a.end_seconds;

/**
 * Exact quotes first, then keyword and meaning matches merged by rank. A passage overlapping a
 * better one from the same movie is dropped, since neighbours share a line.
 */
export function mergeHits(
    phrase: DialogueRow[],
    keyword: DialogueRow[],
    vector: DialogueRow[],
): DialogueHit[] {
    const scores = new Map<string, { row: DialogueRow; score: number }>();
    for (const list of [keyword, vector]) {
        list.forEach((row, rank) => {
            const entry = scores.get(row.id) ?? { row, score: 0 };
            entry.score += 1 / (RRF_K + rank + 1);
            scores.set(row.id, entry);
        });
    }
    const related = [...scores.values()]
        .sort((a, b) => b.score - a.score)
        .map((e) => ({ row: e.row, exact: false }));
    const kept: DialogueHit[] = [];
    for (const hit of [
        ...phrase.map((row) => ({ row, exact: true })),
        ...related,
    ]) {
        if (!kept.some((k) => overlaps(k.row, hit.row))) {
            kept.push(hit);
        }
    }
    return kept;
}

/** Index of the cue where the quote starts, or else the cue sharing the most words with it. */
export function bestCue(cues: Cue[], query: string): number {
    const wanted = words(query);
    const flat = cues.flatMap((cue, index) =>
        words(cue.text).map((word) => ({ word, index })),
    );
    if (wanted.length > 0) {
        for (let i = 0; i + wanted.length <= flat.length; i++) {
            if (wanted.every((w, j) => flat[i + j].word === w)) {
                return flat[i].index;
            }
        }
    }
    let best = 0;
    let bestShared = 0;
    cues.forEach((cue, index) => {
        const have = new Set(words(cue.text));
        const shared = new Set(wanted.filter((w) => have.has(w))).size;
        if (shared > bestShared) {
            best = index;
            bestShared = shared;
        }
    });
    return best;
}
