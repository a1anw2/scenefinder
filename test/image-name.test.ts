import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    buildImageFileName,
    movieSlugFromTitle,
    movieSlugFromVideoKey,
    parseImageFileName,
    videoKeysMatchingSlug,
} from '../src/image-name.ts';

test('movieSlugFromTitle builds PascalCase slug', () => {
    assert.equal(movieSlugFromTitle('A Few Good Men'), 'AFewGoodMen');
    assert.equal(movieSlugFromTitle('Up in the Air'), 'UpInTheAir');
});

test('buildImageFileName uses rounded seconds', () => {
    const key = '_movies/1992/A Few Good Men {tmdb-437}.mp4';
    assert.equal(buildImageFileName(key, 431.2), 'AFewGoodMen-431secs.jpg');
    assert.equal(
        buildImageFileName(key, 431),
        movieSlugFromVideoKey(key) + '-431secs.jpg',
    );
});

test('parseImageFileName round-trips buildImageFileName', () => {
    const name = buildImageFileName('_movies/2009/Star Trek {tmdb-1}.mkv', 125);
    assert.deepEqual(parseImageFileName(name), { slug: 'StarTrek', seconds: 125 });
    assert.equal(parseImageFileName('not-a-valid-name.jpg'), null);
});

test('videoKeysMatchingSlug finds one movie', () => {
    const keys = [
        '_movies/1992/A Few Good Men {tmdb-1}.mp4',
        '_movies/1993/Philadelphia {tmdb-2}.mp4',
    ];
    assert.deepEqual(videoKeysMatchingSlug(keys, 'AFewGoodMen'), [
        '_movies/1992/A Few Good Men {tmdb-1}.mp4',
    ]);
});