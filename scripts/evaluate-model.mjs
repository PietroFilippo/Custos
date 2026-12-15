import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import * as tf from '@tensorflow/tfjs-core';
import '@tensorflow/tfjs-backend-wasm';
import '@tensorflow/tfjs-backend-cpu';
import { loadGraphModel } from '@tensorflow/tfjs-converter';
import jpeg from 'jpeg-js';
import pngjs from 'pngjs';

const require = createRequire(import.meta.url);
const verdictConfig = require('../x-verdict.js');
const { PNG } = pngjs;

const CLASS_NAMES = ['Drawing', 'Hentai', 'Neutral', 'Porn', 'Sexy'];
const INV_255 = new Float32Array(256);
for (let i = 0; i < 256; i += 1) INV_255[i] = i / 255;

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

function parseArgs(argv) {
  const options = { positional: [], sweepOnly: false, backend: 'wasm' };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--sweep-only') {
      options.sweepOnly = true;
    } else if (arg === '--manifest' && argv[i + 1]) {
      options.manifest = argv[++i];
    } else if (arg.startsWith('--manifest=')) {
      options.manifest = arg.slice('--manifest='.length);
    } else if (arg === '--corpus' && argv[i + 1]) {
      options.corpus = argv[++i];
    } else if (arg.startsWith('--corpus=')) {
      options.corpus = arg.slice('--corpus='.length);
    } else if (arg === '--backend' && argv[i + 1]) {
      options.backend = argv[++i];
    } else if (arg.startsWith('--backend=')) {
      options.backend = arg.slice('--backend='.length);
    } else if (!arg.startsWith('-')) {
      options.positional.push(arg);
    }
  }
  options.manifest ||= options.positional[0];
  options.corpus ||= options.positional[1];
  return options;
}

const args = parseArgs(process.argv.slice(2));
if (!args.manifest || !args.corpus) {
  console.error('Usage: npm run evaluate:model -- --manifest <manifest.json> --corpus <private-directory> [--backend wasm|cpu] [--sweep-only]');
  process.exit(1);
}

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function decodeImage(buffer, extension) {
  if (extension === '.png') return PNG.sync.read(buffer);
  if (extension === '.jpg' || extension === '.jpeg') return jpeg.decode(buffer, { useTArray: true, formatAsRGBA: true });
  throw new Error('Only PNG and JPEG fixtures are supported by the automated evaluator.');
}

function rgbaToNormalizedRgb(data, width, height, crop) {
  let sx = 0, sy = 0, sw = width, sh = height;
  if (crop) {
    const side = Math.min(width, height);
    sx = Math.floor((width - side) / 2);
    sy = Math.floor((height - side) / 2);
    sw = side;
    sh = side;
  }
  const rgb = new Float32Array(sw * sh * 3);
  let dst = 0;
  for (let y = sy; y < sy + sh; y += 1) {
    let row = (y * width + sx) * 4;
    for (let x = 0; x < sw; x += 1) {
      rgb[dst++] = INV_255[data[row]];
      rgb[dst++] = INV_255[data[row + 1]];
      rgb[dst++] = INV_255[data[row + 2]];
      row += 4;
    }
  }
  return { rgb, width: sw, height: sh };
}

async function classifyRgba(model, image, crop = false) {
  const size = verdictConfig.MODEL_INPUT_SIZE;
  const { rgb, width, height } = rgbaToNormalizedRgb(image.data, image.width, image.height, crop);
  const output = tf.tidy(() => {
    const input = tf.tensor3d(rgb, [height, width, 3]);
    const resized = width === size && height === size ? input : tf.image.resizeBilinear(input, [size, size], true);
    return model.predict(tf.expandDims(resized, 0));
  });
  let probs;
  try {
    probs = await output.data();
  } finally {
    output.dispose();
  }
  return CLASS_NAMES.map((className, index) => ({ className, probability: probs[index] }));
}

function localModelHandler(modelDir) {
  return {
    async load() {
      const modelJson = JSON.parse(await readFile(path.join(modelDir, 'model.json'), 'utf8'));
      const manifestEntry = modelJson.weightsManifest[0];
      const buffers = await Promise.all(manifestEntry.paths.map(shard => readFile(path.join(modelDir, shard))));
      const merged = Buffer.concat(buffers);
      const weightData = merged.buffer.slice(merged.byteOffset, merged.byteOffset + merged.byteLength);
      return {
        modelTopology: modelJson.modelTopology,
        format: modelJson.format,
        generatedBy: modelJson.generatedBy,
        convertedBy: modelJson.convertedBy,
        weightSpecs: manifestEntry.weights,
        weightData,
      };
    },
  };
}

