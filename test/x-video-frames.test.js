const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { UnsupportedVideo, openVideo, planFrames } = require('../x-video-frames.js');

// Test patterns made with ffmpeg, index in front as in X's files. clip.mp4: 12
// seconds at 10 frames a second, a key frame every 2 seconds, frames stored out
// of order, sound in between. one-key-frame.mp4: 3 seconds, like a short GIF.
const fixture = name => new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures', name)));
const ascii = (bytes, at, length = 4) => String.fromCharCode(...bytes.subarray(at, at + length));

// A server for `file` that keeps a list of what was asked for.
function serve(file) {
  const asked = [];
  return { asked, read: async (from, to) => { asked.push([from, Math.min(to, file.length)]); return file.slice(from, to); } };
}

// Node has no VideoDecoder. This one "shows" every frame it is given, in the
// order a real one would, and checks that each is one whole H.264 picture.
function installDecoder({ fail = false } = {}) {
  const log = { config: null, decoded: [], open: 0, closed: false };
  globalThis.EncodedVideoChunk = class { constructor(init) { Object.assign(this, init); } };
  globalThis.VideoDecoder = class {
    constructor({ output, error }) { Object.assign(this, { output, error, state: 'unconfigured', waiting: [] }); }
    configure(config) { log.config = config; this.state = 'configured'; }
    decode(chunk) {
      const view = new DataView(chunk.data.buffer, chunk.data.byteOffset, chunk.data.byteLength);
      const units = [];
      let at = 0;
      for (; at + 4 <= view.byteLength; at += 4 + view.getUint32(at)) units.push(view.getUint8(at + 4) & 31);
      assert.equal(at, view.byteLength, 'the bytes are exactly one frame');
      assert.equal(units.includes(5), chunk.type === 'key', 'key frames, and only those, are marked as such');
      log.decoded.push(chunk.timestamp);
      this.waiting.push(chunk.timestamp);
    }
    async flush() {
      if (fail) { this.error(new Error('broken')); throw new Error('broken'); }
      for (const timestamp of this.waiting.splice(0).sort((a, b) => a - b)) {
        log.open += 1;
        this.output({ timestamp, close() { log.open -= 1; } });
      }
    }
    close() { this.state = 'closed'; log.closed = true; }
  };
  return log;
}
test.afterEach(() => { delete globalThis.VideoDecoder; delete globalThis.EncodedVideoChunk; });

const boxStart = (file, type) => { for (let at = 0; at < file.length; at += new DataView(file.buffer).getUint32(at)) if (ascii(file, at + 4) === type) return at; return -1; };

// The same clip with its frames moved `gap` bytes further back, as in a file
// of many megabytes.
function spreadOut(file, gap) {
  const index = file.slice(0, boxStart(file, 'mdat'));
  const view = new DataView(index.buffer);
  for (let at = 0; at + 4 < index.length; at += 1) {
    if (ascii(index, at) !== 'stco') continue;
    for (let row = 0; row < view.getUint32(at + 8); row += 1) view.setUint32(at + 12 + row * 4, view.getUint32(at + 12 + row * 4) + gap);
  }
  const free = new Uint8Array(gap);
  new DataView(free.buffer).setUint32(0, gap);
  free.set([0x66, 0x72, 0x65, 0x65], 4);
  return new Uint8Array(Buffer.concat([index, free, file.slice(index.length)]));
}

test('a frame check reads the index and a few key frames, not the video', async () => {
  const log = installDecoder();
  const file = spreadOut(fixture('clip.mp4'), 3000000);
  const server = serve(file);
  const video = await openVideo(server.read);
  assert.ok(Math.abs(video.duration - 12) < 0.11, 'duration ' + video.duration);
  const frames = await video.frames([0.15, 0.5, 0.85].map(part => part * video.duration));
  assert.equal(frames.length, 3);
  [1.8, 6, 10.2].forEach((wanted, index) => assert.ok(Math.abs(frames[index].time - wanted) < 0.6, 'a frame near ' + wanted + ' s: ' + frames[index].time));
  assert.equal(log.decoded.length, 3, 'only key frames are decoded');
  assert.deepEqual([log.config.codec.slice(0, 5), log.config.codedWidth, log.config.codedHeight], ['avc1.', 160, 90]);
  assert.equal(log.config.description[0], 1, 'the decoder is set up from the file');
  const bytes = server.asked.reduce((sum, [from, to]) => sum + to - from, 0);
  assert.equal(server.asked.length, 4, 'the start of the file, then one request for each frame');
  assert.ok(bytes < 64 * 1024 + 6000, bytes + ' bytes of ' + file.length);
  for (const { frame } of frames) frame.close();
  assert.equal(log.open, 0, 'no other frame is left open');
  assert.ok(log.closed, 'the decoder is closed');
});

