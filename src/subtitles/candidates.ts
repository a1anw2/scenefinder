/** Decides which SubSource movie is ours, which subtitles to try first, and whether one fits. */
import type { Cue } from './parse.js';
import type { SubSourceMovie, SubSourceSubtitle } from './subsource.js';

export interface WantedMovie {
    title: string;
    year: number | null;
    tmdbId: string | null;
}

/** Case, accents and punctuation differ between file names and SubSource; compare without them. */
export function normalizeTitle(title: string): string {
    return title
        .normalize('NFKD')
        .replace(/\p{M}/gu, '')
        .toLowerCase()
        .replace(/&/g, 'and')
        .replace(/[^\p{L}\p{N}]/gu, '');
}

/**
 * The one search result that is this movie, or null when none or several fit. A TMDB id decides
 * when SubSource has it. Otherwise title and year must match; release years differ by one between
 * databases often enough that a single same-title movie one year off is accepted.
 */
export function pickMovie(
    results: SubSourceMovie[],
    wanted: WantedMovie,
): SubSourceMovie | null {
    const movies = results.filter((r) => r.type === 'movie');
    if (wanted.tmdbId) {
        const byId = movies.find((m) => String(m.tmdbId) === wanted.tmdbId);
        if (byId) {
            return byId;
        }
    }
    if (wanted.year == null) {
        return null;
    }
    const year = wanted.year;
    const title = normalizeTitle(wanted.title);
    const sameTitle = movies.filter(
        (m) =>
            (!wanted.tmdbId || m.tmdbId == null) &&
            [m.title, m.alternateTitle].some(
                (t) => t && normalizeTitle(t) === title,
            ),
    );
    for (const distance of [0, 1]) {
        const matches = sameTitle.filter(
            (m) => Math.abs((m.releaseYear ?? -10) - year) === distance,
        );
        if (matches.length > 0) {
            return matches.length === 1 ? matches[0] : null;
        }
    }
    return null;
}

/** Best first. foreignParts only lowers the rank: uploaders set it on complete subtitles too. */
export function rankSubtitles(
    subtitles: SubSourceSubtitle[],
    frameRate: number | null,
): SubSourceSubtitle[] {
    const score = (s: SubSourceSubtitle) => {
        const rate = Number(s.framerate);
        let points = 0;
        if (frameRate && rate > 0) {
            points += Math.abs(rate - frameRate) < 0.01 ? 40 : -40;
        }
        points -= s.foreignParts ? 60 : 0;
        points -= (s.files ?? 1) > 1 ? 50 : 0;
        points -= /machine|\bai\b/i.test(s.productionType ?? '') ? 50 : 0;
        points -= s.hearingImpaired ? 10 : 0;
        points -= (s.rating?.bad ?? 0) > (s.rating?.good ?? 0) ? 30 : 0;
        points += Math.min(10, Math.log10((s.downloads ?? 0) + 1) * 3);
        return points;
    };
    return [...subtitles].sort((a, b) => score(b) - score(a));
}

const MIN_CUES = 50;
/** Common in English and rare in the languages subtitles are most often mislabelled from. */
const ENGLISH = new Set(
    'the you and it is of that what this to have are not with your'.split(' '),
);

/** Why these cues cannot be this movie's English dialogue, or null when they look right. */
export function rejectionReason(
    cues: Cue[],
    durationSeconds: number | null,
): string | null {
    if (cues.length < MIN_CUES) {
        return `only ${cues.length} lines`;
    }
    const words = cues.flatMap(
        (c) => c.text.toLowerCase().match(/\p{L}+/gu) ?? [],
    );
    const english = words.filter((w) => ENGLISH.has(w)).length;
    if (english / Math.max(1, words.length) < 0.08) {
        return 'does not look like English';
    }
    if (durationSeconds != null) {
        const last = cues[cues.length - 1].startSeconds;
        if (last > durationSeconds) {
            return 'runs past the end of the movie';
        }
        if (last < durationSeconds * 0.6) {
            return 'stops well before the end of the movie';
        }
    }
    return null;
}