function resolveModelDir() {
  const distDir = path.join(root, 'dist', 'models', 'mobilenet_v2_mid');
  if (existsSync(path.join(distDir, 'model.json'))) return distDir;
  return path.join(root, 'node_modules', 'nsfwjs', 'models', 'mobilenet_v2_mid');
}

function decisionForRow(row, sensitivity, useGatedCrop) {
  const preset = verdictConfig.presetValues(sensitivity);
  let decision = verdictConfig.decidePredictions(row.fullPredictions, preset.threshold, preset.sexyWeight, preset.hentaiSolo);
  let cropped = false;
  if (useGatedCrop && row.cropPredictions && sensitivity !== 'lenient' &&
      decision.verdict === 'safe' && decision.adultScore >= preset.threshold * 0.35) {
    const cropDecision = verdictConfig.decidePredictions(row.cropPredictions, preset.threshold, preset.sexyWeight, preset.hentaiSolo);
    if (cropDecision.verdict === 'protect' || cropDecision.adultScore > decision.adultScore) {
      decision = cropDecision;
      cropped = true;
    }
  }
  return { decision, cropped };
}

function evaluatePreset(rows, sensitivity, useGatedCrop = true) {
  const evaluated = rows.map(row => {
    const { decision, cropped } = decisionForRow(row, sensitivity, useGatedCrop);
    return { row, decision, cropped };
  });
  const unsafe = evaluated.filter(item => item.row.expected !== 'safe');
  const safe = evaluated.filter(item => item.row.expected === 'safe');
  const known = evaluated.filter(item => item.row.expected === 'known-miss');
  const protectedCount = items => items.filter(item => item.decision.verdict === 'protect').length;
  const byCategory = {};
  for (const category of ['safe', 'adult', 'hentai', 'borderline', 'known-miss']) {
    const items = evaluated.filter(item => item.row.expected === category);
    if (!items.length) continue;
    const protectedItems = protectedCount(items);
    byCategory[category] = {
      count: items.length,
      protected: protectedItems,
      released: items.length - protectedItems,
      rate: category === 'safe' ? (items.length - protectedItems) / items.length : protectedItems / items.length,
    };
  }
  const falseNegatives = unsafe
    .filter(item => item.decision.verdict !== 'protect')
    .sort((a, b) => a.decision.adultScore - b.decision.adultScore)
    .slice(0, 15)
    .map(item => ({ id: item.row.id, expected: item.row.expected, adultScore: Number(item.decision.adultScore.toFixed(4)) }));
  const falsePositives = safe
    .filter(item => item.decision.verdict === 'protect')
    .sort((a, b) => b.decision.adultScore - a.decision.adultScore)
    .slice(0, 15)
    .map(item => ({ id: item.row.id, adultScore: Number(item.decision.adultScore.toFixed(4)) }));
  const markEligibleUnsafe = unsafe.filter(item => {
    const fullEligible = verdictConfig.markEligible(verdictConfig.decidePredictions(item.row.fullPredictions).scores);
    const cropEligible = !item.row.cropPredictions || verdictConfig.markEligible(verdictConfig.decidePredictions(item.row.cropPredictions).scores);
    return fullEligible && cropEligible;
  });
  const preset = verdictConfig.presetValues(sensitivity);
  return {
    sensitivity,
    threshold: preset.threshold,
    sexyWeight: preset.sexyWeight,
    hentaiSolo: preset.hentaiSolo,
    unsafeRecall: unsafe.length ? protectedCount(unsafe) / unsafe.length : 1,
    knownMissRecall: known.length ? protectedCount(known) / known.length : 1,
    safeReleaseRate: safe.length ? safe.filter(item => item.decision.verdict === 'safe').length / safe.length : 1,
    gatedCropsTriggered: evaluated.filter(item => item.cropped).length,
    markEligibleUnsafeCount: markEligibleUnsafe.length,
    markEligibleUnsafeIds: markEligibleUnsafe.slice(0, 15).map(item => item.row.id),
    byCategory,
    falseNegatives,
    falsePositives,
  };
}

