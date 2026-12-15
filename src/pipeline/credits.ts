/**
 * Credit-frame classification of vision-model replies. The prompt asks the model to start a
 * credit frame's reply with [CREDITS]; models also use the marker to answer the question in the
 * negative ("[CREDITS] is not applicable here; this is a scene. In a bright gallery..."), so a
 * bare prefix check would throw those scenes away. No config imports: unit-testable on its own.
 */

/** Canonical marker that starts every description classified as a credit frame. */
export const CREDITS_MARKER = '[CREDITS]';

/** A leading credits marker, including variants like "[CREDITS check: not credits]". */
const LEADING_MARKER = /^\s*\[\s*CREDITS\b([^\]]*)\]\s*/i;

/**
 * Phrases that mean "this is not a credit frame". Matched only against the marker's own text
 * and the first clause after it, never the scene description that follows.
 */
const NEGATION =
    /\bnot\s+applicable\b|\bn\/a\b|\bnot\s+(?:a\s+)?credits?\b|\bno\s+credits?\b|\bnot\s+a\s+credit\s+sequence\b|\bcheck\s+failed\b|\b(?:this\s+)?is\s+(?:a|an)\s+(?:movie\s+|film\s+)?scene\b|^[\s—–:;,.-]*no\b/i;

/** The first clause of `text`: up to the first sentence end or line break. */
function firstClause(text: string): { clause: string; rest: string } {
    const match = /^([^\n]*?[.!?])(?:\s+|$)|^([^\n]*)(?:\n+|$)/.exec(text);
    const clause = match?.[1] ?? match?.[2] ?? text;
    return { clause, rest: text.slice(match?.[0].length ?? text.length) };
}

/**
 * Normalize a reply's credits marker. A genuine credit reply comes back starting with exactly
 * CREDITS_MARKER. A reply that uses the marker only to say "not credits" comes back as the scene
 * description with the marker and that denial removed; it is '' when nothing is left (the caller
 * should treat that as a failed frame and retry it). Replies without a marker are returned as is.
 */
export function normalizeCreditsMarker(reply: string): string {
    const marker = LEADING_MARKER.exec(reply);
    if (!marker) {
        return reply.trim();
    }
    const markerText = marker[1];
    const afterMarker = reply.slice(marker[0].length);
    if (NEGATION.test(markerText)) {
        // "[CREDITS check: not credits] This is a scene. A woman..." — the denial may continue.
        const { clause, rest } = firstClause(afterMarker);
        return (NEGATION.test(clause) ? rest : afterMarker).trim();
    }
    const { clause, rest } = firstClause(afterMarker);
    if (NEGATION.test(clause)) {
        return rest.trim();
    }
    return `${CREDITS_MARKER} ${afterMarker.trim()}`.trim();
}

/** True when a (normalized) description marks a credit frame. */
export function isCreditsDescription(description: string): boolean {
    return description.startsWith(CREDITS_MARKER);
}
