const test = require('node:test');
const assert = require('node:assert/strict');
const { decidePredictions, decideVideo, markEligible, needsCenterLook, presetValues, SENSITIVITY_PRESETS, CONFIDENT_SCORE, SUSPICIOUS_SCORE } = require('../x-verdict.js');

// The model's three probabilities for a given adult score.
const predictions = adult => [
  { className: 'NSFL', probability: 0 },
  { className: 'NSFW', probability: adult },
  { className: 'SFW', probability: 1 - adult },
];

test('a picture is hidden from the preset’s cutoff up', () => {
  for (const [name, { threshold }] of Object.entries(SENSITIVITY_PRESETS)) {
    assert.equal(decidePredictions(predictions(threshold - 0.01), name).verdict, 'safe', name);
    assert.equal(decidePredictions(predictions(threshold), name).verdict, 'protect', name);
  }
  assert.equal(decidePredictions(predictions(0.6), 'balanced').adultScore, 0.6);
});

test('gore is not what Custos hides: only the adult score counts', () => {
  const gore = [{ className: 'NSFL', probability: 0.9 }, { className: 'NSFW', probability: 0.05 }, { className: 'SFW', probability: 0.05 }];
  assert.equal(decidePredictions(gore, 'strict').verdict, 'safe');
});

test('sensitivity presets move the operating point in the promised direction', () => {
  assert.ok(presetValues('strict').threshold < presetValues('balanced').threshold);
  assert.ok(presetValues('balanced').threshold < presetValues('lenient').threshold);
  assert.equal(presetValues('nonsense'), presetValues('balanced'), 'unknown names fall back to balanced');
  assert.equal(decidePredictions(predictions(0.6), undefined).verdict, 'protect');
});

test('fails closed when the model’s output is incomplete or impossible', () => {
  const probabilities = (...values) => ['NSFL', 'NSFW', 'SFW'].map((className, index) => ({ className, probability: values[index] }));
  for (const bad of [null, [], predictions(0.01).slice(1), probabilities(0, NaN, 1), probabilities(0, 0, 0), probabilities(0.5, 0.5, 0.5), probabilities(-1, 1, 1)]) {
    const result = decidePredictions(bad, 'balanced');
    assert.equal(result.verdict, 'protect');
    assert.equal(result.reason, 'invalid');
  }
});

test('"Not sensitive" marks are only possible for borderline detections', () => {
  const scores = adult => ({ NSFL: 0, NSFW: adult, SFW: 1 - adult });
  assert.equal(markEligible(scores(0.55)), true);
  assert.equal(markEligible(scores(CONFIDENT_SCORE)), false);
  assert.equal(markEligible(null), false);
  assert.equal(markEligible({ NSFW: 0.1 }), false, 'incomplete scores are never eligible');
});

test('the center of a wide picture is checked only when the whole looks suspicious but undecided', () => {
  assert.equal(needsCenterLook(SUSPICIOUS_SCORE - 0.01, 'balanced'), false);
  assert.equal(needsCenterLook(SUSPICIOUS_SCORE, 'balanced'), true);
  assert.equal(needsCenterLook(presetValues('balanced').threshold, 'balanced'), false, 'already hidden');
  assert.equal(needsCenterLook(0.4, 'lenient'), false);
  assert.equal(needsCenterLook(null, 'balanced'), false);
  for (const { threshold } of Object.values(SENSITIVITY_PRESETS)) assert.ok(SUSPICIOUS_SCORE < threshold);
});

// A video's looks: its thumbnail, then frames as [whole, center].
const video = (thumbnail, frames, sensitivity) =>
  decideVideo({ thumbnail, frames: frames.map(([full, crop = null]) => ({ t: 0, full, crop })) }, sensitivity).verdict;

test('one sure look hides a video; a borderline one needs a second look to support it', () => {
  assert.equal(video(CONFIDENT_SCORE, [], 'balanced'), 'protect', 'a sure thumbnail, before any frame is loaded');
  assert.equal(video(0.7, [], 'balanced'), 'safe', 'a borderline thumbnail waits for the frames');
  assert.equal(video(0.7, [[0.01], [0.2], [0.02]], 'balanced'), 'safe', 'clean frames clear it');
  assert.equal(video(0.7, [[0.01], [0.25]], 'balanced'), 'protect', 'a frame supports it');
  assert.equal(video(0.01, [[0.6], [0.02], [0.01]], 'balanced'), 'safe', 'one borderline frame is no proof');
  assert.equal(video(0.01, [[0.3], [0.6]], 'balanced'), 'protect');
  assert.equal(video(0.01, [[0.02], [CONFIDENT_SCORE]], 'balanced'), 'protect');
  assert.equal(video(undefined, [[0.4], [0.4], [0.4]], 'balanced'), 'safe', 'nothing reached the cutoff');
});

test('the center of a frame counts as that frame’s own look, not as a second one', () => {
  assert.equal(video(0.01, [[0.15, 0.9]], 'balanced'), 'protect');
  assert.equal(video(0.01, [[0.3, 0.7]], 'balanced'), 'safe');
  assert.equal(video(0.01, [[0.15, 0.7], [0.2, 0.3]], 'balanced'), 'protect');
});

test('Strict hides a video on any one look, Lenient only on two whole-picture ones', () => {
  assert.equal(video(0.25, [], 'strict'), 'protect');
  assert.equal(video(0.01, [[0.26]], 'strict'), 'protect');
  assert.equal(video(0.99, [], 'lenient'), 'safe');
  assert.equal(video(0.99, [[0.5]], 'lenient'), 'safe');
  assert.equal(video(0.99, [[0.75]], 'lenient'), 'protect');
  assert.equal(video(0.99, [[0.5, 0.99]], 'lenient'), 'safe');
});

test('a video gets extra frames from the first suspicious look on, unless it is hidden already', () => {
  const settled = (thumbnail, full) => decideVideo({ thumbnail, frames: [{ t: 0, full, crop: null }] }, 'balanced').settled;
  assert.equal(settled(0.01, 0.02), true);
  assert.equal(settled(SUSPICIOUS_SCORE, 0.02), false);
  assert.equal(settled(0.01, SUSPICIOUS_SCORE), false);
  assert.equal(settled(0.6, 0.01), false, 'a flagged thumbnail alone');
  assert.equal(settled(0.6, 0.3), true, 'hidden');
  assert.equal(settled(0.9, 0.01), true, 'hidden on one sure look');
});

test('no looks at all is no verdict against a video', () => {
  for (const name of Object.keys(SENSITIVITY_PRESETS)) {
    assert.deepEqual(decideVideo({ thumbnail: undefined, frames: [] }, name), { verdict: 'safe', adultScore: 0, settled: true });
  }
});
