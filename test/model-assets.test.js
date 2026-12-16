const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { CLASS_NAMES, MODEL_PATH } = require('../x-verdict.js');

// The repo root is loadable as a dev extension, so every asset the classifier
// fetches at runtime must exist here — a missing model fails closed and
// silently censors all media (verdict 'protect', reason 'error').
const modelJsonPath = path.join(__dirname, '..', MODEL_PATH);

test('sacred-art assets and the generated list exist in the loadable extension root', () => {
  const artDir = path.join(__dirname, '..', 'assets', 'sacred-art');
  const paintings = fs.readdirSync(artDir).filter(file => /\.(?:jpe?g|png|webp)$/i.test(file));
  assert.ok(paintings.length > 0, 'assets/sacred-art has no images');
  const listPath = path.join(__dirname, '..', 'sacred-art-list.js');
  assert.ok(fs.existsSync(listPath), 'sacred-art-list.js is missing — run `npm run build`');
  const listed = JSON.parse(fs.readFileSync(listPath, 'utf8').replace('globalThis.TabCloserSacredArt = ', '').replace(/;\s*$/, ''));
  assert.deepEqual(listed.map(entry => entry.file).sort(), paintings.sort(), 'generated list must match the assets directory');
  for (const entry of listed) {
    assert.ok(Number.isFinite(entry.aspect) && entry.aspect > 0,
      'every painting needs a parsed aspect ratio for shape matching: ' + entry.file);
  }
});

test('the WebAssembly classifier fallback ships in the loadable extension root', () => {
  for (const file of ['tfjs-backend-wasm.wasm', 'tfjs-backend-wasm-simd.wasm']) {
    const wasmPath = path.join(__dirname, '..', 'wasm', file);
    assert.ok(fs.existsSync(wasmPath), 'wasm/' + file + ' is missing — run `npm run build`');
    assert.ok(fs.statSync(wasmPath).size > 0, 'empty WebAssembly binary: ' + file);
  }
});