test('frame positions and times match ffprobe’s', async () => {
  // ffprobe -show_entries packet=pts_time,size,pos: the first packets, and the second key frame.
  const expected = [[0, 1654, 5578], [0.3, 432, 7232], [0.1, 118, 7806], [0.2, 108, 8174], [0.6, 390, 8464]];
  const log = installDecoder();
  const file = fixture('clip.mp4');
  const { readTrack } = require('../x-video-frames.js');
  const view = new DataView(file.buffer);
  const at = boxStart(file, 'moov');
  const track = readTrack(view, { type: 'moov', start: at + 8, end: at + view.getUint32(at) });
  expected.forEach(([time, size, position], sample) => {
    assert.equal(track.sizeOf(sample), size);
    assert.equal(track.offsets[sample], position);
    assert.ok(Math.abs(track.times[sample] - time) < 0.001);
  });
  assert.deepEqual(track.keys, [0, 20, 40, 60, 80, 100]);
  assert.equal(track.offsets[20], 14098);
  assert.equal(log.config, null);
});

test('the second set of looks never repeats a key frame of the first', async () => {
  installDecoder();
  const video = await openVideo(serve(fixture('clip.mp4')).read);
  const first = await video.frames([1.8, 6, 10.2]);
  const second = await video.frames([3.6, 7.8, 11.4]);
  const times = [...first, ...second].map(({ time }) => time);
  assert.equal(new Set(times).size, 6, times.join(' '));
});

test('a clip with a single key frame is decoded up to each wanted time, once', async () => {
  const log = installDecoder();
  const video = await openVideo(serve(fixture('one-key-frame.mp4')).read);
  const frames = await video.frames([0.45, 1.5, 2.55]);
  assert.equal(frames.length, 3);
  [0.45, 1.5, 2.55].forEach((wanted, index) => assert.ok(Math.abs(frames[index].time - wanted) < 0.11, frames[index].time + ' for ' + wanted));
  assert.equal(new Set(log.decoded).size, log.decoded.length, 'nothing is decoded twice');
  assert.equal(log.open, 3, 'frames on the way there are closed');
});

test('a key frame stands in only for a time near it, and for one time', () => {
  const track = { duration: 100, times: Float64Array.from({ length: 100 }, (_, second) => second), keys: [0, 40, 80] };
  assert.deepEqual(planFrames(track, [15, 50, 85]), [{ from: 0, to: 15 }, { from: 40, to: 40 }, { from: 80, to: 80 }]);
  assert.deepEqual(planFrames(track, [38, 42]), [{ from: 40, to: 40 }, { from: 40, to: 42 }]);
});

test('a clip of a few frames has each of them looked at once, and then no more', async () => {
  const { base, extra } = require('../x-verdict.js').VIDEO_LOOKS;
  for (let count = 1; count <= 12; count += 1) {
    for (const keys of [[0], Array.from({ length: count }, (_, sample) => sample)]) {
      const track = { duration: count / 10, times: Float64Array.from({ length: count }, (_, sample) => sample / 10), keys };
      const taken = new Set();
      const looks = [base, extra].flatMap(fractions => planFrames(track, fractions.map(fraction => fraction * track.duration), taken)).map(({ to }) => to);
      assert.equal(looks.length, Math.min(count, 6), count + ' frames');
      assert.equal(new Set(looks).size, looks.length, count + ' frames: ' + looks);
    }
  }
  installDecoder();
  const video = await openVideo(serve(fixture('one-key-frame.mp4')).read);
  const every = await video.frames(Array.from({ length: 40 }, (_, look) => look / 13));
  assert.equal(new Set(every.map(({ time }) => time)).size, 30, 'all 30 frames of the clip');
  assert.deepEqual(await video.frames([1]), [], 'none is left');
});

test('files it cannot read are handed back as unsupported; a failed download is not', async () => {
  const unsupported = async read => assert.rejects(openVideo(read), UnsupportedVideo);
  const clip = fixture('clip.mp4');
  await unsupported(serve(clip).read); // no decoder in this browser
  installDecoder();
  await unsupported(serve(new Uint8Array(2000)).read);
  await unsupported(serve(clip.slice(boxStart(clip, 'mdat'))).read); // index not in front
  const other = clip.slice();
  for (let at = 0; at < other.length - 4; at += 1) if (ascii(other, at) === 'avc1' && at > 100) other.set([0x68, 0x76, 0x63, 0x31], at);
  await unsupported(serve(other).read);
  const damaged = clip.slice();
  for (let at = 0; at < damaged.length - 12; at += 1) if (ascii(damaged, at) === 'stsz') new DataView(damaged.buffer).setUint32(at + 12, 900000);
  await unsupported(serve(damaged).read);
  await assert.rejects(openVideo(async () => { throw new Error('offline'); }), error => !(error instanceof UnsupportedVideo));
  const log = installDecoder({ fail: true });
  const video = await openVideo(serve(clip).read);
  await assert.rejects(video.frames([6]), UnsupportedVideo);
  assert.ok(log.closed);
});
