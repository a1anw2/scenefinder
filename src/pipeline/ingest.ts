/**
 * Ingestion pipeline shared by the indexing CLI (index.ts) and the manage CLI (manage.ts):
 * find videos, extract frames, describe them, embed them, and batch-write to LanceDB.
 *
 * One LanceDB row per scene segment, not per frame: a frame nearly identical to the previous
 * one (16x16 grayscale MAD below config.ingest.duplicateThreshold) extends the open segment
 * instead of getting its own row — no vision call, no extra embedding. A segment carries
 * start_seconds/end_seconds (its span in the movie) and offset_seconds (its start: the frame
 * the description was captured from, used for seeking and thumbnails).
 */
import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import { config } from '../config/index.js';
import { ImageProcessor, resizeFrame } from './image-processor.js';
import { lmStudioClient, isCreditsDescription } from './lm-studio.js';
import { LanceDBClient, type CompletionMarker } from './lancedb.js';
import { generateEmbedding } from './embedding.js';
import {
    normalizeVideoPath,
    parseMovieContext,
    type MovieContext,
} from './video-path.js';
import { formatTime } from '../utils/index.js';

const VIDEO_EXTENSIONS = ['.mp4', '.mov', '.mpv', '.avi', '.mkv', '.webm'];

const BLANK_FRAME_DESCRIPTION =
    'A completely black frame, likely a fade to black or blank screen.';

/** State carried across consecutive frames of one video for near-duplicate detection. */
interface FrameContext {
    signature: number[] | null;
    description: string | null;
    embedding: number[] | null;
}

/** A scene segment being accumulated: frames with the same description extend its end. */
interface OpenSegment {
    startSeconds: number;
    endSeconds: number;
    description: string;
    embedding: number[];
}

/** 16x16 grayscale signature of a frame, for cheap consecutive-frame comparison. */
async function frameSignature(imagePath: string): Promise<number[]> {
    const { data } = await sharp(imagePath)
        .resize(16, 16, { fit: 'fill' })
        .grayscale()
        .raw()
        .toBuffer({ resolveWithObject: true });
    return Array.from(data);
}

/** Mean absolute pixel difference between two signatures (0 = identical, scale 0-255). */
function meanAbsDiff(a: number[], b: number[]): number {
    let sum = 0;
    for (let i = 0; i < a.length; i++) {
        sum += Math.abs(a[i] - b[i]);
    }
    return sum / a.length;
}

export interface PendingScene {
    description: string;
    videoPath: string;
    startSeconds: number;
    endSeconds: number;
    embedding: number[];
}

let currentDb: LanceDBClient | null = null;
let currentBatch: PendingScene[] | null = null;
/**
 * The movie in progress and the frame offsets still to retry for it: frames recorded as failed
 * by an earlier run that this run has not reached yet, plus frames that failed in this run.
 * flushPending saves it when a run is interrupted, so those frames are retried next time instead
 * of being left behind the resume point for good.
 */
let currentFailures: { videoKey: string; offsets: Set<number> } | null = null;

/** Where the movie being indexed is in its run, for the /status page. */
export type IngestStage = 'checking' | 'extracting' | 'describing' | 'saving';

export interface MovieProgress {
    /** Stored `_movies/<year>/<name>` key. */
    videoPath: string;
    stage: IngestStage;
    /** ISO timestamps: when this movie started, and when the current stage started. */
    startedAt: string;
    stageStartedAt: string;
    /** ffprobe duration in seconds, null when unknown. */
    durationSeconds: number | null;
    /** Resume point when continuing an earlier run, else null. */
    resumeFromSeconds: number | null;
    /** While extracting: how far into the movie ffmpeg has got, in seconds. */
    extractedThroughSeconds: number | null;
    /** Frames this run will process (excludes frames covered by an earlier run). */
    framesTotal: number;
    framesDone: number;
    /** Per-frame outcomes so far in this run. */
    scenes: number;
    nearDuplicates: number;
    credits: number;
    failed: number;
}

