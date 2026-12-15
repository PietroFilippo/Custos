// Runs the NSFW GraphModel inside a dedicated worker so inference never blocks
// the background page event loop (which also services the X response filters).
// Imports only tfjs-core, tfjs-converter, and the three backends — dropping
// tfjs-layers, tfjs-data, nsfwjs, and Node Buffer polyfills (~700 KB dead code).
import * as tf from '@tensorflow/tfjs-core';
import '@tensorflow/tfjs-backend-webgl';
import { setWasmPaths } from '@tensorflow/tfjs-backend-wasm';
import '@tensorflow/tfjs-backend-cpu';
import { loadGraphModel } from '@tensorflow/tfjs-converter';
import verdictConfig from './x-verdict.js';

const CLASS_NAMES = ['Drawing', 'Hentai', 'Neutral', 'Porn', 'Sexy'];
const INV_255 = new Float32Array(256);
for (let i = 0; i < 256; i += 1) INV_255[i] = i / 255;

let modelPromise;
let backendUsed = 'unknown';

// GPU first. Without WebGL (blocklisted drivers, hardware acceleration off,
// some virtual machines) WebAssembly classifies an image in about 55 ms where
// plain JavaScript takes over a second. setBackend reports failure by
// resolving false rather than throwing, so every step checks its result.
async function useBackend(name) {
  if (!(await tf.setBackend(name))) throw new Error(name + ' backend unavailable');
  await tf.ready();
  backendUsed = name;
}

async function pickBackend() {
  tf.enableProdMode();
  try {
    if (typeof OffscreenCanvas === 'undefined') throw new Error('OffscreenCanvas unavailable');
    // Cap WebGL texture cache at 64 MB so long scrolling sessions do not leak GPU memory.
    tf.env().set('WEBGL_DELETE_TEXTURE_THRESHOLD', 64 * 1024 * 1024);
    await useBackend('webgl');
    return;
  } catch {}
  try {
    if (typeof WebAssembly === 'undefined') throw new Error('WebAssembly unavailable');
    // The binaries ship next to this worker; nothing is fetched remotely.
    setWasmPaths(new URL('wasm/', self.location.href).href);
    await useBackend('wasm');
    return;
  } catch {}
  await useBackend('cpu');
}

function resolveModelUrl(modelUrl) {
  return modelUrl.endsWith('model.json') ? modelUrl : modelUrl + 'model.json';
}

function getModel(modelUrl) {
  if (!modelPromise) {
    modelPromise = (async () => {
      await pickBackend();
      const model = await loadGraphModel(resolveModelUrl(modelUrl));
      // Single warm-up inference pays shader compilation / kernel setup before
      // the first real image arrives.
      const size = verdictConfig.MODEL_INPUT_SIZE;
      const warmup = tf.tidy(() => model.predict(tf.zeros([1, size, size, 3])));
      await warmup.data();
      warmup.dispose();
      return model;
    })().catch(error => {
      modelPromise = undefined;
      throw error;
    });
  }
  return modelPromise;
}

// Converts N RGBA byte buffers (size x size x 4) directly into a contiguous
// normalized RGB Float32Array [0, 1], bypassing ImageData, tf.browser.fromPixels,
// toFloat, and div(255) intermediate tensor passes.
function rgbaBatchToFloat32(batch, size) {
  const pixelsPerImage = size * size;
  const output = new Float32Array(batch.length * pixelsPerImage * 3);
  let dst = 0;
  for (let b = 0; b < batch.length; b += 1) {
    const src = new Uint8ClampedArray(batch[b].pixels);
    for (let s = 0; s < src.length; s += 4) {
      output[dst++] = INV_255[src[s]];
      output[dst++] = INV_255[src[s + 1]];
      output[dst++] = INV_255[src[s + 2]];
    }
  }
  return output;
}

function predictionsFromSlice(probs, offset) {
  return [
    { className: CLASS_NAMES[0], probability: probs[offset] },
    { className: CLASS_NAMES[1], probability: probs[offset + 1] },
    { className: CLASS_NAMES[2], probability: probs[offset + 2] },
    { className: CLASS_NAMES[3], probability: probs[offset + 3] },
    { className: CLASS_NAMES[4], probability: probs[offset + 4] },
  ];
}

// Dynamic micro-batching: when idle, a single image starts immediately (zero
// added latency); any images that arrive while a forward pass is running are
// stacked into the next pass (up to 4) to amortize GPU/WASM dispatch overhead.
const pendingQueue = [];
let draining = false;

function maxBatchSize() {
  return backendUsed === 'cpu' ? 1 : 4;
}

async function runBatch(model, batch, size) {
  const standard = batch.every(item => item.width === size && item.height === size &&
    item.pixels?.byteLength === size * size * 4);
  const output = tf.tidy(() => {
    if (standard) {
      const floatData = rgbaBatchToFloat32(batch, size);
      return model.predict(tf.tensor4d(floatData, [batch.length, size, size, 3]));
    }
    const item = batch[0];
    const pixels = new Uint8ClampedArray(item.pixels);
    const rgb = new Float32Array(item.width * item.height * 3);
    for (let s = 0, d = 0; s < pixels.length; s += 4) {
      rgb[d++] = INV_255[pixels[s]];
      rgb[d++] = INV_255[pixels[s + 1]];
      rgb[d++] = INV_255[pixels[s + 2]];
    }
    const resized = tf.image.resizeBilinear(tf.tensor3d(rgb, [item.height, item.width, 3]), [size, size], true);
    return model.predict(tf.expandDims(resized, 0));
  });
  let probs;
  try {
    probs = await output.data();
  } finally {
    output.dispose();
  }
  const stride = CLASS_NAMES.length;
  for (let i = 0; i < batch.length; i += 1) {
    const message = batch[i];
    const predictions = predictionsFromSlice(probs, i * stride);
    const preset = verdictConfig.presetValues(message.sensitivity);
    const decision = verdictConfig.decidePredictions(predictions, preset.threshold, preset.sexyWeight, preset.hentaiSolo);
    self.postMessage({ type: 'result', id: message.id, ok: true, decision, backend: backendUsed });
  }
}

async function drainQueue() {
  if (draining) return;
  draining = true;
  const size = verdictConfig.MODEL_INPUT_SIZE;
  try {
    while (pendingQueue.length) {
      const first = pendingQueue[0];
      let model;
      try {
        model = await getModel(first.modelUrl);
      } catch (error) {
        pendingQueue.shift();
        self.postMessage({ type: 'result', id: first.id, ok: false, error: error?.message || 'model load failed', backend: backendUsed });
        continue;
      }
      const limit = maxBatchSize();
      const firstStandard = first.width === size && first.height === size && first.pixels?.byteLength === size * size * 4;
      const batch = [pendingQueue.shift()];
      if (firstStandard) {
        while (batch.length < limit && pendingQueue.length) {
          const next = pendingQueue[0];
          if (next.width !== size || next.height !== size || next.pixels?.byteLength !== size * size * 4) break;
          batch.push(pendingQueue.shift());
        }
      }
      try {
        await runBatch(model, batch, size);
      } catch (error) {
        const reason = error?.message || 'classification failed';
        for (const message of batch) {
          self.postMessage({ type: 'result', id: message.id, ok: false, error: reason, backend: backendUsed });
        }
      }
    }
  } finally {
    draining = false;
    if (pendingQueue.length) drainQueue();
  }
}

self.onmessage = event => {
  const message = event.data;
  if (message?.type === 'init') {
    getModel(message.modelUrl).catch(() => {});
    return;
  }
  if (message?.type !== 'classify') return;
  pendingQueue.push(message);
  drainQueue();
};
