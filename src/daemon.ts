/**
 * Bundled daemon: runs the MCP/image server and the nightly indexer in a single process.
 *
 *   npm run daemon
 *
 * - One shared LanceDBClient serves both the server and the indexer (no cross-process staleness).
 * - Optional startup pass (scheduler.indexOnStartup) fills gaps latest-year-first.
 * - A nightly pass (scheduler.time, local time) scans the library for new or partially indexed
 *   videos and processes them. Fully indexed videos are skipped, so an idle pass is cheap.
 * - A pid lock file (scheduler.lockFile) prevents a second daemon from grabbing port 19720.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { resolve } from 'node:path';
import { config } from './config/index.js';
import { LanceDBClient } from './pipeline/lancedb.js';
import { ImageProcessor } from './pipeline/image-processor.js';
import { lmStudioClient } from './pipeline/lm-studio.js';
import {
    findVideoFiles,
    runIngestPipeline,
    flushPending,
    getIngestActivity,
    getPipelineStatus,
    hasWrittenScenes,
} from './pipeline/ingest.js';
import { startServer, type ServerHandle } from './server.js';
import { DialogueStore } from './subtitles/dialogue-store.js';
import { startSubtitlePass } from './subtitles/daemon-job.js';
import { resolveLibraryPath, type RuntimeStatus } from './status.js';

/** The pipeline's two sides as runtime status fields. */
function pipelineRuntime(): Pick<
    RuntimeStatus,
    'movie' | 'extractQueue' | 'extractAhead'
> {
    const pipeline = getPipelineStatus();
    return {
        movie: pipeline.describing,
        extractQueue: pipeline.queue,
        extractAhead: pipeline.extractAhead,
    };
}

/** Parse "HH:MM" (local time) into minutes since midnight; null when malformed. */
function parseTime(hhmm: string): number | null {
    const match = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
    if (!match) {
        return null;
    }
    const hours = Number(match[1]);
    const minutes = Number(match[2]);
    if (hours > 23 || minutes > 59) {
        return null;
    }
    return hours * 60 + minutes;
}

function msUntilNextRun(timeMinutes: number, from: Date = new Date()): number {
    const next = new Date(from);
    next.setHours(Math.floor(timeMinutes / 60), timeMinutes % 60, 0, 0);
    if (next.getTime() <= from.getTime()) {
        next.setDate(next.getDate() + 1);
    }
    return next.getTime() - from.getTime();
}

/** True once acquireLock has written this process's pid into the lock file. */
let lockOwned = false;

async function acquireLock(lockFile: string): Promise<void> {
    if (!lockFile) {
        return;
    }
    const lockPath = resolve(lockFile);
    try {
        const existing = Number((await fs.readFile(lockPath, 'utf-8')).trim());
        if (Number.isInteger(existing) && existing > 0) {
            try {
                process.kill(existing, 0); // throws if the pid is gone
                console.error(
                    `Another daemon is already running (pid ${existing}, lock file ${lockPath}). Exiting.`,
                );
                process.exit(1);
            } catch (error) {
                const code = (error as NodeJS.ErrnoException).code;
                if (code !== 'ESRCH') {
                    // EPERM etc. means the pid exists but we could not signal it (e.g. owned by
                    // another user). Do not delete the lock and do not start: that would allow a
                    // second daemon while the first is still alive.
                    console.error(
                        `Lock file names live pid ${existing} (${lockPath}) but it cannot be verified (${code}). Exiting without touching the lock.`,
                    );
                    process.exit(1);
                }
                console.warn(
                    `Removing stale lock file (pid ${existing} is gone).`,
                );
            }
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw error;
        }
    }
    await fs.writeFile(resolve(lockPath), String(process.pid), 'utf-8');
    lockOwned = true;
}

async function releaseLock(): Promise<void> {
    // Only unlink a lock this process actually acquired; otherwise a failed startup could delete
    // the lock of the daemon that is legitimately running.
    if (!lockOwned || !config.scheduler.lockFile) {
        return;
    }
    lockOwned = false;
    try {
        await fs.unlink(resolve(config.scheduler.lockFile));
    } catch {
        // already gone
    }
}