export interface RecentScene {
    videoPath: string;
    offsetSeconds: number;
    description: string;
    at: string;
}

export type MovieOutcome =
    'already-indexed' | 'indexed' | 'incomplete' | 'no-frames' | 'error';

export interface RecentMovie {
    videoPath: string;
    outcome: MovieOutcome;
    scenes: number;
    failedFrames: number;
    elapsedSeconds: number;
    finishedAt: string;
}

export interface RecentError {
    videoPath: string;
    message: string;
    at: string;
}

export interface IngestActivity {
    recentScenes: RecentScene[];
    recentMovies: RecentMovie[];
    recentErrors: RecentError[];
}

const RECENT_LIMIT = 8;
let progress: MovieProgress | null = null;
const activity: IngestActivity = {
    recentScenes: [],
    recentMovies: [],
    recentErrors: [],
};

function pushRecent<T>(list: T[], item: T): void {
    list.unshift(item);
    if (list.length > RECENT_LIMIT) {
        list.length = RECENT_LIMIT;
    }
}

function recordError(videoKey: string, message: string): void {
    pushRecent(activity.recentErrors, {
        videoPath: videoKey,
        message,
        at: new Date().toISOString(),
    });
}

function setStage(stage: IngestStage): void {
    if (progress) {
        progress.stage = stage;
        progress.stageStartedAt = new Date().toISOString();
    }
}

/** Snapshot of the movie being indexed in this process, or null between movies. */
export function getIngestProgress(): MovieProgress | null {
    return progress ? { ...progress } : null;
}

/** Recent scenes, finished movies and errors from this process, newest first. */
export function getIngestActivity(): IngestActivity {
    return {
        recentScenes: [...activity.recentScenes],
        recentMovies: [...activity.recentMovies],
        recentErrors: [...activity.recentErrors],
    };
}
let wroteAnyScenes = false;

async function safeFlush(
    db: LanceDBClient,
    batch: PendingScene[],
): Promise<boolean> {
    if (batch.length === 0) {
        return false;
    }
    try {
        await db.upsertScenes(batch);
        wroteAnyScenes = true;
        batch.length = 0;
        return true;
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(
            `  ${path.basename(batch[0].videoPath)} — failed to write batch of ${batch.length} scene(s) — dropping and continuing.`,
            message,
        );
        recordError(
            batch[0].videoPath,
            `Failed to write ${batch.length} scene(s): ${message}`,
        );
        batch.length = 0;
        return false;
    }
}

/**
 * Flush any scenes described but not yet written, and save the movie's frames still to retry
 * (e.g. from a signal handler).
 */
export async function flushPending() {
    if (currentDb && currentBatch && currentBatch.length > 0) {
        await safeFlush(currentDb, currentBatch);
    }
    if (currentDb && currentFailures) {
        const { videoKey, offsets } = currentFailures;
        currentFailures = null;
        try {
            await currentDb.recordFailedFrames(videoKey, Array.from(offsets));
        } catch (error) {
            console.error(
                `  Failed to record failed frames for ${path.basename(videoKey)} on shutdown:`,
                error instanceof Error ? error.message : String(error),
            );
        }
    }
}

/** True if any scenes were written during this process's lifetime. */
export function hasWrittenScenes(): boolean {
    return wroteAnyScenes;
}

