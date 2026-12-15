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
import { LanceDBClient } from './lancedb.js';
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
        console.error(
            `  ${path.basename(batch[0].videoPath)} — failed to write batch of ${batch.length} scene(s) — dropping and continuing.`,
            error instanceof Error ? error.message : String(error),
        );
        batch.length = 0;
        return false;
    }
}

/** Flush any scenes described but not yet written (e.g. from a signal handler). */
export async function flushPending() {
    if (currentDb && currentBatch && currentBatch.length > 0) {
        await safeFlush(currentDb, currentBatch);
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

export async function extractFrames(
    videoPath: string,
    outputDir: string,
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
    const ffmpeg = spawn(config.ffmpeg.path, [
        '-i',
        videoPath,
        '-vf',
        `fps=1/${config.ffmpeg.captureInterval}`,
        path.join(outputDir, `frame_%04d.jpg`),
    ]);
    let stderr = '';
    ffmpeg.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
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
    | { kind: 'error' };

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
    const offsetSeconds =
        parseFrameNumber(file) * config.ffmpeg.captureInterval;
    try {
        await resizeFrame(inputPath, resizedPath);
        const signature = await frameSignature(resizedPath);
        const prevDescription = context.description;
        const nearDuplicate =
            context.signature != null &&
            prevDescription != null &&
            meanAbsDiff(signature, context.signature) <
                config.ingest.duplicateThreshold;
        context.signature = signature;
        if (nearDuplicate && prevDescription != null) {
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
        context.description = desc;
        if (isCreditsDescription(desc)) {
            console.log(
                `  ${path.basename(videoKey)} — ${file}: ${index + 1} of ${total} — credit sequence (skipped). ${desc.slice(0, 80)}`,
            );
            return { kind: 'skipped' };
        }
        const embedding = await generateEmbedding(desc, config);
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
        console.error(
            `  ${path.basename(videoKey)} — ${file}: ${index + 1} of ${total} failed — skipping.`,
            error instanceof Error ? error.message : String(error),
        );
        return { kind: 'error' };
    } finally {
        await cleanupFrame(inputPath, resizedPath);
    }
}

/** Duration of a video file in seconds via ffprobe, or null when it cannot be determined. */
export async function probeDurationSeconds(
    videoPath: string,
): Promise<number | null> {
    const ffprobe = path.join(path.dirname(config.ffmpeg.path), 'ffprobe');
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
    proc.on('error', () => {
        // ffprobe missing/unexecutable — handled by the close/error paths below
    });
    const code = await new Promise<number | null>((res) => {
        proc.on('close', res);
    });
    if (code !== 0) {
        return null;
    }
    const duration = parseFloat(stdout.trim());
    return Number.isFinite(duration) && duration > 0 ? duration : null;
}

/**
 * Index one video: extract frames, describe, embed, batch-write.
 *
 * Resume-aware: rows already in the database mark how far ingestion got, and ffprobe says where
 * the movie ends. The video is only skipped when its last indexed scene is within
 * ingest.completionToleranceSeconds of the end (credits and other skipped frames legitimately
 * leave holes at the tail); otherwise it resumes from the first frame past the end of the last
 * stored segment. Callers wanting a forced full re-ingest pass force=true (see manage.ts reindex).
 */
export async function processVideo(
    videoPath: string,
    db: LanceDBClient,
    processor: ImageProcessor,
    force = false,
) {
    console.log(`\nProcessing: ${videoPath}`);
    const videoKey = normalizeVideoPath(videoPath);

    let resumeAfterOffset = -1;
    if (!force) {
        const progress = await db.getVideoProgress(videoKey);
        if (progress) {
            const duration = await probeDurationSeconds(videoPath);
            if (
                duration != null &&
                progress.maxOffset >=
                    duration - config.ingest.completionToleranceSeconds
            ) {
                console.log(
                    `  Already fully indexed (${progress.count} scene(s) through ${formatTime(progress.maxOffset)} of ${formatTime(Math.floor(duration))}) — skipping.`,
                );
                return;
            }
            resumeAfterOffset = progress.maxOffset;
            console.log(
                `  ${progress.count} scene(s) already indexed through ${formatTime(progress.maxOffset)}${duration != null ? ` of ${formatTime(Math.floor(duration))}` : ''} — resuming.`,
            );
            if (duration == null) {
                console.warn(
                    `  Could not probe duration — completion cannot be confirmed; frames before ${formatTime(progress.maxOffset)} will be skipped.`,
                );
            }
        }
    }

    const outputDir = config.ffmpeg.outputDir;
    const files = await extractFrames(videoPath, outputDir);
    if (files.length === 0) {
        console.warn(`  No frames extracted from ${videoPath}`);
        return;
    }
    const batch: PendingScene[] = [];
    let wroteThisMovie = false;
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
    for (let i = 0; i < files.length; i++) {
        const file = files[i];
        if (
            resumeAfterOffset >= 0 &&
            parseFrameNumber(file) * config.ffmpeg.captureInterval <
                resumeAfterOffset
        ) {
            // Covered by a segment stored by an earlier run (segments span [start, end)):
            // drop the freshly extracted copy and move on.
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
            }
        }
    }
    const tail = closeSegment();
    if (tail) {
        batch.push(tail);
    }
    if (await safeFlush(db, batch)) {
        wroteThisMovie = true;
    }
    currentBatch = null;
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
}
