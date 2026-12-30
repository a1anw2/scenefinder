import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DialogueStore } from '../src/subtitles/dialogue-store.ts';
import { INDEX_VERSION } from '../src/subtitles/index-movie.ts';
import { nextStep } from '../src/subtitles/pass.ts';

const chunk = (startSeconds: number, text: string, embedding: number[]) => ({
    text,
    startSeconds,
    endSeconds: startSeconds + 10,
    cues: [{ startSeconds, endSeconds: startSeconds + 10, text }],
    embedding,
});

test('dialogue search: quotes first, filter, overlap, paging, replace, reopen', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dialogue-'));
    try {
        const store = await DialogueStore.open(dir, 2);
        assert.deepEqual((await store.search('anything', [1, 0], 5, 0)).hits, []);
        const a = "_movies/1995/Ocean's {tmdb-1}.mp4";
        const b = '_movies/1996/B.mp4';
        await store.replaceDialogue(a, [
            chunk(0, 'Houston, we have a problem.', [0, 1]),
            chunk(5, 'we have a problem. Say again?', [0, 1]),
            chunk(100, 'To be or not to be.', [0, 1]),
        ], 'exact');
        await store.replaceDialogue(b, [chunk(0, 'The problem is Houston.', [1, 0])], 'unverified');

        const quoted = await store.search('we have a problem', [1, 0], 10, 0);
        assert.equal(quoted.hits[0].exact, true);
        assert.equal(quoted.hits[0].row.video_path, a);
        assert.equal(quoted.hits.filter((h) => h.row.video_path === a && h.row.start_seconds < 10).length, 1);
        assert.equal((await store.search('to be or not to be', [1, 0], 1, 0)).hits[0].row.start_seconds, 100);

        const only = await store.search('problem', [0, 1], 10, 0, b);
        assert.deepEqual(only.hits.map((h) => h.row.video_path), [b]);

        const first = await store.search('problem', [1, 0], 1, 0);
        const second = await store.search('problem', [1, 0], 1, 1);
        assert.equal(first.hasMore, true);
        assert.notEqual(first.hits[0].row.id, second.hits[0].row.id);

        await store.replaceDialogue(a, [chunk(0, 'Something else.', [0, 1])], 'exact');
        await store.optimize();
        const reopened = await DialogueStore.open(dir, 2);
        assert.ok((await reopened.search('we have a problem', [1, 0], 5, 0)).hits.every((h) => !h.exact));
        await reopened.removeMovie(a);
        assert.ok((await reopened.search('else', [0, 1], 5, 0)).hits.every((h) => h.row.video_path === b));
    } finally {
        await fs.rm(dir, { recursive: true, force: true });
    }
});

test('decides what a movie needs from its status', () => {
    const now = Date.parse('2026-12-30T00:00:00Z');
    const file = { size: 10, mtimeMs: 5000.7 };
    const status = {
        videoPath: 'x', fileSize: 10, fileMtimeMs: 5000, state: 'indexed' as const,
        source: 'subsource' as const, sync: 'unverified' as const, reason: '',
        checkedAt: '2026-12-20T00:00:00Z', indexVersion: INDEX_VERSION,
    };
    assert.equal(nextStep(undefined, file, now, 30), 'find');
    assert.equal(nextStep(status, file, now, 30), 'skip');
    assert.equal(nextStep(status, { ...file, size: 11 }, now, 30), 'find');
    assert.equal(nextStep({ ...status, indexVersion: 0 }, file, now, 30), 'reindex');
    const missed = { ...status, state: 'not_found' as const };
    assert.equal(nextStep(missed, file, now, 30), 'sidecar-only');
    assert.equal(nextStep(missed, file, now, 5), 'find');
});