export async function findVideoFiles(target: string): Promise<string[]> {
    const stat = await fs.stat(target);
    if (stat.isFile()) {
        const ext = path.extname(target).toLowerCase();
        if (VIDEO_EXTENSIONS.includes(ext)) {
            return [path.resolve(target)];
        }
        console.warn(`Skipping non-video file: ${target}`);
        return [];
    }
    if (stat.isDirectory()) {
        const videos: string[] = [];
        const entries = await fs.readdir(target, { withFileTypes: true });
        // Library folders are arranged by year (_movies/<year>/<name>): walk newest year first so
        // recently added movies get indexed soonest, then older years. Re-runs skip videos that are
        // already fully indexed, so this order also fills gaps latest-first.
        const isYearDir = (entry: { isDirectory(): boolean; name: string }) =>
            entry.isDirectory() && /^\d{4}$/.test(entry.name);
        const yearDirs = entries
            .filter(isYearDir)
            .sort((a, b) => b.name.localeCompare(a.name));
        const otherDirs = entries
            .filter(
                (entry) => entry.isDirectory() && !/^\d{4}$/.test(entry.name),
            )
            .sort((a, b) => a.name.localeCompare(b.name));
        const files = entries
            .filter(
                (entry) =>
                    entry.isFile() &&
                    VIDEO_EXTENSIONS.includes(
                        path.extname(entry.name).toLowerCase(),
                    ),
            )
            .sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of [...yearDirs, ...otherDirs]) {
            videos.push(
                ...(await findVideoFiles(path.join(target, entry.name))),
            );
        }
        for (const entry of files) {
            videos.push(path.join(target, entry.name));
        }
        return videos;
    }
    console.warn(`Skipping non-file/non-directory: ${target}`);
    return [];
}

/**
 * Extract one frame every captureInterval seconds into outputDir. With startSeconds > 0 ffmpeg
 * seeks there first (it must be a multiple of captureInterval) and numbers the files so that
 * frame_N still sits at (N - 1) * captureInterval in the movie: a resumed run then only decodes
 * the part of the movie it still needs. onProgress receives how far into the movie ffmpeg has
 * got, in seconds.
 */
export async function extractFrames(
    videoPath: string,
    outputDir: string,
    startSeconds = 0,
    onProgress?: (seconds: number) => void,
): Promise<string[]> {
    await fs.mkdir(outputDir, { recursive: true });
    // Clear stale frames left by a crashed/interrupted run before extracting: otherwise files
    // from a previous (possibly longer) movie would be picked up by the readdir below and
    // processed with this movie's timestamps. Also reclaims the leftover disk space.
    for (const entry of await fs.readdir(outputDir)) {
        if (/^frame_\d+(_resized)?\.jpg$/.test(entry)) {
            try {
                await fs.unlink(path.join(outputDir, entry));
            } catch {
                // File may have vanished; nothing to clean.
            }
        }
    }
    const interval = config.ffmpeg.captureInterval;
    const seekArgs = startSeconds > 0 ? ['-ss', String(startSeconds)] : [];
    const numberArgs =
        startSeconds > 0
            ? ['-start_number', String(Math.round(startSeconds / interval) + 1)]
            : [];
    const ffmpeg = spawn(config.ffmpeg.path, [
        ...seekArgs,
        '-i',
        videoPath,
        '-vf',
        `fps=1/${interval}`,
        ...numberArgs,
        path.join(outputDir, `frame_%04d.jpg`),
    ]);
    // Keep only the tail of stderr: ffmpeg writes a progress line every half second, which adds
    // up over a two-hour movie. The tail holds the error message if it fails.
    let stderr = '';
    ffmpeg.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        stderr = (stderr + text).slice(-4000);
        if (onProgress) {
            const times = [
                ...text.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g),
            ];
            const last = times.at(-1);
            if (last) {
                onProgress(
                    startSeconds +
                        Number(last[1]) * 3600 +
                        Number(last[2]) * 60 +
                        Number(last[3]),
                );
            }
        }
    });
    await new Promise<void>((res, rej) => {
        ffmpeg.on('close', (code) => {
            if (code !== 0) {
                rej(
                    new Error(
                        `ffmpeg exited with code ${code}: ${stderr.trim()}`,
                    ),
                );
            } else {
                res();
            }
        });
        ffmpeg.on('error', rej);
    });
    const entries = await fs.readdir(outputDir, { withFileTypes: true });
    return entries
        .filter((e) => e.isFile() && /^frame_\d+\.jpg$/.test(e.name))
        .map((e) => e.name);
}

