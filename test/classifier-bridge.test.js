const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// The page side of the classifier, with a worker the test controls and a
// clock it can move.
function startBridge(userAgent = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:150.0) Gecko/20100101 Firefox/150.0') {
  const workers = [];
  const timers = new Map();
  let now = 0, nextTimer = 0;
  class Worker {
    constructor() { this.sent = []; this.terminated = false; workers.push(this); }
    postMessage(message) { this.sent.push(message); }
    terminate() { this.terminated = true; }
    get images() { return this.sent.filter(message => message.type === 'classify'); }
    get gpu() { return this.sent[0].gpu; }
    ready() { this.onmessage({ data: { type: 'ready', backend: this.gpu ? 'webgl' : 'wasm' } }); }
    answer(id = this.images.at(-1).id) {
      // A worker that was ended no longer has anyone listening.
      this.onmessage?.({ data: { type: 'result', id, ok: true, backend: this.gpu ? 'webgl' : 'wasm', decision: { verdict: 'safe', id } } });
    }
  }
  const sandbox = {
    Worker, Error, Map, Promise, console, navigator: { userAgent },
    TabCloserXVerdict: require('../x-verdict.js'),
    browser: { runtime: { getURL: file => 'moz-extension://custos/' + file } },
    setTimeout: (run, delay) => { timers.set(++nextTimer, { run, at: now + delay }); return nextTimer; },
    clearTimeout: id => timers.delete(id),
  };
  sandbox.globalThis = sandbox;
  const runtimePath = path.join(__dirname, '..', 'classifier-runtime.js');
  assert.ok(fs.existsSync(runtimePath), 'classifier-runtime.js is missing — run `npm run build`');
  vm.runInNewContext(fs.readFileSync(runtimePath, 'utf8'), sandbox);
  return {
    workers,
    warmUp: () => sandbox.TabCloserClassifier.warmUp(),
    backend: () => sandbox.TabCloserClassifier.backend(),
    classify: () => {
      const result = sandbox.TabCloserClassifier.classifyImageData({ data: new Uint8ClampedArray(4) }, 'balanced').then(decision => ({ decision }), error => ({ error: error.message }));
      return result;
    },
    wait(ms) {
      now += ms;
      for (const [id, timer] of [...timers]) if (timer.at <= now && timers.delete(id)) timer.run();
    },
  };
}

// The GPU worker, once it has compiled its shaders.
function startReadyBridge() {
  const bridge = startBridge();
  bridge.warmUp();
  bridge.workers[0].ready();
  return bridge;
}

test('WebAssembly answers until the GPU is ready, then steps aside', async () => {
  const bridge = startBridge();
  bridge.warmUp();
  assert.equal(bridge.workers.length, 1, 'warming up alone needs no second worker');
  const early = [bridge.classify(), bridge.classify()];
  const [gpu, starter] = bridge.workers;
  assert.equal(gpu.gpu, true);
  assert.equal(starter.gpu, false);
  assert.match(gpu.sent[0].modelUrl, /model\/model\.json$/);
  assert.equal(gpu.images.length, 0);
  starter.ready();
  starter.answer(starter.images[0].id);
  assert.equal((await early[0]).decision.verdict, 'safe');
  assert.equal(bridge.backend(), 'wasm');
  gpu.ready();
  assert.equal(starter.terminated, false, 'it finishes the image it still has');
  const later = bridge.classify();
  assert.equal(gpu.images.length, 1, 'new images go to the GPU');
  starter.answer(starter.images[1].id);
  assert.equal((await early[1]).decision.verdict, 'safe');
  assert.equal(starter.terminated, true);
  gpu.answer();
  assert.equal((await later).decision.verdict, 'safe');
  assert.equal(bridge.backend(), 'webgl');
  assert.equal(bridge.workers.length, 2);
});

