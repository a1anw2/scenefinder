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
import { spawn, type ChildProcess } from 'child_process';
import { setTimeout as sleep } from 'timers/promises';
import fs from 'fs/promises';
import path from 'path';
import sharp from 'sharp';
import { config } from '../config/index.js';
import { keyframeArgs, samplingFilter } from './frame-sampling.js';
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

/** What the vision-model side is doing with the movie it is describing. */
export type IngestStage = 'waiting-for-frames' | 'describing' | 'saving';

export interface MovieProgress {
    /** Stored `_movies/<year>/<name>` key. */
    videoPath: string;
    stage: IngestStage;
    /** ISO timestamps: when the model started on this movie, and when the current stage started. */
    startedAt: string;
    stageStartedAt: string;
    /** ffprobe duration in seconds, null when unknown. */
    durationSeconds: number | null;
    /** Resume point when continuing an earlier run, else null. */
    resumeFromSeconds: number | null;
    /**
     * Frames this run will describe (excludes frames covered by an earlier run): exact once
     * ffmpeg has finished the movie, estimated from its duration until then.
     */
    framesTotal: number;
    framesTotalExact: boolean;
    /** Frames ffmpeg has written so far that this run will describe. */
    framesExtracted: number;
    framesDone: number;
    /** Per-frame outcomes so far in this run. */
    scenes: number;
    nearDuplicates: number;
    credits: number;
    failed: number;
}

/** A movie on the ffmpeg side of the pipeline: being extracted, or extracted and queued. */
export interface ExtractionStatus {
    videoPath: string;
    state: 'extracting' | 'extracted' | 'failed';
    startedAt: string;
    finishedAt: string | null;
    durationSeconds: number | null;
    resumeFromSeconds: number | null;
    /** How far into the movie ffmpeg has got, in seconds. */
    throughSeconds: number | null;
    /** Frames written so far. */
    frames: number;
    error: string | null;
}