async function cleanupFrame(inputPath: string, resizedPath: string) {
    try {
        await fs.unlink(inputPath);
    } catch {
        console.warn(`  Failed to delete ${inputPath}`);
    }
    try {
        await fs.unlink(resizedPath);
    } catch {
        // resized file may not exist
    }
}

async function describeFrame(
    processor: ImageProcessor,
    resizedPath: string,
    offsetSeconds: number,
    movieContext?: MovieContext,
): Promise<string> {
    if (await processor.isNearBlackFrame(resizedPath)) {
        return BLANK_FRAME_DESCRIPTION;
    }
    const base64 = await processor.imageToBase64(resizedPath);
    return lmStudioClient.describeScene(base64, offsetSeconds, movieContext);
}

function parseFrameNumber(file: string): number {
    const match = file.match(/^frame_(\d+)\.jpg$/);
    if (!match) {
        throw new Error(`Unexpected frame filename: ${file}`);
    }
    return parseInt(match[1], 10);
}

/**
 * Position of an extracted frame in the movie, in seconds. ffmpeg's fps filter emits its first
 * frame at 0 s, so frame_0001 sits at 0, not at one captureInterval: using the raw frame number
 * would shift every stored time (scene starts, resume points, /image seeks) one interval late.
 */
function frameOffsetSeconds(file: string): number {
    return (parseFrameNumber(file) - 1) * config.ffmpeg.captureInterval;
}

/** What one frame contributed to the segment being built. */
type FrameOutcome =
    | { kind: 'nearDuplicate'; offsetSeconds: number }
    | {
          kind: 'newDescription';
          offsetSeconds: number;
          description: string;
          embedding: number[];
      }
    | { kind: 'skipped' }
    | { kind: 'error'; offsetSeconds: number };

async function processFrame(
    file: string,
    index: number,
    total: number,
    videoKey: string,
    outputDir: string,
    processor: ImageProcessor,
    context: FrameContext,
    movieContext?: MovieContext,
): Promise<FrameOutcome> {
    const inputPath = path.join(outputDir, file);
    const resizedPath = inputPath.replace('.jpg', '_resized.jpg');
    const offsetSeconds = frameOffsetSeconds(file);
    try {
        await resizeFrame(inputPath, resizedPath);
        const signature = await frameSignature(resizedPath);
        const prevDescription = context.description;
        const nearDuplicate =
            context.signature != null &&
            prevDescription != null &&
            meanAbsDiff(signature, context.signature) <
                config.ingest.duplicateThreshold;
        // Context fields are committed only on outcomes that actually succeeded. Updating them
        // eagerly would pair a frame whose describe/embed call failed with an older frame's
        // description on the next iteration.
        if (nearDuplicate && prevDescription != null) {
            context.signature = signature;
            // Static scene: reuse the previous description instead of another vision call.
            if (isCreditsDescription(prevDescription)) {
                console.log(
                    `  ${path.basename(videoKey)} — ${file}: ${index + 1} of ${total} — credit sequence (skipped, near-duplicate).`,
                );
                return { kind: 'skipped' };
            }
            console.log(
                `  ${path.basename(videoKey)} — ${file}: ${index + 1} of ${total} — near-duplicate frame, extending scene from ${formatTime(offsetSeconds)}.`,
            );
            return { kind: 'nearDuplicate', offsetSeconds };
        }
        // processVideo filters out frames already indexed in a previous run, so everything
        // reaching this point is new.
        const desc = await describeFrame(
            processor,
            resizedPath,
            offsetSeconds,
            movieContext,
        );
        if (isCreditsDescription(desc)) {
            context.signature = signature;
            context.description = desc;
            console.log(
                `  ${path.basename(videoKey)} — ${file}: ${index + 1} of ${total} — credit sequence (skipped). ${desc.slice(0, 80)}`,
            );
            return { kind: 'skipped' };
        }
        const embedding = await generateEmbedding(desc, config);
        context.signature = signature;
        context.description = desc;
        context.embedding = embedding;
        console.log(
            `  ${path.basename(videoKey)} — ${file}: ${index + 1} of ${total} — new scene at ${formatTime(offsetSeconds)}. ${desc.slice(0, 80)}`,
        );
        return {
            kind: 'newDescription',
            offsetSeconds,
            description: desc,
            embedding,
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(
            `  ${path.basename(videoKey)} — ${file}: ${index + 1} of ${total} failed — skipping.`,
            message,
        );
        recordError(
            videoKey,
            `Frame at ${formatTime(offsetSeconds)} failed: ${message}`,
        );
        return { kind: 'error', offsetSeconds };
    } finally {
        await cleanupFrame(inputPath, resizedPath);
    }
}

/**
 * ffprobe usually sits next to ffmpeg in the same install. A bare 'ffmpeg' (resolved via PATH)
 * must map to bare 'ffprobe' as well: path.join(dirname('ffmpeg'), 'ffprobe') yields './ffprobe',
 * which is never found unless the current directory happens to contain it.
 */
function resolveFfprobePath(): string {
    const dir = path.dirname(config.ffmpeg.path);
    if (dir === '.' || dir === '') {
        return 'ffprobe';
    }
    return path.join(dir, 'ffprobe');
}

/** Duration of a video file in seconds via ffprobe, or null when it cannot be determined. */
export async function probeDurationSeconds(
    videoPath: string,
): Promise<number | null> {
    const ffprobe = resolveFfprobePath();
    const proc = spawn(ffprobe, [
        '-v',
        'error',
        '-show_entries',
        'format=duration',
        '-of',
        'default=noprint_wrappers=1:nokey=1',
        videoPath,
    ]);
    let stdout = '';
    proc.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
    });
    const code = await new Promise<number | null>((res) => {
        proc.on('close', res);
        // A spawn failure (missing/unexecutable binary) fires 'error' and may never fire
        // 'close' — resolve with null instead of hanging forever.
        proc.on('error', () => res(null));
    });
    if (code !== 0) {
        return null;
    }
    const duration = parseFloat(stdout.trim());
    return Number.isFinite(duration) && duration > 0 ? duration : null;
}

