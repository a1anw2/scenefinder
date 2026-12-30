/** Subtitle CLI: backfill the library's dialogue, preview the work, or import a file by hand. */
import fs from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { config } from './config/index.js';
import { findVideoFiles } from './pipeline/ingest.js';
import { LanceDBClient } from './pipeline/lancedb.js';
import { normalizeVideoPath } from './pipeline/video-path.js';
import { resolveLibraryPath } from './status.js';
import { withSubtitleLock } from './subtitles/daemon-job.js';
import { DialogueStore } from './subtitles/dialogue-store.js';
import { importSubtitles } from './subtitles/index-movie.js';
import { findSidecars, probeMedia } from './subtitles/local-source.js';
import { planPass, runSubtitlePass } from './subtitles/pass.js';

const USAGE = `Usage: npm run subtitles -- <command>

Commands:
  backfill                 Index subtitles for every movie that needs them
    --dry-run              Only count where they would come from; changes and downloads nothing
    --limit <n>            Stop after n movies
    --video <name>         Only movies whose path contains <name>, even if already done
  status                   Movies with and without dialogue, and why
  import <video> <file>    Use this .srt for the one movie whose path contains <video>`;

async function dryRun(
    store: DialogueStore,
    library: string,
    limit: number,
    video?: string,
) {
    const { total, planned } = await planPass(store, library, video);
    const counts = {
        sidecar: 0,
        embedded: 0,
        subsource: 0,
        saved: 0,
        unreadable: 0,
    };
    for (const movie of planned.slice(0, limit)) {
        try {
            if (movie.step === 'saved') {
                counts.saved++;
            } else if ((await findSidecars(movie.videoPath)).length > 0) {
                counts.sidecar++;
            } else if ((await probeMedia(movie.videoPath)).tracks.length > 0) {
                counts.embedded++;
            } else {
                counts.subsource++;
            }
        } catch (error) {
            counts.unreadable++;
            console.error(
                `  ${movie.videoKey}: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }
    console.log(
        `${total} movies in the library, ${total - planned.length} need nothing.`,
    );
    console.log(`  ${counts.sidecar} have a subtitle file beside the movie`);
    console.log(
        `  ${counts.embedded} have an English text track inside the movie`,
    );
    console.log(`  ${counts.subsource} would be looked up on SubSource`);
    if (counts.saved)
        console.log(`  ${counts.saved} would be rebuilt from saved subtitles`);
    if (counts.unreadable)
        console.log(`  ${counts.unreadable} could not be read`);
}

async function printStatus(store: DialogueStore) {
    const statuses = [...(await store.listStatus()).values()];
    const missing = statuses.filter((s) => s.state !== 'indexed');
    for (const s of missing) {
        console.log(`  ${s.videoPath}: ${s.reason}`);
    }
    const { indexed, bySource } = await store.countMovies();
    console.log(
        `${indexed} movies searchable by dialogue ${JSON.stringify(bySource)}, ${missing.length} without subtitles.`,
    );
}

async function importFile(
    store: DialogueStore,
    library: string,
    needle: string,
    file: string,
) {
    const matches = (await findVideoFiles(library)).filter((v) =>
        normalizeVideoPath(v).toLowerCase().includes(needle.toLowerCase()),
    );
    if (matches.length !== 1) {
        throw new Error(
            `"${needle}" matches ${matches.length} movies; it must match one.\n${matches.map((m) => `  - ${normalizeVideoPath(m)}`).join('\n')}`,
        );
    }
    const [videoPath] = matches;
    const { size, mtimeMs } = await fs.stat(videoPath);
    const videoKey = normalizeVideoPath(videoPath);
    const count = await withSubtitleLock(() =>
        importSubtitles(store, { videoPath, videoKey, size, mtimeMs }, file),
    );
    console.log(`Indexed ${count} passages for ${videoKey}.`);
}

async function backfill(
    store: DialogueStore,
    library: string,
    limit: number,
    video?: string,
) {
    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort());
    process.once('SIGTERM', () => stop.abort());
    const result = await withSubtitleLock(() =>
        runSubtitlePass(store, library, { signal: stop.signal, limit, video }),
    );
    console.log(
        `Done: ${result.indexed} indexed, ${result.notFound} without subtitles, ${result.failed} failed.`,
    );
    if (result.done < result.total) {
        console.log(
            `${result.total - result.done} not reached. Run the same command again to continue.`,
        );
    }
}

async function main() {
    const { positionals, values } = parseArgs({
        allowPositionals: true,
        options: {
            'dry-run': { type: 'boolean', default: false },
            limit: { type: 'string' },
            video: { type: 'string' },
            help: { type: 'boolean', short: 'h', default: false },
        },
    });
    const [command, needle, file] = positionals;
    const limit = values.limit === undefined ? Infinity : Number(values.limit);
    const known = ['backfill', 'status', 'import'].includes(command);
    if (
        values.help ||
        !known ||
        !(limit >= 1) ||
        (command === 'import' && !file)
    ) {
        console.log(USAGE);
        process.exit(values.help ? 0 : 1);
    }
    const store = await DialogueStore.open(
        new LanceDBClient().getDbPath(),
        config.embedding.dimensions,
    );
    if (command === 'status') {
        return printStatus(store);
    }
    const library = resolveLibraryPath();
    if (!library) {
        throw new Error(
            'No library configured: set media.root or scheduler.libraryPath in config.json.',
        );
    }
    if (command === 'import') {
        return importFile(store, library, needle, file);
    }
    return values['dry-run']
        ? dryRun(store, library, limit, values.video)
        : backfill(store, library, limit, values.video);
}

main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
});
