/** Extract the JPEG frame the indexer described for a given time offset, via ffmpeg. */
import { spawn } from 'child_process';
import fs from 'fs/promises';
import { config } from '../config/index.js';
import { exactFrameArgs, indexedFrameArgs } from './frame-sampling.js';
import { resolveVideoPath } from './video-path.js';

export interface FrameExtractionOptions {
    /** ffmpeg -q:v JPEG quality: 2 (best) – 31 (worst). Default 2. */
    quality?: number;
    /** The frame at exactly offsetSeconds, instead of the one the indexer picked for that slot. */
    exact?: boolean;
}

/**
 * Extract the frame the indexer picked for offsetSeconds and return it as an in-memory JPEG buffer
 * (no temp files). That frame is not the one at exactly offsetSeconds (see frame-sampling.ts). At
 * the very end of a video the sampling may yield nothing; the exact frame is returned then.
 */
export async function extractFrame(videoPath: string, offsetSeconds: number, options: FrameExtractionOptions = {}): Promise<Buffer> {
    if (offsetSeconds < 0) {
        throw new Error(`offsetSeconds must be >= 0, got ${offsetSeconds}`);
    }
    const quality = options.quality ?? 2;
    if (options.exact) {
        return runFfmpeg(exactFrameArgs(videoPath, offsetSeconds, quality));
    }
    const { captureInterval: interval, keyframesOnly } = config.ffmpeg;
    try {
        return await runFfmpeg(indexedFrameArgs(videoPath, offsetSeconds, quality, { interval, keyframesOnly }));
    }
    catch {
        // Nothing sampled (ffmpeg may report that as a failure). A real problem fails here again.
        return runFfmpeg(exactFrameArgs(videoPath, offsetSeconds, quality));
    }
}

/** Run ffmpeg and return the frame it writes to stdout; throws when it fails or writes none. */
async function runFfmpeg(args: string[]): Promise<Buffer> {
    const ffmpeg = spawn(config.ffmpeg.path, args);
    const chunks: Buffer[] = [];
    let stderr = '';
    ffmpeg.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
    ffmpeg.stderr.on('data', (chunk) => {
        stderr += chunk.toString();
    });
    const code = await new Promise<number | null>((resolve, reject) => {
        ffmpeg.on('close', resolve);
        ffmpeg.on('error', reject);
    });
    if (code !== 0) {
        throw new Error(`ffmpeg exited with code ${code} (${args.join(' ')}): ${stderr.trim()}`);
    }
    const frame = Buffer.concat(chunks);
    if (frame.length === 0) {
        throw new Error(`ffmpeg produced no frame data (${args.join(' ')}): ${stderr.trim()}`);
    }
    return frame;
}

/**
 * Resolve a stored (mount-independent) video_path key — e.g. a search result's `video_path` —
 * to a real file on this machine via config.media.root, then extract the frame at offsetSeconds.
 */
export async function extractFrameForScene(videoKey: string, offsetSeconds: number, options?: FrameExtractionOptions): Promise<Buffer> {
    const fullPath = resolveVideoPath(videoKey, config.media.root);
    try {
        await fs.access(fullPath);
    }
    catch {
        throw new Error(`Video file not found at resolved path "${fullPath}" (from key "${videoKey}", media.root="${config.media.root}")`);
    }
    return extractFrame(fullPath, offsetSeconds, options);
}