/**
 * Whether a completion marker still describes the file on disk: same size and mtime (compared
 * at whole-second resolution, since sub-second mtime varies across mounts). Any edit changes
 * one of them, invalidating the marker and re-queueing the video for ingestion.
 */
export function validCompletionMarker(
    marker: CompletionMarker,
    fileStat: { size: number; mtimeMs: number },
): boolean {
    return (
        marker.fileSize === fileStat.size &&
        Math.floor(marker.fileMtimeMs) === Math.floor(fileStat.mtimeMs)
    );
}

/**
 * Index one video: extract frames, describe, embed, batch-write.
 *
 * Resume-aware: a completion marker in LanceDB records videos that finished cleanly, so nightly
 * passes skip them without re-extracting (and re-sending credits frames to the vision model).
 * Videos without a valid marker resume from the first frame past the end of the last stored
 * segment — except frames recorded as failed in an earlier run (e.g. an LM Studio outage
 * mid-movie), which are retried so no gap stays permanent. Callers wanting a forced full
 * re-ingest pass force=true (see manage.ts reindex).
 */
export async function processVideo(
    videoPath: string,
    db: LanceDBClient,
    processor: ImageProcessor,
    force = false,
): Promise<MovieOutcome> {
    const videoKey = normalizeVideoPath(videoPath);
    const started = Date.now();
    const now = new Date(started).toISOString();
    progress = {
        videoPath: videoKey,
        stage: 'checking',
        startedAt: now,
        stageStartedAt: now,
        durationSeconds: null,
        resumeFromSeconds: null,
        extractedThroughSeconds: null,
        framesTotal: 0,
        framesDone: 0,
        scenes: 0,
        nearDuplicates: 0,
        credits: 0,
        failed: 0,
    };
    let outcome: MovieOutcome = 'error';
    try {
        outcome = await processVideoRun(
            videoPath,
            videoKey,
            db,
            processor,
            force,
        );
        return outcome;
    } catch (error) {
        recordError(
            videoKey,
            error instanceof Error ? error.message : String(error),
        );
        throw error;
    } finally {
        // Movies skipped as already indexed would flood the list on every pass; keep the rest.
        if (outcome !== 'already-indexed') {
            pushRecent(activity.recentMovies, {
                videoPath: videoKey,
                outcome,
                scenes: progress?.scenes ?? 0,
                failedFrames: progress?.failed ?? 0,
                elapsedSeconds: Math.round((Date.now() - started) / 1000),
                finishedAt: new Date().toISOString(),
            });
        }
        progress = null;
    }
}

