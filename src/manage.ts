/**
 * Index lifecycle CLI: inspect, verify, remove, and re-index videos in the scene database.
 *
 * Usage:
 *   npm run manage list               # per-video scene counts + time ranges
 *   npm run manage check              # verify each indexed video's file still exists
 *   npm run manage remove <video>     # delete a video's rows
 *   npm run manage reindex <video>    # delete rows, then re-ingest the resolved file
 *   npm run manage recheck-credits [video]  # queue frames skipped as credits for the daemon to retry
 *
 * <video> is matched as a case-insensitive substring of the stored _movies/<year>/<name> key;
 * ambiguous matches list the candidates and abort without changing anything.
 */
import fs from 'fs/promises';
import { config } from './config/index.js';
import { LanceDBClient } from './pipeline/lancedb.js';
import { ImageProcessor } from './pipeline/image-processor.js';
import { lmStudioClient } from './pipeline/lm-studio.js';
import { resolveVideoPath } from './pipeline/video-path.js';
import { processVideo, flushPending, hasWrittenScenes } from './pipeline/ingest.js';
import { DialogueStore } from './subtitles/dialogue-store.js';
import { savedSubtitlePath } from './subtitles/index-movie.js';
import { formatTime } from './utils/index.js';
import { uncoveredOffsets } from './pipeline/gaps.js';

const COMMANDS = ['list', 'check', 'remove', 'reindex', 'recheck-credits'];

function printUsage() {
    console.log(`Usage: scenefinder manage <command> [video]

Commands:
  list                 Show indexed videos with scene counts and time ranges
  check                Verify each indexed video's file exists under media.root
  remove <video>       Delete all rows for a video (file gone/renamed on the library)
  reindex <video>      Remove a video's rows, then re-ingest the resolved file
  recheck-credits [video]
                       Queue every frame no stored scene covers (frames skipped as credits)
                       for retry on the daemon's next pass; all videos when [video] is omitted.
                       Stop the daemon first: it reads the retry queue when a pass starts.

<video> matches stored keys (_movies/<year>/<name>) as a case-insensitive substring;
ambiguous matches are listed and the command aborts.`);
}

interface VideoSummary {
    videoPath: string;
    count: number;
    minOffset: number;
    maxOffset: number;
}

/** Match <video> against stored keys as a case-insensitive substring. Throws on 0 or 2+ matches. */
async function matchVideos(db: LanceDBClient, needle: string): Promise<VideoSummary[]> {
    const videos = await db.listVideos();
    const lower = needle.toLowerCase();
    const matches = videos.filter((v) => v.videoPath.toLowerCase().includes(lower));
    if (matches.length === 0) {
        throw new Error(`No indexed video matches "${needle}" — run \`npm run manage list\` to see indexed videos.`);
    }
    if (matches.length > 1) {
        throw new Error(`"${needle}" matches ${matches.length} videos — narrow the match:\n` +
            matches.map((m) => `  - ${m.videoPath}`).join('\n'));
    }
    return matches;
}

function printVideoSummary(v: VideoSummary) {
    console.log(`  ${v.videoPath}`);
    console.log(`    ${v.count} scene(s), ${formatTime(v.minOffset)} – ${formatTime(v.maxOffset)}`);
}

async function cmdList(db: LanceDBClient) {
    const videos = await db.listVideos();
    if (videos.length === 0) {
        console.log('No videos indexed yet.');
        return;
    }
    console.log(`Indexed videos (${videos.length}):\n`);
    videos.forEach(printVideoSummary);
}

async function cmdCheck(db: LanceDBClient) {
    const videos = await db.listVideos();
    if (videos.length === 0) {
        console.log('No videos indexed yet.');
        return;
    }
    if (!config.media.root) {
        console.error('media.root is not configured — cannot verify file existence.');
        process.exit(1);
    }
    let missing = 0;
    for (const v of videos) {
        let fullPath: string;
        try {
            fullPath = resolveVideoPath(v.videoPath, config.media.root);
        }
        catch (error) {
            console.error(`  MISSING  ${v.videoPath} — ${error instanceof Error ? error.message : String(error)}`);
            missing++;
            continue;
        }
        try {
            const stat = await fs.stat(fullPath);
            if (!stat.isFile()) {
                console.error(`  MISSING  ${v.videoPath} — ${fullPath} is not a file`);
                missing++;
                continue;
            }
            console.log(`  OK       ${v.videoPath} (${fullPath})`);
        }
        catch {
            console.error(`  MISSING  ${v.videoPath} — no file at ${fullPath}`);
            missing++;
        }
    }
    console.log(`\n${videos.length - missing}/${videos.length} video(s) found, ${missing} missing.`);
    if (missing > 0) {
        console.log('Clean up with: npm run manage remove <video>');
    }
}

