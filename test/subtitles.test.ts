import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import { cleanText, decodeSubtitle, parseSrt, toSrt } from '../src/subtitles/parse.ts';
import { chunkCues } from '../src/subtitles/chunk.ts';
import { pickMovie, rankSubtitles, rejectionReason } from '../src/subtitles/candidates.ts';
import { matchSidecars, usableTracks } from '../src/subtitles/local-source.ts';
import { readSrtFiles } from '../src/subtitles/zip.ts';
import { bestCue } from '../src/subtitles/dialogue-search.ts';
import { SubSourceClient, SubSourceStopError } from '../src/subtitles/subsource.ts';

const cue = (startSeconds: number, text: string, length = 2) => ({
    startSeconds,
    endSeconds: startSeconds + length,
    text,
});

/** A zip with one entry, laid out as the format requires. */
export function makeZip(name: string, content: Buffer): Buffer {
    const packed = deflateRawSync(content);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(name.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(8, 10);
    dir.writeUInt32LE(packed.length, 20);
    dir.writeUInt32LE(content.length, 24);
    dir.writeUInt16LE(name.length, 28);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(30 + name.length + packed.length, 16);
    return Buffer.concat([local, Buffer.from(name), packed, dir, Buffer.from(name), end]);
}

test('parses cues with markup, labels, sounds, adverts and missing blank lines', () => {
    const srt =
        '\uFEFF1\r\n00:00:01,500 --> 00:00:03,000\r\n<i>- Houston, we have</i>\r\n- a problem.\r\n' +
        '2\r\n00:00:04,000 --> 00:00:05,000\r\n[door slams]\r\n\r\n' +
        '3\r\n00:00:06,000 --> 00:00:07,000\r\nJIM LOVELL: 1995 (sighs) was good.\r\n\r\n' +
        '4\r\n00:00:08,000 --> 00:00:09,000\r\nSubtitles by explosiveskull\r\n';
    assert.deepEqual(
        parseSrt(srt).map((c) => [c.startSeconds, c.text]),
        [[1.5, 'Houston, we have a problem.'], [6, '1995 was good.']],
    );
});

test('ordinary lines are not mistaken for adverts or labels', () => {
    for (const line of ['I was sent by my father.', 'Note: be careful.', 'Stand by the door.']) {
        assert.equal(parseSrt(`1\n00:00:01,000 --> 00:00:02,000\n${line}\n`)[0]?.text, line);
    }
    assert.equal(cleanText('♪ Sing it ♪'), 'Sing it');
});

test('decodes Windows-1252 and round-trips SRT', () => {
    assert.equal(decodeSubtitle(Buffer.from([0x63, 0x61, 0x66, 0xe9])), 'café');
    const cues = [cue(3723.456, 'Hello.')];
    assert.deepEqual(parseSrt(toSrt(cues)), cues);
});

test('chunks overlap by one cue but never across a pause, and lose nothing', () => {
    const cues = Array.from({ length: 30 }, (_, i) => cue(i * 3, `line ${i}`));
    cues.push(cue(200, 'after the pause'));
    const chunks = chunkCues(cues);
    assert.equal(chunks[1].cues[0], chunks[0].cues.at(-1));
    assert.deepEqual(chunks.at(-1)!.cues, [cues.at(-1)]);
    assert.equal(new Set(chunks.flatMap((c) => c.cues)).size, cues.length);
    assert.ok(chunks.every((c) => c.endSeconds - c.startSeconds <= 20));
});

const movie = (movieId: number, title: string, releaseYear: number, tmdbId: string | null = null) =>
    ({ movieId, title, releaseYear, tmdbId, type: 'movie' });

test('picks a movie by id, then by title and year, and never guesses', () => {
    const wanted = { title: 'Alien - Covenant', year: 2017, tmdbId: '126889' };
    assert.equal(pickMovie([movie(1, 'Alien: Covenant', 2017)], wanted)?.movieId, 1);
    assert.equal(pickMovie([movie(1, 'Alien: Covenant', 2016)], wanted)?.movieId, 1);
    assert.equal(pickMovie([movie(1, 'Alien: Covenant', 2012)], wanted), null);
    assert.equal(pickMovie([movie(1, 'Alien: Covenant', 2017, '5')], wanted), null);
    assert.equal(pickMovie([movie(1, 'Other', 1990, '126889')], wanted)?.movieId, 1);
    assert.equal(
        pickMovie([movie(1, 'Alien Covenant', 2017), movie(2, 'Alien: Covenant', 2017)], wanted),
        null,
    );
});

test('prefers the matching frame rate and complete subtitles', () => {
    const ranked = rankSubtitles(
        [
            { subtitleId: 1, framerate: '25', downloads: 90000 },
            { subtitleId: 2, framerate: '23.976', foreignParts: true },
            { subtitleId: 3, framerate: '23.976', hearingImpaired: true },
            { subtitleId: 4, framerate: '23.976' },
        ],
        24000 / 1001,
    );
    assert.deepEqual(ranked.map((s) => s.subtitleId), [4, 3, 2, 1]);
});

test('rejects subtitles that cannot fit', () => {
    const full = (text: string, gap = 60) =>
        Array.from({ length: 100 }, (_, i) => cue(i * gap, text));
    const english = 'What is that you have there?';
    assert.equal(rejectionReason(full(english), 6000), null);
    assert.match(rejectionReason(full(english), 5000)!, /past the end/);
    assert.match(rejectionReason(full(english, 20), 6000)!, /stops well before/);
    assert.match(rejectionReason(full('Je ne sais pas où il est'), 6000)!, /English/);
    assert.match(rejectionReason([cue(1, english)], 6000)!, /only 1/);
});

test('finds sidecars and usable tracks', () => {
    assert.deepEqual(
        matchSidecars('Up {tmdb-1}.mp4', [
            'Up {tmdb-1}.en.sdh.srt', 'Up {tmdb-1}.srt', 'Up {tmdb-1}.fr.srt',
            'Up {tmdb-1}.en.forced.srt', 'Up {tmdb-1}.mp4', 'Up {tmdb-1}0.srt',
        ]),
        ['Up {tmdb-1}.srt', 'Up {tmdb-1}.en.sdh.srt'],
    );
    const s = (index: number, codec_name: string, language: string, forced = 0) =>
        ({ index, codec_type: 'subtitle', codec_name, tags: { language }, disposition: { forced } });
    assert.deepEqual(
        usableTracks([
            s(2, 'hdmv_pgs_subtitle', 'eng'), s(3, 'subrip', 'und'), s(4, 'subrip', 'eng', 1),
            s(5, 'mov_text', 'eng'), s(6, 'subrip', 'fre'),
        ]).map((t) => t.index),
        [5, 3],
    );
});

test('reads srt files from a zip and refuses junk and oversized entries', () => {
    const [file] = readSrtFiles(makeZip('a/b.srt', Buffer.from('hello')));
    assert.equal(file.bytes.toString(), 'hello');
    assert.deepEqual(readSrtFiles(makeZip('readme.txt', Buffer.from('x'))), []);
    assert.throws(() => readSrtFiles(Buffer.from('<html>not a zip at all</html>')));
    assert.throws(() => readSrtFiles(makeZip('big.srt', Buffer.alloc(6 * 1024 * 1024))));
});

test('locates the line a quote starts on', () => {
    const cues = [cue(1, "I'm not sure."), cue(4, "You can't handle"), cue(7, 'the truth!')];
    assert.equal(bestCue(cues, 'cant handle the truth'), 1);
    assert.equal(bestCue(cues, 'some truth about the thing'), 2);
    assert.equal(bestCue(cues, 'zebra'), 0);
});

test('SubSource: waits out a short limit, stops on the daily limit or a bad key', async () => {
    const client = (...answers: Array<() => Response>) =>
        new SubSourceClient('k', {
            spacingMs: 0,
            fetch: (async () => answers.shift()!()) as typeof fetch,
        });
    const ok = () => Response.json({ data: [movie(1, 'Up', 2009)] });
    const limited = (headers: Record<string, string>) => () => new Response('', { status: 429, headers });
    const soon = { 'x-ratelimit-reset': new Date().toISOString() };
    assert.equal((await client(limited(soon), ok).searchMovies('Up')).length, 1);
    await assert.rejects(client(limited({ 'x-ratelimit-remaining-day': '0' })).searchMovies('Up'), SubSourceStopError);
    await assert.rejects(client(() => new Response('', { status: 401 })).searchMovies('Up'), SubSourceStopError);
    assert.deepEqual(await client(() => new Response('', { status: 404 })).searchMovies('Up'), []);
    await assert.rejects(client(() => new Response('', { status: 500 })).searchMovies('Up'), /500/);
});

test('SubSource: pauses longer after each error in a row, and obeys Retry-After', async () => {
    const sentAt: number[] = [];
    const answers = [500, 500, 200, 200, 429];
    const client = new SubSourceClient('k', {
        spacingMs: 0,
        errorBackoffMs: 100,
        fetch: (async () => {
            sentAt.push(Date.now());
            const status = answers.shift()!;
            return status === 200
                ? Response.json({ data: [] })
                : new Response('', { status, headers: { 'retry-after': '3600' } });
        }) as typeof fetch,
    });
    await assert.rejects(client.searchMovies('a'));
    await assert.rejects(client.searchMovies('a'));
    await client.searchMovies('a');
    await client.searchMovies('a');
    await assert.rejects(client.searchMovies('a'), SubSourceStopError);
    const gaps = sentAt.slice(1).map((t, i) => t - sentAt[i]);
    assert.ok(gaps[0] >= 95 && gaps[1] >= 195 && gaps[2] < 95, String(gaps));
    assert.equal(sentAt.length, 5);
});
