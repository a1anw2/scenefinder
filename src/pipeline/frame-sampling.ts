/**
 * The ffmpeg arguments that pick frames, shared by the indexer and by single-frame extraction so
 * that the picture served for a scene is the one its description was written from.
 *
 * `fps=1/N` rounds to the nearest slot: the frame it writes for slot t is the last one before
 * t + N/2, not the one at t. Seeking straight to t would show a frame up to N/2 seconds earlier.
 */
export interface SamplingOptions {
    /** Seconds between indexed frames (config.ffmpeg.captureInterval). */
    interval: number;
    /** Whether the indexer decodes keyframes only (config.ffmpeg.keyframesOnly). */
    keyframesOnly: boolean;
}

/** Input options that limit decoding to keyframes; they go before `-i`. */
export function keyframeArgs(keyframesOnly: boolean): string[] {
    return keyframesOnly ? ['-skip_frame', 'nokey'] : [];
}

/** The filter that keeps one frame per interval. */
export function samplingFilter(interval: number): string {
    return `fps=1/${interval}`;
}

/** Arguments that write, as one JPEG on stdout, the frame the indexer picked for offsetSeconds. */
export function indexedFrameArgs(
    videoPath: string,
    offsetSeconds: number,
    quality: number,
    { interval, keyframesOnly }: SamplingOptions,
): string[] {
    // Start one slot early: with keyframes far apart, the frame that fills this slot can sit
    // before it, and a seek drops everything ahead of the seek point. start_time=0 makes the
    // filter count slots from the seek point even when the first frame comes later.
    const lead = offsetSeconds >= interval ? 1 : 0;
    const start = offsetSeconds - lead * interval;
    return [
        ...keyframeArgs(keyframesOnly),
        ...(start > 0 ? ['-ss', String(start)] : []),
        '-i',
        videoPath,
        '-vf',
        `${samplingFilter(interval)}:start_time=0,select=gte(n\\,${lead})`,
        ...jpegOutputArgs(quality),
    ];
}

/** Arguments that write the frame at exactly offsetSeconds, as one JPEG on stdout. */
export function exactFrameArgs(
    videoPath: string,
    offsetSeconds: number,
    quality: number,
): string[] {
    return [
        '-ss',
        String(offsetSeconds),
        '-i',
        videoPath,
        ...jpegOutputArgs(quality),
    ];
}

function jpegOutputArgs(quality: number): string[] {
    return [
        '-frames:v',
        '1',
        '-q:v',
        String(quality),
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        'pipe:1',
    ];
}