/** Reindex keeps dialogue: it comes from the subtitles, not from the scenes being rebuilt. */
async function removeDialogue(db: LanceDBClient, videoKey: string) {
    const store = await DialogueStore.open(db.getDbPath(), config.embedding.dimensions);
    await store.removeMovie(videoKey);
    await fs.rm(savedSubtitlePath(videoKey), { force: true });
}

async function cmdRemove(db: LanceDBClient, needle: string) {
    const matches = await matchVideos(db, needle);
    const target = matches[0];
    printVideoSummary(target);
    const deleted = await db.deleteVideo(target.videoPath);
    console.log(`Deleted ${deleted} row(s) for ${target.videoPath}.`);
    await removeDialogue(db, target.videoPath);
    try {
        await db.optimize();
    }
    catch (error) {
        console.error('Optimize failed (rows are deleted regardless):', error instanceof Error ? error.message : String(error));
    }
}

async function cmdReindex(db: LanceDBClient, needle: string) {
    const matches = await matchVideos(db, needle);
    const target = matches[0];
    const fullPath = resolveVideoPath(target.videoPath, config.media.root);
    try {
        await fs.access(fullPath);
    }
    catch {
        console.error(`Cannot reindex: no video file at ${fullPath} (key "${target.videoPath}", media.root="${config.media.root}").`);
        process.exit(1);
    }
    const deleted = await db.deleteVideo(target.videoPath);
    console.log(`Deleted ${deleted} row(s) for ${target.videoPath}.`);
    const healthy = await lmStudioClient.healthCheck();
    if (!healthy) {
        console.error(`LM Studio is not reachable at ${config.ai.url} — rows were deleted but re-ingest was not attempted.`);
        process.exit(1);
    }
    process.on('SIGINT', () => void flushPending().then(() => process.exit(130)));
    await processVideo(fullPath, db, new ImageProcessor(), true);
    if (hasWrittenScenes()) {
        await db.optimize();
    }
    console.log('\nReindex done.');
}

/**
 * Frames a vision reply wrongly classified as credits were skipped and never stored, so they are
 * the gaps between stored segments. Record each gap as a failed frame and drop the completion
 * marker: the daemon's next pass then re-describes exactly those frames (plus the tail after the
 * last segment, which a resumed run always re-checks) without touching the rest.
 */
async function cmdRecheckCredits(db: LanceDBClient, needle: string) {
    const videos = needle ? await matchVideos(db, needle) : await db.listVideos();
    const interval = config.ffmpeg.captureInterval;
    let totalFrames = 0;
    let queuedVideos = 0;
    for (const v of videos) {
        const gaps = uncoveredOffsets(await db.getSegments(v.videoPath), interval);
        const existing = await db.getFailedFrameOffsets(v.videoPath);
        const offsets = Array.from(new Set([...existing, ...gaps])).sort((a, b) => a - b);
        if (gaps.length === 0) {
            continue;
        }
        await db.recordFailedFrames(v.videoPath, offsets);
        await db.clearCompletionMarker(v.videoPath);
        console.log(`  ${v.videoPath}: ${gaps.length} frame(s) queued`);
        totalFrames += gaps.length;
        queuedVideos++;
    }
    console.log(`\nQueued ${totalFrames} frame(s) in ${queuedVideos} of ${videos.length} video(s) for the next indexing pass.`);
}

async function main() {
    const [command, ...rest] = process.argv.slice(2);
    if (!command || command === '--help' || command === '-h') {
        printUsage();
        process.exit(command ? 0 : 1);
    }
    if (!COMMANDS.includes(command)) {
        console.error(`Unknown command: ${command}\n`);
        printUsage();
        process.exit(1);
    }
    if ((command === 'remove' || command === 'reindex') && rest.length === 0) {
        console.error(`\`manage ${command}\` requires a <video> argument.`);
        process.exit(1);
    }
    const needle = rest.join(' ');

    const db = new LanceDBClient();
    await db.init();

    switch (command) {
        case 'list':
            await cmdList(db);
            break;
        case 'check':
            await cmdCheck(db);
            break;
        case 'remove':
            await cmdRemove(db, needle);
            break;
        case 'reindex':
            await cmdReindex(db, needle);
            break;
        case 'recheck-credits':
            await cmdRecheckCredits(db, needle);
            break;
    }
}

main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
});