async function main() {
    await acquireLock(config.scheduler.lockFile);

    const libraryPath = resolveLibraryPath();
    const db = new LanceDBClient();
    await db.init();
    const processor = new ImageProcessor();
    const dialogue = config.subtitles.enabled
        ? await DialogueStore.open(db.getDbPath(), config.embedding.dimensions)
        : null;
    const subtitleStop = new AbortController();
    let subtitlePass: Promise<void> = Promise.resolve();
    // Its own job: it needs neither the vision model nor unfinished scenes, and must not wait days
    // for a scene backlog.
    const runSubtitles = () => {
        if (dialogue && libraryPath) {
            const pass = startSubtitlePass(
                dialogue,
                libraryPath,
                subtitleStop.signal,
            );
            // An earlier pass may still be running (the new one then ends at once): wait for both.
            subtitlePass = Promise.all([subtitlePass, pass]).then(() => {});
        }
    };

    // Live state surfaced by the /status page; mutated by runIndexingPass/scheduler below.
    const runtime: RuntimeStatus = { passRunning: false };
    const handle: ServerHandle = await startServer(db, {
        dialogue,
        getRuntime: () => ({
            ...runtime,
            passStats: runtime.passStats ? { ...runtime.passStats } : undefined,
            ...pipelineRuntime(),
            activity: getIngestActivity(),
        }),
    });

    // Set by the signal handler below. The pass loop checks it so a stop doesn't start the next
    // movie or log the one ffmpeg was cut off on as a failure.
    let shuttingDown = false;

    const runIndexingPass = async (reason: string) => {
        if (runtime.passRunning) {
            console.warn(
                `[${reason}] Indexing pass already in progress — skipping.`,
            );
            return;
        }
        runtime.passRunning = true;
        runtime.reason = reason;
        runtime.passStartedAt = new Date().toISOString();
        const stats = {
            alreadyIndexed: 0,
            indexed: 0,
            incomplete: 0,
            failed: 0,
        };
        runtime.passStats = stats;
        runtime.currentVideo = null;
        runtime.currentIndex = undefined;
        runtime.currentCount = undefined;
        console.log(
            `[${reason}] Indexing pass started (library: ${libraryPath || '<not configured>'}).`,
        );
        try {
            if (!libraryPath) {
                console.warn(
                    `[${reason}] No library path configured (scheduler.libraryPath or media.root) — skipping.`,
                );
                return;
            }
            let stat;
            try {
                stat = await fs.stat(libraryPath);
            } catch {
                console.warn(
                    `[${reason}] Library path does not exist: ${libraryPath} — skipping.`,
                );
                return;
            }
            if (!stat.isDirectory()) {
                console.warn(
                    `[${reason}] Library path is not a directory: ${libraryPath} — skipping.`,
                );
                return;
            }
            const healthy = await lmStudioClient.healthCheck();
            if (!healthy) {
                console.warn(
                    `[${reason}] LM Studio not reachable at ${config.ai.url} — skipping this pass (will retry at the next scheduled run).`,
                );
                return;
            }
            const videos = await findVideoFiles(libraryPath);
            console.log(`[${reason}] Found ${videos.length} video file(s).`);
            runtime.currentCount = videos.length;
            let processed = 0;
            // Two queues side by side: ffmpeg extracts ahead while the vision model describes.
            // currentIndex/currentVideo follow the model; the status page shows both sides.
            await runIngestPipeline(videos, db, processor, {
                shouldStop: () => shuttingDown,
                onDescribeStart: (index, videoPath) => {
                    runtime.currentIndex = index + 1;
                    runtime.currentVideo = videoPath;
                },
                onMovieDone: (_index, _videoPath, outcome) => {
                    processed++;
                    if (outcome === 'already-indexed') {
                        stats.alreadyIndexed++;
                    } else if (outcome === 'indexed') {
                        stats.indexed++;
                    } else if (outcome === 'incomplete') {
                        stats.incomplete++;
                    } else {
                        stats.failed++;
                    }
                },
            });
            if (shuttingDown) {
                // The signal handler flushes pending scenes and exits.
                return;
            }
            await flushPending();
            if (hasWrittenScenes()) {
                await db.optimize();
                console.log(`[${reason}] Optimized LanceDB table.`);
            }
            runtime.lastPassFinishedAt = new Date().toISOString();
            runtime.lastPassSummary = `${reason} pass: ${processed}/${videos.length} video(s) checked`;
            console.log(`[${reason}] Indexing pass finished.`);
        } catch (error) {
            console.error(
                `[${reason}] Indexing pass failed:`,
                error instanceof Error ? error.message : String(error),
            );
        } finally {
            runtime.passRunning = false;
            runtime.currentVideo = null;
            runtime.currentIndex = undefined;
            runtime.currentCount = undefined;
        }
    };

    let timer: NodeJS.Timeout | undefined;
    const scheduleNextPass = () => {
        if (!config.scheduler.enabled) {
            return;
        }
        const timeMinutes = parseTime(config.scheduler.time);
        if (timeMinutes == null) {
            console.warn(
                `Invalid scheduler.time "${config.scheduler.time}" (expected "HH:MM") — nightly indexing disabled.`,
            );
            return;
        }
        const delay = msUntilNextRun(timeMinutes);
        runtime.nextPassAt = new Date(Date.now() + delay).toISOString();
        timer = setTimeout(() => {
            runSubtitles();
            void runIndexingPass('nightly').then(scheduleNextPass);
        }, delay);
        timer.unref();
        console.log(
            `Nightly indexing scheduled for ${new Date(runtime.nextPassAt).toLocaleString()} (${config.scheduler.time} local time).`,
        );
    };

    if (config.scheduler.indexOnStartup) {
        runSubtitles();
        void runIndexingPass('startup');
    }
    scheduleNextPass();

    const shutdown = (signal: string) => {
        if (shuttingDown) {
            return;
        }
        shuttingDown = true;
        console.log(`\nReceived ${signal} — shutting down...`);
        subtitleStop.abort();
        if (timer) {
            clearTimeout(timer);
        }
        void (async () => {
            try {
                await flushPending();
            } catch (error) {
                console.error(
                    'Flush failed:',
                    error instanceof Error ? error.message : String(error),
                );
            }
            await subtitlePass;
            await handle.close();
            await releaseLock();
            process.exit(0);
        })();
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch(async (err) => {
    console.error(err);
    await releaseLock();
    process.exit(1);
});
