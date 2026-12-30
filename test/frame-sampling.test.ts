import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { extractFrame } from '../src/pipeline/frame-extractor.ts';
import {
    exactFrameArgs,
    indexedFrameArgs,
    keyframeArgs,
    samplingFilter,
} from '../src/pipeline/frame-sampling.ts';

const INTERVAL = 20;
const DURATION = 187;
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
let dir = '';

before(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'scenefinder-frames-'));
});
after(() => rmSync(dir, { recursive: true, force: true }));

const run = (args: string[]) =>
    execFileSync('ffmpeg', ['-v', 'error', ...args], {
        maxBuffer: 1 << 26,
    });

/** A video whose brightness goes up by one each second, with a keyframe every `gop` frames. */
function makeVideo(gop: number): string {
    const file = path.join(dir, `gop${gop}.mp4`);
    run([
        ...['-y', '-f', 'lavfi', '-i'],
        `color=black:s=64x64:r=10:d=${DURATION},geq=lum='20+floor(T)':cb=128:cr=128`,
        ...['-c:v', 'libx264', '-preset', 'ultrafast', '-qp', '0'],
        ...['-g', String(gop), '-keyint_min', String(gop)],
        ...['-sc_threshold', '0', file],
    ]);
    return file;
}

const brightness = async (jpeg: Buffer) =>
    (await sharp(jpeg).greyscale().stats()).channels[0].mean;

/** Every frame as the indexer extracts it: frame n stands for (n - 1) * INTERVAL. */
function indexFrames(video: string, keyframesOnly: boolean): Buffer[] {
    const out = mkdtempSync(path.join(dir, 'index-'));
    run([
        ...keyframeArgs(keyframesOnly),
        ...['-i', video, '-vf', samplingFilter(INTERVAL)],
        ...['-q:v', '2', path.join(out, 'frame_%04d.jpg')],
    ]);
    return readdirSync(out)
        .sort()
        .map((name) => readFileSync(path.join(out, name)));
}

// Keyframes 5 s, 6.9 s and 13 s apart: in the last, some slots are filled by an earlier keyframe.
for (const gop of [50, 69, 130]) {
    for (const keyframesOnly of [true, false]) {
        test(
            `serves the indexed frame (keyframe every ${gop / 10} s, keyframesOnly ${keyframesOnly})`,
            { skip: !hasFfmpeg && 'ffmpeg is not installed' },
            async () => {
                const video = makeVideo(gop);
                const frames = indexFrames(video, keyframesOnly);
                assert.ok(frames.length >= 9);
                for (const [i, frame] of frames.entries()) {
                    const served = run(
                        indexedFrameArgs(video, i * INTERVAL, 2, {
                            interval: INTERVAL,
                            keyframesOnly,
                        }),
                    );
                    assert.ok(served.length > 0, `no frame at slot ${i}`);
                    const [want, got] = [
                        await brightness(frame),
                        await brightness(served),
                    ];
                    assert.ok(
                        Math.abs(want - got) < 0.5,
                        `slot ${i}: indexed ${want}, served ${got}`,
                    );
                }
            },
        );
    }
}

test(
    'the frame at the exact timestamp is not the indexed one',
    { skip: !hasFfmpeg && 'ffmpeg is not installed' },
    async () => {
        const video = makeVideo(50);
        const indexed = await brightness(indexFrames(video, true)[2]);
        const exact = await brightness(run(exactFrameArgs(video, 40, 2)));
        assert.ok(indexed - exact > 3);
    },
);

test(
    'past the last sampled frame, the exact frame is served; past the end it fails',
    { skip: !hasFfmpeg && 'ffmpeg is not installed' },
    async () => {
        const video = makeVideo(50);
        const at = DURATION - 1;
        const frame = await extractFrame(video, at);
        const exact = await brightness(run(exactFrameArgs(video, at, 2)));
        assert.ok(Math.abs((await brightness(frame)) - exact) < 0.5);
        await assert.rejects(extractFrame(video, DURATION + 60));
    },
);