async function processVideoRun(
    videoPath: string,
    videoKey: string,
    db: LanceDBClient,
    processor: ImageProcessor,
    force: boolean,
): Promise<MovieOutcome> {
    console.log(`\nProcessing: ${videoPath}`);

    let fileStat: { size: number; mtimeMs: number };
    try {
        const stat = await fs.stat(videoPath);
        fileStat = { size: stat.size, mtimeMs: stat.mtimeMs };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`  Cannot stat ${videoPath} — skipping:`, message);
        recordError(videoKey, `Cannot read file: ${message}`);
        return 'error';
    }

    let resumeAfterOffset = -1;
    // Offsets of frames that failed in an earlier run (e.g. an LM Studio outage mid-movie). They
    // sit inside the already-indexed range, so the resume filter would skip them forever and the
    // hole would become permanent. Loaded here so both the "already complete" shortcuts and the
    // resume filter can account for them.
    const retryOffsets = new Set<number>();
    let durationSeconds: number | null = null;
    if (!force) {
        const marker = await db.getCompletionMarker(videoKey);
        if (marker && validCompletionMarker(marker, fileStat)) {
            console.log(
                `  Already fully indexed (completion marker from ${marker.markedAt}) — skipping.`,
            );
            return 'already-indexed';
        }
        durationSeconds = await probeDurationSeconds(videoPath);
        for (const offset of await db.getFailedFrameOffsets(videoKey)) {
            retryOffsets.add(offset);
        }
        if (retryOffsets.size > 0) {
            console.log(
                `  Retrying ${retryOffsets.size} previously failed frame(s).`,
            );
        }
        const stored = await db.getVideoProgress(videoKey);
        if (stored) {
            const duration = durationSeconds;
            if (
                duration != null &&
                retryOffsets.size === 0 &&
                stored.maxOffset >=
                    duration - config.ingest.completionToleranceSeconds
            ) {
                console.log(
                    `  Already fully indexed (${stored.count} scene(s) through ${formatTime(stored.maxOffset)} of ${formatTime(Math.floor(duration))}) — skipping.`,
                );
                return 'already-indexed';
            }
            resumeAfterOffset = stored.maxOffset;
            if (progress) {
                progress.resumeFromSeconds = stored.maxOffset;
            }
            console.log(
                `  ${stored.count} scene(s) already indexed through ${formatTime(stored.maxOffset)}${duration != null ? ` of ${formatTime(Math.floor(duration))}` : ''} — resuming.`,
            );
            if (duration == null) {
                console.warn(
                    `  Could not probe duration — completion cannot be confirmed; frames before ${formatTime(stored.maxOffset)} will be skipped.`,
                );
            }
        }
    }

    if (force) {
        durationSeconds = await probeDurationSeconds(videoPath);
    }
    if (progress) {
        progress.durationSeconds = durationSeconds;
    }

    const outputDir = config.ffmpeg.outputDir;
    const interval = config.ffmpeg.captureInterval;
    // On a resume, decode only from the resume point (rounded down to a frame boundary). Frames
    // to retry from an earlier run can sit anywhere before it, so then extract the whole movie.
    const startSeconds =
        resumeAfterOffset > 0 && retryOffsets.size === 0
            ? Math.floor(resumeAfterOffset / interval) * interval
            : 0;
    if (startSeconds > 0) {
        console.log(`  Extracting frames from ${formatTime(startSeconds)}.`);
    }
    setStage('extracting');
    const files = await extractFrames(
        videoPath,
        outputDir,
        startSeconds,
        (seconds) => {
            if (progress) {
                progress.extractedThroughSeconds = seconds;
            }
        },
    );
    if (files.length === 0) {
        console.warn(`  No frames extracted from ${videoPath}`);
        return 'no-frames';
    }
    const batch: PendingScene[] = [];
    let wroteThisMovie = false;
    // Failures during the run gate the completion marker: a movie whose frames all failed (e.g.
    // LM Studio down for the whole movie) or whose batch writes were dropped must stay "partial"
    // so the next pass retries it instead of trusting a marker written over an empty/lossy run.
    let errorFrames = 0;
    let flushFailures = 0;
    const failedFrameOffsets: number[] = [];
    const context: FrameContext = {
        signature: null,
        description: null,
        embedding: null,
    };
    const movieContext = parseMovieContext(videoKey);
    let openSegment: OpenSegment | null = null;
    const closeSegment = (): PendingScene | null => {
        if (!openSegment) {
            return null;
        }
        const scene: PendingScene = { videoPath: videoKey, ...openSegment };
        openSegment = null;
        return scene;
    };
    currentDb = db;
    currentBatch = batch;
    currentFailures = { videoKey, offsets: new Set(retryOffsets) };
    // Frames stored by an earlier run (segments span [start, end)), except ones to retry.
    const coveredByEarlierRun = (file: string): boolean =>
        resumeAfterOffset >= 0 &&
        frameOffsetSeconds(file) < resumeAfterOffset &&
        !retryOffsets.has(frameOffsetSeconds(file));
    if (progress) {
        progress.framesTotal = files.filter(
            (file) => !coveredByEarlierRun(file),
        ).length;
    }
    setStage('describing');
    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        if (coveredByEarlierRun(file)) {
            // Covered by a segment stored by an earlier run (segments span [start, end)):
            // drop the freshly extracted copy and move on. Frames recorded as failed in an
            // earlier run are the exception — they are retried, not skipped.
            // A skipped frame breaks continuity: close any open segment and forget the previous
            // frame, so a retried frame's segment cannot be extended across the skipped range
            // (overlapping stored segments) by a later frame that merely looks similar.
            const closed = closeSegment();
            if (closed) {
                batch.push(closed);
            }
            context.signature = null;
            context.description = null;
            context.embedding = null;
            await cleanupFrame(
                path.join(outputDir, file),
                path.join(outputDir, file.replace('.jpg', '_resized.jpg')),
            );
            continue;
        }
        const outcome = await processFrame(
            file,
            i,
            files.length,
            videoKey,
            outputDir,
            processor,
            context,
            movieContext,
        );
        currentFailures.offsets.delete(frameOffsetSeconds(file));
        if (progress) {
            progress.framesDone++;
            if (outcome.kind === 'newDescription') {
                progress.scenes++;
            } else if (outcome.kind === 'nearDuplicate') {
                progress.nearDuplicates++;
            } else if (outcome.kind === 'skipped') {
                progress.credits++;
            } else {
                progress.failed++;
            }
        }
        if (outcome.kind === 'newDescription') {
            pushRecent(activity.recentScenes, {
                videoPath: videoKey,
                offsetSeconds: outcome.offsetSeconds,
                description: outcome.description,
                at: new Date().toISOString(),
            });
        }
        if (outcome.kind === 'error') {
            errorFrames++;
            failedFrameOffsets.push(outcome.offsetSeconds);
            currentFailures.offsets.add(outcome.offsetSeconds);
        }
        if (outcome.kind === 'newDescription') {
            const closed = closeSegment();
            if (closed) {
                batch.push(closed);
            }
            openSegment = {
                startSeconds: outcome.offsetSeconds,
                endSeconds:
                    outcome.offsetSeconds + config.ffmpeg.captureInterval,
                description: outcome.description,
                embedding: outcome.embedding,
            };
        } else if (outcome.kind === 'nearDuplicate') {
            if (openSegment) {
                openSegment.endSeconds =
                    outcome.offsetSeconds + config.ffmpeg.captureInterval;
            } else if (
                context.description != null &&
                context.embedding != null &&
                !isCreditsDescription(context.description)
            ) {
                // Defensive: a reused description with no open segment (e.g. after a failed
                // batch write) — reopen a segment rather than lose the frames.
                openSegment = {
                    startSeconds: outcome.offsetSeconds,
                    endSeconds:
                        outcome.offsetSeconds + config.ffmpeg.captureInterval,
                    description: context.description,
                    embedding: context.embedding,
                };
            }
        }
        // 'skipped' (credits) and 'error' frames leave the open segment alone: a gap inside a
        // segment is fine, its end simply stops extending.
        if (batch.length >= config.lancedb.batchSize) {
            if (await safeFlush(db, batch)) {
                wroteThisMovie = true;
            } else {
                // safeFlush already logged the drop; count it so the marker is withheld.
                flushFailures++;
            }
        }
    }
    setStage('saving');
    const tail = closeSegment();
    if (tail) {
        batch.push(tail);
    }
    const hadPending = batch.length > 0;
    const wroteTail = await safeFlush(db, batch);
    if (wroteTail) {
        wroteThisMovie = true;
    } else if (hadPending) {
        flushFailures++;
    }
    currentBatch = null;
    currentFailures = null;
    // Replace the failed-frame record with this run's failures: frames that failed earlier and
    // succeeded now drop out, so a clean run leaves an empty record consistent with the marker
    // written below.
    try {
        await db.recordFailedFrames(videoKey, failedFrameOffsets);
    } catch (error) {
        console.error(
            `  Failed to record failed frames for ${path.basename(videoKey)} — gaps may need a manual reindex:`,
            error instanceof Error ? error.message : String(error),
        );
    }
    // Record completion only when the run was clean end to end: no failed frames, no dropped
    // batch writes, and everything described reached the database (nothing pending, or the
    // final flush succeeded). Credit/tail holes no longer block this — the old "last scene near
    // the end" heuristic could never be true when the tail is all skipped credits — but a run
    // that lost frames or scenes must not mark the movie done, or it would never be retried.
    let outcome: MovieOutcome = 'incomplete';
    if (
        errorFrames === 0 &&
        flushFailures === 0 &&
        (!hadPending || wroteTail)
    ) {
        try {
            await db.markVideoComplete(
                videoKey,
                fileStat.size,
                fileStat.mtimeMs,
                durationSeconds,
            );
            outcome = 'indexed';
        } catch (error) {
            const message =
                error instanceof Error ? error.message : String(error);
            console.error(
                `  Failed to record completion for ${path.basename(videoKey)} — the video will be re-ingested next run:`,
                message,
            );
            recordError(videoKey, `Failed to record completion: ${message}`);
        }
    } else {
        console.warn(
            `  Not marking ${path.basename(videoKey)} complete — ${errorFrames} failed frame(s), ${flushFailures} failed write(s); the next pass will retry it.`,
        );
    }
    // Compact after every movie, not just at end of run: a library-wide ingest can span weeks,
    // and leaving each movie's fragments uncompacted would slow mid-run searches and hold
    // superseded versions on disk for the default 7-day retention.
    if (wroteThisMovie) {
        try {
            await db.optimize();
            console.log(
                `  Optimized LanceDB table after ${path.basename(videoKey)}.`,
            );
        } catch (error) {
            console.error(
                `  Optimize failed after ${path.basename(videoKey)} — continuing:`,
                error instanceof Error ? error.message : String(error),
            );
        }
    }
    return outcome;
}
