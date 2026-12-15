const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

// The repo root is loadable as a dev extension, so every asset the classifier
// fetches at runtime must exist here — a missing model fails closed and
// silently censors all media (verdict 'protect', reason 'error').
const modelDir = path.join(__dirname, '..', 'models', 'mobilenet_v2_mid');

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
  const modelJsonPath = path.join(modelDir, 'model.json');
  assert.ok(fs.existsSync(modelJsonPath), 'models/mobilenet_v2_mid/model.json is missing — run `npm run build`');
  const modelJson = JSON.parse(fs.readFileSync(modelJsonPath, 'utf8'));
  const weightPaths = modelJson.weightsManifest.flatMap(group => group.paths);
  assert.ok(weightPaths.length > 0, 'model.json declares no weight files');
  for (const weightPath of weightPaths) {
    const file = path.join(modelDir, weightPath);
    assert.ok(fs.existsSync(file), 'missing model weights: ' + weightPath);
    assert.ok(fs.statSync(file).size > 0, 'empty model weights: ' + weightPath);
  }
});

test('built classifier worker loads the bundled model and micro-batches inferences on WASM', async () => {
  const vm = require('node:vm');
  const rootDir = path.join(__dirname, '..');
  const workerPath = path.join(rootDir, 'classifier-worker.js');
  assert.ok(fs.existsSync(workerPath), 'classifier-worker.js is missing — run `npm run build`');
  const workerCode = fs.readFileSync(workerPath, 'utf8');
  const results = [];
  async function localFetch(url) {
    const href = typeof url === 'string' ? url : url.url;
    const rel = new URL(href).pathname.replace(/^\/+/, '');
    const filePath = path.join(rootDir, rel);
    const buf = fs.readFileSync(filePath);
    const mime = filePath.endsWith('.json') ? 'application/json' : filePath.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream';
    return new Response(buf, { status: 200, headers: { 'content-type': mime } });
  }
  const sandbox = {
    WorkerGlobalScope: function WorkerGlobalScope() {},
    location: { href: 'moz-extension://custos/classifier-worker.js' },
    postMessage(msg) { results.push(msg); },
    navigator: { userAgent: 'Firefox/140.0' },
    console, URL, Response, Request, Headers, WebAssembly, Float32Array, Int32Array, Uint8Array, Uint8ClampedArray, ArrayBuffer, DataView,
    TextDecoder, TextEncoder, performance, setTimeout, clearTimeout, queueMicrotask, atob, btoa,
    fetch: localFetch,
    crypto: globalThis.crypto,
  };
  sandbox.self = sandbox;
  sandbox.globalThis = sandbox;
  vm.runInNewContext(workerCode, sandbox);
  const modelUrl = 'moz-extension://custos/models/mobilenet_v2_mid/';
  const makePixels = seed => {
    const arr = new Uint8ClampedArray(224 * 224 * 4);
    for (let i = 0; i < arr.length; i += 4) { arr[i] = seed; arr[i + 1] = (seed * 3) & 255; arr[i + 2] = (seed * 7) & 255; arr[i + 3] = 255; }
    return arr.buffer;
  };
  for (let id = 1; id <= 4; id += 1) {
    sandbox.onmessage({ data: { type: 'classify', id, sensitivity: 'balanced', modelUrl, pixels: makePixels(id * 40), width: 224, height: 224 } });
  }
  // Also exercise the non-standard-dimension fallback path (bilinear resize + tf.expandDims).
  const smallPixels = new Uint8ClampedArray(32 * 24 * 4);
  smallPixels.fill(128);
  sandbox.onmessage({ data: { type: 'classify', id: 5, sensitivity: 'balanced', modelUrl, pixels: smallPixels.buffer, width: 32, height: 24 } });
  const deadline = Date.now() + 15000;
  while (results.length < 5 && Date.now() < deadline) await new Promise(r => setTimeout(r, 20));
  assert.equal(results.length, 5, 'all 4 micro-batched requests plus resized fallback must settle');
  for (const res of results) {
    assert.equal(res.ok, true, res.error || 'worker classification failed');
    assert.equal(res.backend, 'wasm');
    assert.equal(res.decision.reason, 'visual');
    assert.ok(Number.isFinite(res.decision.adultScore));
  }
});
