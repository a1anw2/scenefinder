/**
 * The subtitle pass over the library. The first run is the backfill; later runs pick up new and
 * changed movies and retry old misses. Subtitles on disk are indexed before any download.
 */
import fs from 'node:fs/promises';
import { config } from '../config/index.js';
import { findVideoFiles } from '../pipeline/ingest.js';
import { normalizeVideoPath } from '../pipeline/video-path.js';
import type { DialogueStore, SubtitleStatus } from './dialogue-store.js';
import {
    fetchSubtitles,
    findLocalSubtitles,
    INDEX_VERSION,
    recordStatus,
    savedSubtitlePath,
    storeSubtitles,
    type MovieFile,
} from './index-movie.js';
import { rejectionReason } from './candidates.js';
import { findSidecars, probeMedia, type MediaInfo } from './local-source.js';
import { parseSrt } from './parse.js';
import { SubSourceClient, SubSourceStopError } from './subsource.js';

const MAX_FAILURES_IN_A_ROW = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface PassProgress {
    running: boolean;
    stage: 'on-disk' | 'subsource' | null;
    done: number;
    total: number;
    currentVideo: string | null;
    indexed: number;
    notFound: number;
    failed: number;
    lastError: string | null;
}

export interface PassOptions {
    signal?: AbortSignal;
    /** Stop after this many movies have been looked at (skipped ones do not count). */
    limit?: number;
    /** Only movies whose key contains this, ignoring what was recorded for them before. */
    video?: string;
    client?: SubSourceClient | null;
}

const progress: PassProgress = {
    running: false,
    stage: null,
    done: 0,
    total: 0,
    currentVideo: null,
    indexed: 0,
    notFound: 0,
    failed: 0,
    lastError: null,
};

export function getSubtitleProgress(): PassProgress {
    return { ...progress };
}

const message = (error: unknown) =>
    error instanceof Error ? error.message : String(error);

/** What a movie needs, going by its recorded status and its file as it is now. */
export function nextStep(
    status: SubtitleStatus | undefined,
    file: { size: number; mtimeMs: number },
    now: number,
    retryDays: number,
): 'skip' | 'reindex' | 'sidecar-only' | 'find' {
    if (
        !status ||
        status.fileSize !== file.size ||
        Math.floor(status.fileMtimeMs / 1000) !==
            Math.floor(file.mtimeMs / 1000)
    ) {
        return 'find';
    }
    if (status.state === 'indexed') {
        return status.indexVersion === INDEX_VERSION ? 'skip' : 'reindex';
    }
    const age = now - Date.parse(status.checkedAt);
    // A subtitle file dropped next to a missed movie should not have to wait for the retry date.
    return age >= retryDays * DAY_MS ? 'find' : 'sidecar-only';
}

export interface PlannedMovie extends MovieFile {
    /** 'saved': re-chunk the saved file. 'find': look on disk, then on SubSource. */
    step: 'saved' | 'find';
    /** The movie was asked for by name: look again even if what it has still fits. */
    forced: boolean;
    /** What was recorded before, when it has dialogue. */
    previous?: SubtitleStatus;
}

/** Movies that need work, in library order (newest year first). */
export async function planPass(
    store: DialogueStore,
    libraryPath: string,
    video?: string,
): Promise<{ total: number; planned: PlannedMovie[] }> {
    const statuses = await store.listStatus();
    const files = await findVideoFiles(libraryPath);
    const planned: PlannedMovie[] = [];
    for (const videoPath of files) {
        const videoKey = normalizeVideoPath(videoPath);
        if (video && !videoKey.toLowerCase().includes(video.toLowerCase())) {
            continue;
        }
        let stat;
        try {
            stat = await fs.stat(videoPath);
        } catch {
            continue; // Removed since the scan, or unreadable: the next pass sees it again.
        }
        const status = statuses.get(videoKey);
        const step = nextStep(
            video ? undefined : status,
            stat,
            Date.now(),
            config.subtitles.retryDays,
        );
        if (
            step === 'skip' ||
            (step === 'sidecar-only' &&
                (await findSidecars(videoPath)).length === 0)
        ) {
            continue;
        }
        planned.push({
            videoPath,
            videoKey,
            size: stat.size,
            mtimeMs: stat.mtimeMs,
            step: step === 'reindex' ? 'saved' : 'find',
            forced: video != null,
            previous: status?.state === 'indexed' ? status : undefined,
        });
    }
    return { total: files.length, planned };
}

interface NeedsDownload {
    movie: PlannedMovie;
    media: MediaInfo;
}

