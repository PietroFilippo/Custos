(function initXVerdict(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.TabCloserXVerdict = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createXVerdict() {
  const MODEL_NAME = 'SwiftFormer-XS';
  // Cached scores carry this; change it whenever the model files change.
  const MODEL_VERSION = 'isc-xs-custos-1';
  const MODEL_PATH = 'model/model.json';
  const MODEL_INPUT_SIZE = 224;
  // In the model's output order: gore, adult, everything else. Custos acts on
  // the adult score alone.
  const CLASS_NAMES = Object.freeze(['NSFL', 'NSFW', 'SFW']);

  // User-selectable operating points: hide at this adult score or above. A
  // video gets up to seven looks, so one of them reaching the cutoff can be an
  // accident: a second look has to score at least `support` too.
  const SENSITIVITY_PRESETS = {
    lenient: { threshold: 0.75, support: 0.75 },
    balanced: { threshold: 0.5, support: 0.25 },
    strict: { threshold: 0.25, support: 0 },
  };
  // Below every cutoff, yet unusual for harmless media: worth a closer look
  // (the center of a wide picture, more frames of a video).
  const SUSPICIOUS_SCORE = 0.05;
  // Harmless media hardly ever scores this high. One look this sure hides a
  // video on its own, and can never be marked "Not sensitive".
  const CONFIDENT_SCORE = 0.8;

  // When to look at a video, as parts of its length: three frames, and three
  // more if anything seen so far was suspicious.
  const VIDEO_LOOKS = Object.freeze({ base: [0.15, 0.5, 0.85], extra: [0.3, 0.65, 0.95] });

  // Own keys only: "__proto__" or "constructor" must never select a preset.
  function presetValues(name) {
    return typeof name === 'string' && Object.hasOwn(SENSITIVITY_PRESETS, name)
      ? SENSITIVITY_PRESETS[name] : SENSITIVITY_PRESETS.balanced;
  }

  function normalizeScores(predictions) {
    const scores = {};
    for (const prediction of predictions || []) {
      if (!CLASS_NAMES.includes(prediction?.className)) continue;
      const probability = Number(prediction.probability);
      if (Number.isFinite(probability)) scores[prediction.className] = probability;
    }
    return scores;
  }

  function validScores(scores) {
    const values = CLASS_NAMES.map(name => scores?.[name]);
    return values.every(value => Number.isFinite(value) && value >= 0) &&
      Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) < 0.01;
  }

  // Anything but three probabilities that add up to one means the model did
  // not run properly, and counts as "could not check", never as safe.
  function decidePredictions(predictions, sensitivity) {
    const scores = normalizeScores(predictions);
    if (!validScores(scores)) return { verdict: 'protect', reason: 'invalid', adultScore: 1, scores };
    return {
      verdict: scores.NSFW >= presetValues(sensitivity).threshold ? 'protect' : 'safe',
      reason: 'visual',
      adultScore: scores.NSFW,
      scores,
    };
  }

  // The model sees a square, so a wide or tall picture is squeezed and its
  // subject shrinks. When such a picture looks suspicious but not clearly
  // adult, its center gets a check of its own. Lenient does without: a close
  // crop also raises the score of harmless pictures of people.
  function needsCenterLook(score, sensitivity) {
    return sensitivity !== 'lenient' && score >= SUSPICIOUS_SCORE && score < presetValues(sensitivity).threshold;
  }

  // A video is judged by every look taken at it: its thumbnail's score and
  // three to six frames ({ full, crop }, where crop is the center's score or
  // null). The best look has to reach the cutoff, and the second best has to
  // support it unless the best is sure. Lenient counts whole pictures only,
  // and wants the second look however sure the first one is.
  function decideVideo({ thumbnail, frames }, sensitivity) {
    const { threshold, support } = presetValues(sensitivity);
    const lenient = sensitivity === 'lenient';
    const looks = frames.map(frame => (lenient ? frame.full : Math.max(frame.full, frame.crop ?? 0)));
    if (Number.isFinite(thumbnail)) looks.push(thumbnail);
    const [best = 0, second = 0] = looks.sort((a, b) => b - a);
    const supported = second >= support || (!lenient && best >= CONFIDENT_SCORE);
    const verdict = best >= threshold && supported ? 'protect' : 'safe';
    return {
      verdict,
      adultScore: best,
      // Three frames are enough: they hide the video, or nothing seen so far
      // was suspicious. Otherwise it gets three more.
      settled: verdict === 'protect' || best < SUSPICIOUS_SCORE,
    };
  }

  // "Not sensitive" marks are for borderline calls only. A confident
  // detection can never be marked, whatever the sensitivity preset.
  function markEligible(scores) {
    return validScores(scores) && scores.NSFW < CONFIDENT_SCORE;
  }

  return {
    CLASS_NAMES,
    CONFIDENT_SCORE,
    MODEL_INPUT_SIZE,
    MODEL_NAME,
    MODEL_PATH,
    MODEL_VERSION,
    SENSITIVITY_PRESETS,
    SUSPICIOUS_SCORE,
    VIDEO_LOOKS,
    decidePredictions,
    decideVideo,
    markEligible,
    needsCenterLook,
    normalizeScores,
    presetValues,
  };
});