export interface PipelineStatus {
    /** The movie the vision model is working on, null when it is idle. */
    describing: MovieProgress | null;
    /** Movies handed to the model's queue, in order (the first is the one being described). */
    queue: ExtractionStatus[];
    /** Configured ingest.extractAhead. */
    extractAhead: number;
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

/**
 * A movie prepared by the ffmpeg side and handed to the vision-model side. Frames are written to
 * `dir` as frame_<n>.jpg, where frame n sits at (n - 1) * captureInterval seconds.
 */
interface QueuedMovie {
    index: number;
    videoPath: string;
    videoKey: string;
    fileStat: { size: number; mtimeMs: number };
    durationSeconds: number | null;
    /** End of the last stored segment from an earlier run, or -1. */
    resumeAfterOffset: number;
    /** Offsets of frames that failed in an earlier run and must be retried. */
    retryOffsets: Set<number>;
    /** First frame number ffmpeg writes (1 unless it seeks to a resume point). */
    startNumber: number;
    dir: string;
    extraction: ExtractionStatus;
    /** True once ffmpeg has exited. */
    extracted: boolean;
    /** Highest frame number written, known once ffmpeg has exited. */
    lastNumber: number | null;
    /** Set while the vision model works on this movie. */
    progress: MovieProgress | null;
}

const RECENT_LIMIT = 8;
/** Movies handed to the vision model, in order; the head is the one being described. */
const pipelineQueue: QueuedMovie[] = [];
let describingMovie: QueuedMovie | null = null;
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

function setStage(movie: QueuedMovie, stage: IngestStage): void {
    if (movie.progress && movie.progress.stage !== stage) {
        movie.progress.stage = stage;
        movie.progress.stageStartedAt = new Date().toISOString();
    }
}

function frameFile(n: number): string {
    return `frame_${String(n).padStart(4, '0')}.jpg`;
}

function frameNumberOffset(n: number): number {
    return (n - 1) * config.ffmpeg.captureInterval;
}

/** True when frame n is already stored by an earlier run and is not one to retry. */
function coveredByEarlierRun(movie: QueuedMovie, n: number): boolean {
    const offset = frameNumberOffset(n);
    return (
        movie.resumeAfterOffset >= 0 &&
        offset < movie.resumeAfterOffset &&
        !movie.retryOffsets.has(offset)
    );
}

/** Frames numbered startNumber..last that this run will describe. */
function framesToDescribe(movie: QueuedMovie, last: number): number {
    let count = 0;
    for (let n = movie.startNumber; n <= last; n++) {
        if (!coveredByEarlierRun(movie, n)) {
            count++;
        }
    }
    return count;
}

function movieProgressSnapshot(movie: QueuedMovie): MovieProgress | null {
    if (!movie.progress) {
        return null;
    }
    const written = movie.startNumber + movie.extraction.frames - 1;
    let total: number;
    let exact = false;
    if (movie.lastNumber != null) {
        total = framesToDescribe(movie, movie.lastNumber);
        exact = true;
    } else if (movie.durationSeconds != null) {
        const estimatedLast =
            Math.floor(movie.durationSeconds / config.ffmpeg.captureInterval) +
            1;
        total = framesToDescribe(movie, Math.max(estimatedLast, written));
    } else {
        total = framesToDescribe(movie, written);
    }
    return {
        ...movie.progress,
        framesTotal: total,
        framesTotalExact: exact,
        framesExtracted: framesToDescribe(movie, written),
    };
}

/** Snapshot of the movie the vision model is describing, or null when it is idle. */
export function getIngestProgress(): MovieProgress | null {
    return describingMovie ? movieProgressSnapshot(describingMovie) : null;
}

/** Both sides of the pipeline: the model's current movie and the ffmpeg queue. */
export function getPipelineStatus(): PipelineStatus {
    return {
        describing: getIngestProgress(),
        queue: pipelineQueue.map((movie) => ({ ...movie.extraction })),
        extractAhead: config.ingest.extractAhead,
    };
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

let activeFfmpeg: ChildProcess | null = null;
/** Set when the pipeline kills ffmpeg on a stop, so the kill isn't reported as a failure. */
let stoppingExtraction = false;
let movieDirSeq = 0;

function processAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error) {
        // EPERM: the process exists but belongs to someone else.
        return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/**
 * Remove frames left in ffmpeg.outputDir by runs that are gone: per-movie folders
 * (movie-<pid>-<n>) whose process has exited, and loose frame files from the layout used before
 * frames were extracted per movie. Folders of a live process (e.g. the daemon while `manage
 * reindex` runs) are left alone.
 */
async function cleanStaleFrames(outputDir: string): Promise<void> {
    await fs.mkdir(outputDir, { recursive: true });
    for (const entry of await fs.readdir(outputDir, { withFileTypes: true })) {
        const target = path.join(outputDir, entry.name);
        if (entry.isFile() && /^frame_\d+(_resized)?\.jpg$/.test(entry.name)) {
            await fs.rm(target, { force: true });
            continue;
        }
        const match = entry.isDirectory()
            ? /^movie-(\d+)-\d+$/.exec(entry.name)
            : null;
        if (match) {
            const pid = Number(match[1]);
            if (pid === process.pid || !processAlive(pid)) {
                await fs.rm(target, { recursive: true, force: true });
            }
        }
    }
}

/**
 * Extract one frame every captureInterval seconds into movie.dir. When the movie resumes, ffmpeg
 * seeks to the first frame boundary at or before the resume point and numbers files so that
 * frame n still sits at (n - 1) * captureInterval: only the part still needed is decoded. Frames
 * appear on disk while ffmpeg runs; the vision-model side picks them up as they land. Never
 * throws: a failure is recorded on movie.extraction.
 */
async function runExtraction(movie: QueuedMovie): Promise<void> {
    const interval = config.ffmpeg.captureInterval;
    const startSeconds = frameNumberOffset(movie.startNumber);
    const seekArgs = startSeconds > 0 ? ['-ss', String(startSeconds)] : [];
    const numberArgs =
        movie.startNumber > 1
            ? ['-start_number', String(movie.startNumber)]
            : [];
    // Keep only the tail of stderr: ffmpeg writes a progress line every half second, which adds
    // up over a two-hour movie. The tail holds the error message if it fails.
    let stderr = '';
    let code: number | null = null;
    try {
        await fs.rm(movie.dir, { recursive: true, force: true });
        await fs.mkdir(movie.dir, { recursive: true });
        // Decode keyframes only: the fps filter then fills each interval slot with the latest
        // keyframe, so frame n still sits at (n - 1) * captureInterval, give or take half an
        // interval. Far cheaper than decoding every frame only to keep one in hundreds.
        // extractFrame uses the same arguments to show the same frame again.
        const ffmpeg = spawn(config.ffmpeg.path, [
            ...keyframeArgs(config.ffmpeg.keyframesOnly),
            ...seekArgs,
            '-i',
            movie.videoPath,
            '-vf',
            samplingFilter(interval),
            ...numberArgs,
            path.join(movie.dir, 'frame_%04d.jpg'),
        ]);
        activeFfmpeg = ffmpeg;
        ffmpeg.stderr.on('data', (chunk: Buffer) => {
            const text = chunk.toString();
            stderr = (stderr + text).slice(-4000);
            const times = [
                ...text.matchAll(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/g),
            ];
            const lastTime = times.at(-1);
            if (lastTime) {
                movie.extraction.throughSeconds =
                    startSeconds +
                    Number(lastTime[1]) * 3600 +
                    Number(lastTime[2]) * 60 +
                    Number(lastTime[3]);
            }
            const frames = [...text.matchAll(/frame=\s*(\d+)/g)];
            const lastFrames = frames.at(-1);
            if (lastFrames) {
                movie.extraction.frames = Number(lastFrames[1]);
            }
        });
        code = await new Promise<number | null>((res, rej) => {
            ffmpeg.on('close', res);
            ffmpeg.on('error', rej);
        });
    } catch (error) {
        stderr = error instanceof Error ? error.message : String(error);
    } finally {
        activeFfmpeg = null;
    }
    // Frames still on disk, plus what ffmpeg reported, give the last frame number. Frames the
    // model has already described are deleted, so neither source alone is enough.
    let last = movie.startNumber + movie.extraction.frames - 1;
    try {
        for (const name of await fs.readdir(movie.dir)) {
            const match = /^frame_(\d+)\.jpg$/.exec(name);
            if (match) {
                last = Math.max(last, Number(match[1]));
            }
        }
    } catch {
        // Folder removed (e.g. the movie was dropped on shutdown).
    }
    movie.extraction.frames = Math.max(0, last - movie.startNumber + 1);
    movie.lastNumber = last;
    movie.extraction.finishedAt = new Date().toISOString();
    if (code === 0) {
        movie.extraction.state = 'extracted';
        movie.extraction.throughSeconds = movie.durationSeconds;
    } else if (stoppingExtraction) {
        movie.extraction.state = 'failed';
        movie.extraction.error = 'stopped';
    } else {
        const lines = stderr.trim().split('\n');
        const message = `ffmpeg failed${code != null ? ` (exit ${code})` : ''}: ${lines.at(-1) ?? ''}`;
        movie.extraction.state = 'failed';
        movie.extraction.error = message;
        console.error(`  ${path.basename(movie.videoKey)} — ${message}`);
        recordError(movie.videoKey, message);
    }
    movie.extracted = true;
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
export function resolveFfprobePath(): string {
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

type PreparedMovie =
    | { skip: MovieOutcome }
    | Omit<
          QueuedMovie,
          | 'index'
          | 'dir'
          | 'extraction'
          | 'extracted'
          | 'lastNumber'
          | 'progress'
      >;

/**
 * Decide what a movie needs: skip it (already indexed, unreadable) or extract it, and from where.
 * Resume-aware: a completion marker records movies that finished cleanly; otherwise the run
 * resumes from the end of the last stored segment, and frames that failed in an earlier run are
 * retried. With force everything is re-extracted (see manage.ts reindex).
 */
async function prepareMovie(
    videoPath: string,
    videoKey: string,
    db: LanceDBClient,
    force: boolean,
): Promise<PreparedMovie> {
    console.log(`\nProcessing: ${videoPath}`);
    let fileStat: { size: number; mtimeMs: number };
    try {
        const stat = await fs.stat(videoPath);
        fileStat = { size: stat.size, mtimeMs: stat.mtimeMs };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        console.error(`  Cannot stat ${videoPath} — skipping:`, message);
        recordError(videoKey, `Cannot read file: ${message}`);
        return { skip: 'error' };
    }

    let resumeAfterOffset = -1;
    // Offsets of frames that failed in an earlier run (e.g. an LM Studio outage mid-movie). They
    // sit inside the already-indexed range, so the resume filter would skip them forever and the
    // hole would become permanent.
    const retryOffsets = new Set<number>();
    if (!force) {
        const marker = await db.getCompletionMarker(videoKey);
        if (marker && validCompletionMarker(marker, fileStat)) {
            console.log(
                `  Already fully indexed (completion marker from ${marker.markedAt}) — skipping.`,
            );
            return { skip: 'already-indexed' };
        }
    }
    const durationSeconds = await probeDurationSeconds(videoPath);
    if (!force) {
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
            if (
                durationSeconds != null &&
                retryOffsets.size === 0 &&
                stored.maxOffset >=
                    durationSeconds - config.ingest.completionToleranceSeconds
            ) {
                console.log(
                    `  Already fully indexed (${stored.count} scene(s) through ${formatTime(stored.maxOffset)} of ${formatTime(Math.floor(durationSeconds))}) — skipping.`,
                );
                return { skip: 'already-indexed' };
            }
            resumeAfterOffset = stored.maxOffset;
            console.log(
                `  ${stored.count} scene(s) already indexed through ${formatTime(stored.maxOffset)}${durationSeconds != null ? ` of ${formatTime(Math.floor(durationSeconds))}` : ''} — resuming.`,
            );
            if (durationSeconds == null) {
                console.warn(
                    `  Could not probe duration — completion cannot be confirmed; frames before ${formatTime(stored.maxOffset)} will be skipped.`,
                );
            }
        }
    }
    // On a resume, decode only from the resume point (rounded down to a frame boundary). Frames
    // to retry from an earlier run can sit anywhere before it, so then extract the whole movie.
    const interval = config.ffmpeg.captureInterval;
    const startNumber =
        resumeAfterOffset > 0 && retryOffsets.size === 0
            ? Math.floor(resumeAfterOffset / interval) + 1
            : 1;
    if (startNumber > 1) {
        console.log(
            `  Extracting frames from ${formatTime(frameNumberOffset(startNumber))}.`,
        );
    }
    return {
        videoPath,
        videoKey,
        fileStat,
        durationSeconds,
        resumeAfterOffset,
        retryOffsets,
        startNumber,
    };
}

async function fileExists(file: string): Promise<boolean> {
    try {
        await fs.access(file);
        return true;
    } catch {
        return false;
    }
}

/**
 * Describe a movie's frames in order as ffmpeg writes them. Frame n is complete once frame n+1
 * exists or ffmpeg has exited. Returns null when stopped for shutdown: the pending batch and
 * failed frames stay registered for flushPending.
 */
async function describeMovie(
    movie: QueuedMovie,
    db: LanceDBClient,
    processor: ImageProcessor,
    shouldStop: () => boolean,
): Promise<MovieOutcome | null> {
    const { videoKey } = movie;
    const interval = config.ffmpeg.captureInterval;
    const now = new Date().toISOString();
    movie.progress = {
        videoPath: videoKey,
        stage: 'waiting-for-frames',
        startedAt: now,
        stageStartedAt: now,
        durationSeconds: movie.durationSeconds,
        resumeFromSeconds:
            movie.resumeAfterOffset >= 0 ? movie.resumeAfterOffset : null,
        framesTotal: 0,
        framesTotalExact: false,
        framesExtracted: 0,
        framesDone: 0,
        scenes: 0,
        nearDuplicates: 0,
        credits: 0,
        failed: 0,
    };
    const progress = movie.progress;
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
    const failures = { videoKey, offsets: new Set(movie.retryOffsets) };
    currentFailures = failures;

    let n = movie.startNumber;
    let sawFrame = false;
    for (;;) {
        if (shouldStop()) {
            return null;
        }
        const file = frameFile(n);
        const filePath = path.join(movie.dir, file);
        const extractedBefore = movie.extracted;
        const exists = await fileExists(filePath);
        const complete =
            exists &&
            (extractedBefore ||
                (await fileExists(path.join(movie.dir, frameFile(n + 1)))));
        if (!complete) {
            if (extractedBefore && !exists) {
                break; // ffmpeg has finished and wrote no further frames
            }
            setStage(movie, 'waiting-for-frames');
            await sleep(250);
            continue;
        }
        sawFrame = true;
        if (coveredByEarlierRun(movie, n)) {
            // Covered by a segment stored by an earlier run (segments span [start, end)): drop
            // the freshly extracted copy and move on. A skipped frame breaks continuity: close
            // any open segment and forget the previous frame, so a retried frame's segment cannot
            // be extended across the skipped range by a later frame that merely looks similar.
            const closed = closeSegment();
            if (closed) {
                batch.push(closed);
            }
            context.signature = null;
            context.description = null;
            context.embedding = null;
            await cleanupFrame(
                filePath,
                filePath.replace('.jpg', '_resized.jpg'),
            );
            n++;
            continue;
        }
        setStage(movie, 'describing');
        const snapshot = movieProgressSnapshot(movie);
        const outcome = await processFrame(
            file,
            progress.framesDone,
            snapshot?.framesTotal ?? 0,
            videoKey,
            movie.dir,
            processor,
            context,
            movieContext,
        );
        n++;
        failures.offsets.delete(frameNumberOffset(n - 1));
        progress.framesDone++;
        if (outcome.kind === 'newDescription') {
            progress.scenes++;
            pushRecent(activity.recentScenes, {
                videoPath: videoKey,
                offsetSeconds: outcome.offsetSeconds,
                description: outcome.description,
                at: new Date().toISOString(),
            });
            const closed = closeSegment();
            if (closed) {
                batch.push(closed);
            }
            openSegment = {
                startSeconds: outcome.offsetSeconds,
                endSeconds: outcome.offsetSeconds + interval,
                description: outcome.description,
                embedding: outcome.embedding,
            };
        } else if (outcome.kind === 'nearDuplicate') {
            progress.nearDuplicates++;
            if (openSegment) {
                openSegment.endSeconds = outcome.offsetSeconds + interval;
            } else if (
                context.description != null &&
                context.embedding != null &&
                !isCreditsDescription(context.description)
            ) {
                // Defensive: a reused description with no open segment (e.g. after a failed
                // batch write) — reopen a segment rather than lose the frames.
                openSegment = {
                    startSeconds: outcome.offsetSeconds,
                    endSeconds: outcome.offsetSeconds + interval,
                    description: context.description,
                    embedding: context.embedding,
                };
            }
        } else if (outcome.kind === 'skipped') {
            progress.credits++;
        } else {
            progress.failed++;
            errorFrames++;
            failedFrameOffsets.push(outcome.offsetSeconds);
            failures.offsets.add(outcome.offsetSeconds);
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

    const extractionFailed = movie.extraction.state === 'failed';
    if (!sawFrame) {
        currentBatch = null;
        currentFailures = null;
        console.warn(`  No frames extracted from ${movie.videoPath}`);
        return extractionFailed ? 'error' : 'no-frames';
    }

    setStage(movie, 'saving');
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
    // Record completion only when the run was clean end to end: ffmpeg finished the movie, no
    // failed frames, no dropped batch writes, and everything described reached the database.
    // Credit/tail holes no longer block this, but a run that lost frames or scenes must not
    // mark the movie done, or it would never be retried.
    let outcome: MovieOutcome = 'incomplete';
    if (
        !extractionFailed &&
        errorFrames === 0 &&
        flushFailures === 0 &&
        (!hadPending || wroteTail)
    ) {
        try {
            await db.markVideoComplete(
                videoKey,
                movie.fileStat.size,
                movie.fileStat.mtimeMs,
                movie.durationSeconds,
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
            `  Not marking ${path.basename(videoKey)} complete — ${extractionFailed ? 'ffmpeg failed, ' : ''}${errorFrames} failed frame(s), ${flushFailures} failed write(s); the next pass will retry it.`,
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

export interface PipelineOptions {
    /** Re-extract and re-describe everything, ignoring markers and stored scenes. */
    force?: boolean;
    /** Polled between frames and movies; true stops both queues (for shutdown). */
    shouldStop?: () => boolean;
    /** The vision model starts on videos[index]. */
    onDescribeStart?: (index: number, videoPath: string) => void;
    /** videos[index] is finished (or skipped). Not called for a movie cut off by a stop. */
    onMovieDone?: (
        index: number,
        videoPath: string,
        outcome: MovieOutcome,
    ) => void;
}

/**
 * Index videos with two queues running side by side. The ffmpeg side walks the list in order,
 * skips movies that are already indexed, and extracts frames for the rest, staying up to
 * ingest.extractAhead movies ahead of the vision model. The model side describes each queued
 * movie's frames in order, as soon as ffmpeg has written them, so neither waits on the other.
 */
export async function runIngestPipeline(
    videos: string[],
    db: LanceDBClient,
    processor: ImageProcessor,
    options: PipelineOptions = {},
): Promise<void> {
    const stop = () => options.shouldStop?.() ?? false;
    const outputDir = config.ffmpeg.outputDir;
    const ahead = Math.max(0, Math.floor(config.ingest.extractAhead));
    await cleanStaleFrames(outputDir);
    pipelineQueue.length = 0;
    stoppingExtraction = false;

    const report = (
        index: number,
        videoPath: string,
        outcome: MovieOutcome,
        details?: { scenes: number; failed: number; startedAt: number },
    ) => {
        // Movies skipped as already indexed would flood the list on every pass; keep the rest.
        if (outcome !== 'already-indexed') {
            pushRecent(activity.recentMovies, {
                videoPath: normalizeVideoPath(videoPath),
                outcome,
                scenes: details?.scenes ?? 0,
                failedFrames: details?.failed ?? 0,
                elapsedSeconds: details
                    ? Math.round((Date.now() - details.startedAt) / 1000)
                    : 0,
                finishedAt: new Date().toISOString(),
            });
        }
        options.onMovieDone?.(index, videoPath, outcome);
    };

    let producerDone = false;
    const producer = (async () => {
        try {
            for (const [index, videoPath] of videos.entries()) {
                // The queue holds the movie being described plus up to `ahead` more.
                while (!stop() && pipelineQueue.length > ahead) {
                    await sleep(250);
                }
                if (stop()) {
                    break;
                }
                const videoKey = normalizeVideoPath(videoPath);
                let prepared: PreparedMovie;
                try {
                    prepared = await prepareMovie(
                        videoPath,
                        videoKey,
                        db,
                        options.force ?? false,
                    );
                } catch (error) {
                    const message =
                        error instanceof Error ? error.message : String(error);
                    console.error(`  ${path.basename(videoKey)} — ${message}`);
                    recordError(videoKey, message);
                    prepared = { skip: 'error' };
                }
                if ('skip' in prepared) {
                    report(index, videoPath, prepared.skip);
                    continue;
                }
                const movie: QueuedMovie = {
                    ...prepared,
                    index,
                    dir: path.join(
                        outputDir,
                        `movie-${process.pid}-${++movieDirSeq}`,
                    ),
                    extraction: {
                        videoPath: videoKey,
                        state: 'extracting',
                        startedAt: new Date().toISOString(),
                        finishedAt: null,
                        durationSeconds: prepared.durationSeconds,
                        resumeFromSeconds:
                            prepared.resumeAfterOffset >= 0
                                ? prepared.resumeAfterOffset
                                : null,
                        throughSeconds: frameNumberOffset(prepared.startNumber),
                        frames: 0,
                        error: null,
                    },
                    extracted: false,
                    lastNumber: null,
                    progress: null,
                };
                pipelineQueue.push(movie);
                await runExtraction(movie);
            }
        } finally {
            producerDone = true;
        }
    })();

    const consumer = (async () => {
        for (;;) {
            while (!stop() && pipelineQueue.length === 0 && !producerDone) {
                await sleep(250);
            }
            const movie = pipelineQueue[0];
            if (stop() || !movie) {
                break;
            }
            options.onDescribeStart?.(movie.index, movie.videoPath);
            describingMovie = movie;
            const startedAt = Date.parse(movie.extraction.startedAt);
            let outcome: MovieOutcome | null = 'error';
            try {
                outcome = await describeMovie(movie, db, processor, stop);
            } catch (error) {
                const message =
                    error instanceof Error ? error.message : String(error);
                console.error(
                    `  ${path.basename(movie.videoKey)} — failed:`,
                    message,
                );
                recordError(movie.videoKey, message);
            }
            if (outcome == null) {
                break; // stopped for shutdown
            }
            describingMovie = null;
            pipelineQueue.shift();
            await fs.rm(movie.dir, { recursive: true, force: true });
            report(movie.index, movie.videoPath, outcome, {
                scenes: movie.progress?.scenes ?? 0,
                failed: movie.progress?.failed ?? 0,
                startedAt,
            });
        }
        // On a stop, end the extraction the producer is waiting on so the pipeline returns.
        if (stop()) {
            stoppingExtraction = true;
            activeFfmpeg?.kill('SIGTERM');
        }
    })();

    await Promise.all([producer, consumer]);
    if (!stop()) {
        describingMovie = null;
        pipelineQueue.length = 0;
    }
}

/**
 * Index one video (used by the CLIs). Runs the same pipeline as a library pass, with a queue of
 * one: frames are still described while ffmpeg extracts them.
 */
export async function processVideo(
    videoPath: string,
    db: LanceDBClient,
    processor: ImageProcessor,
    force = false,
): Promise<MovieOutcome> {
    let result: MovieOutcome = 'error';
    await runIngestPipeline([videoPath], db, processor, {
        force,
        onMovieDone: (_index, _videoPath, outcome) => {
            result = outcome;
        },
    });
    return result;
}