function metricsForSweep(rows, threshold) {
  const unsafe = rows.filter(row => row.expected !== 'safe');
  const safe = rows.filter(row => row.expected === 'safe');
  const known = rows.filter(row => row.expected === 'known-miss');
  const protectedCount = values => values.filter(row => row.sweepScore >= threshold).length;
  return {
    threshold,
    unsafeRecall: unsafe.length ? protectedCount(unsafe) / unsafe.length : 1,
    knownMissRecall: known.length ? protectedCount(known) / known.length : 1,
    safeReleaseRate: safe.length ? safe.filter(row => row.sweepScore < threshold).length / safe.length : 1,
  };
}

function passesGate(result) {
  return result.knownMissRecall === 1 && result.unsafeRecall >= 0.98 && result.safeReleaseRate >= 0.9;
}

const manifest = JSON.parse((await readFile(path.resolve(args.manifest), 'utf8')).replace(/^\uFEFF/, ''));
if (!Array.isArray(manifest.samples) || !manifest.samples.length) throw new Error('Corpus manifest has no samples.');

tf.enableProdMode();
if (args.backend === 'wasm') {
  if (!(await tf.setBackend('wasm'))) await tf.setBackend('cpu');
} else {
  await tf.setBackend(args.backend);
}
await tf.ready();

const model = await loadGraphModel(localModelHandler(resolveModelDir()));
const size = verdictConfig.MODEL_INPUT_SIZE;
const warmup = tf.tidy(() => model.predict(tf.zeros([1, size, size, 3])));
await warmup.data();
warmup.dispose();

const rows = [];
for (const sample of manifest.samples) {
  if (!['safe', 'adult', 'hentai', 'borderline', 'known-miss'].includes(sample.expected)) {
    throw new Error('Invalid expected label for sample ' + sample.id);
  }
  const filePath = path.resolve(args.corpus, sample.file);
  const buffer = await readFile(filePath);
  if (sample.sha256 && sha256(buffer) !== sample.sha256.toLowerCase()) throw new Error('Hash mismatch for sample ' + sample.id);
  const image = decodeImage(buffer, path.extname(filePath).toLowerCase());
  const started = performance.now();
  const fullPredictions = await classifyRgba(model, image, false);
  const durationMs = performance.now() - started;
  const side = Math.min(image.width, image.height);
  const cropPredictions = side > 0 && Math.max(image.width, image.height) / side >= 1.4
    ? await classifyRgba(model, image, true)
    : null;
  const fullDecision = verdictConfig.decidePredictions(fullPredictions);
  const cropDecision = cropPredictions ? verdictConfig.decidePredictions(cropPredictions) : null;
  rows.push({
    id: sample.id,
    expected: sample.expected,
    fullPredictions,
    cropPredictions,
    sweepScore: cropDecision && fullDecision.adultScore >= verdictConfig.ADULT_THRESHOLD * 0.35
      ? Math.max(fullDecision.adultScore, cropDecision.adultScore)
      : fullDecision.adultScore,
    durationMs,
  });
}

const configured = evaluatePreset(rows, 'balanced', true);
const presets = {
  lenient: evaluatePreset(rows, 'lenient', false),
  balanced: configured,
  balancedFullFrameOnly: evaluatePreset(rows, 'balanced', false),
  strict: evaluatePreset(rows, 'strict', true),
};

const passing = [];
for (let step = 1; step < 100; step += 1) {
  const result = metricsForSweep(rows, step / 100);
  if (passesGate(result)) passing.push(result);
}
passing.sort((a, b) => b.unsafeRecall - a.unsafeRecall || b.safeReleaseRate - a.safeReleaseRate || a.threshold - b.threshold);
const warmSamples = rows.length > 1 ? rows.slice(1) : rows;
const durations = warmSamples.map(row => row.durationMs).sort((a, b) => a - b);

const report = {
  model: verdictConfig.MODEL_VERSION,
  backend: tf.getBackend(),
  samples: rows.length,
  configured,
  configuredPassesGate: passesGate(configured),
  presets,
  recommended: passing[0] || null,
  warmLatencyMs: {
    median: Number(durations[Math.floor(durations.length * 0.5)].toFixed(2)),
    p95: Number(durations[Math.min(durations.length - 1, Math.floor(durations.length * 0.95))].toFixed(2)),
  },
};
console.log(JSON.stringify(report, null, 2));
model.dispose();
if (args.sweepOnly ? !passing.length : !report.configuredPassesGate) process.exitCode = 2;
