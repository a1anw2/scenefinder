/** Gets one movie's subtitles from disk or SubSource and stores them as searchable dialogue. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config/index.js';
import { generateEmbedding } from '../pipeline/embedding.js';
import { parseMovieContext } from '../pipeline/video-path.js';
import { pickMovie, rankSubtitles, rejectionReason } from './candidates.js';
import { chunkCues } from './chunk.js';
import type {
    DialogueStore,
    EmbeddedChunk,
    SubtitleSource,
    SubtitleState,
    SubtitleSync,
} from './dialogue-store.js';
import {
    extractTrack,
    findSidecars,
    probeMedia,
    type MediaInfo,
} from './local-source.js';
import { decodeSubtitle, parseSrt, toSrt, type Cue } from './parse.js';
import type { SubSourceClient } from './subsource.js';
import { readSrtFiles } from './zip.js';

/** Raise when parsing or chunking changes: movies are then re-indexed from their saved files. */
export const INDEX_VERSION = 1;
const MAX_DOWNLOADS_PER_MOVIE = 3;

export interface MovieFile {
    videoPath: string;
    videoKey: string;
    size: number;
    mtimeMs: number;
}

export interface FoundSubtitles {
    cues: Cue[];
    source: SubtitleSource;
    sync: SubtitleSync;
}

export type FetchResult =
    | { found: FoundSubtitles }
    | { state: Exclude<SubtitleState, 'indexed'>; reason: string };

/** Where a movie's subtitles are kept, so re-indexing never needs a second download. */
export function savedSubtitlePath(videoKey: string): string {
    const parsed = path.parse(videoKey);
    return path.resolve(config.subtitles.dir, parsed.dir, `${parsed.name}.srt`);
}

/** Subtitles already on disk, or null. Files beside the movie win: someone chose them. */
export async function findLocalSubtitles(
    videoPath: string,
    media: MediaInfo,
    signal?: AbortSignal,
): Promise<FoundSubtitles | null> {
    const fits = (cues: Cue[], label: string) => {
        const reason = rejectionReason(cues, media.durationSeconds);
        if (reason) {
            console.warn(`  Skipping ${label}: ${reason}`);
        }
        return !reason;
    };
    for (const file of await findSidecars(videoPath)) {
        const cues = parseSrt(decodeSubtitle(await fs.readFile(file)));
        if (fits(cues, path.basename(file))) {
            return { cues, source: 'sidecar', sync: 'unverified' };
        }
    }
    for (const track of media.tracks) {
        const srt = await extractTrack(videoPath, track, signal);
        const cues = parseSrt(decodeSubtitle(srt));
        if (fits(cues, `embedded track ${track.index}`)) {
            return { cues, source: 'embedded', sync: 'exact' };
        }
    }
    return null;
}

/** Look a movie up on SubSource and try its best subtitles until one fits. */
export async function fetchSubtitles(
    videoKey: string,
    media: MediaInfo,
    client: SubSourceClient,
): Promise<FetchResult> {
    const { title, year } = parseMovieContext(videoKey);
    const tmdbId = /\{tmdb-(\d+)\}/.exec(videoKey)?.[1] ?? null;
    const movie = pickMovie(await client.searchMovies(title), {
        title,
        year,
        tmdbId,
    });
    if (!movie) {
        return { state: 'not_found', reason: 'no clear match on SubSource' };
    }
    const listed = await client.listSubtitles(movie.movieId, 'english');
    if (listed.length === 0) {
        return {
            state: 'not_found',
            reason: 'no English subtitles on SubSource',
        };
    }
    const reasons: string[] = [];
    const ranked = rankSubtitles(listed, media.frameRate);
    for (const candidate of ranked.slice(0, MAX_DOWNLOADS_PER_MOVIE)) {
        const zip = await client.download(candidate.subtitleId);
        let files;
        try {
            files = readSrtFiles(zip);
        } catch (error) {
            reasons.push(
                error instanceof Error ? error.message : String(error),
            );
            continue;
        }
        if (files.length === 0) {
            reasons.push('no .srt in the download');
        }
        for (const file of files) {
            const cues = parseSrt(decodeSubtitle(file.bytes));
            const reason = rejectionReason(cues, media.durationSeconds);
            if (!reason) {
                return {
                    found: { cues, source: 'subsource', sync: 'unverified' },
                };
            }
            reasons.push(reason);
        }
    }
    return { state: 'rejected', reason: [...new Set(reasons)].join('; ') };
}

/** Save the subtitles, embed them, and replace the movie's dialogue and status. */
export async function storeSubtitles(
    store: DialogueStore,
    movie: MovieFile,
    found: FoundSubtitles,
    signal?: AbortSignal,
): Promise<number> {
    const saved = savedSubtitlePath(movie.videoKey);
    await fs.mkdir(path.dirname(saved), { recursive: true });
    await fs.writeFile(saved, toSrt(found.cues), 'utf-8');
    const chunks: EmbeddedChunk[] = [];
    for (const chunk of chunkCues(found.cues)) {
        signal?.throwIfAborted();
        chunks.push({
            ...chunk,
            embedding: await generateEmbedding(chunk.text, config),
        });
    }
    await store.replaceDialogue(movie.videoKey, chunks, found.sync);
    await recordStatus(store, movie, 'indexed', '', found);
    return chunks.length;
}

export async function recordStatus(
    store: DialogueStore,
    movie: MovieFile,
    state: SubtitleState,
    reason: string,
    found?: FoundSubtitles,
): Promise<void> {
    await store.setStatus({
        videoPath: movie.videoKey,
        fileSize: movie.size,
        fileMtimeMs: movie.mtimeMs,
        state,
        source: found?.source ?? '',
        sync: found?.sync ?? '',
        reason,
        checkedAt: new Date().toISOString(),
        indexVersion: INDEX_VERSION,
    });
}

/** Index a subtitle file the user picked by hand. Throws when it does not fit the movie. */
export async function importSubtitles(
    store: DialogueStore,
    movie: MovieFile,
    file: string,
): Promise<number> {
    const cues = parseSrt(decodeSubtitle(await fs.readFile(file)));
    const { durationSeconds } = await probeMedia(movie.videoPath);
    const reason = rejectionReason(cues, durationSeconds);
    if (reason) {
        throw new Error(`${file} does not fit this movie: ${reason}`);
    }
    return storeSubtitles(store, movie, {
        cues,
        source: 'manual',
        sync: 'unverified',
    });
}