/** Index what is on disk; returns the movies that need SubSource. */
async function indexOnDisk(
    store: DialogueStore,
    planned: PlannedMovie[],
    signal?: AbortSignal,
): Promise<NeedsDownload[]> {
    const missing: NeedsDownload[] = [];
    progress.stage = 'on-disk';
    for (const movie of planned) {
        signal?.throwIfAborted();
        progress.currentVideo = movie.videoKey;
        try {
            if (
                movie.step === 'saved' &&
                (await indexSaved(store, movie, null, signal))
            ) {
                progress.indexed++;
                progress.done++;
                continue;
            }
            const media = await probeMedia(movie.videoPath, signal);
            const found = await findLocalSubtitles(
                movie.videoPath,
                media,
                signal,
            );
            if (
                !found &&
                !movie.forced &&
                (await indexSaved(store, movie, media.durationSeconds, signal))
            ) {
                progress.indexed++;
                progress.done++;
                continue;
            }
            if (!found) {
                missing.push({ movie, media });
                continue;
            }
            const count = await storeSubtitles(store, movie, found, signal);
            console.log(
                `[subtitles] ${movie.videoKey}: ${count} passages (${found.source})`,
            );
            progress.indexed++;
        } catch (error) {
            signal?.throwIfAborted();
            recordFailure(movie.videoKey, error);
        }
        progress.done++;
    }
    return missing;
}

/**
 * Index a movie from the file saved for it earlier; false when there is none or it no longer fits.
 * Keeps downloads and hand-picked files when a movie file is only touched or remuxed.
 */
async function indexSaved(
    store: DialogueStore,
    movie: PlannedMovie,
    durationSeconds: number | null,
    signal?: AbortSignal,
): Promise<boolean> {
    if (!movie.previous) {
        return false;
    }
    let text: string;
    try {
        text = await fs.readFile(savedSubtitlePath(movie.videoKey), 'utf-8');
    } catch {
        return false;
    }
    const cues = parseSrt(text);
    if (rejectionReason(cues, durationSeconds)) {
        return false;
    }
    const { source, sync } = movie.previous;
    await storeSubtitles(store, movie, { cues, source, sync }, signal);
    return true;
}

function recordFailure(videoKey: string, error: unknown): void {
    progress.failed++;
    progress.lastError = `${videoKey}: ${message(error)}`;
    console.error(`[subtitles] ${progress.lastError}`);
}

/** Download for the rest. A movie whose lookup failed keeps no status, so the next pass retries. */
async function indexFromSubSource(
    store: DialogueStore,
    missing: NeedsDownload[],
    client: SubSourceClient,
    signal?: AbortSignal,
): Promise<void> {
    progress.stage = 'subsource';
    let failuresInARow = 0;
    for (const { movie, media } of missing) {
        signal?.throwIfAborted();
        progress.currentVideo = movie.videoKey;
        try {
            const result = await fetchSubtitles(movie.videoKey, media, client);
            if ('found' in result) {
                const n = await storeSubtitles(
                    store,
                    movie,
                    result.found,
                    signal,
                );
                console.log(
                    `[subtitles] ${movie.videoKey}: ${n} passages (subsource)`,
                );
                progress.indexed++;
            } else if (movie.forced && movie.previous) {
                console.log(
                    `[subtitles] ${movie.videoKey}: nothing better found (${result.reason}); kept what it has`,
                );
            } else {
                // The file may have changed since older dialogue was stored for it.
                await store.replaceDialogue(movie.videoKey, [], '');
                await recordStatus(store, movie, result.state, result.reason);
                console.log(
                    `[subtitles] ${movie.videoKey}: none (${result.reason})`,
                );
                progress.notFound++;
            }
            failuresInARow = 0;
        } catch (error) {
            signal?.throwIfAborted();
            recordFailure(movie.videoKey, error);
            if (error instanceof SubSourceStopError) {
                return;
            }
            if (++failuresInARow >= MAX_FAILURES_IN_A_ROW) {
                console.error(
                    '[subtitles] Too many failures in a row; stopping.',
                );
                return;
            }
        }
        progress.done++;
    }
}

/** Run one pass. Resolves when done, or early when `signal` aborts. */
export async function runSubtitlePass(
    store: DialogueStore,
    libraryPath: string,
    options: PassOptions = {},
): Promise<PassProgress> {
    const { signal } = options;
    Object.assign(progress, {
        running: true,
        stage: null,
        done: 0,
        total: 0,
        indexed: 0,
        notFound: 0,
        failed: 0,
        lastError: null,
    });
    try {
        const plan = await planPass(store, libraryPath, options.video);
        const planned = plan.planned.slice(0, options.limit ?? Infinity);
        progress.total = planned.length;
        console.log(
            `[subtitles] ${planned.length} of ${plan.total} movie(s) to check.`,
        );
        const missing = await indexOnDisk(store, planned, signal);
        const { apiKey } = config.subtitles.subsource;
        const client =
            options.client === undefined
                ? apiKey
                    ? new SubSourceClient(apiKey, { signal })
                    : null
                : options.client;
        if (client) {
            await indexFromSubSource(store, missing, client, signal);
        } else if (missing.length > 0) {
            console.warn(
                `[subtitles] ${missing.length} movie(s) have no subtitles on disk, and subtitles.subsource.apiKey is not set.`,
            );
        }
        if (progress.indexed > 0) {
            await store.optimize();
        }
    } catch (error) {
        if (!signal?.aborted) {
            throw error;
        }
        console.log('[subtitles] Stopped.');
    } finally {
        progress.running = false;
        progress.stage = null;
        progress.currentVideo = null;
    }
    return getSubtitleProgress();
}