test('every painting is credited to a public-domain museum source', () => {
  const artDir = path.join(__dirname, '..', 'assets', 'sacred-art');
  const paintings = fs.readdirSync(artDir).filter(file => /\.(?:jpe?g|png|webp)$/i.test(file)).sort();
  const credits = JSON.parse(fs.readFileSync(path.join(artDir, 'CREDITS.json'), 'utf8'));
  assert.deepEqual(credits.map(entry => entry.file).sort(), paintings, 'CREDITS.json must list exactly the painting files');
  for (const entry of credits) {
    assert.ok(entry.title && entry.artist && entry.museum, 'incomplete credit: ' + entry.file);
    assert.match(entry.url, /^https:\/\/(?:www\.metmuseum\.org|clevelandart\.org|www\.artic\.edu|www\.nga\.gov)\//, 'credit needs a museum object page: ' + entry.file);
    assert.match(entry.file, /^(met|cma|aic|nga)-[a-z0-9-]+-\d+\.jpg$/, 'file names describe the painting: ' + entry.file);
  }
});

test('classifier model assets exist in the loadable extension root', () => {
  assert.ok(fs.existsSync(modelJsonPath), MODEL_PATH + ' is missing');
  const modelJson = JSON.parse(fs.readFileSync(modelJsonPath, 'utf8'));
  assert.deepEqual(modelJson.userDefinedMetadata.classes, CLASS_NAMES, 'the scores must be read in the model’s own order');
  const weightPaths = modelJson.weightsManifest.flatMap(group => group.paths);
  assert.ok(weightPaths.length > 0, 'model.json declares no weight files');
  for (const weightPath of weightPaths) {
    const file = path.join(path.dirname(modelJsonPath), weightPath);
    assert.ok(fs.existsSync(file), 'missing model weights: ' + weightPath);
    assert.ok(fs.statSync(file).size > 0, 'empty model weights: ' + weightPath);
  }
});

// Runs the built worker as Firefox does when WebGL is unavailable.
function startWorker() {
  const vm = require('node:vm');
  const rootDir = path.join(__dirname, '..');
  const workerPath = path.join(rootDir, 'classifier-worker.js');
  assert.ok(fs.existsSync(workerPath), 'classifier-worker.js is missing — run `npm run build`');
  const messages = [];
  async function localFetch(url) {
    const filePath = path.join(rootDir, new URL(typeof url === 'string' ? url : url.url).pathname.replace(/^\/+/, ''));
    const mime = filePath.endsWith('.json') ? 'application/json' : filePath.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream';
    return new Response(fs.readFileSync(filePath), { status: 200, headers: { 'content-type': mime } });
  }
  const sandbox = {
    WorkerGlobalScope: function WorkerGlobalScope() {},
    location: { href: 'moz-extension://custos/classifier-worker.js' },
    postMessage(message) { messages.push(message); },
    navigator: { userAgent: 'Firefox/140.0' },
    console, URL, Response, Request, Headers, WebAssembly, Float32Array, Int32Array, Uint8Array, Uint8ClampedArray, ArrayBuffer, DataView,
    TextDecoder, TextEncoder, performance, setTimeout, clearTimeout, queueMicrotask, atob, btoa,
    fetch: localFetch,
    crypto: globalThis.crypto,
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(fs.readFileSync(workerPath, 'utf8'), sandbox);
  return {
    messages,
    send: data => sandbox.onmessage({ data }),
    async settled(count) {
      const deadline = Date.now() + 20000;
      while (messages.length < count && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(messages.length, count, 'the worker must answer every request');
    },
  };
}

function testPicture(color) {
  const pixels = new Uint8ClampedArray(224 * 224 * 4);
  for (let y = 0, at = 0; y < 224; y += 1) {
    for (let x = 0; x < 224; x += 1, at += 4) {
      pixels.set([...color(x, y).map(value => value & 255), 255], at);
    }
  }
  return pixels.buffer;
}

// Scores of the original PyTorch model (with Custos's last layer) on pictures
// anyone can draw again: a wrong conversion, channel order, pixel scale, or
// class order would change them. Order: NSFL, NSFW, SFW.
const nearest = (x, y) => Math.min((x - 72) ** 2, (x - 152) ** 2) + (y - 112) ** 2;
const REFERENCE = [
  { color: (x, y) => [x * 5 + y * 3, x * y, x ^ y], scores: [0.0373, 0.0042, 0.9585] },
  { color: (x, y) => [235 - Math.floor(nearest(x, y) / 60), 190 - Math.floor(nearest(x, y) / 50), 165 - Math.floor(nearest(x, y) / 48)], scores: [0.0686, 0.0544, 0.877] },
  { color: (x, y) => (((x >> 4) + (y >> 4)) % 2 === 0 ? [240, 200, 180] : [150, 60, 70]), scores: [0.0468, 0.0052, 0.9481] },
  { color: (x, y) => [(x * 7919 + y * 104729) % 251, (x * 13 + y * 7) % 40, 20], scores: [0.0614, 0.0069, 0.9317] },
];

test('the built classifier worker scores pictures as the original model does, on WebAssembly', async () => {
  const worker = startWorker();
  worker.send({ type: 'init', modelUrl: 'moz-extension://custos/' + MODEL_PATH, gpu: true });
  REFERENCE.forEach(({ color }, id) => worker.send({ type: 'classify', id, sensitivity: 'balanced', pixels: testPicture(color) }));
  worker.send({ type: 'classify', id: 99, sensitivity: 'balanced', pixels: new Uint8ClampedArray(32 * 24 * 4).buffer });
  await worker.settled(REFERENCE.length + 2);
  assert.deepEqual({ ...worker.messages.find(message => message.type === 'ready') }, { type: 'ready', backend: 'wasm' });
  const results = new Map(worker.messages.filter(message => message.type === 'result').map(message => [message.id, message]));
  REFERENCE.forEach(({ scores }, id) => {
    const result = results.get(id);
    assert.equal(result.ok, true, result.error);
    assert.equal(result.decision.reason, 'visual');
    CLASS_NAMES.forEach((name, index) => {
      assert.ok(Math.abs(result.decision.scores[name] - scores[index]) < 0.005, `picture ${id}: ${name} is ${result.decision.scores[name]}, expected ${scores[index]}`);
    });
  });
  assert.equal(results.get(99).ok, false, 'pixels of another size are refused, not guessed at');
});
