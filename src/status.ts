/**
 * /status reporting: merges the on-disk library scan, the LanceDB index, and (when hosted by
 * the daemon) live indexing state into one report. Disk/index data is cached briefly so that
 * page refreshes don't hammer ffprobe and the filesystem.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from './config/index.js';
import { LanceDBClient } from './pipeline/lancedb.js';
import {
    findVideoFiles,
    probeDurationSeconds,
    validCompletionMarker,
    type ExtractionStatus,
    type IngestActivity,
    type MovieProgress,
} from './pipeline/ingest.js';
import { normalizeVideoPath } from './pipeline/video-path.js';
import type { DialogueCounts } from './subtitles/dialogue-store.js';
import type { PassProgress } from './subtitles/pass.js';

export interface RuntimeStatus {
    /** True while an indexing pass (startup or nightly) is processing videos. */
    passRunning: boolean;
    /** Why the current/last pass started: 'startup' | 'nightly'. */
    reason?: string;
    /** The video being processed right now (null between movies). */
    currentVideo?: string | null;
    /** Position of currentVideo within the pass, e.g. 3 of 12. */
    currentIndex?: number;
    currentCount?: number;
    /** ISO timestamp of the last finished pass. */
    lastPassFinishedAt?: string;
    lastPassSummary?: string;
    /** ISO timestamp of the next scheduled nightly pass, when scheduling is enabled. */
    nextPassAt?: string;
    /** ISO timestamp the current/last pass started. */
    passStartedAt?: string;
    /** Movies the current/last pass has checked so far, by outcome. */
    passStats?: {
        alreadyIndexed: number;
        indexed: number;
        incomplete: number;
        failed: number;
    };
    /** The movie the vision model is describing, null when it is idle. */
    movie?: MovieProgress | null;
    /** Movies queued for the model, in order; the first is the one being described. */
    extractQueue?: ExtractionStatus[];
    /** How many movies ffmpeg may extract ahead of the model (ingest.extractAhead). */
    extractAhead?: number;
    /** Recent scenes, finished movies and errors, newest first. */
    activity?: IngestActivity;
}

export type VideoState = 'indexed' | 'partial' | 'not-started' | 'missing';

export interface VideoStatus {
    /** Stored `_movies/<year>/<name>` key. */
    videoPath: string;
    /** On disk at this absolute path (false only for 'missing'). */
    filePath: string;
    state: VideoState;
    scenes: number;
    /** Seconds indexed so far (end of last stored segment), null when no rows. */
    indexedThrough: number | null;
    /** ffprobe duration in seconds, null when unknown/missing. */
    durationSeconds: number | null;
}

export interface StatusReport {
    generatedAt: string;
    libraryPath: string;
    totals: {
        videos: number;
        indexed: number;
        partial: number;
        notStarted: number;
        missing: number;
        scenes: number;
        /** Failed frames waiting to be retried on the next pass. */
        failedFrames: number;
    };
    videos: VideoStatus[];
}

export interface StatusSnapshot extends StatusReport {
    /** Live daemon state, null when hosted standalone (npm run server). */
    runtime: RuntimeStatus | null;
    /** Dialogue index state, null when subtitles are disabled. */
    subtitles: (DialogueCounts & { progress: PassProgress }) | null;
}

/** Library directory the daemon/status scan walks: scheduler.libraryPath, else <media.root>/_movies. */
export function resolveLibraryPath(): string {
    if (config.scheduler.libraryPath) {
        return config.scheduler.libraryPath;
    }
    return config.media.root ? path.join(config.media.root, '_movies') : '';
}

export function formatDuration(seconds: number | null): string {
    if (seconds == null || !Number.isFinite(seconds)) {
        return '—';
    }
    const total = Math.floor(seconds);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    return h > 0
        ? `${h}h ${String(m).padStart(2, '0')}m`
        : `${m}m ${String(s).padStart(2, '0')}s`;
}

const CACHE_TTL_MS = 30_000;
let cache: { at: number; report: StatusReport } | null = null;
let inflight: Promise<StatusReport> | null = null;

/**
 * Current state of the library vs the index. Results are cached for 30 s; concurrent callers
 * share one in-flight computation. Once a report exists, a stale one is returned at once while
 * a fresh one is computed in the background, so only the very first request waits for the scan
 * (several seconds on a large library). The daemon overlays fresh runtime state at serve time.
 */
