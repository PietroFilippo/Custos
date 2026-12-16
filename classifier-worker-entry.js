// Runs the image classifier in a dedicated worker so inference never blocks
// the background page event loop (which also services the X response filters).
// Imports only tfjs-core, tfjs-converter, and the three backends.
import * as tf from '@tensorflow/tfjs-core';
import '@tensorflow/tfjs-backend-webgl';
import { setWasmPaths } from '@tensorflow/tfjs-backend-wasm';
import '@tensorflow/tfjs-backend-cpu';
import { loadGraphModel } from '@tensorflow/tfjs-converter';
import verdictConfig from './x-verdict.js';

const { CLASS_NAMES, MODEL_INPUT_SIZE: SIZE } = verdictConfig;

let options;
let modelPromise;
let backendUsed = 'unknown';

// GPU first. Without WebGL (blocklisted drivers, hardware acceleration off,
// some virtual machines) WebAssembly still classifies an image in about a
// tenth of a second, where plain JavaScript takes seconds. setBackend reports
// failure by resolving false rather than throwing, so its result is checked.
async function useBackend(name) {
  if (!(await tf.setBackend(name))) throw new Error(name + ' backend unavailable');
  await tf.ready();
  backendUsed = name;
}

async function pickBackend() {
  tf.enableProdMode();
  try {
    if (!options.gpu || typeof OffscreenCanvas === 'undefined') throw new Error('no WebGL');
    // Layers that differ only in size share one compiled shader. Compiling
    // them is most of the start-up time, and this halves it.
    tf.env().set('WEBGL_USE_SHAPES_UNIFORMS', true);
    // Cap the WebGL texture cache at 64 MB so long scrolling sessions do not leak GPU memory.
    tf.env().set('WEBGL_DELETE_TEXTURE_THRESHOLD', 64 * 1024 * 1024);
    await useBackend('webgl');
    // After a driver reset or sleep the browser can take the GPU context
    // away. Pending results then never arrive, so the page side starts over.
    tf.backend().gpgpu.gl.canvas.addEventListener('webglcontextlost', () => self.postMessage({ type: 'lost' }));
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

function getModel() {
  if (!modelPromise) {
    modelPromise = (async () => {
      await pickBackend();
      const model = await loadGraphModel(options.modelUrl);
      // One warm-up pass compiles the shaders before the first real image arrives.
      const warmup = tf.tidy(() => model.predict(tf.zeros([1, SIZE, SIZE, 3])));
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

const INV_255 = Float32Array.from({ length: 256 }, (_, value) => value / 255);

function inputTensor(pixels) {
  const rgba = new Uint8ClampedArray(pixels);
  if (rgba.length !== SIZE * SIZE * 4) throw new Error('invalid pixels');
  const rgb = new Float32Array(SIZE * SIZE * 3);
  for (let from = 0, to = 0; from < rgba.length; from += 4) {
    rgb[to++] = INV_255[rgba[from]];
    rgb[to++] = INV_255[rgba[from + 1]];
    rgb[to++] = INV_255[rgba[from + 2]];
  }
  return tf.tensor4d(rgb, [1, SIZE, SIZE, 3]);
}

async function classify({ pixels, sensitivity }) {
  const model = await getModel();
  const output = tf.tidy(() => model.predict(inputTensor(pixels)));
  let probabilities;
  try {
    probabilities = await output.data();
  } finally {
    output.dispose();
  }
  const decision = verdictConfig.decidePredictions(
    CLASS_NAMES.map((className, index) => ({ className, probability: probabilities[index] })),
    sensitivity,
  );
  if (decision.reason !== 'visual') throw new Error('invalid model output');
  return decision;
}

// On the GPU up to four images are in progress at once, each as a pass of its
// own. Stacking images into one pass is slower per image, and WebGL compiles
// its shaders again for every stack size it has not met (seconds each time).
// The other backends compute on this thread, so there it is one at a time.
const queue = [];
let running = 0;

function drainQueue() {
  while (queue.length && running < (backendUsed === 'webgl' ? 4 : 1)) {
    const message = queue.shift();
    running += 1;
    classify(message).then(
      decision => ({ ok: true, decision }),
      error => ({ ok: false, error: error?.message || 'classification failed' }),
    ).then(result => {
      self.postMessage({ type: 'result', id: message.id, backend: backendUsed, ...result });
      running -= 1;
      drainQueue();
    });
  }
}

self.onmessage = event => {
  const message = event.data;
  if (message?.type === 'init') {
    options = message;
    getModel().then(
      () => self.postMessage({ type: 'ready', backend: backendUsed }),
      () => {}, // the first classification reports the error
    );
  } else if (message?.type === 'classify') {
    queue.push(message);
    drainQueue();
  }
};
