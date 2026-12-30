import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    normalizeCreditsMarker,
    isCreditsDescription,
} from '../src/pipeline/credits.ts';

const classify = (reply: string) => {
    const normalized = normalizeCreditsMarker(reply);
    return { normalized, credits: isCreditsDescription(normalized) };
};

test('genuine credit replies stay credits', () => {
    for (const reply of [
        '[CREDITS] The frame shows rolling end credits on a black background, listing crew.',
        '[CREDITS] This frame shows the Warner Bros. Pictures golden shield logo.',
        '[CREDITS] The frame shows fragments of cut-off text on a plain, light cream background.',
        '[CREDITS] This frame displays a wooden warning sign in a snowy setting, with text.',
        '[credits] Cast list over black.',
    ]) {
        const { normalized, credits } = classify(reply);
        assert.equal(credits, true, reply);
        assert.ok(normalized.startsWith('[CREDITS] '), normalized);
    }
});

// Phrasings seen in the daemon's journal, where the model used the marker to say "not credits".
test('negated markers are scenes, with the denial stripped', () => {
    const scene =
        'In a bright art gallery, a curly-haired woman studies a canvas.';
    for (const denial of [
        '[CREDITS] is not applicable here; this is a scene.',
        '[CREDITS] is not applicable; this is a scene.',
        '[CREDITS] Not applicable — this is a scene.',
        '[CREDITS] — not applicable; this is a scene.',
        '[CREDITS] — Not applicable; this is a scene.',
        '[CREDITS] Not applicable—this is a scene.',
        '[CREDITS] is not applicable—this is a scene.',
        '[CREDITS] is not applicable here—this is a scene.',
        '[CREDITS] — No, this is a scene.',
        '[CREDITS] check failed — this is a scene.',
        '[CREDITS check: not credits] This is a scene.',
        '[CREDITS] N/A.',
    ]) {
        for (const sep of ['\n', ' ']) {
            const { normalized, credits } = classify(denial + sep + scene);
            assert.equal(credits, false, denial);
            assert.equal(normalized, scene, denial);
        }
    }
});

test('a denial with no description normalizes to empty', () => {
    assert.equal(
        normalizeCreditsMarker('[CREDITS] is not applicable; this is a scene.'),
        '',
    );
    assert.equal(
        normalizeCreditsMarker('[CREDITS] check failed — this is a scene.'),
        '',
    );
});

test('the denial check only reads the first clause', () => {
    const reply =
        '[CREDITS] White text over black lists the cast. No scene is visible.';
    assert.equal(classify(reply).credits, true);
});

test('replies without a marker pass through', () => {
    const scene = 'Two women converse in a bright, modern interior.';
    assert.deepEqual(classify(`  ${scene} `), {
        normalized: scene,
        credits: false,
    });
});