export async function computeStatusReport(
    db: LanceDBClient,
): Promise<StatusReport> {
    if (cache && Date.now() - cache.at < CACHE_TTL_MS) {
        return cache.report;
    }
    if (cache) {
        if (!inflight) {
            startRefresh(db).catch((err) =>
                console.error(
                    'Background status refresh failed:',
                    err instanceof Error ? err.message : String(err),
                ),
            );
        }
        return cache.report;
    }
    return inflight ?? startRefresh(db);
}

function startRefresh(db: LanceDBClient): Promise<StatusReport> {
    inflight = computeStatusReportUncached(db)
        .then((report) => {
            cache = { at: Date.now(), report };
            return report;
        })
        .finally(() => {
            inflight = null;
        });
    return inflight;
}

async function computeStatusReportUncached(
    db: LanceDBClient,
): Promise<StatusReport> {
    // The table handle is a per-process snapshot: pick up rows written by other processes
    // (a separate daemon, `npm run manage`) before comparing library against index.
    await db.refreshTable();
    await db.refreshStatusTable();
    const libraryPath = resolveLibraryPath();
    const tolerance = config.ingest.completionToleranceSeconds;

    const indexed = new Map(
        (await db.listVideos()).map((v) => [v.videoPath, v]),
    );
    const markers = await db.listCompletionMarkers();

    // On-disk scan (year-first ordering comes free from findVideoFiles).
    const diskFiles: string[] = libraryPath
        ? await findVideoFiles(libraryPath)
        : [];
    const diskKeys = new Set(diskFiles.map((f) => normalizeVideoPath(f)));

    const videos: VideoStatus[] = [];
    for (const file of diskFiles) {
        const key = normalizeVideoPath(file);
        const row = indexed.get(key);
        const scenes = row?.count ?? 0;
        const indexedThrough = row ? row.maxOffset : null;
        if (scenes === 0) {
            videos.push({
                videoPath: key,
                filePath: file,
                state: 'not-started',
                scenes: 0,
                indexedThrough: null,
                durationSeconds: null,
            });
            continue;
        }
        // A valid completion marker is authoritative: unlike the duration heuristic it is not
        // fooled by credits/tail holes, and it saves an ffprobe per finished movie per refresh.
        const marker = markers.get(key);
        let complete = false;
        if (marker) {
            try {
                const stat = await fs.stat(file);
                complete = validCompletionMarker(marker, {
                    size: stat.size,
                    mtimeMs: stat.mtimeMs,
                });
            } catch {
                complete = false;
            }
        }
        // Markers record the duration; older markers and movies without one need a probe.
        const duration =
            (complete ? marker?.durationSeconds : null) ??
            (await probeDurationSeconds(file));
        complete =
            complete ||
            (duration != null && indexedThrough != null
                ? indexedThrough >= duration - tolerance
                : false);
        videos.push({
            videoPath: key,
            filePath: file,
            state: complete ? 'indexed' : 'partial',
            scenes,
            indexedThrough,
            durationSeconds: duration,
        });
    }

    // Indexed rows whose file is no longer on disk (library pruned/renamed/moved).
    for (const [key, row] of indexed) {
        if (!diskKeys.has(key)) {
            videos.push({
                videoPath: key,
                filePath: '',
                state: 'missing',
                scenes: row.count,
                indexedThrough: row.maxOffset,
                durationSeconds: null,
            });
        }
    }

    const failedFrames = await db.countFailedFrames();

    // Same order the indexer walks the library (see findVideoFiles): newest year first, then by
    // name within a year; keys outside a `<year>` folder come last.
    const yearOf = (key: string): number => {
        const match = key.match(/^_movies\/(\d{4})\//);
        return match ? Number(match[1]) : -1;
    };
    videos.sort(
        (a, b) =>
            yearOf(b.videoPath) - yearOf(a.videoPath) ||
            a.videoPath.localeCompare(b.videoPath),
    );

    return {
        generatedAt: new Date().toISOString(),
        libraryPath,
        totals: {
            videos: videos.length,
            indexed: videos.filter((v) => v.state === 'indexed').length,
            partial: videos.filter((v) => v.state === 'partial').length,
            notStarted: videos.filter((v) => v.state === 'not-started').length,
            missing: videos.filter((v) => v.state === 'missing').length,
            scenes: videos.reduce((sum, v) => sum + v.scenes, 0),
            failedFrames,
        },
        videos,
    };
}
