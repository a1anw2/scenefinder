import { test } from 'node:test';
import assert from 'node:assert/strict';
import { uncoveredOffsets } from '../src/pipeline/gaps.ts';

const seg = (startSeconds: number, endSeconds: number) => ({
    startSeconds,
    endSeconds,
});

test('no segments, no gaps', () => {
    assert.deepEqual(uncoveredOffsets([], 20), []);
});

test('finds frames between segments, ignoring the tail', () => {
    // Frames at 0..140. 0-40 covered, 60 skipped, 80-100 covered, 120 skipped, 140 covered.
    const segments = [seg(140, 160), seg(0, 60), seg(80, 120)];
    assert.deepEqual(uncoveredOffsets(segments, 20), [60, 120]);
});

test('a leading gap (opening credits) is found', () => {
    assert.deepEqual(uncoveredOffsets([seg(60, 100)], 20), [0, 20, 40]);
});

test('overlapping segments still count as covered', () => {
    assert.deepEqual(
        uncoveredOffsets([seg(0, 200), seg(20, 40), seg(60, 80)], 20),
        [],
    );
});
