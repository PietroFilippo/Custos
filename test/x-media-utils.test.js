const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { LruCache, isXMediaUrl, preferredMediaSources } = require('../x-media-utils.js');

test('media is told apart by the address it was last given, not by the one it still shows', () => {
  assert.deepEqual(preferredMediaSources({
    currentSrc: 'https://pbs.twimg.com/media/former.jpg',
    src: 'https://pbs.twimg.com/media/new.jpg',
    poster: '',
  }), ['https://pbs.twimg.com/media/new.jpg']);
  assert.deepEqual(preferredMediaSources({ currentSrc: 'https://video.twimg.com/a.mp4', src: '', poster: '' }), ['https://video.twimg.com/a.mp4']);
});

test('media is loaded from X’s own servers only, its broadcast server included', () => {
  for (const url of ['https://pbs.twimg.com/media/a.jpg', 'https://video.twimg.com/a.mp4', 'https://PBS.twimg.com/media/a.jpg',
    'https://prod-fastly-p.video.pscp.tv/Transcoding/v1/live_thumbnail/a/latest.jpg?token=1']) assert.equal(isXMediaUrl(url), true, url);
  for (const url of ['http://pbs.twimg.com/media/a.jpg', 'https://eviltwimg.com/a.jpg', 'https://pbs.twimg.com.evil.example/a.jpg',
    'https://evilpscp.tv/a.jpg', 'https://video.pscp.tv.evil.example/a.jpg', 'https://evil.example/?https://pbs.twimg.com/', 'data:image/png,a', '', null]) {
    assert.equal(isXMediaUrl(url), false, String(url));
  }
});

test('LRU cache refreshes reads and evicts the oldest item', () => {
  const cache = new LruCache(2);
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1);
  cache.set('c', 3);
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('c'), 3);
  assert.equal(cache.size, 2);
});

// A page whose browser gives a canvas the frames of a video, or leaves it empty
// as Firefox for Android does before version 164. A picture is one color here.
function frameReader({ canvasGetsFrames, webglGetsFrames = true }) {
  const uploads = [];
  let contextsMade = 0;
  let lost = false;
  const gl = new Proxy({
    isContextLost: () => lost,
    createProgram: () => ({}), createShader: () => ({}), createBuffer: () => ({}), createTexture: () => ({}),
    getAttribLocation: () => 0,
    texImage2D(...args) {
      const source = args.at(-1);
      // First the color that stays if no frame arrives, then the video.
      if (ArrayBuffer.isView(source)) gl.canvas.shows = [...source];
      else { uploads.push(source); if (webglGetsFrames) gl.canvas.shows = source.shows; }
    },
  }, { get: (target, name) => (name in target ? target[name] : /^[A-Z_\d]+$/.test(String(name)) ? name : () => {}) });
  const canvas = () => {
    const made = { getContext(kind) {
      if (kind === 'webgl') { contextsMade += 1; lost = false; gl.canvas = made; return gl; }
      let shown = [0, 0, 0, 0];
      return {
        clearRect() { shown = [0, 0, 0, 0]; },
        drawImage(source) { shown = source.isVideo && !canvasGetsFrames ? [0, 0, 0, 0] : source.shows; },
        getImageData: (x, y, width, height) => ({ data: Uint8ClampedArray.from({ length: width * height * 4 }, (_, at) => shown[at % 4]) }),
      };
    } };
    return made;
  };
  const context = vm.createContext({ document: { createElement: canvas }, setTimeout, Uint8Array, Float32Array, URL });
  vm.runInContext(readFileSync(path.join(__dirname, '..', 'x-media-utils.js'), 'utf8'), context);
  return {
    ...context.TabCloserXMediaUtils, uploads,
    contextsMade: () => contextsMade,
    loseContext() { lost = true; },
    video: (shows = [200, 120, 90, 255]) => ({ isVideo: true, shows, videoWidth: 320, videoHeight: 568 }),
  };
}

test('a video’s frame is read from the video itself where a canvas gets it, whether WebGL may read it or not', () => {
  const reader = frameReader({ canvasGetsFrames: true });
  for (const webgl of [true, false, undefined]) {
    const video = reader.video();
    assert.equal(reader.readableFrame(video, webgl), video);
    reader.expectFrames(webgl);
  }
  assert.equal(reader.contextsMade(), 0);
});

test('where a canvas stays empty, WebGL hands over the frame, through one context for all videos', () => {
  const reader = frameReader({ canvasGetsFrames: false });
  const [first, second] = [reader.video(), reader.video([10, 20, 30, 255])];
  const frame = reader.readableFrame(first, true);
  assert.deepEqual([frame.width, frame.height, frame.shows], [320, 568, first.shows]);
  const next = reader.readableFrame(second, true);
  assert.deepEqual([next, next.shows], [frame, second.shows]);
  assert.deepEqual([reader.uploads, reader.contextsMade()], [[first, second], 1]);
  reader.loseContext();
  assert.deepEqual(reader.readableFrame(first, true).shows, first.shows);
  assert.equal(reader.contextsMade(), 2, 'a lost context is replaced');
});

test('an empty frame is never handed over as a picture, and a video WebGL may not read is not loaded', () => {
  const reader = frameReader({ canvasGetsFrames: false });
  reader.expectFrames(false); // not known yet
  assert.throws(() => reader.readableFrame(reader.video(), false), reader.UnreadableVideo);
  assert.deepEqual([reader.uploads.length, reader.contextsMade()], [0, 0], 'none of the few places is used');
  assert.throws(() => reader.expectFrames(false), reader.UnreadableVideo);
  reader.expectFrames(true);
  // One that WebGL does not get either may still arrive at the next try.
  const failing = frameReader({ canvasGetsFrames: false, webglGetsFrames: false });
  assert.throws(() => failing.readableFrame(failing.video(), true), error => /frame unavailable/.test(error.message) && !(error instanceof failing.UnreadableVideo));
});

test('a frame is waited for when the browser says too early that it is there, but not forever', async () => {
  const { frameArrived } = require('../x-media-utils.js');
  const video = { readyState: 1 };
  let arrived = false;
  const waiting = frameArrived(video).then(() => { arrived = true; });
  await new Promise(resolve => { setTimeout(resolve, 60); });
  assert.equal(arrived, false);
  video.readyState = 2;
  await waiting;
  await assert.rejects(frameArrived({ readyState: 1 }), /frame timeout/);
});
