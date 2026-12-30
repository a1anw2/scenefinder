/** Groups consecutive subtitle cues into passages long enough to search by meaning. */
import type { Cue } from './parse.js';

const MAX_SECONDS = 20;
const MAX_WORDS = 60;
/** A silence this long usually means a new exchange, so a passage never spans it. */
const PAUSE_SECONDS = 4;

export interface DialogueChunk {
    text: string;
    startSeconds: number;
    endSeconds: number;
    cues: Cue[];
}

const wordCount = (text: string) => text.split(/\s+/).length;

function toChunk(cues: Cue[]): DialogueChunk {
    return {
        text: cues.map((c) => c.text).join(' '),
        startSeconds: cues[0].startSeconds,
        endSeconds: Math.max(...cues.map((c) => c.endSeconds)),
        cues,
    };
}

/**
 * Split cues into passages of up to MAX_SECONDS / MAX_WORDS. Unless a pause separates them, a
 * passage starts with the last cue of the one before, so a quote across the boundary is still
 * found whole.
 */
export function chunkCues(cues: Cue[]): DialogueChunk[] {
    const chunks: DialogueChunk[] = [];
    let open: Cue[] = [];
    let words = 0;
    for (const cue of cues) {
        const last = open.at(-1);
        const cueWords = wordCount(cue.text);
        if (last) {
            const paused = cue.startSeconds - last.endSeconds > PAUSE_SECONDS;
            const full =
                cue.endSeconds - open[0].startSeconds > MAX_SECONDS ||
                words + cueWords > MAX_WORDS;
            if (paused || full) {
                chunks.push(toChunk(open));
                // Carry nothing over from a one-cue passage: it would only repeat itself.
                open = !paused && open.length > 1 ? [last] : [];
                words = open.length > 0 ? wordCount(last.text) : 0;
            }
        }
        open.push(cue);
        words += cueWords;
    }
    if (open.length > 0) {
        chunks.push(toChunk(open));
    }
    return chunks;
}
