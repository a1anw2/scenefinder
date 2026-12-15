/** Indexing CLI entry point: find videos and run the ingestion pipeline over them. */
import { config } from './config/index.js';
import { ImageProcessor } from './pipeline/image-processor.js';
import { lmStudioClient } from './pipeline/lm-studio.js';
import { LanceDBClient } from './pipeline/lancedb.js';
import { findVideoFiles, runIngestPipeline, flushPending, hasWrittenScenes } from './pipeline/ingest.js';

function printUsage() {
    console.log(`Usage: scenefinder <path>

<path> can be:
  - A video file (e.g. movie.mp4)
  - A directory (recursively finds all video files; year folders like _movies/<year>/ are
    processed newest year first)

Videos already fully indexed are skipped; partially indexed videos resume from the last indexed
scene (see ingest.completionToleranceSeconds). Re-running over a library fills in not-yet-indexed
movies, newest year first. To force a full re-index, use \`npm run manage reindex\`.
All settings are driven from config.json.`);
}

async function flushOnSignal(signal: string) {
    console.log(`\nReceived ${signal} — flushing pending batch before exit...`);
    try {
        await flushPending();
    }
    catch (error) {
        console.error('Flush failed:', error instanceof Error ? error.message : String(error));
    }
    process.exit(130);
}

async function run() {
    process.on('SIGINT', () => void flushOnSignal('SIGINT'));
    process.on('SIGTERM', () => void flushOnSignal('SIGTERM'));

    const target = process.argv[2];
    if (!target) {
        printUsage();
        process.exit(1);
    }
    const videos = await findVideoFiles(target);
    if (videos.length === 0) {
        console.error(`No video files found in: ${target}`);
        process.exit(1);
    }
    console.log(`Found ${videos.length} video file(s):`);
    videos.forEach((v) => console.log(`  - ${v}`));
    const healthy = await lmStudioClient.healthCheck();
    if (!healthy) {
        console.error(`LM Studio is not reachable at ${config.ai.url}. Start the server and load model "${config.ai.model}".`);
        process.exit(1);
    }
    const processor = new ImageProcessor();
    const db = new LanceDBClient();
    await db.init();
    // ffmpeg extracts ahead while the vision model describes (see ingest.extractAhead).
    await runIngestPipeline(videos, db, processor);
    if (hasWrittenScenes()) {
        try {
            await db.optimize();
            console.log('\nOptimized LanceDB table.');
        }
        catch (error) {
            console.error('Failed to optimize LanceDB table:', error instanceof Error ? error.message : String(error));
        }
    }
    console.log('\nDone.');
}

run().catch((err) => {
    console.error(err);
    process.exit(1);
});