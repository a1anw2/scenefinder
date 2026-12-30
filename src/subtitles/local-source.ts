/** Finds English subtitles already on disk: files beside the movie, or text tracks inside it. */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config/index.js';
import { resolveFfprobePath } from '../pipeline/ingest.js';

/** Codecs ffmpeg can turn into SRT. The others (PGS, VobSub) are pictures of text. */
const TEXT_CODECS = new Set([
    'subrip',
    'srt',
    'ass',
    'ssa',
    'mov_text',
    'webvtt',
    'text',
]);
const ENGLISH_TAGS = new Set(['en', 'eng', 'english']);
const NEUTRAL_TAGS = new Set(['sdh', 'hi', 'cc', 'default', 'full']);
const MAX_OUTPUT_BYTES = 20 * 1024 * 1024;

export interface SubtitleTrack {
    /** ffmpeg stream index. */
    index: number;
    hearingImpaired: boolean;
}

export interface MediaInfo {
    durationSeconds: number | null;
    frameRate: number | null;
    /** English (or unlabelled) text tracks, best first. */
    tracks: SubtitleTrack[];
}

interface ProbeStream {
    index: number;
    codec_type?: string;
    codec_name?: string;
    avg_frame_rate?: string;
    disposition?: Record<string, number>;
    tags?: Record<string, string>;
}

async function runForOutput(
    command: string,
    args: string[],
    signal?: AbortSignal,
): Promise<Buffer> {
    const proc = spawn(command, args, {
        signal,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let stderr = '';
    proc.stdout.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_OUTPUT_BYTES) {
            proc.kill();
            return;
        }
        chunks.push(chunk);
    });
    proc.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-500);
    });
    const code = await new Promise<number | null>((resolve, reject) => {
        proc.on('close', resolve);
        proc.on('error', reject);
    });
    if (code !== 0) {
        throw new Error(`${path.basename(command)} failed: ${stderr.trim()}`);
    }
    return Buffer.concat(chunks);
}

/** Pick the usable subtitle tracks out of ffprobe's stream list. */
export function usableTracks(streams: ProbeStream[]): SubtitleTrack[] {
    const rank = (s: ProbeStream) =>
        (s.tags?.language && s.tags.language !== 'und' ? 0 : 2) +
        (s.disposition?.hearing_impaired ? 1 : 0);
    return streams
        .filter((s) => {
            const language = (s.tags?.language ?? 'und').toLowerCase();
            return (
                s.codec_type === 'subtitle' &&
                TEXT_CODECS.has(s.codec_name ?? '') &&
                (language === 'und' || ENGLISH_TAGS.has(language)) &&
                !s.disposition?.forced &&
                !/forced|commentary/i.test(s.tags?.title ?? '')
            );
        })
        .sort((a, b) => rank(a) - rank(b))
        .map((s) => ({
            index: s.index,
            hearingImpaired: Boolean(s.disposition?.hearing_impaired),
        }));
}

/** Duration, frame rate and usable subtitle tracks of a movie file. */
export async function probeMedia(
    videoPath: string,
    signal?: AbortSignal,
): Promise<MediaInfo> {
    const out = await runForOutput(
        resolveFfprobePath(),
        [
            '-v',
            'error',
            '-show_entries',
            'format=duration:stream=index,codec_type,codec_name,avg_frame_rate:stream_tags=language,title:stream_disposition=forced,hearing_impaired',
            '-of',
            'json',
            videoPath,
        ],
        signal,
    );
    const probe = JSON.parse(out.toString('utf-8')) as {
        streams?: ProbeStream[];
        format?: { duration?: string };
    };
    const streams = probe.streams ?? [];
    const duration = Number(probe.format?.duration);
    const [num, den] = (
        streams.find((s) => s.codec_type === 'video')?.avg_frame_rate ?? ''
    )
        .split('/')
        .map(Number);
    return {
        durationSeconds: duration > 0 ? duration : null,
        frameRate: num > 0 && den > 0 ? num / den : null,
        tracks: usableTracks(streams),
    };
}

/** Extract one embedded text track as SRT. Reads the whole movie file, so it can take a while. */
export async function extractTrack(
    videoPath: string,
    track: SubtitleTrack,
    signal?: AbortSignal,
): Promise<Buffer> {
    return runForOutput(
        config.ffmpeg.path,
        [
            '-v',
            'error',
            '-nostdin',
            '-i',
            videoPath,
            '-map',
            `0:${track.index}`,
            '-c:s',
            'srt',
            '-f',
            'srt',
            'pipe:1',
        ],
        signal,
    );
}

/** `<movie>.srt` and `<movie>.<tags>.srt` where the tags say English; plainest name first. */
export function matchSidecars(videoFile: string, siblings: string[]): string[] {
    const stem = path.parse(videoFile).name.toLowerCase();
    return siblings
        .filter((name) => {
            const lower = name.toLowerCase();
            if (!lower.endsWith('.srt') || !lower.startsWith(stem)) {
                return false;
            }
            const middle = lower.slice(stem.length, -'.srt'.length);
            return (
                middle === '' ||
                (middle.startsWith('.') &&
                    middle
                        .slice(1)
                        .split('.')
                        .every(
                            (t) => ENGLISH_TAGS.has(t) || NEUTRAL_TAGS.has(t),
                        ))
            );
        })
        .sort((a, b) => a.length - b.length || a.localeCompare(b));
}

/** Full paths of the subtitle files beside a movie. */
export async function findSidecars(videoPath: string): Promise<string[]> {
    const dir = path.dirname(videoPath);
    const names = await fs.readdir(dir);
    return matchSidecars(path.basename(videoPath), names).map((name) =>
        path.join(dir, name),
    );
}
