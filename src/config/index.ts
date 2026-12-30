/**
 * Application configuration — loads config.json from the project root, falling back to defaults.
 */
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface AppConfig {
    ai: {
        url: string;
        model: string;
    };
    embedding: {
        model: string;
        dimensions: number;
        cacheDir: string;
    };
    lancedb: {
        path: string;
        tableName: string;
        batchSize: number;
    };
    search: {
        // Two hits from the same video closer together than this (in seconds) collapse to the
        // better-ranked one at query time. Keep it at 2-3x captureInterval. 0 disables dedup.
        dedupWindowSeconds: number;
    };
    ingest: {
        // Mean absolute pixel difference (0-255, on a 16x16 grayscale signature) below which a frame
        // is treated as a near-duplicate of the previous one and reuses its description instead of
        // calling the vision model. Higher = more aggressive skipping (measured on real footage:
        // adjacent frames in action-heavy movies sit around a MAD of ~27 median; 10 skips roughly
        // every sixth frame). 0 disables the check.
        duplicateThreshold: number;
        // A video counts as fully indexed when its last stored scene is within this many seconds of
        // the end (ffprobe duration). The slack exists because end credits and other skipped frames
        // leave legitimate holes at the tail. Anything earlier means "interrupted — resume from the
        // last indexed offset".
        completionToleranceSeconds: number;
        // How many movies ffmpeg may extract ahead of the one the vision model is describing.
        // Keeps the model busy across movie boundaries; each extracted movie takes roughly 50 MB
        // of frames in ffmpeg.outputDir. 0 still overlaps extraction and description within a
        // movie, but waits for the model before starting the next movie.
        extractAhead: number;
    };
    media: {
        // Mount root that "_movies/<year>/<name>" keys (see pipeline/video-path.ts) are resolved
        // against on this machine, to turn a stored video_path back into a real file for ffmpeg.
        root: string;
    };
    image: {
        width: number;
        height: number;
        quality: number;
        thumbnailWidth: number;
        thumbnailHeight: number;
    };
    ffmpeg: {
        path: string;
        inputPath: string;
        outputDir: string;
        captureInterval: number; // seconds
        // Decode only keyframes during indexing (-skip_frame nokey): each captured frame is the
        // keyframe at or before its slot instead of the exact instant, for a fraction of the CPU.
        keyframesOnly: boolean;
    };
    server: {
        host: string; // bind address, e.g. '0.0.0.0'
        port: number;
        // Base URL clients can actually reach (0.0.0.0 isn't a valid client-facing address), embedded
        // in image_url values returned by the search_scene MCP tool, e.g. 'http://your-server:19720'.
        publicUrl: string;
        // Shared secret required on /mcp (Authorization: Bearer) and /image (?token=) requests;
        // /status and /status.json accept either.
        // Empty disables auth entirely — auth is opt-in, not required.
        authToken: string;
    };
    cache: {
        dir: string; // extracted frame cache, keyed by LanceDB row id
        maxAgeHours: number;
    };
    subtitles: {
        // Whether the daemon fetches and indexes subtitles, and the server offers search_dialogue.
        enabled: boolean;
        // Where fetched subtitles are kept, so re-indexing never downloads them again.
        dir: string;
        // Days before a movie that had no subtitles is looked up again.
        retryDays: number;
        // Lock file that keeps the daemon and `npm run subtitles` from running a pass together.
        lockFile: string;
        // Empty apiKey: only subtitles already on disk are indexed.
        subsource: { apiKey: string };
    };
    scheduler: {
        // Nightly indexing scheduler used by the daemon (`npm run daemon`).
        enabled: boolean;
        // Local time of day (24h, "HH:MM") at which the nightly pass runs.
        time: string;
        // Also run a full pass once at startup (fills gaps latest-year-first, cheap for a fully
        // indexed library since completed movies are skipped).
        indexOnStartup: boolean;
        // Directory to scan for videos. Defaults at runtime to `<media.root>/_movies` when empty.
        libraryPath: string;
        // Lock file guarding against two daemons (server + indexer) fighting over port 19720.
        // Empty disables the lock.
        lockFile: string;
    };
}

const defaults: AppConfig = {
    ai: {
        url: 'http://localhost:1234',
        model: 'gemma-7b',
    },
    embedding: {
        model: 'Xenova/all-MiniLM-L6-v2',
        dimensions: 384,
        cacheDir: './.cache',
    },
    lancedb: {
        path: './lancedb.db',
        tableName: 'scenes',
        batchSize: 50,
    },
    search: {
        dedupWindowSeconds: 40,
    },
    ingest: {
        duplicateThreshold: 10,
        completionToleranceSeconds: 300,
        extractAhead: 2,
    },
    media: {
        root: '',
    },
    image: {
        width: 512,
        height: 512,
        quality: 85,
        thumbnailWidth: 512,
        thumbnailHeight: 512,
    },
    ffmpeg: {
        path: 'ffmpeg',
        inputPath: './input/video.mp4',
        outputDir: './output/frames',
        captureInterval: 20,
        keyframesOnly: true,
    },
    server: {
        host: '0.0.0.0',
        port: 19720,
        publicUrl: 'http://localhost:19720',
        authToken: '',
    },
    cache: {
        dir: './cache/frames',
        maxAgeHours: 24,
    },
    subtitles: {
        enabled: false,
        dir: './data/subtitles',
        retryDays: 30,
        lockFile: './scenefinder-subtitles.pid',
        subsource: { apiKey: '' },
    },
    scheduler: {
        enabled: true,
        time: '03:00',
        indexOnStartup: true,
        libraryPath: '',
        lockFile: './scenefinder-daemon.pid',
    },
};

function deepMerge(
    target: Record<string, unknown>,
    source: Record<string, unknown>,
): Record<string, unknown> {
    const result = { ...target };
    for (const key of Object.keys(source)) {
        const sVal = source[key];
        const tVal = result[key];
        if (
            sVal != null &&
            tVal != null &&
            typeof sVal === 'object' &&
            !Array.isArray(sVal) &&
            typeof tVal === 'object' &&
            !Array.isArray(tVal)
        ) {
            result[key] = deepMerge(
                tVal as Record<string, unknown>,
                sVal as Record<string, unknown>,
            );
        } else {
            result[key] = sVal;
        }
    }
    return result;
}

function mergeConfig(
    defaults: AppConfig,
    userConfig: Partial<AppConfig>,
): AppConfig {
    return deepMerge(
        defaults as unknown as Record<string, unknown>,
        userConfig as unknown as Record<string, unknown>,
    ) as unknown as AppConfig;
}

const configPath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../../config.json',
);
let userConfig: Partial<AppConfig> = {};
try {
    userConfig = JSON.parse(
        readFileSync(configPath, 'utf-8'),
    ) as Partial<AppConfig>;
} catch (error) {
    // Fall back to defaults, but say so: config.json is gitignored, so a fresh clone or deploy
    // runs without it, and the defaults leave no library path, no auth and a localhost LLM.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        console.warn(
            `config.json not found at ${configPath} — using built-in defaults. Copy config-sample.json to config.json and edit it.`,
        );
    } else {
        console.warn(
            `config.json at ${configPath} could not be read or parsed — using built-in defaults:`,
            error instanceof Error ? error.message : String(error),
        );
    }
}

export const config: AppConfig = mergeConfig(defaults, userConfig);