test('loading the model does not count against an image; a worker that then stops answering is replaced', async () => {
  const bridge = startBridge();
  const first = bridge.classify(), second = bridge.classify();
  const starter = bridge.workers[1];
  bridge.wait(30000);
  starter.ready();
  bridge.wait(9000);
  starter.answer(starter.images[0].id);
  assert.equal((await first).decision.verdict, 'safe', 'a slow start is not a failure');
  bridge.wait(1000);
  assert.match((await second).error, /timeout/, 'an unanswered image fails ten seconds after the model was ready');
  assert.equal(starter.terminated, true);
  const third = bridge.classify();
  assert.equal(bridge.workers.length, 3, 'the next image starts a new worker');
  bridge.workers[2].ready();
  bridge.workers[2].answer();
  assert.equal((await third).decision.verdict, 'safe');
});

test('a lost graphics context fails the waiting images at once; after three failures the GPU is left alone', async () => {
  const bridge = startBridge();
  for (let round = 0; round < 3; round += 1) {
    bridge.warmUp();
    const gpu = bridge.workers.at(-1);
    assert.equal(gpu.gpu, true);
    gpu.ready();
    const waiting = [bridge.classify(), bridge.classify()];
    gpu.onmessage({ data: { type: 'lost' } });
    for (const result of await Promise.all(waiting)) assert.match(result.error, /graphics context lost/);
    assert.equal(gpu.terminated, true);
  }
  const image = bridge.classify();
  assert.equal(bridge.workers.length, 4, 'without the GPU one worker is enough');
  assert.equal(bridge.workers[3].gpu, false);
  bridge.workers[3].ready();
  bridge.workers[3].answer();
  assert.equal((await image).decision.verdict, 'safe');
});

test('while a lost GPU starts again, images are still answered', async () => {
  const bridge = startReadyBridge();
  bridge.workers[0].onmessage({ data: { type: 'lost' } });
  const image = bridge.classify();
  const [, gpu, starter] = bridge.workers;
  assert.equal(gpu.gpu, true);
  starter.ready();
  starter.answer();
  assert.equal((await image).decision.verdict, 'safe');
});

test('a worker that crashes or never loads the model does not leave images waiting forever', async () => {
  const bridge = startReadyBridge();
  const crashed = bridge.classify();
  bridge.workers[0].onerror({ message: 'out of memory' });
  assert.match((await crashed).error, /out of memory/);
  const stuck = bridge.classify();
  bridge.wait(60000);
  assert.match((await stuck).error, /timeout/);
  const next = bridge.classify();
  bridge.workers.at(-1).ready();
  bridge.workers.at(-1).answer();
  assert.equal((await next).decision.verdict, 'safe');
});

test('a phone leaves its GPU alone and takes a second worker only while the first is busy', async () => {
  const bridge = startBridge('Mozilla/5.0 (Android 16; Mobile; rv:162.0) Gecko/162.0 Firefox/162.0');
  bridge.warmUp();
  const [first] = bridge.workers;
  assert.equal(first.gpu, false);
  first.ready();
  for (let turn = 0; turn < 3; turn += 1) {
    const image = bridge.classify();
    first.answer();
    assert.equal((await image).decision.verdict, 'safe');
  }
  assert.equal(bridge.workers.length, 1, 'one picture at a time needs one worker');
  const together = [bridge.classify(), bridge.classify(), bridge.classify(), bridge.classify()];
  const second = bridge.workers[1];
  assert.equal(second.gpu, false);
  second.ready();
  assert.deepEqual([first.images.length - 3, second.images.length, bridge.workers.length], [2, 2, 2], 'they share the work');
  for (const worker of [first, second]) for (const image of worker.images.slice(-2)) worker.answer(image.id);
  for (const { decision } of await Promise.all(together)) assert.equal(decision.verdict, 'safe');
  assert.equal(second.terminated, false, 'it stays for the next pictures');
  assert.equal(bridge.backend(), 'wasm');
});
