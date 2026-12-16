(function initXMediaUtils(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.TabCloserXMediaUtils = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function createXMediaUtils() {
  class LruCache {
    constructor(limit = 500) {
      this.limit = Math.max(1, limit);
      this.values = new Map();
    }
    get(key) {
      if (!this.values.has(key)) return undefined;
      const value = this.values.get(key);
      this.values.delete(key);
      this.values.set(key, value);
      return value;
    }
    set(key, value) {
      if (this.values.has(key)) this.values.delete(key);
      this.values.set(key, value);
      while (this.values.size > this.limit) this.values.delete(this.values.keys().next().value);
    }
    clear() {
      this.values.clear();
    }
    get size() {
      return this.values.size;
    }
  }
  // The address an element was last given. `currentSrc` goes on naming the
  // former picture until the new file has arrived.
  function addressOf(element) {
    return element?.src || element?.currentSrc || '';
  }
  function stableMediaSources(element) {
    const values = [];
    const primary = addressOf(element);
    if (primary) values.push(primary);
    if (element?.poster && !values.includes(element.poster)) values.push(element.poster);
    return values;
  }

  // X's own servers. The thumbnails of its live broadcasts and their replays
  // come from the one it took over with Periscope.
  function isXMediaUrl(value) {
    try {
      const { protocol, hostname } = new URL(value);
      return protocol === 'https:' && (hostname.endsWith('.twimg.com') || hostname.endsWith('.video.pscp.tv'));
    } catch {
      return false;
    }
  }

  // --- Frames of a <video> ---
  // Drawn into a canvas, a video leaves it empty in Firefox for Android (bugs
  // 1526207 and 2096937; Nightly 164 tests a change), and no error tells. An empty
  // picture would pass for a harmless frame. WebGL does get the frame there, and what it
  // draws can be read like any picture. Where several WebGL canvases read one
  // video, only the first gets its frames (bug 2101923) and the others a plain
  // color, so a single one reads them all. How many videos WebGL may read there
  // is limited: see mayReadVideo() in background.js.
  class UnreadableVideo extends Error {}
  const EMPTY = [0, 0, 0, 0];
  const NO_FRAME = [51, 0, 51, 255];
  const SAMPLE_SIZE = 8;
  let sampleContext = null;
  let frameGl = null;
  let canvasGetsFrames = true;

  function showsPicture(drawable) {
    if (!sampleContext) {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = SAMPLE_SIZE;
      sampleContext = canvas.getContext('2d', { willReadFrequently: true });
      if (!sampleContext) throw new UnreadableVideo('canvas unavailable');
    }
    sampleContext.clearRect(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    sampleContext.drawImage(drawable, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    const { data } = sampleContext.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
    return [EMPTY, NO_FRAME].every(color => data.some((value, at) => Math.abs(value - color[at % 4]) > 2));
  }

  function startFrameGl() {
    const canvas = document.createElement('canvas');
    const gl = canvas.getContext('webgl', { antialias: false, depth: false, preserveDrawingBuffer: true });
    if (!gl) throw new UnreadableVideo('this browser cannot read video frames');
    const program = gl.createProgram();
    for (const [type, source] of [
      // The first row of a frame belongs at the top.
      [gl.VERTEX_SHADER, 'attribute vec2 spot; varying vec2 at; void main() { at = vec2(spot.x, -spot.y) * .5 + .5; gl_Position = vec4(spot, 0., 1.); }'],
      [gl.FRAGMENT_SHADER, 'precision mediump float; varying vec2 at; uniform sampler2D frame; void main() { gl_FragColor = texture2D(frame, at); }'],
    ]) {
      const shader = gl.createShader(type);
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
    }
    gl.linkProgram(program);
    gl.useProgram(program);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const spot = gl.getAttribLocation(program, 'spot');
    gl.enableVertexAttribArray(spot);
    gl.vertexAttribPointer(spot, 2, gl.FLOAT, false, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    for (const [name, value] of [
      [gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
    ]) gl.texParameteri(gl.TEXTURE_2D, name, value);
    return gl;
  }

  // Waits for the frame after a seek. Firefox for Android can say 'seeked' a
  // moment before it is there, and no event is sure to follow: 'loadeddata'
  // comes once for each video, and 'canplay' not for the last frame.
  async function frameArrived(video) {
    for (let waited = 0; video.readyState < 2; waited += 20) {
      if (waited >= 3000) throw new Error('video frame timeout');
      await new Promise(resolve => { setTimeout(resolve, 20); });
    }
  }

  // Throws if frames are known to be out of reach, before a video is loaded for
  // nothing. `webgl` tells whether WebGL may read it.
  function expectFrames(webgl) {
    if (!webgl && !canvasGetsFrames) throw new UnreadableVideo('Firefox on a phone lets only some videos be checked');
  }

  // The frame a video shows now, as something a canvas can draw: the video
  // itself, or where that gives nothing, a canvas holding the frame. Use it
  // before anything else is awaited, as the canvas serves every video.
  function readableFrame(video, webgl) {
    if (showsPicture(video)) return video;
    canvasGetsFrames = false;
    expectFrames(webgl);
    if (!frameGl || frameGl.isContextLost()) frameGl = startFrameGl();
    const gl = frameGl;
    gl.canvas.width = video.videoWidth;
    gl.canvas.height = video.videoHeight;
    gl.viewport(0, 0, video.videoWidth, video.videoHeight);
    // Stays in place if the frame does not arrive.
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(NO_FRAME));
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    if (!showsPicture(gl.canvas)) throw new Error('video frame unavailable');
    return gl.canvas;
  }

  return {
    LruCache, addressOf, isXMediaUrl, preferredMediaSources: stableMediaSources,
    frameArrived, expectFrames, readableFrame, UnreadableVideo,
  };
});
